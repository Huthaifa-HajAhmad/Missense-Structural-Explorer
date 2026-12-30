/**
 * ensembl-protein-sequence.ts — Cached Ensembl protein sequence lookup by versioned `ENSP` ID.
 *
 * Extracted from `protein-numbering.ts` so `sequence-isoform-proof.ts` and `protein-numbering.ts`
 * both depend on this leaf module instead of forming a runtime cycle through `coordinate-resolver.ts`.
 */
import { LRUCache } from "lru-cache";
import { fetchWithRetry } from "../infra/http-client.ts";
import { defaultCacheRegistry } from "../infra/cache.ts";
import { sharedFlight, type SharedFlights } from "../infra/shared-flight.ts";

/** Ensembl protein sequences by `ID.version`; a release's sequence for a version never changes. */
const ensemblProteinSequenceCache = new LRUCache<string, { seq: string | null }>({
  max: 1_000,
  ttl: 30 * 24 * 60 * 60 * 1000,
});
const flights: SharedFlights<string | null> = new Map();
let clearEpoch = 0;

// Registered so `clearAllCaches` and the cache diagnostics see it like every other provider cache.
defaultCacheRegistry.registerCache("ensemblProteinSequenceCache", ensemblProteinSequenceCache, { ttlDesc: "30d" });
defaultCacheRegistry.onClear(() => {
  clearEpoch += 1;
  flights.clear();
  ensemblProteinSequenceCache.clear();
});

/**
 * The current protein sequence of an Ensembl protein, or `null` when Ensembl does not serve the
 * requested version (a retired id, or a version other than the current one — whose sequence may
 * differ, so it must not be numbered against today's).
 */
export async function fetchEnsemblProteinSequence(
  accession: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const cacheKey = accession.trim().toUpperCase();
  const cached = ensemblProteinSequenceCache.get(cacheKey);
  if (cached) return cached.seq;
  return sharedFlight(
    flights,
    cacheKey,
    async () => {
      const epoch = clearEpoch;
      const { seq, cacheable } = await fetchEnsemblProteinSequenceUncached(cacheKey);
      if (cacheable && epoch === clearEpoch) {
        ensemblProteinSequenceCache.set(cacheKey, { seq });
      }
      return seq;
    },
    { signal },
  );
}

async function fetchEnsemblProteinSequenceUncached(
  accession: string,
): Promise<{ seq: string | null; cacheable: boolean }> {
  const [id, version] = accession.split(".");
  const response = await fetchWithRetry(
    `https://rest.ensembl.org/sequence/id/${encodeURIComponent(id)}?type=protein;content-type=application/json`,
    {
      headers: { Accept: "application/json" },
      timeout: 15000,
    },
  );
  if (response.status === 400 || response.status === 404) return { seq: null, cacheable: true };
  if (!response.ok) throw new Error(`Ensembl sequence lookup failed with status ${response.status}`);
  const data = (await response.json()) as { seq?: unknown; version?: unknown };
  if (typeof data?.seq !== "string" || data.seq.length === 0) return { seq: null, cacheable: false };
  if (version) {
    if (typeof data.version !== "number" || !Number.isFinite(data.version)) return { seq: null, cacheable: false };
    if (String(data.version) !== version) return { seq: null, cacheable: true };
  }
  return { seq: data.seq.toUpperCase(), cacheable: true };
}
