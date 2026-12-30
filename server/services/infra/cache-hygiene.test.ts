/**
 * WP-I2 cache hygiene: only a definitive "not found" is negatively cached (never a 429, a 5xx, a
 * timeout or an empty 200), keys carry no credential, and the expensive remote calls make one upstream
 * call for concurrent callers. The client's notice is tested in
 * `src/hooks/__tests__/useStaleDataNotice.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetHostStateForTests, setBackoffScaleForTests } from "./http-client.ts";
import { bestPdbCache, popEveOnlineCache, refseqCache } from "./cache.ts";
import { geminiCredentialSegment } from "./cache-keys.ts";
import { getTranscriptsForProtein, transcriptMappingCache } from "../prediction/predictors/transcript-resolver.ts";
import { clearPopEveFileCache } from "../prediction/predictors/popeve-files.ts";
import { fetchPopEVEScoreOnline, getRefSeqForProtein } from "../prediction/predictors/popeve-resolver.ts";
import { fetchBestPdbStructure } from "../structure/structure-fetcher.ts";
import { fetchStringInteractionsWithStatus } from "../external-api/string.ts";
import { clearSpliceAiCache, fetchSpliceAiBroadOutcome } from "../external-api/spliceai_broad.ts";
import { clearUniprotEntryJsonCache, fetchDisplayedIsoformId, fetchUniprotEntryJson, fetchUniprotSequence } from "../external-api/uniprot.ts";
import { sharedFlight, type SharedFlights } from "./shared-flight.ts";
import { clearJapanFoldCache } from "../external-api/japanfold-client.ts";
import { AnalysisDatabase } from "./analysis-db.ts";
import { newCacheScope, runInCacheScope } from "./cache-scope.ts";
import { persistVariantAnalysisPayload } from "../orchestration/payload-assembler.ts";
import { LRUCache } from "lru-cache";

const respond = (body: unknown, status = 200) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

let fetchSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  setBackoffScaleForTests(0);
  resetHostStateForTests();
  transcriptMappingCache.clear();
  clearUniprotEntryJsonCache();
  refseqCache.clear();
  popEveOnlineCache.clear();
  clearPopEveFileCache();
  bestPdbCache.clear();
  clearSpliceAiCache();
  clearJapanFoldCache();
});

afterEach(() => {
  fetchSpy?.mockRestore();
  vi.restoreAllMocks();
  setBackoffScaleForTests(1);
});

describe("negative caching only for a definitive not-found", () => {
  it("transcript resolver: a 429 or a 403 is asked again, a 404 is remembered", async () => {
    // The shared client throws after retrying a 429 or 5xx, and returns any other refusal.
    fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(respond("slow down", 429));
    await getTranscriptsForProtein("P04637");
    expect(transcriptMappingCache.has("P04637")).toBe(false);
    fetchSpy.mockResolvedValue(respond("forbidden", 403));
    await getTranscriptsForProtein("P04637");
    expect(transcriptMappingCache.has("P04637")).toBe(false);

    fetchSpy.mockResolvedValue(respond("gone", 404));
    await getTranscriptsForProtein(" P04637 ");
    expect(transcriptMappingCache.get("P04637")).toEqual({ refseqId: null, ensemblId: null });
  });

  it("transcript resolver: a network error is not remembered", async () => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
    await getTranscriptsForProtein("P04637");
    expect(transcriptMappingCache.has("P04637")).toBe(false);
  });

  it("a UniProt payload of an unexpected shape is asked again, not a thrown parse error", async () => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(respond({ uniProtKBCrossReferences: "not an array" }));
    expect(await getRefSeqForProtein("P04637")).toBeNull();
    expect(refseqCache.has("P04637")).toBe(false);
  });

  it("popEVE RefSeq: a 503 is asked again, a 404 is remembered", async () => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(respond("busy", 503));
    expect(await getRefSeqForProtein("P04637")).toBeNull();
    expect(refseqCache.has("P04637")).toBe(false);
    fetchSpy.mockResolvedValue(respond("forbidden", 403));
    expect(await getRefSeqForProtein("P04637")).toBeNull();
    expect(refseqCache.has("P04637")).toBe(false);

    fetchSpy.mockResolvedValue(respond("gone", 404));
    expect(await getRefSeqForProtein("P04637")).toBeNull();
    expect(refseqCache.has("P04637")).toBe(true);
  });

  it("popEVE score: an unanswered RefSeq lookup or a 5xx file fetch is not remembered", async () => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(respond("busy", 503));
    await fetchPopEVEScoreOnline("P04637", "R273H");
    expect(popEveOnlineCache.has("P04637_R273H")).toBe(false);

    refseqCache.set("P04637", "NP_000537.3");
    await fetchPopEVEScoreOnline("P04637", "R273H");
    expect(popEveOnlineCache.has("P04637_R273H")).toBe(false);

    fetchSpy.mockResolvedValue(respond("missing", 404));
    await fetchPopEVEScoreOnline("P04637", "R273H");
    expect(popEveOnlineCache.has("P04637_R273H")).toBe(true);
  });

  it("popEVE score: a thrown error is not remembered", async () => {
    refseqCache.set("P04637", "NP_000537.3");
    fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
    await fetchPopEVEScoreOnline("P04637", "R273H");
    expect(popEveOnlineCache.has("P04637_R273H")).toBe(false);
  });

  it("PDBe best structures: a 500 is asked again, a 404 is remembered", async () => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(respond("oops", 500));
    // An unanswered query now REPORTS itself rather than resolving empty, so the run can record
    // `error` instead of "no experimental structure"; it is still not remembered.
    await expect(fetchBestPdbStructure("P04637", 273)).rejects.toThrow();
    expect(bestPdbCache.has("P04637:273")).toBe(false);
    fetchSpy.mockResolvedValue(respond("forbidden", 403));
    await expect(fetchBestPdbStructure("P04637", 273)).rejects.toThrow();
    expect(bestPdbCache.has("P04637:273")).toBe(false);

    fetchSpy.mockResolvedValue(respond({}, 404));
    await fetchBestPdbStructure("P04637", 273);
    expect(bestPdbCache.has("P04637:273")).toBe(true);
  });

  it("STRING: a failure is not written to L1", async () => {
    const l1 = new LRUCache<string, any>({ max: 10 });
    fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(respond("busy", 429));
    const out = await fetchStringInteractionsWithStatus("TP53", { l1Cache: l1, bypassSqlite: true });
    expect(out.status).toBe("failed");
    expect(l1.size).toBe(0);
  });

  it("SpliceAI: a 429 is asked again; a refused coordinate is remembered", async () => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(respond({ error: "slow down" }, 429));
    const ask = () => fetchSpliceAiBroadOutcome("1", 25484258, "G", "A");
    expect((await ask()).failure?.kind).toBe("rate-limited");
    expect((await ask()).failure?.kind).toBe("rate-limited");
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // An unreadable body is not a fact about the variant either.
    fetchSpy.mockImplementation(async () => respond({ scores: "nonsense" }, 200));
    expect((await ask()).failure?.kind).toBe("unreadable");
    expect((await ask()).failure?.kind).toBe("unreadable");
    expect(fetchSpy).toHaveBeenCalledTimes(4);

    fetchSpy.mockResolvedValue(respond({ error: "REF does not match" }, 400));
    expect((await ask()).failure?.kind).toBe("coordinate-rejected");
    expect((await ask()).failure?.kind).toBe("coordinate-rejected");
    expect(fetchSpy).toHaveBeenCalledTimes(5);
  });

  it("UniProt: an empty FASTA body is neither cached nor served", async () => {
    const l1 = new LRUCache<string, any>({ max: 10 });
    fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(respond("", 200));
    expect(await fetchUniprotSequence("Q00000", { l1Cache: l1, bypassSqlite: true })).toBe("");
    expect(l1.size).toBe(0);
  });

  it("UniProt: a 200 that is not an entry is not cached as 'no displayed isoform'", async () => {
    const l1 = new LRUCache<string, any>({ max: 10 });
    fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(respond({}, 200));
    await expect(fetchDisplayedIsoformId("Q00000", { l1Cache: l1, bypassSqlite: true })).rejects.toThrow(/no entry/);
    expect(l1.size).toBe(0);

    fetchSpy.mockResolvedValue(respond({ primaryAccession: "P04637", comments: [] }, 200));
    expect(await fetchDisplayedIsoformId("P04637", { l1Cache: l1, bypassSqlite: true })).toBeUndefined();
    expect(l1.size).toBe(1);
  });
});

describe("no credential in a cache key", () => {
  it("names whether a Gemini key was used, never which", () => {
    expect(geminiCredentialSegment("AIza-one")).toBe("key:any");
    expect(geminiCredentialSegment("AIza-two")).toBe("key:any");
    expect(geminiCredentialSegment(undefined)).toBe("key:none");
    expect(geminiCredentialSegment("")).toBe("key:none");
  });
});

describe("one upstream call for concurrent callers", () => {
  it("sharedFlight: two concurrent calls share one upstream flight, and a lingerIf-passing result is joined", async () => {
    const flights: SharedFlights<string | null> = new Map();
    const run = vi.fn(async (id: string) => id);
    const [a, b] = await Promise.all([
      sharedFlight(flights, "k1", () => run("J1"), { lingerMs: 5_000, lingerIf: v => v !== null }),
      sharedFlight(flights, "k1", () => run("J1"), { lingerMs: 5_000, lingerIf: v => v !== null }),
    ]);
    expect([a, b]).toEqual(["J1", "J1"]);
    expect(await sharedFlight(flights, "k1", () => run("J2"), { lingerMs: 5_000, lingerIf: v => v !== null })).toBe("J1");
    expect(run).toHaveBeenCalledTimes(1);
    await sharedFlight(flights, "k2", () => run("J3"), { lingerMs: 5_000, lingerIf: v => v !== null });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("sharedFlight: a null result that fails lingerIf is not reused", async () => {
    const flights: SharedFlights<string | null> = new Map();
    const run = vi.fn<() => Promise<string | null>>().mockResolvedValueOnce(null).mockResolvedValueOnce("J2");
    expect(await sharedFlight(flights, "k1", run, { lingerMs: 5_000, lingerIf: v => v !== null })).toBeNull();
    expect(await sharedFlight(flights, "k1", run, { lingerMs: 5_000, lingerIf: v => v !== null })).toBe("J2");
  });

  it("sharedFlight: one caller cancelling does not cancel the flight for another", async () => {
    let release!: (v: string) => void;
    const flights: SharedFlights<string> = new Map();
    const run = vi.fn(() => new Promise<string>(r => (release = r)));
    const ctrl = new AbortController();
    const quitter = sharedFlight(flights, "k1", run, { signal: ctrl.signal });
    const stayer = sharedFlight(flights, "k1", run);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    ctrl.abort();
    await expect(quitter).rejects.toThrow();
    release("J3");
    expect(await stayer).toBe("J3");
  });

  it("SpliceAI: concurrent identical lookups make one call", async () => {
    let release!: (r: Response) => void;
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise<Response>(r => (release = r)));
    const p1 = fetchSpliceAiBroadOutcome("1", 25484258, "G", "A");
    const p2 = fetchSpliceAiBroadOutcome("1", 25484258, "G", "A");
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    release(respond({ error: "busy" }, 503));
    await Promise.all([p1, p2]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe("review 5 fixes", () => {
  it("popEVE: the bucket's 403 AccessDenied for a missing file is remembered; another 403 is not", async () => {
    refseqCache.set("P04637", "NP_000537.3");
    const s3Missing = '<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>';
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => respond("forbidden for other reasons", 403));
    await fetchPopEVEScoreOnline("P04637", "R273H");
    expect(popEveOnlineCache.has("P04637_R273H")).toBe(false);
    // The missing file sends the lookup to the gene's other isoforms; UniProt then has no entry.
    fetchSpy.mockImplementation(async (input: any) =>
      String(input).includes("rest.uniprot.org") ? respond("gone", 404) : respond(s3Missing, 403));
    await fetchPopEVEScoreOnline("P04637", "R273H");
    expect(popEveOnlineCache.has("P04637_R273H")).toBe(true);
  });

  it("SpliceAI: the request spells the contig the way the cache key does", async () => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => respond({ error: "x" }, 400));
    await fetchSpliceAiBroadOutcome("chrx", 100, "G", "A");
    expect(String(fetchSpy.mock.calls[0][0])).toContain("variant=chrX-100-G-A");
  });

  it("an analysis built from stale data is answered but not saved", async () => {
    AnalysisDatabase.resetInstance(":memory:");
    const save = vi.spyOn(AnalysisDatabase.getInstance(), "saveVariantAnalysisAsync").mockResolvedValue(undefined as any);
    const context = { gene: "TP53", variant: "R273H", uniprotId: "P04637", pos: 273, wildType: "Arg", mutant: "His", acmgWeighting: "standard" } as any;
    const scope = newCacheScope();
    scope.stale.push({ source: "UniProt FASTA", hosts: ["rest.uniprot.org"], busy: false, ageSec: 60 });
    await runInCacheScope(scope, () => persistVariantAnalysisPayload(context, {}, null));
    expect(save).not.toHaveBeenCalled();
    await runInCacheScope(newCacheScope(), () => persistVariantAnalysisPayload(context, {}, null));
    expect(save).toHaveBeenCalledTimes(1);
  });
});

describe("popEVE RefSeq: the displayed isoform, not the first cross-reference", () => {
  // GATA4 lists the alternative NP_001295022.1 before the displayed sequence NP_002043.2.
  const gata4Entry = () => ({
    uniProtKBCrossReferences: [
      { database: "RefSeq", id: "NP_001295022.1", isoformId: "P43694-2" },
      { database: "RefSeq", id: "NP_002043.2", isoformId: "P43694-1" },
    ],
    comments: [{ isoforms: [{ isoformIds: ["P43694-1"], isoformSequenceStatus: "Displayed" }] }],
  });
  const body = (entry: unknown) => () => Promise.resolve(respond(entry));

  it("scores GATA4 p.Ser159Cys on the displayed isoform", async () => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(respond(gata4Entry()))
      .mockResolvedValueOnce(respond("mutant,gap frequency,popEVE\nS159C,0.052,-3.376\n"));
    expect(await fetchPopEVEScoreOnline("P43694", "p.Ser159Cys"))
      .toEqual({ score: -3.376, protein: "NP_002043.2", substitution: "S159C", match: "displayed" });
    expect(String(fetchSpy.mock.calls[1][0])).toContain("NP_002043.2.csv");
  });

  it("resolves the accession path from the same isoform data", async () => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(body(gata4Entry()));
    expect(await getRefSeqForProtein("P43694")).toBe("NP_002043.2");
  });

  it("asks for the two fields the mapping needs, not whole entries", async () => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(body({ results: [gata4Entry()] }));
    expect(await getRefSeqForProtein("GATA4")).toBe("NP_002043.2");
    const url = String(fetchSpy.mock.calls[0][0]);
    expect(url).toContain("fields=xref_refseq,cc_alternative_products");
    // size=1 is not a saving: it changed UniProt's ranking and handed back an unreviewed duplicate
    // with no RefSeq at all for GATA4 and GZF1.
    expect(url).not.toContain("size=1");
  });

  it("scans past a search hit with no RefSeq instead of giving up", async () => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(body({ results: [
      { primaryAccession: "E9PKS4", uniProtKBCrossReferences: [], comments: [] },
      gata4Entry(),
    ] }));
    expect(await getRefSeqForProtein("GATA4")).toBe("NP_002043.2");
  });

  it("uses the untagged canonical RefSeq when that is the displayed sequence", async () => {
    // Q3MIW9: the displayed isoform is the canonical one and its only NP_ cross-reference carries no
    // isoform id, so a tagged-only rule dropped a file popEVE actually serves.
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(body({
      primaryAccession: "Q3MIW9",
      uniProtKBCrossReferences: [{ database: "RefSeq", id: "NP_543146.2" }],
      comments: [{ isoforms: [{ isoformIds: ["Q3MIW9-1"], isoformSequenceStatus: "Displayed" }] }],
    }));
    expect(await getRefSeqForProtein("Q3MIW9")).toBe("NP_543146.2");
  });

  it("does not borrow an alternative isoform's file when the displayed one has none", async () => {
    // Q70EL3: the only NP_ is tagged Q70EL3-2 while Q70EL3-1 is displayed, so its numbering is wrong.
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(body({
      primaryAccession: "Q70EL3",
      uniProtKBCrossReferences: [{ database: "RefSeq", id: "NP_987090.2", isoformId: "Q70EL3-2" }],
      comments: [{ isoforms: [{ isoformIds: ["Q70EL3-1"], isoformSequenceStatus: "Displayed" }] }],
    }));
    expect(await getRefSeqForProtein("Q70EL3")).toBeNull();
    expect(refseqCache.get("Q70EL3")).toBeNull();
  });

  it("has no popEVE reading for an XP_-only protein", async () => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(body({
      uniProtKBCrossReferences: [{ database: "RefSeq", id: "XP_011500000.1" }],
      comments: [],
    }));
    expect(await getRefSeqForProtein("P43694")).toBeNull();
  });

  it("falls back to the canonical cross-reference when no isoform is marked displayed", async () => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(body({
      uniProtKBCrossReferences: [
        { database: "RefSeq", id: "NP_001295022.1", isoformId: "P43694-2" },
        { database: "RefSeq", id: "NP_002043.2" },
      ],
      comments: [],
    }));
    expect(await getRefSeqForProtein("P43694")).toBe("NP_002043.2");
  });

  it("remembers a gene with no human entry instead of asking again", async () => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(body({ results: [] }));
    expect(await getRefSeqForProtein("NOTAGENE")).toBeNull();
    expect(refseqCache.get("NOTAGENE")).toBeNull();
    expect(fetchSpy.mock.calls).toHaveLength(1);
  });
});

describe("popEVE read-through from warm uniprotEntryJsonCache", () => {
  const MAIN = "MACLMAAFSVKTWNDRYEHGIPQVSTLMCFAEKWRNDYHP";
  const ISO2 = "MRISLPRAPERDGGVS" + MAIN.slice(5);
  const S3_MISSING = '<?xml version="1.0"?><Error><Code>AccessDenied</Code></Error>';
  const popEveCsv = (seq: string, scores: Record<string, number>) => {
    const rows = [...seq].map((wt, i) => `${wt}${i + 1}A,0.1,${scores[`${wt}${i + 1}A`] ?? ""}`);
    const extra = Object.entries(scores).filter(([k]) => !k.endsWith("A")).map(([k, v]) => `${k},0.1,${v}`);
    return ["mutant,gap frequency,popEVE", ...rows, ...extra].join("\n") + "\n";
  };
  const crossRefs = () => [
    { database: "RefSeq", id: "NP_004906.3", isoformId: "P45844-1" },
    { database: "RefSeq", id: "NP_997057.1", isoformId: "P45844-2" },
  ];
  const fullEntry = () => ({
    primaryAccession: "P45844",
    sequence: { value: MAIN },
    uniProtKBCrossReferences: crossRefs(),
    comments: [{ isoforms: [{ isoformIds: ["P45844-1"], isoformSequenceStatus: "Displayed" }] }],
  });

  it("makes 0 additional rest.uniprot.org calls when uniprotEntryJsonCache holds a full entry", async () => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const url = String(input);
      if (url === "https://rest.uniprot.org/uniprotkb/P45844.json") return respond(fullEntry());
      if (url.includes("NP_997057.1.csv")) return respond(popEveCsv(ISO2, { G31R: -3.032 }));
      return respond(S3_MISSING, 403);
    });

    const seeded = await fetchUniprotEntryJson("P45844");
    expect(seeded.ok).toBe(true);
    const uniprotCallsBefore = fetchSpy.mock.calls.filter(([u]: unknown[]) => String(u).includes("rest.uniprot.org")).length;
    expect(uniprotCallsBefore).toBe(1);

    const hit = await fetchPopEVEScoreOnline("P45844", "p.Gly20Arg");
    expect(hit).toEqual({ score: -3.032, protein: "NP_997057.1", substitution: "G31R", match: "other-isoform" });
    const uniprotCallsAfter = fetchSpy.mock.calls.filter(([u]: unknown[]) => String(u).includes("rest.uniprot.org")).length;
    expect(uniprotCallsAfter).toBe(1);
  });

  it("falls back to ?fields=... when the cached UniProt entry is partial instead of caching null", async () => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const url = String(input);
      if (url === "https://rest.uniprot.org/uniprotkb/P45844.json") {
        return respond({
          primaryAccession: "P45844",
          sequence: { length: MAIN.length },
          uniProtKBCrossReferences: crossRefs(),
          comments: [{ isoforms: [{ isoformIds: ["P45844-1"], isoformSequenceStatus: "Displayed" }] }],
        });
      }
      if (url === "https://rest.uniprot.org/uniprotkb/P45844.json?fields=xref_refseq,sequence") {
        return respond({ sequence: { value: MAIN }, uniProtKBCrossReferences: crossRefs() });
      }
      if (url === "https://rest.uniprot.org/uniprotkb/Q13564.json") {
        return respond({ entryType: "UniProtKB reviewed (Swiss-Prot)", sequence: { length: 534 } });
      }
      if (url === "https://rest.uniprot.org/uniprotkb/Q13564.json?fields=xref_refseq,cc_alternative_products") {
        return respond({
          primaryAccession: "Q13564",
          uniProtKBCrossReferences: [{ database: "RefSeq", id: "NP_003896.1" }],
          comments: [],
        });
      }
      if (url.includes("NP_997057.1.csv")) return respond(popEveCsv(ISO2, { G31R: -3.032 }));
      return respond(S3_MISSING, 403);
    });

    await fetchUniprotEntryJson("P45844");
    const hit = await fetchPopEVEScoreOnline("P45844", "p.Gly20Arg");
    expect(hit).toEqual({ score: -3.032, protein: "NP_997057.1", substitution: "G31R", match: "other-isoform" });
    expect(refseqCache.get("isoforms:P45844")).not.toBeNull();
    const p45844UniprotUrls = fetchSpy.mock.calls
      .map(([u]: unknown[]) => String(u))
      .filter((u: string) => u.includes("rest.uniprot.org/uniprotkb/P45844"));
    expect(p45844UniprotUrls).toEqual([
      "https://rest.uniprot.org/uniprotkb/P45844.json",
      "https://rest.uniprot.org/uniprotkb/P45844.json?fields=xref_refseq,sequence",
    ]);

    await fetchUniprotEntryJson("Q13564");
    expect(await getRefSeqForProtein("Q13564")).toBe("NP_003896.1");
  });
});
