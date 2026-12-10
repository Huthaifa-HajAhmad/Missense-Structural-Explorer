/**
 * ensembl-protein-sequence.ts — Cached Ensembl protein sequence lookup by versioned `ENSP` ID.
 *
 * Extracted from `protein-numbering.ts` so `sequence-isoform-proof.ts` and `protein-numbering.ts`
 * both depend on this leaf module instead of forming a runtime cycle through `coordinate-resolver.ts`.
 */
import { LRUCache } from "lru-cache";
import { fetchWithRetry } from "../infra/http-client.ts";
import { defaultCacheRegistry } from "../infra/cache.ts";

/** Ensembl protein sequences by `ID.version`; a release's sequence for a version never changes. */
const ensemblProteinSequenceCache = new LRUCache<string, { seq: string | null }>({
  max: 1_000,
  ttl: 30 * 24 * 60 * 60 * 1000,
});
// Registered so `clearAllCaches` and the cache diagnostics see it like every other provider cache.
defaultCacheRegistry.registerCache("ensemblProteinSequenceCache", ensemblProteinSequenceCache, { ttlDesc: "30d" });

/**
 * The current protein sequence of an Ensembl protein, or `null` when Ensembl does not serve the
 * requested version (a retired id, or a version other than the current one — whose sequence may
 * differ, so it must not be numbered against today's).
 */
export async function fetchEnsemblProteinSequence(
  accession: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const cacheKey = accession.toUpperCase();
  const cached = ensemblProteinSequenceCache.get(cacheKey);
  if (cached) return cached.seq;
  const seq = await fetchEnsemblProteinSequenceUncached(accession, signal);
  ensemblProteinSequenceCache.set(cacheKey, { seq });
  return seq;
}

async function fetchEnsemblProteinSequenceUncached(
  accession: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const [id, version] = accession.toUpperCase().split(".");
  const response = await fetchWithRetry(
    `https://rest.ensembl.org/sequence/id/${encodeURIComponent(id)}?type=protein;content-type=application/json`,
    {
      headers: { Accept: "application/json" },
      timeout: 15000,
      ...(signal ? { signal } : {}),
    },
  );
  if (response.status === 400 || response.status === 404) return null;
  if (!response.ok) throw new Error(`Ensembl sequence lookup failed with status ${response.status}`);
  const data = (await response.json()) as { seq?: string; version?: number };
  if (!data?.seq) return null;
  if (version && String(data.version) !== version) return null;
  return data.seq.toUpperCase();
}
