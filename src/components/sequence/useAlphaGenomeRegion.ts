import { useEffect, useMemo, useRef, useState } from "react";
import { useApiClient } from "../../apiClient";
import type { AlphaGenomeRegionSaturationResponse, AlphaGenomeSaturationPosition } from "../../shared/contracts";
import { buildSaturationRegion, type SaturationRegion } from "../../shared/alphagenomeRegion";
import { complementBase, translateCodon } from "../../shared/landscapeEvidence";

export interface AlphaGenomeRegionInput {
  chrom?: string | null;
  genomicPos?: number | null;
  spliceProximity?: any;
}

export interface AlphaGenomeRegionState {
  params: SaturationRegion | null;
  data: AlphaGenomeRegionSaturationResponse | null;
  /** In flight, or the frame between an interval resolving and its request starting. */
  pending: boolean;
  error: string | null;
  reload: () => void;
}

const MAX_REGION_CLIENT_CACHE_ENTRIES = 24;

interface RegionInFlightEntry {
  controller: AbortController;
  waiters: number;
  promise: Promise<AlphaGenomeRegionSaturationResponse>;
}

const regionClientCache = new Map<string, AlphaGenomeRegionSaturationResponse>();
const regionInFlight = new Map<string, RegionInFlightEntry>();
let cachedFetchRef: typeof globalThis.fetch | undefined;

function ensureFetchScopedCaches(): void {
  if (cachedFetchRef !== globalThis.fetch) {
    regionClientCache.clear();
    regionInFlight.clear();
    cachedFetchRef = globalThis.fetch;
  }
}

function isCacheableRegionResponse(json: AlphaGenomeRegionSaturationResponse | null | undefined): json is AlphaGenomeRegionSaturationResponse {
  return Boolean(json && (json.status === "live" || Boolean(json.message?.includes("not indexed"))));
}

function readRegionClientCache(key: string): AlphaGenomeRegionSaturationResponse | undefined {
  if (!regionClientCache.has(key)) return undefined;
  const hit = regionClientCache.get(key)!;
  regionClientCache.delete(key);
  regionClientCache.set(key, hit);
  return hit;
}

function writeRegionClientCache(key: string, value: AlphaGenomeRegionSaturationResponse): void {
  if (regionClientCache.has(key)) {
    regionClientCache.delete(key);
  } else if (regionClientCache.size >= MAX_REGION_CLIENT_CACHE_ENTRIES) {
    const oldestKey = regionClientCache.keys().next().value;
    if (oldestKey !== undefined) regionClientCache.delete(oldestKey);
  }
  regionClientCache.set(key, value);
}

/**
 * One AlphaGenome region query shared by the codon-aligned lane in the focus grid and the exon
 * panel, keyed to the genomic interval (not the fetch closure: a token refresh must not re-issue a
 * 5 kb request).
 */
export function useAlphaGenomeRegion({ chrom, genomicPos, spliceProximity }: AlphaGenomeRegionInput): AlphaGenomeRegionState {
  const { fetchWithAuth, apiClient } = useApiClient();
  const fetchRef = useRef(fetchWithAuth);
  fetchRef.current = fetchWithAuth;
  const lastReloadKeyRef = useRef(0);
  const [data, setData] = useState<AlphaGenomeRegionSaturationResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const credScope = `${apiClient?.settings?.alphagenomeApiKey ?? ""}|${apiClient?.settings?.alphagenomeApiUrl ?? ""}`;

  // Keyed on the interval's values, not on `spliceProximity`'s identity: the pipeline rebuilds that
  // object on every state update, and a new identity must not re-issue a 5 kb query.
  const built = buildSaturationRegion({
    chrom: chrom || spliceProximity?.chrom,
    genomicPos,
    exonStart: spliceProximity?.exonStart,
    exonEnd: spliceProximity?.exonEnd,
    exonNumber: spliceProximity?.exonNumber,
    strand: spliceProximity?.strand,
    transcriptId: spliceProximity?.transcriptId
  });
  const paramsKey = built ? JSON.stringify(built) : "";
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const params = useMemo(() => built, [paramsKey]);

  useEffect(() => {
    ensureFetchScopedCaches();
    const isManualReload = reloadKey !== lastReloadKeyRef.current;
    lastReloadKeyRef.current = reloadKey;

    if (!params) {
      setData(null);
      setError(null);
      setLoading(false);
      return;
    }

    const cacheKey = `${credScope}::${paramsKey}`;
    if (isManualReload) {
      regionClientCache.delete(cacheKey);
    } else {
      const cached = readRegionClientCache(cacheKey);
      if (cached) {
        setData(cached);
        setError(null);
        setLoading(false);
        return;
      }
    }

    let active = true;
    let settled = false;
    let released = false;
    setData(null);
    setLoading(true);
    setError(null);

    const existing = regionInFlight.get(cacheKey);
    let entry: RegionInFlightEntry;
    if (existing && !existing.controller.signal.aborted) {
      existing.waiters += 1;
      entry = existing;
    } else {
      const sharedController = new AbortController();
      const promise = (async () => {
        const response = await fetchRef.current("/api/v1/alphagenome/region-saturation", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(params),
          signal: sharedController.signal
        });
        if (!response.ok) throw new Error(`Server returned ${response.status}: ${response.statusText}`);
        const json: AlphaGenomeRegionSaturationResponse = await response.json();
        if (!sharedController.signal.aborted && isCacheableRegionResponse(json)) {
          writeRegionClientCache(cacheKey, json);
        }
        return json;
      })();
      const created: RegionInFlightEntry = { controller: sharedController, waiters: 1, promise };
      regionInFlight.set(cacheKey, created);
      const cleanupFlight = () => {
        if (regionInFlight.get(cacheKey) === created) regionInFlight.delete(cacheKey);
      };
      void promise.then(cleanupFlight, cleanupFlight);
      entry = created;
    }

    const releaseWaiter = (fromCleanup: boolean) => {
      if (released) return;
      released = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (fromCleanup && !settled && entry.waiters === 0) {
        if (regionInFlight.get(cacheKey) === entry) regionInFlight.delete(cacheKey);
        entry.controller.abort();
      }
    };

    void (async () => {
      try {
        const json = await entry.promise;
        settled = true;
        if (active && !entry.controller.signal.aborted) setData(json);
      } catch (err: any) {
        settled = true;
        if (active && err?.name !== "AbortError" && !entry.controller.signal.aborted) {
          console.warn("[AlphaGenome region] Query failed:", err);
          setError(err?.message || "Failed to load regional AlphaGenome data");
        }
      } finally {
        releaseWaiter(false);
        if (active) setLoading(false);
      }
    })();

    return () => {
      active = false;
      releaseWaiter(true);
    };
  }, [params, paramsKey, credScope, reloadKey]);

  return {
    params,
    data,
    pending: loading || (params !== null && data === null && error === null),
    error,
    reload: () => setReloadKey((k) => k + 1)
  };
}

export interface CodonNucleotide {
  /** Genomic (+ strand) position and data. */
  position: AlphaGenomeSaturationPosition;
  /** Reference base on the coding strand. */
  codingRef: string;
}

/**
 * Residue → its three nucleotides in codon order, on the coding strand. Only complete codons are
 * returned; a codon split by an exon edge the region does not cover is left out rather than drawn
 * with a missing base.
 */
export function codonsByResidue(
  positions: AlphaGenomeSaturationPosition[] | undefined,
  strand: "+" | "-" | null | undefined
): Map<number, CodonNucleotide[]> {
  const out = new Map<number, CodonNucleotide[]>();
  const byResidue = new Map<number, AlphaGenomeSaturationPosition[]>();
  for (const p of positions ?? []) {
    if (typeof p.codonIndex !== "number" || typeof p.codonPosition !== "number") continue;
    const list = byResidue.get(p.codonIndex) ?? [];
    list.push(p);
    byResidue.set(p.codonIndex, list);
  }
  for (const [residue, list] of byResidue) {
    const sorted = [...list].sort((a, b) => (a.codonPosition ?? 0) - (b.codonPosition ?? 0));
    if (sorted.length !== 3 || sorted.some((p, i) => p.codonPosition !== i + 1)) continue;
    out.set(
      residue,
      sorted.map((position) => ({ position, codingRef: strand === "-" ? complementBase(position.ref) : position.ref }))
    );
  }
  return out;
}

/**
 * Keep only codons that translate to the residue drawn above them. AlphaGenome numbers codons on
 * its own transcript; a numbering mismatch must show as a gap, never as bases under the wrong
 * residue (which would also mis-hatch the heatmap's SNV reachability).
 */
export function alignCodonsToSequence(
  codons: Map<number, CodonNucleotide[]>,
  sequence: string
): { codons: Map<number, CodonNucleotide[]>; mismatches: number } {
  const kept = new Map<number, CodonNucleotide[]>();
  let mismatches = 0;
  for (const [pos, nts] of codons) {
    if (translateCodon(nts.map((n) => n.codingRef).join("")) === sequence[pos - 1]) kept.set(pos, nts);
    else mismatches++;
  }
  return { codons: kept, mismatches };
}
