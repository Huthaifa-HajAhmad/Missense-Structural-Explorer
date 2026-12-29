/** Filling in the two table lookups, RaSP and ProtVar, on a cache hit. */
import {
  runRaspLocal,
  getRaspCoverage,
  RASP_STORE_UNAVAILABLE_REASON,
} from "../../../services/stability/biophysics.ts";
import { fetchProtVarFoldx, protvarErrorFields, protvarJobFields } from "../../../services/external-api/protvar.ts";
import { CALLER_NUMBERING_REASON } from "../../../services/stability/foldx-queue-job.ts";
import { type CacheHitTarget, type PersistedEnergeticsPatch } from "./backfill-stabilityoracle.ts";
import { type CachedRecords } from "./cached-records.ts";

/** A caller-numbered structure cannot be looked up by UniProt position. */
export function markCallerNumbering({ response }: CachedRecords): void {
  if (!response.energetics) return;
  // Only in this response: the same lookups run normally for a UniProt-numbered structure.
  if (typeof response.energetics.rasp !== "number") {
    Object.assign(response.energetics, { raspStatus: "unavailable", raspError: CALLER_NUMBERING_REASON });
  }
  if (response.energetics.protvarStatus !== "done") {
    Object.assign(response.energetics, { protvarStatus: "unavailable", protvarError: CALLER_NUMBERING_REASON });
  }
}

/**
 * RaSP on a cache hit.
 *
 * RaSP is looked up by the queue worker AFTER FoldX has written its cache entry, so the cached
 * record always carries `rasp: null` and no `raspReason`. This path used to serve that record
 * as-is: RaSP was never consulted on any revisit, and the client — seeing no value and no
 * reason — reported "Not covered", a statement about the protein that nothing had checked.
 * It is one indexed SQLite read, so it is done here on every hit that lacks a score.
 */
export async function backfillRasp(
  records: CachedRecords,
  { uniprotId, chainUpper, code: { wtLetter, posNum, mutLetter } }: CacheHitTarget & { uniprotId: string },
  persistedEnergeticsPatch: PersistedEnergeticsPatch
): Promise<void> {
  const responseRecord = records.response;
  if (!responseRecord.energetics) return;
  try {
    const raspRes = await runRaspLocal("", "", chainUpper, posNum, wtLetter, mutLetter, uniprotId);
    if (raspRes && typeof raspRes.score === "number") {
      const patch: PersistedEnergeticsPatch = {
        rasp: raspRes.score,
        raspReason: raspRes.reason,
        raspSource: raspRes.source,
        raspCoverage: getRaspCoverage() ?? undefined,
        raspStatus: "done",
        raspError: null
      };
      if (records.persisted.energetics) {
        Object.assign(persistedEnergeticsPatch, patch);
      }
      Object.assign(responseRecord.energetics, patch);
    } else if (raspRes && raspRes.reason === RASP_STORE_UNAVAILABLE_REASON) {
      // A store the deployment cannot read is not a coverage fact and not a completed
      // lookup; and persisting either would freeze the state until the next value
      // arrives. Keep the answer in this response only — reason included, so the
      // client classifies it as an operator-fixable fault, not about the protein.
      responseRecord.energetics.raspStatus = "unavailable";
      responseRecord.energetics.raspError = RASP_STORE_UNAVAILABLE_REASON;
      responseRecord.energetics.raspReason = RASP_STORE_UNAVAILABLE_REASON;
    } else if (raspRes) {
      // A genuine coverage miss: keep the lookup's own sentence as the reason (only in
      // this response), so the client renders "Not covered" rather than a failure.
      responseRecord.energetics.raspStatus = "unavailable";
      responseRecord.energetics.raspError = null;
      responseRecord.energetics.raspReason = raspRes.reason;
    }
  } catch (raspErr: any) {
    console.warn("[RaSP Cache-Hit Lookup Warning]:", raspErr.message);
  }
}

/**
 * ProtVar on a cache hit, for the same reason as RaSP above: the companion lookup lands after
 * FoldX wrote its cache entry, so a revisit would otherwise never show it. One cached read.
 */
export async function backfillProtvar(
  records: CachedRecords,
  { uniprotId, code: { wtLetter, posNum, mutLetter } }: CacheHitTarget & { uniprotId: string },
  persistedEnergeticsPatch: PersistedEnergeticsPatch
): Promise<void> {
  const responseRecord = records.response;
  if (!responseRecord.energetics) return;
  try {
    // `protvarVal` is the job-record name; on the energetics payload the value is `protvar`.
    const { protvarVal, ...protvarRest } = protvarJobFields(
      await fetchProtVarFoldx(uniprotId, posNum, wtLetter, mutLetter)
    );
    const patch: PersistedEnergeticsPatch = { ...protvarRest, protvar: protvarVal };
    if (records.persisted.energetics) {
      Object.assign(persistedEnergeticsPatch, patch);
    }
    Object.assign(responseRecord.energetics, patch);
  } catch (protvarErr: any) {
    console.warn("[ProtVar Cache-Hit Lookup Warning]:", protvarErr.message);
    // Said, not silent — and not persisted, so the next visit retries an outage.
    const { protvarVal, ...protvarRest } = protvarErrorFields(protvarErr);
    Object.assign(responseRecord.energetics, protvarRest, { protvar: protvarVal });
  }
}
