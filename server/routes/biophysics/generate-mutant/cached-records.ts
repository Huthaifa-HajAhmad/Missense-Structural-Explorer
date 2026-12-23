/**
 * The two working copies of a cached mutant result. `response` also carries transient statuses and
 * errors; `persisted` takes only what may be written back to the long-lived cache.
 */
import { writeMutantToCache } from "../../../services/stability/biophysics.ts";
import { type FoldXResult } from "../../state.ts";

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

export function persistRecord({ cacheKey, persisted }: CachedRecords): void {
  writeMutantToCache(cacheKey, cloneCachedRecord(persisted));
}
