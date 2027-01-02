/** The full result `/generate-mutant` answers with when the mutant is already cached. */
import { type Response } from "express";

import { type FoldXResult } from "../../state.ts";
// (the consensus is computed once, in `enrichBiophysicalResult`, and is no longer recomputed here)
import { enrichBiophysicalResult } from "../../shared.ts";
import { registerRemoteSubmission, trackThermoRefresh } from "../remote-submissions.ts";
import { type GenerateMutantLog } from "./audit.ts";
import { backfillProtvar, backfillRasp, markCallerNumbering } from "./backfill-lookups.ts";
import {
  backfillStabilityOracle,
  type CacheHitTarget,
  type PersistedEnergeticsPatch,
} from "./backfill-stabilityoracle.ts";
import { cloneForCacheHit, persistBackfill } from "./cached-records.ts";
import { type RunState } from "./run-state.ts";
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

const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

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
  const thermoRefresh = thermo.status === "pending" ? trackThermoRefresh(thermo, tmPromise) : null;
  void log("cache-hit");

  const records = cloneForCacheHit(foldxCacheKey, cachedFoldx);
  const responseRecord = records.response;
  const persistedEnergeticsPatch: PersistedEnergeticsPatch = {};

  if (clientPdbValid) {
    markCallerNumbering(records);
  }
  const { uniprotId } = target;
  const lookupTarget = uniprotId && !clientPdbValid ? { ...target, uniprotId } : null;
  const raspTask = lookupTarget && !isFiniteNumber(responseRecord.energetics?.rasp)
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

  claimDeferredThermoCacheWrite(thermo);

  if (thermo.val != null && !isFiniteNumber(thermo.val)) {
    thermo.val = null;
    if (thermo.status === "done") thermo.status = "error";
  }

  const finalThermompnnVal = isFiniteNumber(thermo.val)
    ? thermo.val
    : isFiniteNumber(responseRecord.energetics?.thermompnn)
      ? responseRecord.energetics.thermompnn
      : null;
  if (finalThermompnnVal !== null) {
    thermo.status = "done";
    if (responseRecord.energetics) {
      responseRecord.energetics.thermompnn = finalThermompnnVal;
    }
    // The merge keeps a score that is already stored, so offering one again changes nothing.
    persistedEnergeticsPatch.thermompnn = finalThermompnnVal;
  }

  if (Object.keys(persistedEnergeticsPatch).length > 0) {
    await persistBackfill(records, persistedEnergeticsPatch);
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

  // ThermoMPNN still running behind another CPU task: hand the client a token to collect its
  // synchronous result once the sidecar pass finishes.
  const unresolved = thermo.status === "pending" && finalThermompnnVal === null;
  const remoteSubmissionToken = thermoRefresh && unresolved ? registerRemoteSubmission(thermoRefresh) : null;
  res.json(remoteSubmissionToken ? { ...enriched, remoteSubmissionToken } : enriched);
}
