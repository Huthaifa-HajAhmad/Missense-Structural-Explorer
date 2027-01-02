/**
 * The two working copies of a cached mutant result. `response` also carries transient statuses and
 * errors; `persisted` takes only what may be written back to the long-lived cache.
 */
import { getMutantFromCacheForBackfill, writeMutantToCache } from "../../../services/stability/biophysics.ts";
import { mergeMutantCacheEnergetics } from "../../../services/stability/foldx/cache.ts";
import { type FoldXResult } from "../../state.ts";
import { type PersistedEnergeticsPatch } from "./backfill-stabilityoracle.ts";

export interface CachedRecords {
  cacheKey: string;
  persisted: FoldXResult;
  response: FoldXResult;
}

const cloneCachedRecord = (rec: FoldXResult): FoldXResult => ({
  ...rec,
  energetics: rec.energetics ? { ...rec.energetics } : rec.energetics
});

export function cloneForCacheHit(cacheKey: string, cachedFoldx: FoldXResult): CachedRecords {
  return { cacheKey, persisted: cloneCachedRecord(cachedFoldx), response: cloneCachedRecord(cachedFoldx) };
}

/** Adds this request's late values to the cached entry, or to this request's copy if the entry has gone. */
export function persistBackfill({ cacheKey, persisted }: CachedRecords, patch: PersistedEnergeticsPatch): Promise<void> {
  return mergeMutantCacheEnergetics(cacheKey, patch, persisted, { read: getMutantFromCacheForBackfill, write: writeMutantToCache });
}
