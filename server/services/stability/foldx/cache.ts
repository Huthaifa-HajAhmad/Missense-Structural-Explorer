import path from "path";
import fs from "fs";
import crypto from "crypto";
import { LRUCache } from "lru-cache";
import { defaultCacheRegistry } from "../../infra/cache-registry.ts";
import { registerTmpSweep, sweepAbandonedTmpFiles } from "../../../utils/janitor.ts";
import { mayServe } from "../../../../src/shared/computeProvenance.ts";
import { serverProvenance, serverToolVersion } from "../../infra/host-probe.ts";
import { FIX_SHELL_MODE, type FoldxIntendedRepairMode } from "../../../../src/shared/foldxRepairMode.ts";

const mutantCache = new LRUCache<string, any>({
  max: 100,
  maxSize: 100 * 1024 * 1024, // 100MB limit (M-6)
  sizeCalculation: (value) =>
    Math.max(
      1000,
      (typeof value?.pdb === "string" ? Buffer.byteLength(value.pdb, "utf8") : 0) +
        (typeof value?.wtReferencePdb === "string" ? Buffer.byteLength(value.wtReferencePdb, "utf8") : 0)
    ),
  ttl: 24 * 60 * 60 * 1000 // 24 hours in-memory TTL
});
defaultCacheRegistry.registerCache("mutantCache", mutantCache, { ttlDesc: "24h" });

/** Test-only helpers so callers outside `cache.ts` never bypass `mayServe` or `repairModeOfCacheKey` via raw Map mutation. */
export function clearMutantCacheForTests(): void {
  mutantCache.clear();
}

export function peekMutantCacheForTests(cacheKey: string): any | undefined {
  return mutantCache.get(cacheKey);
}

export function seedMutantCacheForTests(cacheKey: string, value: any): void {
  mutantCache.set(cacheKey, value);
}

export function deleteMutantCacheEntryForTests(cacheKey: string): void {
  mutantCache.delete(cacheKey);
}

/**
 * FoldX disk-cache directory.
 *
 * Resolved from the environment (with the repository path as the production default) so tests
 * can redirect it. It was a frozen `process.cwd()` constant that read no variable, which made
 * this module — and the `/debug/clear-caches` handler that deletes the same directory — the last
 * places a test run could destroy real cached results.
 *
 * The directory is created lazily on first write rather than at import: an import-time
 * `mkdirSync` created a real folder under the repository as a side effect of merely importing
 * this module, including under test.
 */
export function getFoldxCacheDir(): string {
  return process.env.FOLDX_CACHE_DIR ?? path.join(process.cwd(), "logs", "foldx_cache");
}

function ensureFoldxCacheDir(): string {
  const dir = getFoldxCacheDir();
  if (!fs.existsSync(dir)) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (_) {}
  }
  return dir;
}

export function getCacheFilename(cacheKey: string): string {
  const hash = crypto.createHash("sha256").update(cacheKey).digest("hex");
  return path.join(ensureFoldxCacheDir(), `${hash}.json`);
}

/**
 * A cached FoldX result for `cacheKey`, if there is one this requester may be served.
 *
 * `requesterId` is the signed-in person asking (null without an account). A result computed on
 * somebody's own computer is served to others only if it was validated and its owner shares results
 * (`mayServe`, src/shared/computeProvenance.ts); otherwise this answers "not cached" for them and the
 * run happens again. Omitted, only results shareable with anyone are returned.
 */
export async function getMutantFromCache(cacheKey: string, requesterId?: string | null): Promise<any | null> {
  const found = await readMutantFromCache(cacheKey);
  if (!found || isFromAnotherServerVersion(cacheKey, found)) return null;
  return mayServe(found, requesterId) ? found : null;
}

/**
 * True when the server's own (unversioned) key holds a result of a FoldX version this server no longer
 * runs. Unknown on either side means "no": entries from before versions were recorded stay valid.
 */
function isFromAnotherServerVersion(cacheKey: string, found: any): boolean {
  if (VERSIONED_MUTANT_KEY.test(cacheKey)) return false;
  const stored = found.computeProvenance?.toolVersion;
  const server = serverToolVersion("foldx");
  return Boolean(stored && server && stored !== server);
}

/**
 * The raw cached entry for `cacheKey`, WITHOUT the sharing gate.
 *
 * For cache MAINTENANCE only (backfilling an engine's late value into the entry it belongs to):
 * the write completes a record, it never serves one, so `mayServe` must not decide it. Gated reads
 * that reach a reader stay on `getMutantFromCache`.
 */
export async function getMutantFromCacheForBackfill(cacheKey: string): Promise<any | null> {
  return readMutantFromCache(cacheKey);
}

async function readMutantFromCache(cacheKey: string): Promise<any | null> {
  const memCached = mutantCache.get(cacheKey);
  if (memCached) {
    if (memCached?.status === "failed") {
      mutantCache.delete(cacheKey);
    } else {
      return memCached;
    }
  }

  try {
    const filename = getCacheFilename(cacheKey);
    let raw: string;
    try {
      raw = await fs.promises.readFile(filename, "utf-8");
    } catch {
      return null;
    }

    const parsed = JSON.parse(raw);
    const cachedAt = parsed.cachedAt || 0;
    const cacheAge = Date.now() - cachedAt;
    const ttlMs = 24 * 60 * 60 * 1000;
    if (cacheAge < ttlMs) {
      const { cachedAt: _, ...originalResult } = parsed;
      if (originalResult?.status === "failed") {
        fs.promises.unlink(filename).catch(() => {});
        return null;
      }
      // A newer record may have been written while the file was being read: it wins over this older copy.
      const writtenMeanwhile = mutantCache.get(cacheKey);
      if (writtenMeanwhile) return writtenMeanwhile;
      mutantCache.set(cacheKey, originalResult);
      return originalResult;
    } else {
      fs.promises.unlink(filename).catch(() => {});
    }
  } catch (err: any) {
    console.error("[FoldX Cache Read Error]", err.message);
    try {
      const filename = getCacheFilename(cacheKey);
      fs.promises.unlink(filename).catch(() => {});
    } catch (_) {}
  }
  return null;
}

/** Removes the `<hash>.json.tmp.<pid>.<uuid>` files of cache writes that a dead process left half done. */
export function sweepFoldxCacheTmp(): Promise<void> {
  return sweepAbandonedTmpFiles(getFoldxCacheDir(), /\.json\.tmp\.(\d+)\./);
}
registerTmpSweep(sweepFoldxCacheTmp);

const pendingCacheWrites = new Map<string, Promise<void>>();

function queueCacheFileWrite(filename: string, writer: () => Promise<void>): Promise<void> {
  const previous = pendingCacheWrites.get(filename) ?? Promise.resolve();
  const next = previous.then(writer, writer);
  const settled = next.finally(() => {
    if (pendingCacheWrites.get(filename) === settled) pendingCacheWrites.delete(filename);
  });
  pendingCacheWrites.set(filename, settled);
  return settled;
}

/** Waits until every queued cache file write has finished, so a test can delete its cache folder safely. */
export async function settleCacheWritesForTests(): Promise<void> {
  while (pendingCacheWrites.size) await Promise.allSettled([...pendingCacheWrites.values()]);
}

/** A key that names a FoldX version: the server's own key for the run, then `_foldx:<version>`. */
const VERSIONED_MUTANT_KEY = /^(.+_version:v\d+)_foldx:(.+)$/;

/** The small file that lists which other FoldX versions have a stored result for one run. */
const versionListFile = (serverKey: string) => getCacheFilename(`${serverKey}_foldx-versions`);

async function readFoldxVersions(serverKey: string): Promise<string[]> {
  try {
    const versions = JSON.parse(await fs.promises.readFile(versionListFile(serverKey), "utf-8"))?.versions;
    return Array.isArray(versions) ? versions.filter((v) => typeof v === "string") : [];
  } catch {
    return []; // No list, or an unreadable one: the run is computed again.
  }
}

/** Adds the version in `cacheKey` to its run's list. A reader cannot find the entry without it. */
function rememberFoldxVersion(cacheKey: string): void {
  const [, serverKey, version] = VERSIONED_MUTANT_KEY.exec(cacheKey) ?? [];
  if (!serverKey) return;
  const filename = versionListFile(serverKey);
  void queueCacheFileWrite(filename, async () => {
    const versions = await readFoldxVersions(serverKey);
    if (versions.includes(version)) return;
    await writeCacheFile(filename, { versions: [...versions, version] }, "[FoldX Version List Write Error]");
  });
}

/**
 * The keys of results that OTHER FoldX versions produced for the run `serverKey` names.
 *
 * A computer whose FoldX differs from the server's (or a server with no FoldX) stores its result under a
 * key with its own version, so two versions never overwrite each other. A reader looks the server's key up
 * first and then these: the version this server runs, if listed, then the one added last.
 */
export async function versionedMutantKeys(serverKey: string): Promise<string[]> {
  await pendingCacheWrites.get(versionListFile(serverKey));
  const own = serverToolVersion("foldx");
  const versions = (await readFoldxVersions(serverKey)).reverse();
  return [...versions.filter((v) => v === own), ...versions.filter((v) => v !== own)].map((v) => `${serverKey}_foldx:${v}`);
}

/** Writes one cache file whole or not at all: to a temporary file first, which then takes its name. */
async function writeCacheFile(filename: string, content: unknown, errorLabel: string): Promise<void> {
  const tmpFilename = `${filename}.tmp.${process.pid}.${crypto.randomUUID()}`;
  try {
    await fs.promises.mkdir(getFoldxCacheDir(), { recursive: true });
    await fs.promises.writeFile(tmpFilename, JSON.stringify(content), "utf-8");
    await fs.promises.rename(tmpFilename, filename);
  } catch (err: any) {
    fs.promises.unlink(tmpFilename).catch(() => {});
    console.error(errorLabel, err.message);
  }
}

export function writeMutantToCache(cacheKey: string, result: any) {
  try {
    // Never cache results where RepairPDB failed, ddG is null, or status is not success
    if (!result || result.status !== "success" || result.ddG === null || result?.energetics?.foldxRepairFailed) {
      console.log("[FoldX Cache] Skipping in-memory and disk cache write for un-repaired/failed run.");
      return;
    }

    // The key names the repair this result is meant to have (`repair:` segment). A result that got a
    // different repair (it timed out, or a full repair did not fit a slow host) or does not say which it
    // got (an older agent) would be served later under a name it does not match. It is shown to the
    // reader who asked, and not kept.
    const keyMode = repairModeOfCacheKey(cacheKey);
    if (keyMode && result.energetics?.repairMode !== keyMode) {
      console.log(`[FoldX Cache] Not caching: the key expects repair "${keyMode}", the run did "${result.energetics?.repairMode ?? "not reported"}".`);
      return;
    }

    // Every stored result says where it ran. Results written here without one were computed by
    // this server (agent results arrive with their own, WP-F).
    if (!result.computeProvenance) result.computeProvenance = serverProvenance(null, "foldx");
    mutantCache.set(cacheKey, result);
    rememberFoldxVersion(cacheKey);
    const entry = {
      ...result,
      cachedAt: Date.now()
    };
    const filename = getCacheFilename(cacheKey);
    void queueCacheFileWrite(filename, () => writeCacheFile(filename, entry, "[FoldX Cache Write Error]"));
  } catch (err: any) {
    console.error("[FoldX Cache Set Error]", err.message);
  }
}

export interface FoldxCacheKeyOptions {
  pH?: number;
  temperature?: number;
  ionicStrength?: number;
  seed?: number;
  /**
   * The FoldX version that ran it, when it is not the version this server runs (agents, WP-F). Part of
   * the key so two versions never share a result; `versionedMutantKeys` finds these entries again.
   * Absent for the server's own version, so the entries stored under that key stay valid.
   */
  toolVersion?: string;
}

/**
 * Options for a result's key. `repairMode` is the repair the run is meant to get, decided from the
 * template's size alone (`foldxIntendedRepairMode`), so it is the same on every machine. Required, so no
 * caller can build a key that forgets it.
 */
export type FoldxMutantKeyOptions = FoldxCacheKeyOptions & { repairMode: FoldxIntendedRepairMode };

export function getFoldxCacheKey(
  pdbHash: string,
  mutation: string,
  options: FoldxMutantKeyOptions
): string {
  // v3: the run-averaging rule changed (MAD outlier filter removed, see parser.ts). A v2 entry holds
  // a mean and SD that discarded legitimate runs, so it must not be served as the current answer.
  // v4 invalidates results from the retired AlphaFold repair bypass.
  // v5: the repair mode is part of the key and of the stored result. A v4 entry may hold a ΔΔG from an
  // unrepaired template that a background repair later replaced, so it must not be served as current.
  const FOLDX_CACHE_VERSION = "v5";
  const seed = options.seed !== undefined ? options.seed : 12345;
  const tool = options.toolVersion ? `_foldx:${options.toolVersion}` : "";
  return `${pdbHash}_${mutation}_pH:${options.pH ?? 7.0}_temp:${options.temperature ?? 298}_ion:${options.ionicStrength ?? 0.05}_seed:${seed}_repair:${options.repairMode}_version:${FOLDX_CACHE_VERSION}${tool}`;
}

/** The repair mode a key was built for, or null for a key without one. */
export function repairModeOfCacheKey(cacheKey: string): FoldxIntendedRepairMode | null {
  const mode = /_repair:([^_]+)_version:/.exec(cacheKey)?.[1];
  return mode === "full" || mode === FIX_SHELL_MODE ? mode : null;
}

type Energetics = Record<string, unknown>;

const PROTECTED_SCORE_KEYS = new Set(["thermompnn", "rasp", "stabilityoracle", "protvar", "protvarFoldx"]);
const PROTVAR_SCORE_KEYS = ["protvar", "protvarFoldx"] as const;

const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isNonFiniteNumber = (value: unknown): boolean => typeof value === "number" && !Number.isFinite(value);

/**
 * Monotonically merges backfill updates into `baseEnergetics` without letting absent,
 * non-numeric, or stale/regressing patch fields overwrite settled scores or `"done"` statuses.
 */
function mergePersistedEnergetics(
  baseEnergetics: Energetics,
  patch: Energetics
): { energetics: Energetics; changed: boolean } {
  const baseRecord = baseEnergetics;
  const patchRecord = patch;
  const merged: Energetics = { ...baseRecord };
  let changed = false;

  const baseHasProtvarScore = PROTVAR_SCORE_KEYS.some(key => isFiniteNumber(baseRecord[key]));
  const patchHasProtvarScore = PROTVAR_SCORE_KEYS.some(key => isFiniteNumber(patchRecord[key]));
  const patchHasNonFiniteProtvar = PROTVAR_SCORE_KEYS.some(key => isNonFiniteNumber(patchRecord[key]));
  const firstTimeProtvarAbsentDone =
    !baseHasProtvarScore &&
    !patchHasProtvarScore &&
    !patchHasNonFiniteProtvar &&
    baseRecord.protvarStatus !== "done" &&
    patchRecord.protvarStatus === "done";

  const setField = (key: string, value: unknown): void => {
    if (!Object.is(merged[key], value)) {
      merged[key] = value;
      changed = true;
    }
  };

  for (const [key, incoming] of Object.entries(patchRecord)) {
    if (incoming === undefined) continue;

    if (PROTECTED_SCORE_KEYS.has(key)) {
      if (isFiniteNumber(baseRecord[key])) continue;
      if (isFiniteNumber(incoming)) {
        setField(key, incoming);
      } else if (key === "protvar" && incoming === null && firstTimeProtvarAbsentDone) {
        setField(key, null);
      }
      continue;
    }

    if (key.endsWith("Status")) {
      if (baseRecord[key] === "done" || incoming !== "done") continue;
      if (key === "raspStatus") {
        if (isFiniteNumber(patchRecord.rasp) || isFiniteNumber(baseRecord.rasp)) setField(key, "done");
        continue;
      }
      if (key === "stabilityoracleStatus") {
        if (isFiniteNumber(patchRecord.stabilityoracle) || isFiniteNumber(baseRecord.stabilityoracle)) setField(key, "done");
        continue;
      }
      if (key === "thermompnnStatus") {
        if (isFiniteNumber(patchRecord.thermompnn) || isFiniteNumber(baseRecord.thermompnn)) setField(key, "done");
        continue;
      }
      if (key === "protvarStatus" || key === "protvarFoldxStatus") {
        if (!patchHasNonFiniteProtvar) setField(key, "done");
        continue;
      }
      setField(key, "done");
      continue;
    }

    if (key === "raspReason" || key === "raspSource" || key === "raspCoverage") {
      if (isFiniteNumber(patchRecord.rasp) && (!isFiniteNumber(baseRecord.rasp) || baseRecord[key] == null)) {
        setField(key, incoming);
      }
      continue;
    }

    if (key === "raspError" || key === "stabilityoracleError" || key === "thermompnnError") {
      const engineKey = key.slice(0, -"Error".length);
      if (incoming === null && (isFiniteNumber(patchRecord[engineKey]) || isFiniteNumber(baseRecord[engineKey]))) {
        setField(key, null);
      }
      continue;
    }

    if (key === "protvarPlddt" || key === "protvarModel" || key === "protvarReason") {
      if (patchHasNonFiniteProtvar || isNonFiniteNumber(incoming)) continue;
      if (baseHasProtvarScore) {
        if (
          (key === "protvarPlddt" || key === "protvarModel") &&
          baseRecord[key] == null &&
          patchHasProtvarScore &&
          incoming !== null
        ) {
          setField(key, incoming);
        }
        continue;
      }
      if (patchHasProtvarScore || firstTimeProtvarAbsentDone) {
        setField(key, incoming);
      }
      continue;
    }

    if (key === "protvarError") {
      if (incoming === null && patchRecord.protvarStatus === "done" && !patchHasNonFiniteProtvar) {
        setField(key, null);
      }
      continue;
    }

    if (isNonFiniteNumber(incoming)) continue;
    if (isFiniteNumber(baseRecord[key])) continue;
    if (incoming === null && baseRecord[key] != null) continue;
    setField(key, incoming);
  }

  return { energetics: merged, changed };
}

/** Where `mergeMutantCacheEnergetics` reads the latest record and stores the merged one. */
interface MutantCacheStore {
  read: (cacheKey: string) => Promise<any | null>;
  write: (cacheKey: string, result: any) => void;
}

/**
 * The one way a late companion value is added to a cached FoldX entry.
 *
 * Calls for one entry run one after another, in the same queue as that entry's file writes. Each call
 * merges `patch` into the LATEST record and stores a new object, so it never changes an object a reader
 * already holds and never puts an older record back. `fallback` is used when the entry has gone.
 */
export function mergeMutantCacheEnergetics(
  cacheKey: string,
  patch: Record<string, unknown>,
  fallback: any | null = null,
  store: MutantCacheStore = { read: getMutantFromCacheForBackfill, write: writeMutantToCache }
): Promise<void> {
  return queueCacheFileWrite(getCacheFilename(cacheKey), async () => {
    const stored = await store.read(cacheKey);
    // A writer outside this queue may have stored a newer record while the read was finishing. There is no
    // `await` between this line and the write, so nothing can change the record in between.
    const latest = mutantCache.peek(cacheKey) ?? stored ?? fallback;
    if (!latest?.energetics) return;
    const { energetics, changed } = mergePersistedEnergetics(latest.energetics, patch);
    if (changed) store.write(cacheKey, { ...latest, energetics });
  });
}

/**
 * Keeps a companion engine's value with the FoldX entry it belongs to.
 *
 * FoldX writes its entry when it finishes, and RaSP, ProtVar and StabilityOracle land after it (the queue
 * job runs them beside FoldX and merges them in `finishFoldxQueueJob`). Without this the entry kept
 * `null` for each of them for 24 hours, so every revisit asked the model service again and showed
 * "No result" whenever it happened to be down.
 *
 * Only an answer is kept: a number, or ProtVar's finished "no prediction". A failed or unavailable
 * engine is never written, so one outage is not repeated for a day.
 */
export async function backfillMutantCacheCompanions(cacheKey: string, finished: any): Promise<void> {
  const from = finished?.energetics;
  if (!from) return;

  const patch: Record<string, unknown> = {};
  if (isFiniteNumber(from.stabilityoracle)) {
    Object.assign(patch, { stabilityoracle: from.stabilityoracle, stabilityoracleStatus: "done", stabilityoracleError: null });
  }
  if (isFiniteNumber(from.rasp)) {
    const { rasp, raspSource, raspCoverage } = from;
    Object.assign(patch, { rasp, raspSource, raspCoverage, raspStatus: "done", raspError: null });
  }
  if (from.protvarStatus === "done") {
    const { protvar, protvarStatus, protvarPlddt, protvarModel, protvarReason } = from;
    Object.assign(patch, { protvar, protvarStatus, protvarPlddt, protvarModel, protvarReason, protvarError: null });
  }
  if (isFiniteNumber(from.thermompnn)) patch.thermompnn = from.thermompnn;

  if (Object.keys(patch).length > 0) await mergeMutantCacheEnergetics(cacheKey, patch);
}

// ---------------------------------------------------------------------------
// Repaired wild-type structures — the expensive half of a FoldX run
// ---------------------------------------------------------------------------

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY A SECOND CACHE EXISTS (read before merging it into the mutant cache)
 * ─────────────────────────────────────────────────────────────────────────────
 * `RepairPDB` minimises the WILD-TYPE structure: it is a function of the structure and the FoldX
 * environment, and it does not depend on the mutation at all. The mutant cache key, however, has
 * always contained the mutation, so the repair was recomputed for every variant and thrown away
 * with the job directory (`server.ts` deletes it in the worker's `finally`).
 *
 * Measured on this repository's own leftover job dirs, same mutation, same position:
 *
 *   structure                  RepairPDB   BuildModel ×5   total
 *   AlphaFold, 875 residues    skipped     5.1 s           5.1 s
 *   experimental, 305 residues 205.4 s     2.2 s           208 s
 *
 * i.e. ~98% of the wall clock of a FoldX leg was spent re-deriving an artefact that was already
 * known. A ten-variant sweep of one gene paid it ten times (~34 minutes) for one structure.
 *
 * The repaired text is a deterministic transform of its input: the runner already pins the RNG
 * (`--timeSeedRotabase=false`, `seed` in the key) so the same structure and options always produce
 * the same coordinates. The TTL is therefore about invalidating a FoldX BINARY change, which the
 * version peg below covers explicitly, rather than about staleness in the usual sense.
 */
export const repairedStructureCache = new LRUCache<string, { pdb: string }>({
  max: 40,
  maxSize: 80 * 1024 * 1024,
  sizeCalculation: (value) => (typeof value?.pdb === "string" ? value.pdb.length : 1000),
  ttl: 30 * 24 * 60 * 60 * 1000 // 30 days, pegged to REPAIR_CACHE_VERSION
});
defaultCacheRegistry.registerCache("repairedStructureCache", repairedStructureCache, { ttlDesc: "30d" });

/** Bump when the FoldX binary or the repair command line changes. */
const REPAIR_CACHE_VERSION = "v1";

/** The residue a local (`fix-shell`) repair was centred on. A full repair has none. */
export interface FixShellScope {
  chain: string;
  resSeq: number;
  insCode: string;
}

/**
 * Repair depends on the structure and the force-field environment — never on the substitution. A full
 * repair is keyed by those alone. A local (`fix-shell`) repair also depends on WHICH residue it was
 * centred on, so it is keyed by that residue too: every substitution at one position shares one, and a
 * different position never reuses it.
 */
export function getRepairCacheKey(pdbHash: string, options?: FoldxCacheKeyOptions, shell?: FixShellScope): string {
  const seed = options?.seed !== undefined ? options.seed : 12345;
  const conditions = `pH:${options?.pH ?? 7.0}_temp:${options?.temperature ?? 298}_ion:${options?.ionicStrength ?? 0.05}_seed:${seed}`;
  if (shell) {
    return `repair_${pdbHash}_at:${shell.chain}${shell.resSeq}${shell.insCode}_${conditions}_mode:${FIX_SHELL_MODE}`;
  }
  return `repair_${pdbHash}_${conditions}_version:${REPAIR_CACHE_VERSION}`;
}

const repairCacheMisses = new LRUCache<string, true>({ max: 200, ttl: 30_000 });
defaultCacheRegistry.registerCache("repairCacheMisses", repairCacheMisses, { ttlDesc: "30s" });

/**
 * A repair that just failed is not retried on the next request.
 *
 * `--fix-residues-file` still completes truncated side chains, so a crystal with many of them can run
 * past the repair cap and time out. The failure is disclosed (`repairMode: "none"`) and never cached as
 * a result, but without this every later request repeats the same dead work — and for a local repair
 * nothing else ever fills its cache key, so it would repeat forever. Ten minutes is long enough that a
 * burst of readers shares one answer and short enough that a transient crash does not disable the
 * repair for the day.
 */
const repairFailureBackoff = new LRUCache<string, true>({ max: 200, ttl: 10 * 60 * 1000 });
defaultCacheRegistry.registerCache("repairFailureBackoff", repairFailureBackoff, { ttlDesc: "10m" });

/** Process-lifetime count of failed repair attempts (the `none` instrumentation). */
let repairFailureTotalCount = 0;

export function noteRepairFailure(cacheKey: string): void {
  repairFailureBackoff.set(cacheKey, true);
  repairFailureTotalCount += 1;
}

export function repairRecentlyFailed(cacheKey: string): boolean {
  return repairFailureBackoff.has(cacheKey);
}

/** A successful repair clears its own backoff, so a transient failure never outlives a good run. */
export function clearRepairFailure(cacheKey: string): void {
  repairFailureBackoff.delete(cacheKey);
}

export function repairFailureTotal(): number {
  return repairFailureTotalCount;
}

/** A cached template rejected by BuildModel must not wedge every later request for its 30-day TTL. */
export async function invalidateRepairedStructure(cacheKey: string): Promise<void> {
  repairedStructureCache.delete(cacheKey);
  repairCacheMisses.delete(getCacheFilename(cacheKey));
  await fs.promises.rm(getCacheFilename(cacheKey), { force: true });
}

export async function getRepairedStructureFromCache(cacheKey: string): Promise<{ pdb: string } | null> {
  const memCached = repairedStructureCache.get(cacheKey);
  if (memCached?.pdb) return memCached;
  const filename = getCacheFilename(cacheKey);
  if (repairCacheMisses.has(filename)) return null;

  try {
    const raw = await fs.promises.readFile(filename, "utf-8");
    const parsed = JSON.parse(raw);
    if (typeof parsed?.pdb !== "string" || parsed.pdb.length === 0) return null;

    const cacheAge = Date.now() - (parsed.cachedAt || 0);
    if (cacheAge >= 30 * 24 * 60 * 60 * 1000) {
      fs.promises.unlink(getCacheFilename(cacheKey)).catch(() => {});
      return null;
    }
    const entry = { pdb: parsed.pdb as string };
    repairedStructureCache.set(cacheKey, entry);
    return entry;
  } catch {
    repairCacheMisses.set(filename, true);
    // A miss, a malformed entry and an unreadable directory all mean the same thing here: repair
    // the structure. None of them may fail the job.
    return null;
  }
}

/**
 * Persists repaired coordinates, returning when the atomic write has settled.
 *
 * The promise is returned so callers (both the FoldX runner and tests) can await disk settlement
 * before proceeding. Internal error handling ensures a disk write error never fails or rejects the calling job.
 */
export function writeRepairedStructureToCache(cacheKey: string, pdb: string): Promise<void> {
  if (!pdb || pdb.length === 0) return Promise.resolve();
  try {
    repairCacheMisses.delete(getCacheFilename(cacheKey));
    repairedStructureCache.set(cacheKey, { pdb });
    const filename = getCacheFilename(cacheKey);
    return queueCacheFileWrite(filename, () => writeCacheFile(filename, { pdb, cachedAt: Date.now() }, "[FoldX Repair Cache Write Error]"));
  } catch (err: any) {
    console.error("[FoldX Repair Cache Set Error]", err.message);
    return Promise.resolve();
  }
}
