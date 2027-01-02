import { LRUCache } from "lru-cache";
import { CONFIG } from "../../config.ts";
/**
 * foldx-queue-job.ts — what a queued FoldX job does, around the FoldX run itself.
 *
 * A "FoldX job" in the queue is more than FoldX. Beside the FoldX core call (`generateMutantPdb`) the
 * worker runs two cheap local engines (RaSP, a table lookup; StabilityOracle, the sidecar) and then
 * enriches the result with every engine's value. Only the FoldX core is portable to a person's own
 * computer (plan section 3, fact 6), so this module splits the job at that seam:
 *
 *   startFoldxCompanions  RaSP + StabilityOracle, publishing into the job record as they land. Single-
 *                         flight per job, and each skips itself once `done`, so starting them again (a
 *                         job handed back from a computer to the server) costs nothing.
 *   finishFoldxQueueJob   publish the FoldX value early, wait for the companions, enrich.
 *   runFoldxQueueJobOnServer  the server worker: companions + FoldX here + finish. Behaviour is exactly
 *                         what `server.ts` did inline before the agent protocol (WP-F) needed the seam.
 *
 * When a paired computer runs the FoldX core, the server starts the companions at claim time and
 * finishes the job when the computer's validated result arrives (`services/infra/agent-jobs.ts`).
 */
import { BiophysicalJobQueue } from "../infra/biophysical-queue.ts";
import {
  enrichBiophysicalResult,
  generateMutantPdb,
  getRaspCoverage,
  RASP_STORE_UNAVAILABLE_REASON,
  runRaspLocal,
  runStabilityOracleAnalysisDetailed,
} from "./biophysics.ts";
import { STABILITY_ORACLE_BACKGROUND_BUDGET_MS } from "./stabilityoracle.ts";
import { requestBackgroundRepair } from "./foldx/background-repair.ts";
import { backfillMutantCacheCompanions } from "./foldx/cache.ts";
import { resolveFoldxReadiness } from "./foldx/readiness.ts";
import { awaitJobThermoSettlement, buildFoldxCacheKey } from "../infra/foldx-job-registry.ts";
import { fetchProtVarFoldx, protvarErrorFields, protvarJobFields } from "../external-api/protvar.ts";
import { isCanonicalAminoAcid1, type AminoAcid1 } from "../../../src/shared/aminoAcids.ts";

export interface QueueMutation {
  wtAa: AminoAcid1;
  chain: string;
  position: number;
  mutAa: AminoAcid1;
}

/**
 * `VA600E` / `V600E` as the worker reads it; returns `null` when the code does not parse into a
 * valid 1-based canonical amino-acid substitution (never sentinel `{ wtAa: "", position: 0 }`).
 */
export function parseQueueMutation(mutation: unknown): QueueMutation | null {
  if (typeof mutation !== "string") return null;
  const m = mutation.trim().match(/^([a-zA-Z])([a-zA-Z])?(\d+)([a-zA-Z])$/);
  if (!m) return null;
  const wtAa = m[1].toUpperCase();
  const mutAa = m[4].toUpperCase();
  const position = parseInt(m[3], 10);
  if (!isCanonicalAminoAcid1(wtAa) || !isCanonicalAminoAcid1(mutAa) || !Number.isInteger(position) || position < 1) {
    return null;
  }
  return {
    wtAa,
    chain: m[2] ? m[2].toUpperCase() : "A",
    position,
    mutAa,
  };
}

interface PendingRemoteBatch {
  updates: Record<string, unknown>;
  promise: Promise<void>;
  resolve: () => void;
}

interface PublishedRemoteFallback {
  updates: Record<string, unknown>;
  authoritative: boolean;
}

const PUBLISHED_REMOTE_FALLBACKS_MAX = 500;
const PUBLISHED_REMOTE_FALLBACKS_TTL_MS = 2 * 60 * 60 * 1000;

const pendingRemoteBatches = new Map<string, PendingRemoteBatch>();
const inFlightRemoteFlushes = new Map<string, Promise<void>>();
const publishedRemoteFallbacks = new LRUCache<string, PublishedRemoteFallback>({
  max: PUBLISHED_REMOTE_FALLBACKS_MAX,
  ttl: PUBLISHED_REMOTE_FALLBACKS_TTL_MS,
});

async function drainRemoteFlushes(jobId: string): Promise<void> {
  while (pendingRemoteBatches.has(jobId) || inFlightRemoteFlushes.has(jobId)) {
    await (inFlightRemoteFlushes.get(jobId) ?? pendingRemoteBatches.get(jobId)?.promise);
  }
}

function scheduleFallbackCleanup(jobId: string | undefined, companions: Promise<void>): void {
  if (!jobId) return;
  const clear = () => {
    void drainRemoteFlushes(jobId).then(() => {
      publishedRemoteFallbacks.delete(jobId);
    });
  };
  void companions.then(clear, clear);
}

function resolveRemoteJobs(
  jobId: string | undefined,
  persistedRemoteJobs: unknown,
  initialRemoteJobs: unknown,
): Record<string, unknown> {
  const fallbackEntry = jobId ? publishedRemoteFallbacks.get(jobId) : undefined;
  const fallbackUpdates = fallbackEntry?.updates;
  const isFallbackAuthoritative = fallbackEntry?.authoritative ?? false;
  if (persistedRemoteJobs && typeof persistedRemoteJobs === "object") {
    return isFallbackAuthoritative
      ? Object.assign({}, persistedRemoteJobs as Record<string, unknown>, fallbackUpdates ?? {})
      : Object.assign({}, fallbackUpdates ?? {}, persistedRemoteJobs as Record<string, unknown>);
  }
  const baseInitial =
    initialRemoteJobs && typeof initialRemoteJobs === "object"
      ? (initialRemoteJobs as Record<string, unknown>)
      : {};
  return Object.assign({}, baseInitial, fallbackUpdates ?? {});
}

async function readJobMeta(
  queue: ReturnType<typeof BiophysicalJobQueue.getInstance>,
  jobId: string,
): Promise<{ remoteJobs?: any; structureProvenance?: any } | null> {
  const pollCapable = queue as {
    getJobPollSnapshot?: (
      id: string,
    ) => Promise<{ data?: { remoteJobs?: any; structureProvenance?: any } | null } | null>;
    getJobData: (id: string) => Promise<{ remoteJobs?: any; structureProvenance?: any } | null>;
  };
  if (typeof pollCapable.getJobPollSnapshot === "function") {
    return (await pollCapable.getJobPollSnapshot(jobId))?.data ?? null;
  }
  return (await pollCapable.getJobData(jobId)) ?? null;
}

function publishRemoteJobs(jobId: string | undefined, updates: Record<string, unknown>): Promise<void> {
  if (!jobId) return Promise.resolve();
  const existingFallback = publishedRemoteFallbacks.get(jobId);
  const fallback: PublishedRemoteFallback = existingFallback ?? { updates: {}, authoritative: false };
  Object.assign(fallback.updates, updates);
  publishedRemoteFallbacks.set(jobId, fallback);
  const existing = pendingRemoteBatches.get(jobId);
  if (existing) {
    Object.assign(existing.updates, updates);
    return existing.promise;
  }
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  const batch: PendingRemoteBatch = {
    updates: { ...updates },
    promise,
    resolve,
  };
  pendingRemoteBatches.set(jobId, batch);
  queueMicrotask(() => {
    if (pendingRemoteBatches.get(jobId) === batch) {
      pendingRemoteBatches.delete(jobId);
    }
    const prev = inFlightRemoteFlushes.get(jobId) ?? Promise.resolve();
    const cleanup = () => {
      if (inFlightRemoteFlushes.get(jobId) === currentFlush) {
        inFlightRemoteFlushes.delete(jobId);
      }
    };
    const currentFlush: Promise<void> = prev
      .then(async () => {
        const merged = batch.updates;
        try {
          const updated = await BiophysicalJobQueue.getInstance().mutateJobData(jobId, (current) =>
            current ? { ...current, remoteJobs: { ...(current.remoteJobs || {}), ...merged } } : current,
          );
          if (updated === null) {
            const current = publishedRemoteFallbacks.get(jobId) ?? { updates: { ...merged }, authoritative: false };
            current.authoritative = true;
            publishedRemoteFallbacks.set(jobId, current);
            console.warn(`[Queue Worker] Could not publish an engine update for ${jobId}: job data mutation returned null`);
          }
        } catch (err: any) {
          const current = publishedRemoteFallbacks.get(jobId) ?? { updates: { ...merged }, authoritative: false };
          current.authoritative = true;
          publishedRemoteFallbacks.set(jobId, current);
          console.warn("[Queue Worker] Could not publish an engine update:", err?.message ?? err);
        } finally {
          batch.resolve();
        }
      })
      .then(cleanup, cleanup);
    inFlightRemoteFlushes.set(jobId, currentFlush);
  });
  return promise;
}

const companionsInFlight = new Map<string, Promise<void>>();

/**
 * RaSP and StabilityOracle for one job, started once per job in this process. Both run beside FoldX so
 * neither inherits its multi-minute wait, and each publishes its value into the job record as it lands.
 */
/**
 * RaSP and ProtVar FoldX are tables keyed by UniProt accession and position. A structure the caller sent
 * (`structureNumbering: "caller"` on the job) is numbered by its own file, so its position may name
 * another UniProt residue; those two lookups are not made for it. FoldX, StabilityOracle and the remote
 * engines read the file itself, so they still run.
 */
export const CALLER_NUMBERING_REASON =
  "Not looked up: the structure was sent with the request and is numbered by the file, not by UniProt, so its position may be another UniProt residue.";

export function startFoldxCompanions(jobId: string | undefined, data: any): Promise<void> {
  if (jobId) {
    const running = companionsInFlight.get(jobId);
    if (running) return running;
  }
  const run = runCompanions(jobId, data);
  if (jobId) {
    companionsInFlight.set(jobId, run);
    // `then` with both handlers, not `finally`: a `finally` promise fails again with `run`'s error, and
    // nothing would be listening to it.
    const forget = () => {
      if (companionsInFlight.get(jobId) === run) companionsInFlight.delete(jobId);
    };
    void run.then(forget, forget);
  }
  return run;
}

async function runCompanions(jobId: string | undefined, data: any): Promise<void> {
  const queue = BiophysicalJobQueue.getInstance();
  const parsedMutation = parseQueueMutation(data?.mutation);
  const latestMeta = jobId ? await readJobMeta(queue, jobId) : null;
  const previousRemoteJobs = resolveRemoteJobs(jobId, latestMeta?.remoteJobs, data?.remoteJobs);

  /** RaSP is a bundled-table lookup. Run it beside RepairPDB so it can never inherit FoldX's multi-minute wait. */
  const rasp = (async () => {
    if (previousRemoteJobs.raspStatus === "done" || previousRemoteJobs.raspStatus === "unavailable") return;
    if (data.structureNumbering === "caller") {
      await publishRemoteJobs(jobId, { raspStatus: "unavailable", raspError: CALLER_NUMBERING_REASON });
      return;
    }
    if (!data.uniprotId || !parsedMutation) {
      await publishRemoteJobs(jobId, { raspStatus: "unavailable", raspError: "No UniProt accession or variant fields for the RaSP lookup" });
      return;
    }
    const { wtAa, chain, position, mutAa } = parsedMutation;
    await publishRemoteJobs(jobId, { raspStatus: "pending", raspError: null });
    try {
      const result = await runRaspLocal("", "", chain, position, wtAa, mutAa, data.uniprotId);
      const hasScore = typeof result?.score === "number";
      if (!hasScore && result?.reason === RASP_STORE_UNAVAILABLE_REASON) {
        /**
         * The index is unusable — a property of this deployment, not of the variant. A `done`
         * with no value left the classification to the reason text alone; `unavailable` plus
         * that reason renders as "not configured / operator can fix" instead of asserting a
         * fact about the protein.
         */
        await publishRemoteJobs(jobId, {
          raspVal: null,
          // The reason stays: the client sorts a store-fault sentence under "not configured"
          // (`classifyRaspMissReason`) and relies on it to distinguish that from a coverage miss.
          raspReason: RASP_STORE_UNAVAILABLE_REASON,
          raspSource: undefined,
          raspCoverage: getRaspCoverage() ?? undefined,
          raspError: RASP_STORE_UNAVAILABLE_REASON,
          raspStatus: "unavailable",
        });
        return;
      }
      await publishRemoteJobs(jobId, {
        raspVal: hasScore ? result!.score : null,
        raspReason: hasScore ? undefined : (result?.reason ?? undefined),
        raspSource: result?.source,
        raspCoverage: getRaspCoverage() ?? undefined,
        raspError: null,
        raspStatus: "done",
      });
    } catch (err: any) {
      console.warn("[Queue Worker] Independent RaSP lookup failed:", err?.message ?? err);
      await publishRemoteJobs(jobId, { raspStatus: "error", raspError: err?.message ?? "RaSP lookup failed" });
    }
  })();

  /**
   * ProtVar's precomputed FoldX (EBI, on the AlphaFold model): a reference value, looked up beside
   * RaSP for the same reason — a remote table read must never wait behind the local FoldX run.
   */
  const protvar = (async () => {
    if (previousRemoteJobs.protvarStatus === "done" || previousRemoteJobs.protvarStatus === "unavailable") return;
    if (data.structureNumbering === "caller") {
      await publishRemoteJobs(jobId, { protvarStatus: "unavailable", protvarError: CALLER_NUMBERING_REASON });
      return;
    }
    if (!data.uniprotId || !parsedMutation) {
      // Same honesty rule as RaSP above: nothing was looked up, so this is not done.
      await publishRemoteJobs(jobId, { protvarStatus: "unavailable", protvarError: "No UniProt accession or variant fields for the ProtVar lookup" });
      return;
    }
    const { wtAa, position, mutAa } = parsedMutation;
    await publishRemoteJobs(jobId, { protvarStatus: "pending" });
    try {
      await publishRemoteJobs(jobId, protvarJobFields(await fetchProtVarFoldx(data.uniprotId, position, wtAa, mutAa)));
    } catch (err: any) {
      console.warn("[Queue Worker] ProtVar FoldX lookup failed:", err?.message ?? err);
      await publishRemoteJobs(jobId, protvarErrorFields(err));
    }
  })();

  /** StabilityOracle uses the input template, so it can run while FoldX repairs that template. */
  const stabilityOracle = (async () => {
    if (previousRemoteJobs.stabilityoracleStatus === "done") return;
    if (!data.wtPdb || !parsedMutation) {
      await publishRemoteJobs(jobId, {
        stabilityoracleStatus: "unavailable",
        stabilityoracleError: !data.wtPdb ? null : "Invalid or missing mutation code for StabilityOracle evaluation",
      });
      return;
    }
    const { wtAa, chain, position, mutAa } = parsedMutation;
    await publishRemoteJobs(jobId, { stabilityoracleStatus: "pending", stabilityoracleError: null });
    try {
      // Sidecar unreachable and sidecar rejection are different outcomes (no sidecar here vs. a
      // live sidecar refusing this query), and the job record now keeps them apart.
      const outcome = await runStabilityOracleAnalysisDetailed(
        data.uniprotId || "UNKNOWN",
        `${wtAa}${position}${mutAa}`,
        data.uniprotId || "",
        "",
        data.wtPdb,
        chain,
        STABILITY_ORACLE_BACKGROUND_BUDGET_MS,
      );
      const hasScore = outcome.kind === "value" && Number.isFinite(outcome.result.ddG);
      await publishRemoteJobs(jobId, {
        stabilityoracleVal: hasScore ? outcome.result!.ddG : null,
        stabilityoracleStatus: hasScore ? "done" : outcome.kind === "error" ? "error" : "unavailable",
        stabilityoracleError: hasScore
          ? null
          : outcome.kind === "error"
            ? outcome.message
            : outcome.kind === "unavailable"
              ? outcome.reason
              : "StabilityOracle did not return a score",
      });
    } catch (err: any) {
      console.warn("[Queue Worker] Independent StabilityOracle evaluation failed:", err?.message ?? err);
      await publishRemoteJobs(jobId, { stabilityoracleStatus: "error", stabilityoracleError: err?.message ?? "StabilityOracle failed" });
    }
  })();

  await Promise.all([rasp, protvar, stabilityOracle]);
}

export type FoldxUnavailableReason = "build_expired" | "binary_missing" | "not_runnable";

/** Structured unavailable result when FoldX cannot run on this host (expired, missing, or unrunnable). */
export function foldxUnavailableResult(reason: FoldxUnavailableReason, buildExpiry?: string | null): any {
  const message =
    reason === "build_expired"
      ? buildExpiry
        ? `FoldX build expired on ${buildExpiry}; install the current build from foldxsuite.crg.eu or pair a computer with a valid FoldX build.`
        : "FoldX build has expired; install the current build from foldxsuite.crg.eu or pair a computer with a valid FoldX build."
      : reason === "binary_missing"
        ? "FoldX binary not found on this server."
        : "FoldX is installed on this server but cannot be executed (missing parameter files or runtime emulator).";
  return {
    pdb: null,
    ddG: null,
    status: "unavailable",
    foldxUnavailableReason: reason,
    error: message,
    energetics: {
      foldxMean: null,
      foldxStatus: "unavailable",
      foldxUnavailableReason: reason,
      foldxBuildExpired: reason === "build_expired",
      foldxBinaryMissing: reason === "binary_missing",
      foldxRepairFailed: false,
      foldxError: message,
    },
  };
}

/** The result a FoldX failure becomes, so the other engines' values still reach the reader. */
export function foldxFailureResult(err: { message?: string; foldxRepair?: { failed: boolean; skipped: boolean; skippedReason?: string } }): any {
  const message = err?.message ?? "FoldX failed";
  // The runner states what RepairPDB did. Only an error from elsewhere falls back to its wording, and
  // only the one phrase that says the repair failed (the runner's own messages mention RepairPDB always).
  const repair = err?.foldxRepair;
  const isPdbResidueMissing = /not found in the PDB structure|Mutation mismatch|Invalid mutation code/i.test(message);
  const isBuildExpired = !isPdbResidueMissing && /expired|stopped working|licen[cs]e is not valid/i.test(message);
  const isBinaryMissing =
    !isPdbResidueMissing &&
    !isBuildExpired &&
    /FoldX binary not found|parameter files missing|cannot be executed|ENOENT/i.test(message);
  const isUnavailable = isBuildExpired || isBinaryMissing;
  const unavailableReason: FoldxUnavailableReason | undefined = isBuildExpired
    ? "build_expired"
    : isBinaryMissing
      ? "binary_missing"
      : undefined;
  console.warn(
    `[Queue Worker] FoldX execution failed (${message}). Build expired: ${isBuildExpired}. Binary missing: ${isBinaryMissing}. PDB coordinate mismatch: ${isPdbResidueMissing}. Proceeding with independent biophysical predictors.`,
  );
  return {
    pdb: null,
    ddG: null,
    status: isUnavailable ? "unavailable" : "failed",
    ...(unavailableReason ? { foldxUnavailableReason: unavailableReason } : {}),
    error: message,
    energetics: {
      foldxMean: null,
      ...(isUnavailable ? { foldxStatus: "unavailable" } : {}),
      ...(unavailableReason ? { foldxUnavailableReason: unavailableReason } : {}),
      ...(isBuildExpired ? { foldxBuildExpired: true } : {}),
      foldxRepairFailed: !isUnavailable && !isPdbResidueMissing && (repair ? repair.failed : /RepairPDB previously failed/i.test(message)),
      ...(repair?.skipped ? { foldxRepairSkipped: true } : {}),
      ...(repair?.skippedReason ? { foldxRepairSkippedReason: repair.skippedReason } : {}),
      foldxBinaryMissing: isBinaryMissing,
      foldxError: message,
    },
  };
}

/**
 * Everything after the FoldX core: publish its value the moment it exists (the poll route shows it while
 * a companion is still finishing), wait for the companions, and return the enriched, immutable result.
 */
export async function finishFoldxQueueJob(
  jobId: string | undefined,
  data: any,
  foldxResult: any,
  companions: Promise<void>,
  /** The cache entry FoldX's value was stored under, when it was stored: the companions' values are kept with it. */
  cacheKey?: string
): Promise<any> {
  try {
    const queue = BiophysicalJobQueue.getInstance();
    const hasFoldxScore = typeof foldxResult?.energetics?.foldxMean === "number" || typeof foldxResult?.ddG === "number";
    const foldxStatus = hasFoldxScore ? "success" : foldxResult?.status === "unavailable" ? "unavailable" : "failed";
    const foldxUpdates = {
      ...(foldxResult?.energetics ?? {}),
      foldx: foldxResult?.energetics?.foldxMean ?? foldxResult?.ddG ?? null,
      foldxStatus,
    };
    if (jobId) {
      try {
        // The one-key write skips reading the job's structure. A queue without it (a test's partial
        // stand-in) gets the whole-data rewrite, which stores the same value.
        if (typeof (queue as Partial<typeof queue>).updateJobFoldxUpdate === "function") {
          await queue.updateJobFoldxUpdate(jobId, foldxUpdates);
        } else {
          await queue.mutateJobData(jobId, (current) => (current ? { ...current, foldxUpdate: foldxUpdates } : current));
        }
      } catch (err: any) {
        console.warn("[Queue Worker] Could not publish the FoldX result early:", err?.message ?? err);
      }
    }

    // Wait for both worker-owned companions (RaSP, ProtVar, StabilityOracle) AND the route-owned
    // ThermoMPNN submission gate before reading `latestJob` and freezing the final enriched result.
    await Promise.all([
      companions,
      jobId ? awaitJobThermoSettlement(jobId) : Promise.resolve(),
    ]);
    if (jobId) {
      await drainRemoteFlushes(jobId);
    }

    const latestJob = jobId ? await readJobMeta(queue, jobId) : null;
    const remoteJobs = resolveRemoteJobs(jobId, latestJob?.remoteJobs, data?.remoteJobs);
    const structureProvenance = latestJob?.structureProvenance || data?.structureProvenance || {};
    const enriched = enrichBiophysicalResult(
      foldxResult,
      remoteJobs,
      structureProvenance,
      parseQueueMutation(data?.mutation)?.position ?? 0,
    );
    if (cacheKey && foldxResult?.status !== "unavailable") {
      // A cache that cannot be written must not fail a finished job: the reader already has the result.
      await backfillMutantCacheCompanions(cacheKey, enriched).catch((err: any) => {
        console.warn("[Queue Worker] Could not keep the companion engines' values with the FoldX entry:", err?.message ?? err);
      });
    }
    return enriched;
  } finally {
    if (jobId) {
      await drainRemoteFlushes(jobId);
      publishedRemoteFallbacks.delete(jobId);
    }
  }
}

/** The server's own FoldX queue job: companions and FoldX side by side, then the finish. */
export async function runFoldxQueueJobOnServer(data: any, signal: AbortSignal | undefined, jobId: string | undefined): Promise<any> {
  const companions = startFoldxCompanions(jobId, data);
  let handedToFinish = false;
  try {
    const readiness = resolveFoldxReadiness();
    if (data?.companionOnly === true || !readiness.ready) {
      const reason: FoldxUnavailableReason = readiness.buildExpired
        ? "build_expired"
        : data?.foldxUnavailableReason === "build_expired" ||
            data?.foldxUnavailableReason === "binary_missing" ||
            data?.foldxUnavailableReason === "not_runnable"
          ? data.foldxUnavailableReason
          : readiness.binaryFound
            ? "not_runnable"
            : "binary_missing";
      const foldxResult = foldxUnavailableResult(reason, readiness.buildExpiry);
      handedToFinish = true;
      return finishFoldxQueueJob(jobId, data, foldxResult, companions, undefined);
    }
    let foldxResult: any = null;
    try {
      /**
       * Phase reporting is what replaced the client's fabricated progress stepper.
       *
       * FoldX is the one engine measured in minutes (a 489-residue template: 205 s of repair,
       * 2 s of modelling), and the UI had no way to learn which half it was in — so it invented
       * a stage from elapsed time and claimed "Finalizing" for most of the wait. The worker
       * knows the truth; it writes it to the job record the client is already polling.
       */
      foldxResult = await generateMutantPdb(
        data.wtPdb,
        data.mutation,
        data.uniprotId,
        data.jobDir,
        signal,
        data.options,
        (phase) => BiophysicalJobQueue.getInstance().updateJobPhase(jobId!, phase),
      );
    } catch (err: any) {
      if (signal?.aborted) {
        throw err;
      }
      foldxResult = foldxFailureResult(err);
    }
    /**
     * This job went without a repaired template because RepairPDB cannot finish inside its cap on this
     * host. Repair it in idle time so the next variant on this structure does not pay for that again
     * (`foldx/background-repair.ts`: idle-only, yields to any job). Only admission is awaited; the repair itself never holds up this job.
     */
    if (foldxResult?.energetics?.foldxRepairSkipped && foldxResult.energetics.foldxRepairSkippedReason !== "cached-repair-rejected") {
      const request = await requestBackgroundRepair({
        wtPdb: data.wtPdb,
        options: data.options,
        label: `${data.uniprotId ?? "structure"} ${data.mutation ?? ""}`.trim()
      }).catch(() => null);
      // Unknown, disabled, ineligible and recently abandoned repairs must not cause client reruns.
      const active = request?.status === "scheduled" || request?.status === "cached" ||
        (request?.status === "already-known" && ["waiting", "running"].includes(request.reason));
      if (active) {
        const now = Date.now();
        foldxResult.energetics.foldxRepairRefresh = { after: now + 60_000, until: now + 6 * 60 * 60 * 1000 + CONFIG.timeouts.foldxBackgroundRepairMaxMs };
      } else {
        delete foldxResult.energetics.foldxRepairRefresh;
      }
    }
    // A job without a template or a mutation has no cache entry to keep the companions' values with.
    const cacheKey = data.wtPdb && data.mutation ? buildFoldxCacheKey(data.wtPdb, data.mutation, data.options) : undefined;
    handedToFinish = true;
    return finishFoldxQueueJob(jobId, data, foldxResult, companions, cacheKey);
  } catch (err) {
    if (!handedToFinish) {
      scheduleFallbackCleanup(jobId, companions);
    }
    throw err;
  }
}
