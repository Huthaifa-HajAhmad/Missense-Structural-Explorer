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

type Energetics = NonNullable<FoldXResult["energetics"]>;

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
  patch: PersistedEnergeticsPatch
): { energetics: Energetics; changed: boolean } {
  const baseRecord: Record<string, unknown> = baseEnergetics;
  const patchRecord: Record<string, unknown> = patch;
  const merged: Record<string, unknown> = { ...baseRecord };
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

  return { energetics: merged as Energetics, changed };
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

  const base = (await getMutantFromCacheForBackfill(foldxCacheKey)) ?? records.persisted;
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
    if (base.energetics && !isFiniteNumber(base.energetics.thermompnn)) {
      persistedEnergeticsPatch.thermompnn = finalThermompnnVal;
    }
  }

  if (base.energetics && records.persisted.energetics && Object.keys(persistedEnergeticsPatch).length > 0) {
    const { energetics, changed } = mergePersistedEnergetics(base.energetics, persistedEnergeticsPatch);
    if (changed) {
      persistRecord({
        cacheKey: foldxCacheKey,
        persisted: {
          ...base,
          energetics,
        },
        response: responseRecord,
      });
    }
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
