/** Starting ThermoMPNN for one request and recording its answer on the job and in the mutant cache. */
import { type Request } from "express";

import {
  getMutantFromCacheForBackfill,
  writeMutantToCache,
  submitThermoMpnnJob,
  cleanPdbForFoldX,
} from "../../../services/stability/biophysics.ts";
import { BiophysicalJobQueue } from "../../../services/infra/biophysical-queue.ts";
import { type FoldXResult } from "../../state.ts";
import {
  BACKGROUND_REMOTE_TIMEOUT_MS,
  inFlightRemoteSubmissions,
  releaseThermoSubmission,
} from "../remote-submissions.ts";
import { type ThermoState } from "./run-state.ts";

export interface ThermoRequest {
  req: Request;
  pdb: string;
  mutation: string;
  foldxCacheKey: string;
  cachedFoldx: FoldXResult | null;
  queueJobId: string | null;
  ownsRemoteSubmissions: boolean;
  thermo: ThermoState;
}

async function updateQueueJobRemoteData(
  { queueJobId, ownsRemoteSubmissions }: ThermoRequest,
  updates: any
): Promise<void> {
  if (!queueJobId || !ownsRemoteSubmissions) return;
  try {
    const queue = BiophysicalJobQueue.getInstance();
    /**
     * Through `mutateJobData`, not get-then-update.
     *
     * The previous read-modify-write straddled awaits, so a phase written by the FoldX
     * worker inside that window was overwritten by this writer's stale copy of the blob.
     * Both writers now share one serialised chain per job.
     */
    await queue.mutateJobData(queueJobId, jobData => {
      if (!jobData) return jobData;
      return {
        ...jobData,
        remoteJobs: {
          ...(jobData.remoteJobs || {}),
          ...updates
        }
      };
    });
  } catch (err: any) {
    console.warn("[updateQueueJobRemoteData Warning] Failed to update queue job:", err.message);
  }
}

const deferredCacheHitThermos = new WeakSet<ThermoState>();

/** Claims cache-hit ThermoMPNN persistence for `replyWithCachedMutant`'s single merged write. */
export function claimDeferredThermoCacheWrite(thermo: ThermoState): boolean {
  return deferredCacheHitThermos.delete(thermo);
}

/** Records one ThermoMPNN answer: on this request, in the mutant cache and on the job. */
async function recordThermoAnswer(
  request: ThermoRequest,
  resObj: Awaited<ReturnType<typeof submitThermoMpnnJob>>
): Promise<void> {
  const { foldxCacheKey, cachedFoldx, thermo } = request;
  if (resObj.status === "done" && resObj.prediction !== null) {
    thermo.val = resObj.prediction;
    thermo.status = "done";
    if (!deferredCacheHitThermos.has(thermo)) {
      // Clone latest cached record instead of mutating live LRU `cachedFoldx` in place.
      const latestCached = (await getMutantFromCacheForBackfill(foldxCacheKey)) ?? cachedFoldx;
      if (latestCached?.energetics) {
        writeMutantToCache(foldxCacheKey, {
          ...latestCached,
          energetics: {
            ...latestCached.energetics,
            thermompnn: resObj.prediction
          }
        });
      }
    }
  } else if (resObj.status === "error" || resObj.status === "busy") {
    thermo.status = resObj.status;
    thermo.error = resObj.error || "ThermoMPNN submission error";
  } else {
    thermo.status = "unavailable";
    if (resObj.error) thermo.error = resObj.error;
  }
  await updateQueueJobRemoteData(request, {
    thermompnnStatus: thermo.status,
    thermompnnError: thermo.error,
    thermompnnVal: thermo.val
  });
}

/**
 * Starts ThermoMPNN when this request owns the companion engines and has no cached value. The
 * returned promise settles once the answer is recorded, which may be after the reply has gone.
 */
export function dispatchThermoMpnn(request: ThermoRequest): { tmPromise: Promise<void>; needThermompnn: boolean } {
  const { pdb, mutation, foldxCacheKey, cachedFoldx, ownsRemoteSubmissions, thermo } = request;
  let tmPromise = Promise.resolve();

  const existingThermompnn = cachedFoldx?.energetics?.thermompnn;
  const needThermompnn = ownsRemoteSubmissions && (typeof existingThermompnn !== "number");

  if (typeof existingThermompnn === "number") {
    thermo.val = existingThermompnn;
    thermo.status = "done";
  }

  if (needThermompnn) {
    if (cachedFoldx !== null) {
      deferredCacheHitThermos.add(thermo);
    }
    thermo.status = "pending";
    let inFlight = inFlightRemoteSubmissions.get(foldxCacheKey);
    if (!inFlight) {
      inFlight = {};
      inFlightRemoteSubmissions.set(foldxCacheKey, inFlight);
    }
    if (!inFlight.thermompnnPromise) {
      const backgroundRemoteSignal = AbortSignal.timeout(BACKGROUND_REMOTE_TIMEOUT_MS);
      const cleanedRemotePdb = cleanPdbForFoldX(pdb);
      const createdThermoPromise = submitThermoMpnnJob(cleanedRemotePdb, mutation, backgroundRemoteSignal)
        .finally(() => releaseThermoSubmission(foldxCacheKey, createdThermoPromise));
      inFlight.thermompnnPromise = createdThermoPromise;
    }

    tmPromise = inFlight.thermompnnPromise
      .then((resObj) => recordThermoAnswer(request, resObj))
      .catch(async (err) => {
        console.warn("[ThermoMPNN Background Submission Error] Failed to submit:", err.message);
        thermo.status = "error";
        thermo.error = err.message;
        await updateQueueJobRemoteData(request, {
          thermompnnStatus: thermo.status,
          thermompnnError: thermo.error
        });
      });
  }
  return { tmPromise, needThermompnn };
}
