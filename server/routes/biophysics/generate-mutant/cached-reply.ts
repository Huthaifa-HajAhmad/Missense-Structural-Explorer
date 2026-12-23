/** The full result `/generate-mutant` answers with when the mutant is already cached. */
import { type Response } from "express";
import crypto from "crypto";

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
import { backfillStabilityOracle, type CacheHitTarget } from "./backfill-stabilityoracle.ts";
import { cloneForCacheHit, persistRecord, type CachedRecords } from "./cached-records.ts";
import { type RunState, type ThermoState } from "./run-state.ts";
import { type MutantStructureProvenance } from "./structure.ts";

export interface CacheHit {
  foldxCacheKey: string;
  cachedFoldx: FoldXResult;
  tmPromise: Promise<void>;
  clientPdbValid: boolean;
  structureProvenance: MutantStructureProvenance;
  target: CacheHitTarget;
}

/** The ThermoMPNN value to answer with; a new one is also written to the cache. */
function applyCachedThermo(records: CachedRecords, thermo: ThermoState): number | null {
  const { persisted, response } = records;
  const finalThermompnnVal = thermo.val ?? response?.energetics?.thermompnn ?? null;
  if (typeof finalThermompnnVal === "number") {
    thermo.status = "done";
    if (response.energetics && persisted.energetics && persisted.energetics.thermompnn !== finalThermompnnVal) {
      persisted.energetics.thermompnn = finalThermompnnVal;
      response.energetics.thermompnn = finalThermompnnVal;
      persistRecord(records);
    }
  }
  return finalThermompnnVal;
}

async function backfillMissingLookups(records: CachedRecords, { clientPdbValid, target }: CacheHit): Promise<void> {
  const responseRecord = records.response;
  const { uniprotId } = target;
  if (clientPdbValid) {
    markCallerNumbering(records);
  }
  if (typeof responseRecord.energetics?.rasp !== "number" && uniprotId && !clientPdbValid) {
    await backfillRasp(records, { ...target, uniprotId });
  }
  if (responseRecord.energetics?.protvarStatus !== "done" && uniprotId && !clientPdbValid) {
    await backfillProtvar(records, { ...target, uniprotId });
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
  const { foldxCacheKey, cachedFoldx, tmPromise, structureProvenance, target } = hit;
  const { thermo } = run;
  // Cache hit: return full result synchronously.
  // Clone before attaching transient response-only statuses/errors so we never mutate the
  // live LRU `mutantCache` entry in place across requests, and persist successful backfills
  // strictly against the non-transient `persistedRecord`.
  console.log(`[Cache Hit] Serving cached mutant simulation for ${foldxCacheKey}`);
  run.isCacheHit = true;
  void log("cache-hit");

  // Give local ThermoMPNN up to 1.5s to answer on cache hits before returning immediately,
  // while allowing a queued CPU pass to settle in the background and report via `/remote-submissions/:token`.
  await Promise.race([
    Promise.allSettled([tmPromise]),
    new Promise(r => setTimeout(r, 1500))
  ]);

  const records = cloneForCacheHit(foldxCacheKey, cachedFoldx);
  const responseRecord = records.response;
  const stabilityoracle = await backfillStabilityOracle(records, target);
  const finalThermompnnVal = applyCachedThermo(records, thermo);
  await backfillMissingLookups(records, hit);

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
