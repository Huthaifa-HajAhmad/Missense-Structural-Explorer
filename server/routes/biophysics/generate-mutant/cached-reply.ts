/** The full result `/generate-mutant` answers with when the mutant is already cached. */
import { type Response } from "express";
import crypto from "crypto";

import { getMutantFromCacheForBackfill } from "../../../services/stability/biophysics.ts";
import { type FoldXResult } from "../../state.ts";
// (the consensus is computed once, in `enrichBiophysicalResult`, and is no longer recomputed here)
import { enrichBiophysicalResult } from "../../shared.ts";
import {
  pendingRemoteSubmissions,
  pruneRemoteSubmissions,
  REMOTE_SUBMISSION_TTL_MS,
} from "../remote-submissions.ts";
import { type GenerateMutantLog } from "./audit.ts";
import { backfillProtvar, backfillRasp, markCallerNumbering } from "./backfill-lookups.ts";
import {
  backfillStabilityOracle,
  type CacheHitTarget,
  type PersistedEnergeticsPatch,
} from "./backfill-stabilityoracle.ts";
import { cloneForCacheHit, persistRecord } from "./cached-records.ts";
import { type RunState, type ThermoState } from "./run-state.ts";
import { type MutantStructureProvenance } from "./structure.ts";
import { claimDeferredThermoCacheWrite } from "./thermompnn.ts";

export interface CacheHit {
  foldxCacheKey: string;
  cachedFoldx: FoldXResult;
  tmPromise: Promise<void>;
  clientPdbValid: boolean;
  structureProvenance: MutantStructureProvenance;
  target: CacheHitTarget;
}

// Give local ThermoMPNN up to 1.5s to answer on cache hits before returning immediately,
// while allowing a queued CPU pass to settle in the background and report via `/remote-submissions/:token`.
async function awaitThermoWindow(tmPromise: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled([tmPromise]),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, 1500);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * ThermoMPNN still running behind another CPU task: hand the client a token to collect
 * its synchronous result once the sidecar pass finishes.
 */
function registerPendingThermo(thermo: ThermoState, finalThermompnnVal: number | null, tmPromise: Promise<void>): string | null {
  const unresolved = thermo.status === "pending" && finalThermompnnVal === null;
  if (!unresolved) return null;
  const remoteSubmissionToken = crypto.randomUUID();
  pruneRemoteSubmissions();
  pendingRemoteSubmissions.set(remoteSubmissionToken, {
    promise: Promise.allSettled([tmPromise]).then(() => ({
      thermompnnStatus: thermo.status,
      thermompnnError: thermo.error,
      thermompnnVal: thermo.val,
    })),
    expiresAt: Date.now() + REMOTE_SUBMISSION_TTL_MS,
  });
  return remoteSubmissionToken;
}

export async function replyWithCachedMutant(
  res: Response,
  hit: CacheHit,
  run: RunState,
  log: GenerateMutantLog
): Promise<void> {
  const { foldxCacheKey, cachedFoldx, tmPromise, clientPdbValid, structureProvenance, target } = hit;
  const { thermo } = run;
  // Cache hit: return full result synchronously.
  // Clone before attaching transient response-only statuses/errors so we never mutate the
  // live LRU `mutantCache` entry in place across requests, and persist successful backfills
  // strictly in one merged write against the latest non-transient cache record.
  console.log(`[Cache Hit] Serving cached mutant simulation for ${foldxCacheKey}`);
  run.isCacheHit = true;
  void log("cache-hit");

  const records = cloneForCacheHit(foldxCacheKey, cachedFoldx);
  const responseRecord = records.response;
  const persistedEnergeticsPatch: PersistedEnergeticsPatch = {};

  if (clientPdbValid) {
    markCallerNumbering(records);
  }
  const { uniprotId } = target;
  const lookupTarget = uniprotId && !clientPdbValid ? { ...target, uniprotId } : null;
  const raspTask = lookupTarget && typeof responseRecord.energetics?.rasp !== "number"
    ? backfillRasp(records, lookupTarget, persistedEnergeticsPatch)
    : Promise.resolve();
  const protvarTask = lookupTarget && responseRecord.energetics?.protvarStatus !== "done"
    ? backfillProtvar(records, lookupTarget, persistedEnergeticsPatch)
    : Promise.resolve();

  const [, stabilityoracle] = await Promise.all([
    awaitThermoWindow(tmPromise),
    backfillStabilityOracle(records, target, persistedEnergeticsPatch),
    raspTask,
    protvarTask,
  ]);

  const base = (await getMutantFromCacheForBackfill(foldxCacheKey)) ?? records.persisted;
  claimDeferredThermoCacheWrite(thermo);

  const finalThermompnnVal = thermo.val ?? responseRecord.energetics?.thermompnn ?? null;
  if (typeof finalThermompnnVal === "number") {
    thermo.status = "done";
    if (responseRecord.energetics) {
      responseRecord.energetics.thermompnn = finalThermompnnVal;
    }
    if (base.energetics && base.energetics.thermompnn !== finalThermompnnVal) {
      persistedEnergeticsPatch.thermompnn = finalThermompnnVal;
    }
  }

  if (base.energetics && records.persisted.energetics && Object.keys(persistedEnergeticsPatch).length > 0) {
    persistRecord({
      cacheKey: foldxCacheKey,
      persisted: {
        ...base,
        energetics: {
          ...base.energetics,
          ...persistedEnergeticsPatch,
        },
      },
      response: responseRecord,
    });
  }

  const enriched = enrichBiophysicalResult(responseRecord, {
    thermompnnStatus: thermo.status,
    thermompnnError: thermo.error,
    thermompnnVal: finalThermompnnVal,
    stabilityoracleVal: stabilityoracle.val,
    stabilityoracleStatus: stabilityoracle.status,
    stabilityoracleError: stabilityoracle.error,
    // Passed explicitly like every other engine, rather than relying on the in-place update above.
    protvarStatus: responseRecord.energetics?.protvarStatus ?? null,
    protvarVal: responseRecord.energetics?.protvar ?? null,
    protvarPlddt: responseRecord.energetics?.protvarPlddt ?? null,
    protvarModel: responseRecord.energetics?.protvarModel ?? null,
    protvarReason: responseRecord.energetics?.protvarReason ?? null,
    protvarError: responseRecord.energetics?.protvarError ?? null
  }, structureProvenance, target.code.posNum);

  const remoteSubmissionToken = registerPendingThermo(thermo, finalThermompnnVal, tmPromise);
  res.json(remoteSubmissionToken ? { ...enriched, remoteSubmissionToken } : enriched);
}
