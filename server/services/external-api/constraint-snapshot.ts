import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { inspect, type InspectOptions } from "node:util";
import { CONSTRAINT_RELEASE, REGIONAL_CONSTRAINT_RELEASE } from "../../../src/shared/constraintSource.ts";

/** Portable snapshot shipped with the server; no network request or operator setup on the critical path. */
export interface ConstraintRow {
  gene: string; geneId: string; transcriptId: string; transcriptVersion: string;
  canonical: boolean; mane: boolean; missense_z: number | null; oe_mis: number | null;
  pli: number | null; loeuf: number | null; percentile: number | null;
  flags: string[]; expected: { syn: number | null; mis: number | null; lof: number | null };
}
export interface RegionalRow {
  transcriptId: string; chrom: string; start: number; end: number;
  oe: number; p: number; highCoverage: boolean;
}
export interface ConstraintSnapshot {
  schema: 1; release: string; regionalRelease: string;
  sourceSha256: string; regionalSha256: string;
  rows: ConstraintRow[]; regions: RegionalRow[];
}
export interface ConstraintIndex {
  snapshot: ConstraintSnapshot;
  genes: Map<string, ConstraintRow[]>;
  transcripts: Map<string, ConstraintRow>;
  regions: Map<string, RegionalRow[]>;
}

const INT32_MAX = 0x7fffffff;
const UINT16_MAX = 0xffff;
const EMPTY_INT32 = new Int32Array(0);
const CUSTOM_INSPECT = Symbol.for("nodejs.util.inspect.custom");

const BIT_CANONICAL = 1;
const BIT_MANE = 2;
const BIT_NULL_MISSENSE_Z = 4;
const BIT_NULL_OE_MIS = 8;
const BIT_NULL_PLI = 16;
const BIT_NULL_LOEUF = 32;
const BIT_NULL_PERCENTILE = 64;
const BIT_NULL_SYN = 128;
const BIT_NULL_MIS = 256;
const BIT_NULL_LOF = 512;

interface ColumnarStore {
  rowCount: number;
  rowGeneId: Int32Array;
  rowEnsgCode: Int32Array;
  rowEnstCode: Int32Array;
  rowVersionId: Uint16Array;
  rowMask: Uint16Array;
  rowFlagsId: Uint16Array;
  rowMetrics: Float64Array;
  txHashKeys: Int32Array;
  txHashVals: Int32Array;
  txFallbackIndex: Map<string, number> | null;
  oddConstraintRows: Map<number, ConstraintRow> | null;
  geneUpperIndex: Map<string, number>;
  geneGroupKeys: string[];
  geneOffsets: Int32Array;
  geneRowIndices: Int32Array;
  regionCount: number;
  regEnstCode: Int32Array;
  regChromId: Uint16Array;
  regHighCov: Uint8Array;
  regMetrics: Float64Array;
  regHashKeys: Int32Array;
  regHashVals: Int32Array;
  regFallbackIndex: Map<string, number> | null;
  regGroupEnstCodes: Int32Array;
  regOffsets: Int32Array;
  regRowIndices: Int32Array;
  oddRegionalRows: Map<number, RegionalRow> | null;
  genePool: string[];
  versionPool: string[];
  chromPool: string[];
  flagTuplePool: string[][];
  fallbackStrings: string[];
}

interface ColumnarBackend<V> {
  readonly size: number;
  has(key: string): boolean;
  get(key: string): V | undefined;
  keys(): IterableIterator<string>;
}

/**
 * Losslessly encodes an exact 11-digit Ensembl ID whose numeric suffix fits in signed Int32.
 * Returns -1 for non-matching strings, shorter/longer digits, or numbers > INT32_MAX so callers
 * never truncate via bitwise coercion.
 */
function parseEnsembl11(id: string, fourthCharCode: 71 | 84): number {
  if (
    typeof id !== "string" ||
    id.length !== 15 ||
    id.charCodeAt(0) !== 69 ||
    id.charCodeAt(1) !== 78 ||
    id.charCodeAt(2) !== 83 ||
    id.charCodeAt(3) !== fourthCharCode
  ) {
    return -1;
  }
  let n = 0;
  for (let i = 4; i < 15; i++) {
    const d = id.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return -1;
    n = n * 10 + d;
  }
  return n <= INT32_MAX ? n : -1;
}

function encodeEnsemblId(
  id: string,
  fourthCharCode: 71 | 84,
  fallbackPoolIndex: Map<string, number>,
  fallbackStrings: string[],
): number {
  const code = parseEnsembl11(id, fourthCharCode);
  if (code >= 0) return code;
  const existing = fallbackPoolIndex.get(id);
  if (existing !== undefined) return existing;
  const sentinel = -(fallbackStrings.push(id));
  fallbackPoolIndex.set(id, sentinel);
  return sentinel;
}

function decodeEnsemblId(code: number, prefix: "ENSG" | "ENST", fallbackStrings: readonly string[]): string {
  return code >= 0 ? prefix + String(code).padStart(11, "0") : fallbackStrings[-code - 1];
}

function hashInt32(x: number): number {
  let h = x | 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

function nextPow2(n: number): number {
  let cap = 4;
  while (cap < n) cap *= 2;
  return cap;
}

function intHashLookup(keys: Int32Array, vals: Int32Array, key: number): number {
  const len = keys.length;
  if (len === 0) return -1;
  const mask = len - 1;
  let slot = hashInt32(key) & mask;
  while (true) {
    const k = keys[slot];
    if (k === key) return vals[slot];
    if (k === -1) return -1;
    slot = (slot + 1) & mask;
  }
}

function rehashIntMap(
  keys: Int32Array,
  vals: Int32Array,
): { keys: Int32Array<ArrayBuffer>; vals: Int32Array<ArrayBuffer> } {
  const nextCap = keys.length * 2;
  const nextKeys = new Int32Array(nextCap).fill(-1);
  const nextVals = new Int32Array(nextCap);
  const mask = nextCap - 1;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (k === -1) continue;
    let slot = hashInt32(k) & mask;
    while (nextKeys[slot] !== -1) slot = (slot + 1) & mask;
    nextKeys[slot] = k;
    nextVals[slot] = vals[i];
  }
  return { keys: nextKeys, vals: nextVals };
}

function internPool(value: string, indexMap: Map<string, number>, pool: string[]): number {
  const existing = indexMap.get(value);
  if (existing !== undefined) return existing;
  const id = pool.length;
  pool.push(value);
  indexMap.set(value, id);
  return id;
}

function cloneConstraintRow(row: ConstraintRow): ConstraintRow {
  return {
    ...row,
    flags: Array.isArray(row.flags) ? [...row.flags] : row.flags,
    expected: row.expected !== null && typeof row.expected === "object" ? { ...row.expected } : row.expected,
  };
}

function isValidNumberOrNull(value: unknown): value is number | null {
  return value === null || typeof value === "number";
}

function isNormalConstraintRow(row: ConstraintRow): boolean {
  const exp = row.expected;
  if (
    typeof row.gene !== "string" ||
    typeof row.geneId !== "string" ||
    typeof row.transcriptId !== "string" ||
    typeof row.transcriptVersion !== "string" ||
    typeof row.canonical !== "boolean" ||
    typeof row.mane !== "boolean" ||
    exp === null ||
    typeof exp !== "object" ||
    !Array.isArray(row.flags)
  ) {
    return false;
  }
  for (let f = 0; f < row.flags.length; f++) {
    if (typeof row.flags[f] !== "string") return false;
  }
  return (
    isValidNumberOrNull(row.missense_z) &&
    isValidNumberOrNull(row.oe_mis) &&
    isValidNumberOrNull(row.pli) &&
    isValidNumberOrNull(row.loeuf) &&
    isValidNumberOrNull(row.percentile) &&
    isValidNumberOrNull(exp.syn) &&
    isValidNumberOrNull(exp.mis) &&
    isValidNumberOrNull(exp.lof)
  );
}

function isNormalRegionalRow(reg: RegionalRow): boolean {
  return (
    typeof reg.transcriptId === "string" &&
    typeof reg.chrom === "string" &&
    typeof reg.start === "number" &&
    typeof reg.end === "number" &&
    typeof reg.oe === "number" &&
    typeof reg.p === "number" &&
    typeof reg.highCoverage === "boolean"
  );
}

function materializeConstraintRow(store: ColumnarStore, i: number): ConstraintRow {
  const odd = store.oddConstraintRows?.get(i);
  if (odd !== undefined) return cloneConstraintRow(odd);
  const mask = store.rowMask[i];
  const mb = i * 8;
  const flagsId = store.rowFlagsId[i];
  return {
    gene: store.genePool[store.rowGeneId[i]],
    geneId: decodeEnsemblId(store.rowEnsgCode[i], "ENSG", store.fallbackStrings),
    transcriptId: decodeEnsemblId(store.rowEnstCode[i], "ENST", store.fallbackStrings),
    transcriptVersion: store.versionPool[store.rowVersionId[i]],
    canonical: (mask & BIT_CANONICAL) !== 0,
    mane: (mask & BIT_MANE) !== 0,
    missense_z: (mask & BIT_NULL_MISSENSE_Z) !== 0 ? null : store.rowMetrics[mb],
    oe_mis: (mask & BIT_NULL_OE_MIS) !== 0 ? null : store.rowMetrics[mb + 1],
    pli: (mask & BIT_NULL_PLI) !== 0 ? null : store.rowMetrics[mb + 2],
    loeuf: (mask & BIT_NULL_LOEUF) !== 0 ? null : store.rowMetrics[mb + 3],
    percentile: (mask & BIT_NULL_PERCENTILE) !== 0 ? null : store.rowMetrics[mb + 4],
    flags: flagsId === 0 ? [] : store.flagTuplePool[flagsId].slice(),
    expected: {
      syn: (mask & BIT_NULL_SYN) !== 0 ? null : store.rowMetrics[mb + 5],
      mis: (mask & BIT_NULL_MIS) !== 0 ? null : store.rowMetrics[mb + 6],
      lof: (mask & BIT_NULL_LOF) !== 0 ? null : store.rowMetrics[mb + 7],
    },
  };
}

function materializeRegionalRow(store: ColumnarStore, i: number): RegionalRow {
  const odd = store.oddRegionalRows?.get(i);
  if (odd !== undefined) return { ...odd };
  const mb = i * 4;
  return {
    transcriptId: decodeEnsemblId(store.regEnstCode[i], "ENST", store.fallbackStrings),
    chrom: store.chromPool[store.regChromId[i]],
    start: store.regMetrics[mb],
    end: store.regMetrics[mb + 1],
    oe: store.regMetrics[mb + 2],
    p: store.regMetrics[mb + 3],
    highCoverage: store.regHighCov[i] === 1,
  };
}

function materializeAllRows(store: ColumnarStore): ConstraintRow[] {
  const out = new Array<ConstraintRow>(store.rowCount);
  for (let i = 0; i < store.rowCount; i++) out[i] = materializeConstraintRow(store, i);
  return out;
}

function materializeAllRegions(store: ColumnarStore): RegionalRow[] {
  const out = new Array<RegionalRow>(store.regionCount);
  for (let i = 0; i < store.regionCount; i++) out[i] = materializeRegionalRow(store, i);
  return out;
}

function lookupTranscriptRow(store: ColumnarStore, transcriptId: string): number {
  const code = parseEnsembl11(transcriptId, 84);
  if (code >= 0) return intHashLookup(store.txHashKeys, store.txHashVals, code);
  return store.txFallbackIndex?.get(transcriptId) ?? -1;
}

function lookupRegionGroup(store: ColumnarStore, transcriptId: string): number {
  const code = parseEnsembl11(transcriptId, 84);
  if (code >= 0) return intHashLookup(store.regHashKeys, store.regHashVals, code);
  return store.regFallbackIndex?.get(transcriptId) ?? -1;
}

function createGenesBackend(store: ColumnarStore): ColumnarBackend<ConstraintRow[]> {
  return {
    get size(): number {
      return store.geneGroupKeys.length;
    },
    has(key: string): boolean {
      return store.geneUpperIndex.has(key);
    },
    get(key: string): ConstraintRow[] | undefined {
      const group = store.geneUpperIndex.get(key);
      if (group === undefined) return undefined;
      const start = store.geneOffsets[group];
      const end = store.geneOffsets[group + 1];
      const out = new Array<ConstraintRow>(end - start);
      for (let p = start; p < end; p++) out[p - start] = materializeConstraintRow(store, store.geneRowIndices[p]);
      return out;
    },
    keys(): IterableIterator<string> {
      return store.geneGroupKeys.values();
    },
  };
}

function createTranscriptsBackend(store: ColumnarStore): ColumnarBackend<ConstraintRow> {
  return {
    get size(): number {
      return store.rowCount;
    },
    has(key: string): boolean {
      return lookupTranscriptRow(store, key) !== -1;
    },
    get(key: string): ConstraintRow | undefined {
      const rowIdx = lookupTranscriptRow(store, key);
      return rowIdx === -1 ? undefined : materializeConstraintRow(store, rowIdx);
    },
    *keys(): IterableIterator<string> {
      for (let i = 0; i < store.rowCount; i++) {
        yield decodeEnsemblId(store.rowEnstCode[i], "ENST", store.fallbackStrings);
      }
    },
  };
}

function createRegionsBackend(store: ColumnarStore): ColumnarBackend<RegionalRow[]> {
  return {
    get size(): number {
      return store.regGroupEnstCodes.length;
    },
    has(key: string): boolean {
      return lookupRegionGroup(store, key) !== -1;
    },
    get(key: string): RegionalRow[] | undefined {
      const group = lookupRegionGroup(store, key);
      if (group === -1) return undefined;
      const start = store.regOffsets[group];
      const end = store.regOffsets[group + 1];
      const out = new Array<RegionalRow>(end - start);
      for (let p = start; p < end; p++) out[p - start] = materializeRegionalRow(store, store.regRowIndices[p]);
      return out;
    },
    *keys(): IterableIterator<string> {
      for (let g = 0; g < store.regGroupEnstCodes.length; g++) {
        yield decodeEnsemblId(store.regGroupEnstCodes[g], "ENST", store.fallbackStrings);
      }
    },
  };
}

// structuredClone must not be called on V8 Map subclasses (index.{genes,transcripts,regions}); clone index.snapshot instead.
class ColumnarMap<V> extends Map<string, V> {
  readonly #backend: ColumnarBackend<V>;
  #cleared = false;
  #deleted: Set<string> | null = null;
  #overrides: Map<string, V> | null = null;
  #appended: Map<string, V> | null = null;

  constructor(backend: ColumnarBackend<V>) {
    super();
    this.#backend = backend;
  }

  override get size(): number {
    if (this.#cleared) return this.#appended?.size ?? 0;
    return this.#backend.size - (this.#deleted?.size ?? 0) + (this.#appended?.size ?? 0);
  }

  override has(key: string): boolean {
    if (this.#appended?.has(key)) return true;
    if (this.#cleared || this.#deleted?.has(key)) return false;
    if (this.#overrides?.has(key)) return true;
    return this.#backend.has(key);
  }

  override get(key: string): V | undefined {
    if (this.#appended?.has(key)) return this.#appended.get(key);
    if (this.#cleared || this.#deleted?.has(key)) return undefined;
    if (this.#overrides?.has(key)) return this.#overrides.get(key);
    return this.#backend.get(key);
  }

  override set(key: string, value: V): this {
    if (this.#cleared) {
      (this.#appended ??= new Map()).set(key, value);
      return this;
    }
    if (!this.#deleted?.has(key) && this.#backend.has(key)) {
      (this.#overrides ??= new Map()).set(key, value);
      return this;
    }
    (this.#appended ??= new Map()).set(key, value);
    return this;
  }

  override delete(key: string): boolean {
    if (this.#appended?.delete(key)) return true;
    if (this.#cleared || this.#deleted?.has(key)) return false;
    if (this.#backend.has(key)) {
      this.#overrides?.delete(key);
      (this.#deleted ??= new Set()).add(key);
      return true;
    }
    return false;
  }

  override clear(): void {
    this.#cleared = true;
    this.#deleted?.clear();
    this.#deleted = null;
    this.#overrides?.clear();
    this.#overrides = null;
    this.#appended?.clear();
  }

  override *keys(): ReturnType<Map<string, V>["keys"]> {
    if (!this.#cleared) {
      for (const key of this.#backend.keys()) {
        if (this.#cleared) break;
        if (!this.#deleted?.has(key)) yield key;
      }
    }
    if (this.#appended) {
      for (const key of this.#appended.keys()) yield key;
    }
  }

  override *values(): ReturnType<Map<string, V>["values"]> {
    if (!this.#cleared) {
      for (const key of this.#backend.keys()) {
        if (this.#cleared) break;
        if (this.#deleted?.has(key)) continue;
        yield this.#overrides?.has(key) ? this.#overrides.get(key)! : this.#backend.get(key)!;
      }
    }
    if (this.#appended) {
      for (const value of this.#appended.values()) yield value;
    }
  }

  override *entries(): ReturnType<Map<string, V>["entries"]> {
    if (!this.#cleared) {
      for (const key of this.#backend.keys()) {
        if (this.#cleared) break;
        if (this.#deleted?.has(key)) continue;
        yield [key, this.#overrides?.has(key) ? this.#overrides.get(key)! : this.#backend.get(key)!];
      }
    }
    if (this.#appended) {
      for (const entry of this.#appended.entries()) yield entry;
    }
  }

  override [Symbol.iterator](): ReturnType<Map<string, V>["entries"]> {
    return this.entries();
  }

  override forEach(callbackfn: (value: V, key: string, map: Map<string, V>) => void, thisArg?: unknown): void {
    for (const [key, value] of this.entries()) {
      callbackfn.call(thisArg, value, key, this);
    }
  }

  [CUSTOM_INSPECT](
    depth?: number | null,
    options?: InspectOptions,
    inspectFn: typeof inspect = inspect,
  ): string {
    if (typeof depth === "number" && depth < 0) {
      const stylize = (options as { stylize?: (text: string, styleType: string) => string } | undefined)?.stylize;
      return stylize ? stylize("[ColumnarMap]", "special") : "[ColumnarMap]";
    }
    const nextOpts: InspectOptions = depth === undefined ? { ...options } : { ...options, depth };
    return inspectFn(new Map(this.entries()), nextOpts).replace(/^Map\(/, "ColumnarMap(");
  }
}

function createSnapshotView(
  schema: 1,
  release: string,
  regionalRelease: string,
  sourceSha256: string,
  regionalSha256: string,
  store: ColumnarStore,
): ConstraintSnapshot {
  let rowsRef: WeakRef<ConstraintRow[]> | undefined;
  let regionsRef: WeakRef<RegionalRow[]> | undefined;
  const view = {
    schema,
    release,
    regionalRelease,
    sourceSha256,
    regionalSha256,
  } as ConstraintSnapshot;
  Object.defineProperties(view, {
    rows: {
      enumerable: true,
      configurable: true,
      get(): ConstraintRow[] {
        let rows = rowsRef?.deref();
        if (!rows) {
          rows = materializeAllRows(store);
          rowsRef = new WeakRef(rows);
        }
        return rows;
      },
    },
    regions: {
      enumerable: true,
      configurable: true,
      get(): RegionalRow[] {
        let regions = regionsRef?.deref();
        if (!regions) {
          regions = materializeAllRegions(store);
          regionsRef = new WeakRef(regions);
        }
        return regions;
      },
    },
  });
  return view;
}

export function indexConstraintSnapshot(snapshot: ConstraintSnapshot): ConstraintIndex {
  if (snapshot.schema !== 1 || snapshot.release !== CONSTRAINT_RELEASE || snapshot.regionalRelease !== REGIONAL_CONSTRAINT_RELEASE || !snapshot.rows.length) {
    throw new Error("Unsupported or empty gnomAD constraint snapshot; run npm run data:constraint");
  }

  const rowCount = snapshot.rows.length;
  const regionCount = snapshot.regions.length;

  const fallbackStrings: string[] = [];
  const fallbackPoolIndex = new Map<string, number>();
  const genePool: string[] = [];
  const genePoolIndex = new Map<string, number>();
  const versionPool: string[] = [];
  const versionPoolIndex = new Map<string, number>();
  const chromPool: string[] = [];
  const chromPoolIndex = new Map<string, number>();
  const flagTuplePool: string[][] = [[]];
  const flagTupleIndex = new Map<string, number>();

  const rowGeneId = new Int32Array(rowCount);
  const rowEnsgCode = new Int32Array(rowCount);
  const rowEnstCode = new Int32Array(rowCount);
  const rowVersionId = new Uint16Array(rowCount);
  const rowMask = new Uint16Array(rowCount);
  const rowFlagsId = new Uint16Array(rowCount);
  const rowMetrics = new Float64Array(rowCount * 8);

  const txCap = nextPow2(Math.max(4, Math.ceil(rowCount / 0.7)));
  const txHashKeys = new Int32Array(txCap).fill(-1);
  const txHashVals = new Int32Array(txCap);
  const txHashMask = txCap - 1;
  let txFallbackIndex: Map<string, number> | null = null;
  let oddConstraintRows: Map<number, ConstraintRow> | null = null;

  const geneUpperIndex = new Map<string, number>();
  const geneGroupKeys: string[] = [];
  const geneGroupCounts: number[] = [];
  const tempGeneGroup = new Int32Array(rowCount);

  for (let i = 0; i < rowCount; i++) {
    const row = snapshot.rows[i];
    const txId = row.transcriptId;
    const enstCode = encodeEnsemblId(txId, 84, fallbackPoolIndex, fallbackStrings);
    if (enstCode >= 0) {
      let slot = hashInt32(enstCode) & txHashMask;
      while (true) {
        const k = txHashKeys[slot];
        if (k === enstCode) throw new Error(`Duplicate constraint transcript ${txId}`);
        if (k === -1) {
          txHashKeys[slot] = enstCode;
          txHashVals[slot] = i;
          break;
        }
        slot = (slot + 1) & txHashMask;
      }
    } else {
      if (txFallbackIndex?.has(txId)) throw new Error(`Duplicate constraint transcript ${txId}`);
      (txFallbackIndex ??= new Map()).set(txId, i);
    }
    rowEnstCode[i] = enstCode;

    const rawGene = typeof row.gene === "string" ? row.gene : String(row.gene);
    const upper = rawGene.toUpperCase();
    let geneGroup = geneUpperIndex.get(upper);
    if (geneGroup === undefined) {
      geneGroup = geneGroupKeys.length;
      geneUpperIndex.set(upper, geneGroup);
      geneGroupKeys.push(upper);
      geneGroupCounts.push(1);
    } else {
      geneGroupCounts[geneGroup]++;
    }
    tempGeneGroup[i] = geneGroup;

    if (!isNormalConstraintRow(row)) {
      (oddConstraintRows ??= new Map()).set(i, cloneConstraintRow(row));
      continue;
    }

    const versionId = internPool(row.transcriptVersion, versionPoolIndex, versionPool);
    let flagsId = 0;
    if (row.flags.length > 0) {
      const flagKey = JSON.stringify(row.flags);
      let existingFlag = flagTupleIndex.get(flagKey);
      if (existingFlag === undefined) {
        existingFlag = flagTuplePool.length;
        flagTuplePool.push([...row.flags]);
        flagTupleIndex.set(flagKey, existingFlag);
      }
      flagsId = existingFlag;
    }

    if (versionId >= UINT16_MAX || flagsId >= UINT16_MAX) {
      (oddConstraintRows ??= new Map()).set(i, cloneConstraintRow(row));
      continue;
    }

    let geneIdIdx = genePoolIndex.get(rawGene);
    if (geneIdIdx === undefined) {
      geneIdIdx = genePool.length;
      genePool.push(rawGene === upper ? upper : rawGene);
      genePoolIndex.set(rawGene, geneIdIdx);
    }
    rowGeneId[i] = geneIdIdx;
    rowEnsgCode[i] = encodeEnsemblId(row.geneId, 71, fallbackPoolIndex, fallbackStrings);
    rowVersionId[i] = versionId;
    rowFlagsId[i] = flagsId;

    let mask = 0;
    if (row.canonical) mask |= BIT_CANONICAL;
    if (row.mane) mask |= BIT_MANE;
    const mb = i * 8;
    const mz = row.missense_z;
    const oe = row.oe_mis;
    const pl = row.pli;
    const lo = row.loeuf;
    const pc = row.percentile;
    const es = row.expected.syn;
    const em = row.expected.mis;
    const el = row.expected.lof;
    if (mz === null) mask |= BIT_NULL_MISSENSE_Z; else rowMetrics[mb] = mz;
    if (oe === null) mask |= BIT_NULL_OE_MIS; else rowMetrics[mb + 1] = oe;
    if (pl === null) mask |= BIT_NULL_PLI; else rowMetrics[mb + 2] = pl;
    if (lo === null) mask |= BIT_NULL_LOEUF; else rowMetrics[mb + 3] = lo;
    if (pc === null) mask |= BIT_NULL_PERCENTILE; else rowMetrics[mb + 4] = pc;
    if (es === null) mask |= BIT_NULL_SYN; else rowMetrics[mb + 5] = es;
    if (em === null) mask |= BIT_NULL_MIS; else rowMetrics[mb + 6] = em;
    if (el === null) mask |= BIT_NULL_LOF; else rowMetrics[mb + 7] = el;
    rowMask[i] = mask;
  }

  const geneGroupCount = geneGroupKeys.length;
  const geneOffsets = new Int32Array(geneGroupCount + 1);
  for (let g = 0; g < geneGroupCount; g++) geneOffsets[g + 1] = geneOffsets[g] + geneGroupCounts[g];
  const geneCursor = geneOffsets.slice(0, geneGroupCount);
  const geneRowIndices = new Int32Array(rowCount);
  for (let i = 0; i < rowCount; i++) geneRowIndices[geneCursor[tempGeneGroup[i]]++] = i;

  const regEnstCode = new Int32Array(regionCount);
  const regChromId = new Uint16Array(regionCount);
  const regHighCov = new Uint8Array(regionCount);
  const regMetrics = new Float64Array(regionCount * 4);
  const initialRegCap = regionCount === 0 ? 0 : nextPow2(Math.max(16, Math.ceil(regionCount * 0.75)));
  let regHashKeys = initialRegCap === 0 ? EMPTY_INT32 : new Int32Array(initialRegCap).fill(-1);
  let regHashVals = initialRegCap === 0 ? EMPTY_INT32 : new Int32Array(initialRegCap);
  let regHashCount = 0;
  let regFallbackIndex: Map<string, number> | null = null;
  let oddRegionalRows: Map<number, RegionalRow> | null = null;
  const regGroupEnstList: number[] = [];
  const regGroupCounts: number[] = [];
  const tempRegGroup = new Int32Array(regionCount);

  for (let i = 0; i < regionCount; i++) {
    const reg = snapshot.regions[i];
    const enstCode = encodeEnsemblId(reg.transcriptId, 84, fallbackPoolIndex, fallbackStrings);
    regEnstCode[i] = enstCode;

    let regGroup: number;
    if (enstCode >= 0) {
      let existingGroup = intHashLookup(regHashKeys, regHashVals, enstCode);
      if (existingGroup === -1) {
        if ((regHashCount + 1) * 10 > regHashKeys.length * 7) {
          const grown = rehashIntMap(regHashKeys, regHashVals);
          regHashKeys = grown.keys;
          regHashVals = grown.vals;
        }
        existingGroup = regGroupCounts.length;
        regGroupEnstList.push(enstCode);
        regGroupCounts.push(1);
        const mask = regHashKeys.length - 1;
        let slot = hashInt32(enstCode) & mask;
        while (regHashKeys[slot] !== -1) slot = (slot + 1) & mask;
        regHashKeys[slot] = enstCode;
        regHashVals[slot] = existingGroup;
        regHashCount++;
      } else {
        regGroupCounts[existingGroup]++;
      }
      regGroup = existingGroup;
    } else {
      const existingGroup = regFallbackIndex?.get(reg.transcriptId);
      if (existingGroup === undefined) {
        regGroup = regGroupCounts.length;
        regGroupEnstList.push(enstCode);
        regGroupCounts.push(1);
        (regFallbackIndex ??= new Map()).set(reg.transcriptId, regGroup);
      } else {
        regGroupCounts[existingGroup]++;
        regGroup = existingGroup;
      }
    }
    tempRegGroup[i] = regGroup;

    if (!isNormalRegionalRow(reg)) {
      (oddRegionalRows ??= new Map()).set(i, { ...reg });
      continue;
    }

    const chromId = internPool(reg.chrom, chromPoolIndex, chromPool);
    if (chromId >= UINT16_MAX) {
      (oddRegionalRows ??= new Map()).set(i, { ...reg });
      continue;
    }

    regChromId[i] = chromId;
    regHighCov[i] = reg.highCoverage ? 1 : 0;
    const mb = i * 4;
    regMetrics[mb] = reg.start;
    regMetrics[mb + 1] = reg.end;
    regMetrics[mb + 2] = reg.oe;
    regMetrics[mb + 3] = reg.p;
  }

  const regGroupCount = regGroupCounts.length;
  const regGroupEnstCodes = regGroupCount === 0 ? EMPTY_INT32 : Int32Array.from(regGroupEnstList);
  const regOffsets = new Int32Array(regGroupCount + 1);
  for (let g = 0; g < regGroupCount; g++) regOffsets[g + 1] = regOffsets[g] + regGroupCounts[g];
  const regCursor = regOffsets.slice(0, regGroupCount);
  const regRowIndices = new Int32Array(regionCount);
  for (let i = 0; i < regionCount; i++) regRowIndices[regCursor[tempRegGroup[i]]++] = i;

  const store: ColumnarStore = {
    rowCount,
    rowGeneId,
    rowEnsgCode,
    rowEnstCode,
    rowVersionId,
    rowMask,
    rowFlagsId,
    rowMetrics,
    txHashKeys,
    txHashVals,
    txFallbackIndex,
    oddConstraintRows,
    geneUpperIndex,
    geneGroupKeys,
    geneOffsets,
    geneRowIndices,
    regionCount,
    regEnstCode,
    regChromId,
    regHighCov,
    regMetrics,
    regHashKeys,
    regHashVals,
    regFallbackIndex,
    regGroupEnstCodes,
    regOffsets,
    regRowIndices,
    oddRegionalRows,
    genePool,
    versionPool,
    chromPool,
    flagTuplePool,
    fallbackStrings,
  };

  return {
    snapshot: createSnapshotView(
      snapshot.schema,
      snapshot.release,
      snapshot.regionalRelease,
      snapshot.sourceSha256,
      snapshot.regionalSha256,
      store,
    ),
    genes: new ColumnarMap(createGenesBackend(store)),
    transcripts: new ColumnarMap(createTranscriptsBackend(store)),
    regions: new ColumnarMap(createRegionsBackend(store)),
  };
}

let index: ConstraintIndex | undefined;

/**
 * Load the snapshot now, so no request is ever the one that pays for it.
 *
 * {@link getConstraintIndex} reads the file, checksums it, gunzips it and parses ~126,000 rows, all
 * synchronously: 281 ms and 91 MB of heap growth, measured 2026-12-27; two reviewers re-measured the
 * same machine and got 259-346 ms and 86-95 MB. Node runs JavaScript on one thread, so for that time
 * the process answers nothing — a 10 ms timer ticking beside the load recorded eight normal ticks and
 * then a single 287 ms gap. Loaded lazily, the cost fell on the first variant analysis after each
 * restart and stalled every other request in flight with it.
 *
 * A failure here is logged and swallowed ON PURPOSE. The two callers on the request path already turn
 * a missing or corrupt snapshot into unavailable constraint evidence and leave the rest of the
 * analysis working (`core-data-fetcher.ts` catches it, `regional-constraint.ts` reports
 * `sourceFailed`), which is the contract `doc/GNOMAD_CONSTRAINT.md` states. Throwing from here would
 * reach `startServer().catch` and `process.exit(1)` in `server.ts`, so one bad data file would stop
 * every feature of the app instead of one axis of evidence — and under `restart: unless-stopped` it
 * would restart-loop.
 *
 * The two warm-ups next to this one in `server.ts` are NOT doing the same thing: `warmServerTools`
 * runs asynchronously in the background and `warmAtlasGrpcChannel` runs inside the `app.listen`
 * callback, after the server is already accepting traffic. This one is the only synchronous one, which
 * is why it has to finish before `listen` rather than beside it. The lazy path stays for the tests,
 * which build the index themselves; no script uses it.
 */
export function warmConstraintIndex(): void {
  try {
    getConstraintIndex();
  } catch (err) {
    console.error("[constraint] The startup snapshot load failed, so constraint evidence will be reported as unavailable:", err);
  }
}

export function getConstraintIndex(): ConstraintIndex {
  if (!index) {
    // cwd is the project root in both tsx and the compiled server, including Docker.
    const base = existsSync(resolve("dist/constraint/manifest.json")) && process.env.NODE_ENV === "production" ? resolve("dist/constraint") : resolve("server/data/constraint");
    const bytes = readFileSync(resolve(base, "gnomad-4.1.2.json.gz"));
    const manifest = JSON.parse(readFileSync(resolve(base, "manifest.json"), "utf8"));
    if (createHash("sha256").update(bytes).digest("hex") !== manifest.snapshotSha256) throw new Error("gnomAD constraint snapshot checksum mismatch");
    index = indexConstraintSnapshot(JSON.parse(gunzipSync(bytes).toString("utf8")));
  }
  return index;
}
