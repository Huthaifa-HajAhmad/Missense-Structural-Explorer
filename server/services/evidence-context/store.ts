import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { downloadGenccSnapshot } from './gencc.ts';
import { installOnce } from './snapshotInstall.ts';
import {
  contextProvenanceSchema,
  diseaseFrameKey,
  type ContextProvenance,
  type DiseaseFrame,
  type GeneDiseaseResponse,
} from '../../../src/shared/diseaseFrame.ts';

type MechanismEntry = DiseaseFrame['mechanisms'][number];
type MechanismBasis = MechanismEntry['basis'];

const MECHANISM_BASES = new Set<MechanismBasis>(['curated', 'inferred', 'predicted', 'unknown']);

export interface ColumnarGenccStore {
  readonly provenance: ContextProvenance;
  readonly geneRanges: Map<string, [number, number]>;
  readonly geneIdPool: string[];
  readonly diseaseIdPool: string[];
  readonly labelPool: string[];
  readonly inhIdPool: string[];
  readonly inhLabelPool: string[];
  readonly xrefPool: string[];
  readonly levelPool: string[];
  readonly subPool: string[];
  readonly subIdPool: string[];
  readonly evalPool: Array<string | null>;
  readonly urlPool: Array<string | null>;
  readonly frameGeneId: Uint32Array;
  readonly frameDiseaseId: Uint32Array;
  readonly frameLabel: Uint32Array;
  readonly frameInhId: Uint32Array;
  readonly frameInhLabel: Uint32Array;
  readonly frameSelSource: Uint8Array;
  readonly frameXrefStart: Uint32Array;
  readonly frameValStart: Uint32Array;
  readonly xrefData: Uint32Array;
  readonly valId: string[];
  readonly valLevel: Uint32Array;
  readonly valSub: Uint32Array;
  readonly valSubId: Uint32Array;
  readonly valEval: Uint32Array;
  readonly valUrl: Uint32Array;
  readonly frameMechanisms: Map<number, MechanismEntry[]>;
  readonly frameSuggestedSystems: Map<number, string[]>;
  readonly getFrames: (gene: string) => DiseaseFrame[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function expectString(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new Error(`Invalid GenCC ${field}`);
  return value;
}

function expectNullableString(value: unknown, field: string): string | null {
  if (value !== null && typeof value !== 'string') throw new Error(`Invalid GenCC ${field}`);
  return value;
}

function expectStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) throw new Error(`Invalid GenCC ${field}`);
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== 'string') throw new Error(`Invalid GenCC ${field}`);
  }
  return value as string[];
}

function createStringPool() {
  const values: string[] = [];
  const index = new Map<string, number>();
  return {
    values,
    intern(value: string): number {
      let id = index.get(value);
      if (id === undefined) {
        id = values.length;
        values.push(value);
        index.set(value, id);
      }
      return id;
    },
  };
}

function createNullableStringPool() {
  const values: Array<string | null> = [null];
  const index = new Map<string, number>();
  return {
    values,
    intern(value: string | null): number {
      if (value === null) return 0;
      let id = index.get(value);
      if (id === undefined) {
        id = values.length;
        values.push(value);
        index.set(value, id);
      }
      return id;
    },
  };
}

function parseSelectionSource(value: unknown): 0 | 1 | 2 {
  if (value === undefined) return 0;
  if (value === 'GenCC') return 1;
  if (value === 'Gene2Phenotype') return 2;
  throw new Error('Invalid GenCC frame selectionSource');
}

/**
 * Validates raw GenCC snapshot JSON with parity to `genccSnapshotSchema` and packs it into an
 * overflow-proof `Uint32Array` columnar CSR store. Every read reconstructs fresh mutable objects.
 */
export function buildColumnarGenccStore(raw: string): ColumnarGenccStore {
  const snap: unknown = JSON.parse(raw);
  if (!isPlainObject(snap)) throw new Error('Invalid GenCC snapshot root');
  if (snap.schemaVersion !== 1) throw new Error('Invalid GenCC schemaVersion');
  const provenance = contextProvenanceSchema.parse(snap.provenance);
  const rowCount = snap.rowCount;
  if (typeof rowCount !== 'number' || !Number.isSafeInteger(rowCount) || rowCount <= 0) {
    throw new Error('Invalid GenCC rowCount');
  }
  if (!isPlainObject(snap.genes)) throw new Error('Invalid GenCC genes map');

  const geneEntries = Object.entries(snap.genes);
  const seenFrames = new Set<string>();
  const seenAssertions = new Set<string>();
  let totalFrames = 0;
  let totalXrefs = 0;
  let assertionCount = 0;

  // Pass 1: validate schema, frame/assertion identity, uniqueness, and exact counts before allocating typed arrays.
  for (let gi = 0; gi < geneEntries.length; gi++) {
    const [gene, list] = geneEntries[gi];
    // Match Zod 4.6.7 z.record, which omits "__proto__" keys when parsing JSON objects.
    if (gene === '__proto__') continue;
    if (!Array.isArray(list)) throw new Error('Invalid GenCC gene frame list');
    for (let li = 0; li < list.length; li++) {
      const frame = list[li];
      if (!isPlainObject(frame)) throw new Error('Invalid GenCC frame');
      const key = expectString(frame.key, 'frame.key');
      const geneId = expectString(frame.geneId, 'frame.geneId');
      const geneSymbol = expectString(frame.geneSymbol, 'frame.geneSymbol');
      const diseaseId = expectString(frame.diseaseId, 'frame.diseaseId');
      expectString(frame.label, 'frame.label');
      const xrefs = expectStringArray(frame.xrefs, 'frame.xrefs');
      if (!isPlainObject(frame.inheritance)) throw new Error('Invalid GenCC frame.inheritance');
      const inhId = expectString(frame.inheritance.id, 'frame.inheritance.id');
      expectString(frame.inheritance.label, 'frame.inheritance.label');
      parseSelectionSource(frame.selectionSource);
      if (
        geneSymbol !== gene ||
        key !== diseaseFrameKey(geneId, diseaseId, inhId) ||
        seenFrames.has(key)
      ) {
        throw new Error('GenCC frame index or identity mismatch');
      }
      if (!Array.isArray(frame.validity) || frame.validity.length === 0) {
        throw new Error('GenCC frame index or identity mismatch');
      }
      seenFrames.add(key);
      for (let vi = 0; vi < frame.validity.length; vi++) {
        const assertion = frame.validity[vi];
        if (!isPlainObject(assertion)) throw new Error('Invalid GenCC validity assertion');
        const id = expectString(assertion.id, 'validity.id');
        expectString(assertion.level, 'validity.level');
        expectString(assertion.submitter, 'validity.submitter');
        expectString(assertion.submitterId, 'validity.submitterId');
        expectNullableString(assertion.evaluatedAt, 'validity.evaluatedAt');
        expectNullableString(assertion.reportUrl, 'validity.reportUrl');
        if (seenAssertions.has(id)) throw new Error('Duplicate GenCC assertion identity');
        seenAssertions.add(id);
        assertionCount++;
      }
      if (!Array.isArray(frame.mechanisms)) throw new Error('Invalid GenCC frame.mechanisms');
      for (let mi = 0; mi < frame.mechanisms.length; mi++) {
        const mechanism = frame.mechanisms[mi];
        if (!isPlainObject(mechanism)) throw new Error('Invalid GenCC mechanism');
        expectString(mechanism.label, 'mechanism.label');
        const basis = mechanism.basis;
        if (typeof basis !== 'string' || !MECHANISM_BASES.has(basis as MechanismBasis)) {
          throw new Error('Invalid GenCC mechanism.basis');
        }
        expectString(mechanism.source, 'mechanism.source');
      }
      expectStringArray(frame.suggestedSystems, 'frame.suggestedSystems');
      totalFrames++;
      totalXrefs += xrefs.length;
    }
  }
  if (assertionCount !== rowCount) throw new Error('GenCC assertion count mismatch');

  // Pass 2: pack into exact-sized typed arrays; pool lookup Maps remain local so GC reclaims them.
  const geneIds = createStringPool();
  const diseaseIds = createStringPool();
  const labels = createStringPool();
  const inhIds = createStringPool();
  const inhLabels = createStringPool();
  const xrefsPool = createStringPool();
  const levels = createStringPool();
  const subs = createStringPool();
  const subIds = createStringPool();
  const evals = createNullableStringPool();
  const urls = createNullableStringPool();

  const geneRanges = new Map<string, [number, number]>();
  const frameGeneId = new Uint32Array(totalFrames);
  const frameDiseaseId = new Uint32Array(totalFrames);
  const frameLabel = new Uint32Array(totalFrames);
  const frameInhId = new Uint32Array(totalFrames);
  const frameInhLabel = new Uint32Array(totalFrames);
  const frameSelSource = new Uint8Array(totalFrames);
  const frameXrefStart = new Uint32Array(totalFrames + 1);
  const frameValStart = new Uint32Array(totalFrames + 1);
  const xrefData = new Uint32Array(totalXrefs);
  const valId = new Array<string>(assertionCount);
  const valLevel = new Uint32Array(assertionCount);
  const valSub = new Uint32Array(assertionCount);
  const valSubId = new Uint32Array(assertionCount);
  const valEval = new Uint32Array(assertionCount);
  const valUrl = new Uint32Array(assertionCount);
  const frameMechanisms = new Map<number, MechanismEntry[]>();
  const frameSuggestedSystems = new Map<number, string[]>();

  let fi = 0;
  let xi = 0;
  let vi = 0;
  for (let gi = 0; gi < geneEntries.length; gi++) {
    const [gene, list] = geneEntries[gi];
    if (gene === '__proto__') continue;
    const frames = list as Record<string, unknown>[];
    const start = fi;
    for (let li = 0; li < frames.length; li++) {
      const frame = frames[li];
      const inheritance = frame.inheritance as Record<string, unknown>;
      frameGeneId[fi] = geneIds.intern(frame.geneId as string);
      frameDiseaseId[fi] = diseaseIds.intern(frame.diseaseId as string);
      frameLabel[fi] = labels.intern(frame.label as string);
      frameInhId[fi] = inhIds.intern(inheritance.id as string);
      frameInhLabel[fi] = inhLabels.intern(inheritance.label as string);
      frameSelSource[fi] = parseSelectionSource(frame.selectionSource);

      frameXrefStart[fi] = xi;
      const frameXrefs = frame.xrefs as string[];
      for (let x = 0; x < frameXrefs.length; x++) {
        xrefData[xi++] = xrefsPool.intern(frameXrefs[x]);
      }

      frameValStart[fi] = vi;
      const validity = frame.validity as Record<string, unknown>[];
      for (let a = 0; a < validity.length; a++) {
        const assertion = validity[a];
        valId[vi] = assertion.id as string;
        valLevel[vi] = levels.intern(assertion.level as string);
        valSub[vi] = subs.intern(assertion.submitter as string);
        valSubId[vi] = subIds.intern(assertion.submitterId as string);
        valEval[vi] = evals.intern(assertion.evaluatedAt as string | null);
        valUrl[vi] = urls.intern(assertion.reportUrl as string | null);
        vi++;
      }

      const mechanisms = frame.mechanisms as Record<string, unknown>[];
      if (mechanisms.length > 0) {
        const cleaned = new Array<MechanismEntry>(mechanisms.length);
        for (let m = 0; m < mechanisms.length; m++) {
          cleaned[m] = {
            label: mechanisms[m].label as string,
            basis: mechanisms[m].basis as MechanismBasis,
            source: mechanisms[m].source as string,
          };
        }
        frameMechanisms.set(fi, cleaned);
      }

      const suggestedSystems = frame.suggestedSystems as string[];
      if (suggestedSystems.length > 0) {
        frameSuggestedSystems.set(fi, [...suggestedSystems]);
      }
      fi++;
    }
    if (fi > start) geneRanges.set(gene, [start, fi]);
  }
  frameXrefStart[totalFrames] = xi;
  frameValStart[totalFrames] = vi;

  const geneIdPool = geneIds.values;
  const diseaseIdPool = diseaseIds.values;
  const labelPool = labels.values;
  const inhIdPool = inhIds.values;
  const inhLabelPool = inhLabels.values;
  const xrefPool = xrefsPool.values;
  const levelPool = levels.values;
  const subPool = subs.values;
  const subIdPool = subIds.values;
  const evalPool = evals.values;
  const urlPool = urls.values;

  const getFrames = (gene: string): DiseaseFrame[] => {
    const range = geneRanges.get(gene);
    if (!range) return [];
    const [start, end] = range;
    const out = new Array<DiseaseFrame>(end - start);
    for (let idx = start; idx < end; idx++) {
      const geneId = geneIdPool[frameGeneId[idx]];
      const diseaseId = diseaseIdPool[frameDiseaseId[idx]];
      const label = labelPool[frameLabel[idx]];
      const inhId = inhIdPool[frameInhId[idx]];
      const inhLabel = inhLabelPool[frameInhLabel[idx]];
      const key = diseaseFrameKey(geneId, diseaseId, inhId);

      const xStart = frameXrefStart[idx];
      const xEnd = frameXrefStart[idx + 1];
      const xrefs = new Array<string>(xEnd - xStart);
      for (let x = xStart; x < xEnd; x++) xrefs[x - xStart] = xrefPool[xrefData[x]];

      const vStart = frameValStart[idx];
      const vEnd = frameValStart[idx + 1];
      const validity: DiseaseFrame['validity'] = new Array(vEnd - vStart);
      for (let a = vStart; a < vEnd; a++) {
        validity[a - vStart] = {
          id: valId[a],
          level: levelPool[valLevel[a]],
          submitter: subPool[valSub[a]],
          submitterId: subIdPool[valSubId[a]],
          evaluatedAt: evalPool[valEval[a]],
          reportUrl: urlPool[valUrl[a]],
        };
      }

      const sparseMechs = frameMechanisms.get(idx);
      const mechanisms: MechanismEntry[] = sparseMechs
        ? sparseMechs.map(m => ({ label: m.label, basis: m.basis, source: m.source }))
        : [];
      const sparseSys = frameSuggestedSystems.get(idx);
      const suggestedSystems = sparseSys ? [...sparseSys] : [];
      const inheritance = { id: inhId, label: inhLabel };
      const sel = frameSelSource[idx];

      out[idx - start] =
        sel === 0
          ? { key, geneId, geneSymbol: gene, diseaseId, label, xrefs, inheritance, validity, mechanisms, suggestedSystems }
          : {
              key,
              geneId,
              geneSymbol: gene,
              diseaseId,
              label,
              xrefs,
              inheritance,
              selectionSource: sel === 1 ? 'GenCC' : 'Gene2Phenotype',
              validity,
              mechanisms,
              suggestedSystems,
            };
    }
    return out;
  };

  return {
    provenance,
    geneRanges,
    geneIdPool,
    diseaseIdPool,
    labelPool,
    inhIdPool,
    inhLabelPool,
    xrefPool,
    levelPool,
    subPool,
    subIdPool,
    evalPool,
    urlPool,
    frameGeneId,
    frameDiseaseId,
    frameLabel,
    frameInhId,
    frameInhLabel,
    frameSelSource,
    frameXrefStart,
    frameValStart,
    xrefData,
    valId,
    valLevel,
    valSub,
    valSubId,
    valEval,
    valUrl,
    frameMechanisms,
    frameSuggestedSystems,
    getFrames,
  };
}

let cached: { path: string; mtime: number; size: number; data: ColumnarGenccStore } | null = null;
const flights = new Map<string, Promise<ColumnarGenccStore>>();

/** Reads of an installed snapshot that failed since start. A missing file is not counted. */
let readErrors = 0;
export function genccSnapshotReadErrors(): number { return readErrors; }

export async function loadGeneDiseaseContext(
  gene: string,
  options?: { installIfMissing?: boolean; targetPath?: string },
): Promise<GeneDiseaseResponse> {
  const target = path.resolve(options?.targetPath ?? process.env.GENCC_CONTEXT_PATH ?? 'data/gencc-context.json');
  const installIfMissing = options?.installIfMissing ?? true;
  try {
    const info = await stat(target).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' || !installIfMissing || !(await installOnce(target, downloadGenccSnapshot))) {
        throw error;
      }
      return stat(target);
    });
    let store: ColumnarGenccStore;
    if (cached && cached.path === target && cached.mtime === info.mtimeMs && cached.size === info.size) {
      store = cached.data;
    } else {
      const key = `${target}|${info.mtimeMs}|${info.size}`;
      let flight = flights.get(key);
      if (!flight) {
        flight = readFile(target, 'utf8')
          .then(raw => {
            const next = buildColumnarGenccStore(raw);
            cached = { path: target, mtime: info.mtimeMs, size: info.size, data: next };
            return next;
          })
          .finally(() => {
            flights.delete(key);
          });
        flights.set(key, flight);
      }
      store = await flight;
    }
    return {
      gene,
      status: 'ready',
      frames: store.getFrames(gene),
      provenance: { ...store.provenance },
      message: null,
    };
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    if (!missing) {
      readErrors++;
      // Cut short: one validation error can list every bad record in the file.
      console.error(`[GenCC snapshot] ${target} could not be read or validated: ${String((error as Error).message).slice(0, 500)}`);
    }
    return {
      gene,
      status: missing ? 'not-installed' : 'error',
      frames: [],
      provenance: null,
      message: missing
        ? 'A GenCC snapshot is not installed on this server.'
        : 'The installed GenCC snapshot could not be read or validated.',
    };
  }
}
