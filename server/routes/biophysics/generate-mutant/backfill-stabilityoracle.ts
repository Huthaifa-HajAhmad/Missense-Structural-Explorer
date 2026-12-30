/** Filling in StabilityOracle on a cache hit. */
import { runStabilityOracleAnalysisDetailed } from "../../../services/stability/stabilityoracle.ts";
import { type FoldXResult } from "../../state.ts";
import { type CachedRecords } from "./cached-records.ts";
import { type MutationCode } from "./request.ts";

export type PersistedEnergeticsPatch = Partial<NonNullable<FoldXResult["energetics"]>>;

export interface StabilityOracleReading {
  val: number | null;
  status: string | null;
  error: string | null;
}

export interface CacheHitTarget {
  uniprotId: string | undefined;
  pdb: string;
  chainUpper: string;
  code: MutationCode;
}

async function askStabilityOracle(
  records: CachedRecords,
  { uniprotId, pdb, chainUpper, code: { wtLetter, posNum, mutLetter } }: CacheHitTarget,
  reading: StabilityOracleReading,
  persistedEnergeticsPatch: PersistedEnergeticsPatch
): Promise<void> {
  const { persisted, response } = records;
  try {
    const soOutcome = await runStabilityOracleAnalysisDetailed(
      uniprotId || "UNKNOWN",
      `${wtLetter}${posNum}${mutLetter}`,
      uniprotId || "",
      "",
      pdb,
      chainUpper
    );
    if (soOutcome.kind === "value" && typeof soOutcome.result.ddG === "number" && Number.isFinite(soOutcome.result.ddG)) {
      reading.val = soOutcome.result.ddG;
      reading.status = "done";
      if (response.energetics && persisted.energetics) {
        // Only a value goes to the long-lived cache. A transient outage's status,
        // persisted here, fossilised for a day: later readers inherited "unavailable"
        // or "error" for an engine the next lookup would happily answer.
        const patch: PersistedEnergeticsPatch = {
          stabilityoracle: reading.val,
          stabilityoracleStatus: "done",
          stabilityoracleError: null
        };
        Object.assign(persistedEnergeticsPatch, patch);
        Object.assign(response.energetics, patch);
      }
    } else if (soOutcome.kind === "error") {
      // A live sidecar REJECTING this query is not "not installed": say the rejection.
      reading.status = "error";
      reading.error = soOutcome.message;
    } else {
      reading.status = "unavailable";
      reading.error = soOutcome.kind === "unavailable" ? soOutcome.reason : "StabilityOracle did not return a score";
    }
  } catch (soErr: any) {
    console.warn("[StabilityOracle Cache Backfill Warning]:", soErr.message);
    reading.status = "error";
    reading.error = soErr.message;
  }
}

export async function backfillStabilityOracle(
  records: CachedRecords,
  target: CacheHitTarget,
  persistedEnergeticsPatch: PersistedEnergeticsPatch
): Promise<StabilityOracleReading> {
  const val = records.response?.energetics?.stabilityoracle ?? null;
  const reading: StabilityOracleReading = { val, status: typeof val === "number" ? "done" : null, error: null };

  if (reading.val === null && target.pdb) {
    await askStabilityOracle(records, target, reading, persistedEnergeticsPatch);
  } else if (typeof reading.val === "number") {
    reading.status = "done";
    if (records.response.energetics) {
      records.response.energetics.stabilityoracleStatus = "done";
    }
  } else {
    reading.status = "unavailable";
    if (records.response.energetics) {
      records.response.energetics.stabilityoracleStatus = "unavailable";
    }
  }
  return reading;
}
