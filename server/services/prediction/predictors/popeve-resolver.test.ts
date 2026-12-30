/**
 * popEVE publishes one protein per gene, and it is not always UniProt's main isoform. ABCG1 is the
 * case that showed it: P45844's main isoform is NP_004906.3, popEVE scores only NP_997057.1 (isoform
 * 2, 11 residues longer at the start), and Gly358 there is Gly369. popEVE's own GRCh38 file confirms
 * it: chr21:42287987 G>A is `protein=NP_997057.1;mutant=G369R;popEVE=-3.032`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setBackoffScaleForTests, resetHostStateForTests } from "../../infra/http-client.ts";
import { defaultCacheRegistry, getCacheMemoryReport, popEveOnlineCache, refseqCache } from "../../infra/cache.ts";
const mockPeekUniprotEntryJson = vi.hoisted(() => vi.fn<(uniprotId: string) => unknown>(() => undefined));
vi.mock("../../external-api/uniprot.ts", () => ({
  peekUniprotEntryJson: (uniprotId: string) => mockPeekUniprotEntryJson(uniprotId),
}));

import { clearPopEveFileCache, fetchPopEveFile, otherIsoformHit, parseSubstitution } from "./popeve-files.ts";
import { fetchPopEVEScoreOnline, getRefSeqForProtein, parsePopEveInfo } from "./popeve-resolver.ts";

const respond = (body: unknown, status = 200) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
const S3_MISSING = '<?xml version="1.0"?><Error><Code>AccessDenied</Code></Error>';

/** 40 residues, no repeated stretch, so every 21-residue window is unique. Residue 20 is G. */
const MAIN = "MACLMAAFSVKTWNDRYEHGIPQVSTLMCFAEKWRNDYHP";
/** Isoform 2: a different, longer start (11 residues more), then the same sequence. */
const ISO2 = "MRISLPRAPERDGGVS" + MAIN.slice(5);

/** popEVE's per-protein file: one row per possible substitution, numbered on that protein. */
function popEveCsv(seq: string, scores: Record<string, number>) {
  const rows = [...seq].map((wt, i) => `${wt}${i + 1}A,0.1,${scores[`${wt}${i + 1}A`] ?? ""}`);
  const extra = Object.entries(scores).filter(([k]) => !k.endsWith("A")).map(([k, v]) => `${k},0.1,${v}`);
  return ["mutant,gap frequency,popEVE", ...rows, ...extra].join("\n") + "\n";
}

function uniprot(displayedIsoform: string, sequence: string) {
  return {
    primaryAccession: "P45844",
    sequence: { value: sequence },
    uniProtKBCrossReferences: [
      { database: "RefSeq", id: "NP_004906.3", isoformId: "P45844-1" },
      { database: "RefSeq", id: "NP_997057.1", isoformId: "P45844-2" },
    ],
    comments: [{ isoforms: [{ isoformIds: [displayedIsoform], isoformSequenceStatus: "Displayed" }] }],
  };
}

function serve(files: Record<string, string>, entry = uniprot("P45844-1", MAIN)) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
    const url = String(input);
    if (url.includes("rest.uniprot.org")) return respond(entry);
    const id = url.match(/mutations\/(.+)\.csv$/)?.[1] ?? "";
    return id in files ? respond(files[id]) : respond(S3_MISSING, 403);
  });
}

beforeEach(() => {
  setBackoffScaleForTests(0);
  resetHostStateForTests();
  refseqCache.clear();
  popEveOnlineCache.clear();
  clearPopEveFileCache();
  mockPeekUniprotEntryJson.mockReset();
  vi.restoreAllMocks();
});

describe("popEVE on another isoform", () => {
  it("scores ABCG1 Gly20Arg on the isoform popEVE publishes, renumbered and labelled", async () => {
    serve({ "NP_997057.1": popEveCsv(ISO2, { G31R: -3.032, G20R: -9.9 }) });
    const hit = await fetchPopEVEScoreOnline("P45844", "p.Gly20Arg");
    // G20R exists in that file too, but it is a different residue there: it must never be read.
    expect(hit).toEqual({ score: -3.032, protein: "NP_997057.1", substitution: "G31R", match: "other-isoform" });
  });

  it("gives no score when the residue's neighbourhood is not found exactly once", async () => {
    const changed = ISO2.slice(0, 28) + "W" + ISO2.slice(29);
    serve({ "NP_997057.1": popEveCsv(changed, { G31R: -3.032 }) });
    expect(await fetchPopEVEScoreOnline("P45844", "p.Gly20Arg")).toBeNull();
  });

  it("gives no score when the variant's wild-type residue is not the one at that position", async () => {
    serve({ "NP_997057.1": popEveCsv(ISO2, { G31R: -3.032 }) });
    expect(await fetchPopEVEScoreOnline("P45844", "p.Ala20Arg")).toBeNull();
  });

  it("stays on the main isoform's file when popEVE has one, even without a row for this change", async () => {
    const fetchSpy = serve({
      "NP_004906.3": popEveCsv(MAIN, { G20A: -2 }),
      "NP_997057.1": popEveCsv(ISO2, { G31R: -3.032 }),
    });
    expect(await fetchPopEVEScoreOnline("P45844", "p.Gly20Arg")).toBeNull();
    expect(fetchSpy.mock.calls.some(([u]) => String(u).includes("NP_997057.1"))).toBe(false);
  });

  it("reads the main isoform's own score with its source", async () => {
    serve({ "NP_004906.3": popEveCsv(MAIN, { G20R: -4.8 }) });
    expect(await fetchPopEVEScoreOnline("P45844", "G20R"))
      .toEqual({ score: -4.8, protein: "NP_004906.3", substitution: "G20R", match: "displayed" });
  });

  it("reads a popEVE file that uses Windows line endings", async () => {
    serve({ "NP_004906.3": popEveCsv(MAIN, { G20R: -4.8 }).replaceAll("\n", "\r\n") });
    expect(await fetchPopEVEScoreOnline("P45844", "G20R")).toMatchObject({ score: -4.8, substitution: "G20R" });
  });

  /** A third isoform, listed before the one that maps; its file shares nothing with residue 20. */
  const unrelated = "MPPPPPPPPPPKKKKKKKKKKEEEEEEEEEE";
  const threeIsoforms = () => {
    const entry = uniprot("P45844-1", MAIN);
    entry.uniProtKBCrossReferences.splice(1, 0, { database: "RefSeq", id: "NP_058198.2", isoformId: "P45844-4" });
    return entry;
  };

  it("tries every isoform popEVE has until one holds the residue", async () => {
    serve({ "NP_058198.2": popEveCsv(unrelated, {}), "NP_997057.1": popEveCsv(ISO2, { G31R: -3.032 }) }, threeIsoforms());
    expect(await fetchPopEVEScoreOnline("P45844", "p.Gly20Arg")).toMatchObject({ protein: "NP_997057.1", substitution: "G31R" });
  });

  it("does not remember a miss while one isoform's file is unanswered", async () => {
    const base = serve({ "NP_058198.2": popEveCsv(unrelated, {}) }, threeIsoforms()).getMockImplementation()!;
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) =>
      String(input).includes("NP_997057.1") ? respond("refused for another reason", 403) : base(input, init));
    expect(await fetchPopEVEScoreOnline("P45844", "p.Gly20Arg")).toBeNull();
    expect(popEveOnlineCache.has("P45844_p.Gly20Arg")).toBe(false);
  });

  it("does not remember a miss when the other isoforms could not be checked", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async input =>
      String(input).includes("rest.uniprot.org/uniprotkb/P45844.json?fields=xref_refseq,cc_alternative_products")
        ? respond(uniprot("P45844-1", MAIN))
        : String(input).includes("rest.uniprot.org") ? respond("busy", 503) : respond(S3_MISSING, 403));
    expect(await fetchPopEVEScoreOnline("P45844", "p.Gly20Arg")).toBeNull();
    expect(popEveOnlineCache.has("P45844_p.Gly20Arg")).toBe(false);
  });
});

describe("popEVE substitutions", () => {
  it("reads only a change between two of the 20 amino acids", async () => {
    expect(parseSubstitution("p.Arg175His")).toEqual({ wt: "R", pos: 175, alt: "H" });
    for (const other of ["p.Gly358Ter", "p.Gly358Xaa", "p.Gly358fs"]) expect(parseSubstitution(other)).toBeNull();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    expect(await fetchPopEVEScoreOnline("P45844", "p.Gly358Ter")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("popEVE's GRCh38 file", () => {
  it("reads the protein and substitution popEVE scored for a DNA change", () => {
    const info = "protein=NP_997057.1;gene=ABCG1;mutant=G369R;gap_frequency=0.497;popEVE=-3.032;pop-adjusted_EVE=-3.01";
    expect(parsePopEveInfo(info)).toEqual({ score: -3.032, protein: "NP_997057.1", substitution: "G369R", match: "dna" });
  });

  it("keeps a score from a slimmed file that dropped the protein", () => {
    expect(parsePopEveInfo("popEVE=-5.66")).toEqual({ score: -5.66, protein: null, substitution: null, match: "dna" });
    expect(parsePopEveInfo("gene=X")).toBeNull();
  });

  it("does not cache null when all contig lookups throw and resets the tabix handle (#362)", async () => {
    const fsMod = await import("fs");
    const { popEVECache } = await import("../../infra/cache.ts");
    const tabixMod = await import("@gmod/tabix");
    const resolver = await import("./popeve-resolver.ts");

    popEVECache.clear();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const existsSpy = vi.spyOn(fsMod.default, "existsSync").mockReturnValue(true);
    const getLinesSpy = vi.spyOn(tabixMod.TabixIndexedFile.prototype, "getLines").mockRejectedValue(new Error("corrupt bgzf"));

    try {
      expect(await resolver.fetchPopEVEScore("chr12", 102845012, "G", "A")).toBeNull();
      expect(popEVECache.has("chr12:102845012:G:A")).toBe(false);
      expect(warnSpy).toHaveBeenCalled();

      // Single-format failure + clean miss on the alternate contig still caches null.
      // Because the total failure reset the tabix handle, existsSync is consulted a second time.
      getLinesSpy
        .mockRejectedValueOnce(new Error("missing chr12 contig"))
        .mockResolvedValueOnce(undefined);
      expect(await resolver.fetchPopEVEScore("chr12", 102845012, "G", "A")).toBeNull();
      expect(popEVECache.get("chr12:102845012:G:A")).toBeNull();
      expect(existsSpy).toHaveBeenCalledTimes(2);
    } finally {
      // Force total failure so the module-level mocked tabix handle is cleared before restoring spies.
      getLinesSpy.mockRejectedValue(new Error("cleanup reset"));
      await resolver.fetchPopEVEScore("chr12", 999999, "G", "A").catch(() => {});
      existsSpy.mockRestore();
      getLinesSpy.mockRestore();
      warnSpy.mockRestore();
      popEVECache.clear();
    }
  });
});

describe("popEVE Float64 score table, byte cap, and shared-flight coalescing", () => {
  it("preserves exact IEEE-754 Float64 scores, rejects wrong wild-type, ignores pos=0 rows, and reports byteLength", async () => {
    serve({
      "NP_004906.3": "mutant,gap frequency,popEVE\nG0A,0.1,-9.1\n" + popEveCsv(MAIN, { G20R: -4.8 }) + "U20A,0.1,-1.25\n",
    });
    const hit48 = await fetchPopEVEScoreOnline("P45844", "G20R");
    expect(hit48).toEqual({ score: -4.8, protein: "NP_004906.3", substitution: "G20R", match: "displayed" });
    expect(Object.is(hit48?.score, -4.8)).toBe(true);
    expect(await fetchPopEVEScoreOnline("P45844", "p.Ala20Arg")).toBeNull();

    refseqCache.clear();
    popEveOnlineCache.clear();
    clearPopEveFileCache();
    vi.restoreAllMocks();
    serve({ "NP_997057.1": popEveCsv(ISO2, { G31R: -3.032 }) });
    const hit3032 = await fetchPopEVEScoreOnline("P45844", "p.Gly20Arg");
    expect(Object.is(hit3032?.score, -3.032)).toBe(true);

    refseqCache.clear();
    popEveOnlineCache.clear();
    clearPopEveFileCache();
    vi.restoreAllMocks();
    serve({ "NP_997057.1": "mutant,gap frequency,popEVE\nG0A,0.1,-9.1\n" + popEveCsv(MAIN, { G20R: -3.032 }) });
    const file = await fetchPopEveFile("NP_997057.1");
    expect(file.kind).toBe("found");
    if (file.kind === "found") {
      expect(file.scores.get("G0A")).toBeUndefined();
      expect(file.scores.get("A20R")).toBeUndefined();
      expect(Object.is(file.scores.get("G20R"), -3.032)).toBe(true);
      expect(file.sequence).toBe(MAIN);
      expect(file.scores.byteLength).toBe(MAIN.length * 20 * 8 + MAIN.length);
    }
  });

  it("evicts oldest popEveFileCache entries once retained bytes exceed 32 MiB", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const url = String(input);
      if (url.includes("NP_000001.1")) return respond("mutant,gap frequency,popEVE\nM80000A,0.1,-1.25\n");
      if (url.includes("NP_000002.1")) return respond("mutant,gap frequency,popEVE\nM80000A,0.1,-2.5\n");
      if (url.includes("NP_000003.1")) return respond("mutant,gap frequency,popEVE\nM80000A,0.1,-3.75\n");
      return respond(S3_MISSING, 403);
    });

    await fetchPopEveFile("NP_000001.1");
    await fetchPopEveFile("NP_000002.1");
    await fetchPopEveFile("NP_000003.1");
    expect(fetchSpy).toHaveBeenCalledTimes(3);

    const stats = getCacheMemoryReport().caches.popEveFileCache;
    expect(stats.size).toBe(2);
    expect(stats.calculatedSizeBytes).toBeLessThanOrEqual(32 * 1024 * 1024);
    expect(stats.calculatedSizeBytes).toBeGreaterThan(24 * 1024 * 1024);

    // NP_000002.1 remains cached; NP_000001.1 was evicted and refetched.
    await fetchPopEveFile("NP_000002.1");
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    await fetchPopEveFile("NP_000001.1");
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });

  it("coalesces concurrent getRefSeqForProtein, otherIsoformHit, and fetchPopEVEScoreOnline calls", async () => {
    const refseqSpy = serve({ "NP_004906.3": popEveCsv(MAIN, { G20R: -4.8 }) });
    const refseqs = await Promise.all(Array.from({ length: 8 }, () => getRefSeqForProtein("P45844")));
    expect(refseqs).toEqual(Array(8).fill("NP_004906.3"));
    expect(refseqSpy).toHaveBeenCalledTimes(1);

    refseqCache.clear();
    popEveOnlineCache.clear();
    clearPopEveFileCache();
    vi.restoreAllMocks();
    const isoformSpy = serve({ "NP_997057.1": popEveCsv(ISO2, { G31R: -3.032 }) });
    const isoformHits = await Promise.all(
      Array.from({ length: 8 }, () => otherIsoformHit("P45844", { wt: "G", pos: 20, alt: "R" }, "NP_004906.3"))
    );
    expect(isoformHits).toEqual(Array(8).fill({ score: -3.032, protein: "NP_997057.1", substitution: "G31R", match: "other-isoform" }));
    expect(isoformSpy).toHaveBeenCalledTimes(2);

    refseqCache.clear();
    popEveOnlineCache.clear();
    clearPopEveFileCache();
    vi.restoreAllMocks();
    const onlineSpy = serve({ "NP_004906.3": popEveCsv(MAIN, { G20R: -4.8 }) });
    const onlineHits = await Promise.all(Array.from({ length: 8 }, () => fetchPopEVEScoreOnline("P45844", "G20R")));
    expect(onlineHits).toEqual(Array(8).fill({ score: -4.8, protein: "NP_004906.3", substitution: "G20R", match: "displayed" }));
    expect(onlineSpy).toHaveBeenCalledTimes(2);
  });

  it("does not populate caches when defaultCacheRegistry.clearAll() runs during an in-flight fill", async () => {
    let releaseUniprot!: (res: Response) => void;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(input => {
      const url = String(input);
      if (url.includes("rest.uniprot.org")) {
        return new Promise<Response>(resolve => {
          releaseUniprot = resolve;
        });
      }
      return Promise.resolve(respond(popEveCsv(MAIN, { G20R: -4.8 })));
    });

    const pending = fetchPopEVEScoreOnline("P45844", "G20R");
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    defaultCacheRegistry.clearAll();
    releaseUniprot(respond(uniprot("P45844-1", MAIN)));
    await pending;

    expect(refseqCache.size).toBe(0);
    expect(popEveOnlineCache.size).toBe(0);
    expect(getCacheMemoryReport().caches.popEveFileCache.size).toBe(0);

    // Also verify popEveFileClearEpoch independently on an in-flight CSV download.
    vi.restoreAllMocks();
    let releaseCsv!: (res: Response) => void;
    const csvSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>(resolve => {
          releaseCsv = resolve;
        })
    );
    const pendingFile = fetchPopEveFile("NP_004906.3");
    await vi.waitFor(() => expect(csvSpy).toHaveBeenCalledTimes(1));
    defaultCacheRegistry.clearAll();
    releaseCsv(respond(popEveCsv(MAIN, { G20R: -4.8 })));
    await pendingFile;
    expect(getCacheMemoryReport().caches.popEveFileCache.size).toBe(0);
  });
});

describe("peekUniprotEntryJson shortcut guard", () => {
  it("falls through to full UniProt fetch when a warm entry lacks comments and has an isoform-scoped RefSeq cross-ref", async () => {
    const partialWarmEntry = {
      primaryAccession: "P45844",
      uniProtKBCrossReferences: [
        { database: "RefSeq", id: "NP_004906.3", isoformId: "P45844-1" },
        { database: "RefSeq", id: "NP_997057.1", isoformId: "P45844-2" },
      ],
    };
    mockPeekUniprotEntryJson.mockReturnValue(partialWarmEntry);

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(respond(uniprot("P45844-2", ISO2)));
    const resolved = await getRefSeqForProtein("P45844");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toContain("fields=xref_refseq,cc_alternative_products");
    expect(resolved).toBe("NP_997057.1");
  });

  it("uses the warm entry shortcut when comments is an array even if RefSeq cross-refs carry isoformId", async () => {
    mockPeekUniprotEntryJson.mockReturnValue(uniprot("P45844-2", ISO2));
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const resolved = await getRefSeqForProtein("P45844");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(resolved).toBe("NP_997057.1");
  });

  it("uses the warm entry shortcut when comments is missing and no RefSeq cross-ref carries an isoformId", async () => {
    const canonicalWarmEntry = {
      primaryAccession: "Q3MIW9",
      uniProtKBCrossReferences: [
        { database: "RefSeq", id: "NP_001001.1" },
      ],
    };
    mockPeekUniprotEntryJson.mockReturnValue(canonicalWarmEntry);
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const resolved = await getRefSeqForProtein("Q3MIW9");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(resolved).toBe("NP_001001.1");
  });
});
