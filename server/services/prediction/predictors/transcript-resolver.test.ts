/**
 * transcript-resolver.test.ts — the rung's retry budget, not the pipeline's.
 *
 * `getTranscriptsForProtein` sits on the critical path of EVERY locus-dependent source: the gnomAD
 * frequency and constraint fetches, the local population lookup and the conservation composite all
 * start only after the locus promise settles. A rung that takes the http-client's default 3
 * attempts (10 s each, with backoff — ~33 s worst case) can consume the whole 45 s core budget by
 * itself, which is how the FGFR3 p.Gly380Arg run (2026-11-08) expired every locus-dependent source
 * while gnomAD answered its query in 155–285 ms. Two attempts bound the rung to ~21 s and keep the
 * single flaky 5xx surviving a retry.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import {
  clearTranscriptMappingCache,
  getTranscriptsForProtein,
  transcriptMappingCache,
} from "./transcript-resolver.ts";
import { clearUniprotEntryJsonCache } from "../../external-api/uniprot.ts";

const fetchImpl = vi.fn();

describe("getTranscriptsForProtein — the rung does not eat the caller's budget", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", (...args: unknown[]) => fetchImpl(...args));
  });

  afterEach(() => {
    fetchImpl.mockReset();
    vi.unstubAllGlobals();
  });

  /**
   * A SLOW refusal (past the 1 s fast-refusal cutoff) is the shape that gets retried. Asserting on
   * the call count through the REAL fetchWithRetry is what pins the retry policy: a mocked client
   * would only restate the number in the argument list.
   */
  it("stops after two attempts when the provider answers slowly and badly", async () => {
    const { getTranscriptsForProtein, transcriptMappingCache } = await import("./transcript-resolver.ts");
    const { clearUniprotEntryJsonCache } = await import("../../external-api/uniprot.ts");
    transcriptMappingCache.clear();
    clearUniprotEntryJsonCache();
    const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    fetchImpl.mockImplementation(async () => {
      await delay(1100); // past FAST_REFUSAL_MS, so this shape is the retried one
      return { ok: false, status: 500, headers: new Map() };
    });

    const mapping = await getTranscriptsForProtein("Q9Y305");

    expect(mapping.refseqId).toBeNull();
    expect(mapping.ensemblId).toBeNull();
    expect(fetchImpl.mock.calls.length).toBeLessThanOrEqual(2);
  }, 40_000);

  it("does not negative-cache transient errors on the unreviewed fallback lookup", async () => {
    const { getTranscriptsForProtein, transcriptMappingCache } = await import("./transcript-resolver.ts");
    const { clearUniprotEntryJsonCache } = await import("../../external-api/uniprot.ts");
    transcriptMappingCache.clear();
    clearUniprotEntryJsonCache();
    let reviewedLookups = 0;
    fetchImpl.mockImplementation(async (url: string) => {
      if (String(url).includes("reviewed%3Atrue") || String(url).includes("reviewed:true")) {
        reviewedLookups++;
        return { ok: true, status: 200, json: async () => ({ results: [] }), headers: new Map() };
      }
      if (reviewedLookups === 1) {
        return { ok: false, status: 500, headers: new Map() };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: [{
            primaryAccession: "Q9Y999",
            uniProtKBCrossReferences: [{
              database: "MANE-Select",
              id: "ENST00000999999",
              properties: [{ key: "RefSeqNucleotideId", value: "NM_000999.1" }]
            }]
          }]
        }),
        headers: new Map()
      };
    });

    const first = await getTranscriptsForProtein("TRANSIENTGENE");
    expect(first.ensemblId).toBeNull();

    const second = await getTranscriptsForProtein("TRANSIENTGENE");
    expect(second.ensemblId).toBe("ENST00000999999");
    expect(second.refseqId).toBe("NM_000999.1");
    expect(reviewedLookups).toBe(2);
  });

  it("projects only transcript xrefs on reviewed and unreviewed search URLs while preserving canonical isoform and RefSeq fallbacks", async () => {
    transcriptMappingCache.clear();
    clearUniprotEntryJsonCache();
    const expectedProjection = "&format=json&fields=accession,xref_mane-select,xref_ensembl,xref_refseq";
    const requestedUrls: string[] = [];

    fetchImpl.mockImplementation(async (url: string) => {
      const urlStr = String(url);
      requestedUrls.push(urlStr);
      if (urlStr.includes("gene_exact:ACOT9")) {
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({
            results: [{
              primaryAccession: "Q9Y305",
              uniProtKBCrossReferences: [
                { database: "Ensembl", id: "ENST00000379303.8", isoformId: "Q9Y305-4", properties: [] },
                { database: "Ensembl", id: "ENST00000336430.9", isoformId: "Q9Y305-1", properties: [] },
                {
                  database: "MANE-Select",
                  id: "ENST00000379303.8",
                  isoformId: "Q9Y305-4",
                  properties: [{ key: "RefSeqNucleotideId", value: "NM_001037161.3" }],
                },
              ],
            }],
          }),
        };
      }
      if (urlStr.includes("reviewed:true") || urlStr.includes("reviewed%3Atrue")) {
        return { ok: true, status: 200, headers: new Map(), json: async () => ({ results: [] }) };
      }
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        json: async () => ({
          results: [{
            primaryAccession: "A0A123",
            uniProtKBCrossReferences: [
              { database: "Ensembl", id: "ENST00000444444.2", isoformId: "A0A123-2", properties: [] },
              { database: "Ensembl", id: "ENST00000111111.5", isoformId: "A0A123-1", properties: [] },
              {
                database: "RefSeq",
                id: "NP_001111.1",
                properties: [{ key: "NucleotideSequenceId", value: "NM_001111.2" }],
              },
            ],
          }],
        }),
      };
    });

    const mapping = await getTranscriptsForProtein("ACOT9");
    expect(requestedUrls[0]).toContain("reviewed:true");
    expect(requestedUrls[0]).toContain(expectedProjection);
    expect(requestedUrls[0]).not.toContain("size=1");
    expect(mapping).toEqual({
      refseqId: "NM_001037161.3",
      ensemblId: "ENST00000379303.8",
      canonicalEnsemblId: "ENST00000336430.9",
      isManeSelect: true,
    });

    const fallbackMapping = await getTranscriptsForProtein("UNREVPROJ");
    expect(requestedUrls).toHaveLength(3);
    expect(requestedUrls[1]).toContain("reviewed:true");
    expect(requestedUrls[1]).toContain(expectedProjection);
    expect(requestedUrls[1]).not.toContain("size=1");
    expect(requestedUrls[2]).not.toContain("reviewed:true");
    expect(requestedUrls[2]).toContain(expectedProjection);
    expect(requestedUrls[2]).not.toContain("size=1");
    expect(fallbackMapping).toEqual({
      refseqId: "NM_001111.2",
      ensemblId: "ENST00000111111.5",
      canonicalEnsemblId: "ENST00000111111.5",
      isManeSelect: false,
    });
  });

  it("coalesces concurrent cold lookups across trimmed keys and isolates caller and cached object mutations", async () => {
    transcriptMappingCache.clear();
    clearUniprotEntryJsonCache();

    fetchImpl.mockImplementation(async () => {
      await Promise.resolve();
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        json: async () => ({
          results: [{
            primaryAccession: "P42771",
            uniProtKBCrossReferences: [
              { database: "Ensembl", id: "ENST00000304494.9", isoformId: "P42771-1", properties: [] },
              {
                database: "MANE-Select",
                id: "ENST00000304494.9",
                properties: [{ key: "RefSeqNucleotideId", value: "NM_000077.5" }],
              },
            ],
          }],
        }),
      };
    });

    const [first, second] = await Promise.all([
      getTranscriptsForProtein("CDKN2A"),
      getTranscriptsForProtein(" CDKN2A "),
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(transcriptMappingCache.get("CDKN2A")).toEqual({
      refseqId: "NM_000077.5",
      ensemblId: "ENST00000304494.9",
      canonicalEnsemblId: "ENST00000304494.9",
      isManeSelect: true,
    });
    expect(first).not.toBe(second);
    expect(first).not.toBe(transcriptMappingCache.get("CDKN2A"));

    first.ensemblId = "MUTATED_CALLER_1";
    first.refseqId = "MUTATED_NM";
    expect(second.ensemblId).toBe("ENST00000304494.9");
    expect(second.refseqId).toBe("NM_000077.5");
    expect(transcriptMappingCache.get("CDKN2A")?.ensemblId).toBe("ENST00000304494.9");

    const warm1 = await getTranscriptsForProtein("CDKN2A");
    warm1.ensemblId = "MUTATED_WARM";
    const warm2 = await getTranscriptsForProtein(" CDKN2A ");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(warm2.ensemblId).toBe("ENST00000304494.9");
    expect(transcriptMappingCache.get("CDKN2A")?.ensemblId).toBe("ENST00000304494.9");

    fetchImpl.mockReset();
    transcriptMappingCache.clear();
    fetchImpl.mockImplementation(async (url: string) => {
      await Promise.resolve();
      const urlStr = String(url);
      if (urlStr.includes("reviewed:true") || urlStr.includes("reviewed%3Atrue")) {
        return { ok: true, status: 200, headers: new Map(), json: async () => ({ results: [] }) };
      }
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        json: async () => ({
          results: [{
            primaryAccession: "A0A888",
            uniProtKBCrossReferences: [
              { database: "Ensembl", id: "ENST00000888888.1", isoformId: "A0A888-1", properties: [] },
            ],
          }],
        }),
      };
    });

    const [u1, u2] = await Promise.all([
      getTranscriptsForProtein("UNREVCOALESCE"),
      getTranscriptsForProtein(" UNREVCOALESCE "),
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(u1.ensemblId).toBe("ENST00000888888.1");
    expect(u2.ensemblId).toBe("ENST00000888888.1");
    expect(u1).not.toBe(u2);
  });

  it("drops stale in-flight cache writes across clearTranscriptMappingCache and preserves 404-only negative caching", async () => {
    clearTranscriptMappingCache();
    clearUniprotEntryJsonCache();

    let markStarted!: () => void;
    const fetchStarted = new Promise<void>(resolve => { markStarted = resolve; });
    let releaseInFlight!: () => void;
    const inFlightGate = new Promise<void>(resolve => { releaseInFlight = resolve; });

    fetchImpl.mockImplementationOnce(async () => {
      markStarted();
      await inFlightGate;
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        json: async () => ({
          results: [{
            primaryAccession: "Q11122",
            uniProtKBCrossReferences: [{
              database: "MANE-Select",
              id: "ENST00000111222",
              properties: [{ key: "RefSeqNucleotideId", value: "NM_000111.1" }],
            }],
          }],
        }),
      };
    });

    const inFlight = getTranscriptsForProtein("STALEGENE");
    await fetchStarted;
    clearTranscriptMappingCache();
    releaseInFlight();

    const staleCallerResult = await inFlight;
    expect(staleCallerResult.ensemblId).toBe("ENST00000111222");
    expect(staleCallerResult.refseqId).toBe("NM_000111.1");
    expect(transcriptMappingCache.has("STALEGENE")).toBe(false);

    fetchImpl.mockImplementationOnce(async () => ({
      ok: true,
      status: 200,
      headers: new Map(),
      json: async () => ({
        results: [{
          primaryAccession: "Q33344",
          uniProtKBCrossReferences: [{
            database: "MANE-Select",
            id: "ENST00000333444",
            properties: [{ key: "RefSeqNucleotideId", value: "NM_000333.2" }],
          }],
        }],
      }),
    }));

    const fresh = await getTranscriptsForProtein("STALEGENE");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fresh.ensemblId).toBe("ENST00000333444");
    expect(transcriptMappingCache.has("STALEGENE")).toBe(true);

    clearTranscriptMappingCache();
    fetchImpl.mockResolvedValue({ ok: false, status: 429, headers: new Map() });
    expect(await getTranscriptsForProtein("ERRGENE")).toEqual({ refseqId: null, ensemblId: null });
    expect(transcriptMappingCache.has("ERRGENE")).toBe(false);

    fetchImpl.mockResolvedValue({ ok: false, status: 503, headers: new Map() });
    expect(await getTranscriptsForProtein("ERRGENE")).toEqual({ refseqId: null, ensemblId: null });
    expect(transcriptMappingCache.has("ERRGENE")).toBe(false);

    fetchImpl.mockResolvedValue({ ok: false, status: 404, headers: new Map() });
    expect(await getTranscriptsForProtein("ERRGENE")).toEqual({ refseqId: null, ensemblId: null });
    expect(transcriptMappingCache.get("ERRGENE")).toEqual({ refseqId: null, ensemblId: null });
  });
});
