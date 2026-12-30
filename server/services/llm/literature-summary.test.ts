import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  search: vi.fn(),
  ranked: vi.fn(),
  curated: vi.fn(),
  cursor: vi.fn(),
  page: vi.fn(),
  count: vi.fn(),
  lastSync: vi.fn(),
  getGeminiClient: vi.fn(),
}));
vi.mock("./gemini-client.ts", () => ({
  getGeminiClient: mocks.getGeminiClient,
}));
vi.mock("./literature-rag.ts", () => ({
  searchGeneLiterature: mocks.search,
  retrieveRelevantLiterature: mocks.ranked,
  literatureCacheKey: (gene: string, query?: string) => {
    const cleanGene = gene.trim().toUpperCase();
    const normalizedQuery = query?.trim() ? query.trim() : "";
    return normalizedQuery ? `v3::${cleanGene}::${normalizedQuery}` : `v3::${cleanGene}`;
  },
  getLiteratureHitCount: mocks.count,
  getLiteratureNextCursor: mocks.cursor,
  getLastLiteratureSync: mocks.lastSync,
  fetchLiteraturePage: mocks.page,
}));
vi.mock("./curated-literature.ts", () => ({getCuratedVariantCitations:mocks.curated}));
import {
  selectSummaryCitations,
  selectSummaryCitationsCached,
  clearLiteratureSummaryCache,
  boundedLiterature,
  literatureSummaryDigest,
  LITERATURE_SUMMARY_BUDGET_MS,
  LITERATURE_SUMMARY_PAGINATION_FLOOR_MS,
} from "./literature-summary";
const paper = (id:string,abstract:string) => ({id,title:"PAH",abstract,authors:"A",journal:"J",year:2026});
beforeEach(() => { clearLiteratureSummaryCache(); mocks.cursor.mockReset().mockReturnValue(null); mocks.page.mockReset(); mocks.count.mockReset().mockReturnValue(null); mocks.lastSync.mockReset().mockReturnValue(null); mocks.search.mockReset(); mocks.ranked.mockReset().mockResolvedValue([]); mocks.curated.mockReset().mockResolvedValue({citations:[],state:"complete"}); mocks.getGeminiClient.mockReset(); });
afterEach(() => { clearLiteratureSummaryCache(); vi.useRealTimers(); });
describe("summary retrieval snapshot", () => {
  it("probes a cold variant scope and admits its unembedded exact-variant paper", async () => {
    mocks.search.mockImplementation(async (_g,_k,_s,query) => ({citations:[query?paper("variant","PAH p.Arg408Trp activity was reduced."):paper("gene","PAH activity.")],degraded:false}));
    const result=await selectSummaryCitations("PAH","p.Arg408Trp","P00439");
    expect(mocks.search).toHaveBeenCalledWith("PAH",undefined,expect.any(AbortSignal),expect.stringContaining("R408W"));
    expect(result.citations.map(c=>c.id)).toEqual(["variant","gene"]);
    expect(result.scopes).toEqual({gene:"complete",variant:"complete",curated:"complete"});
    expect(mocks.ranked.mock.calls[0][4]).toBe(Infinity);
  });
  it("never presents a degraded gene fallback as a successful variant query", async () => {
    mocks.search.mockImplementation(async (_g,_k,_s,query)=>({citations:[paper("gene","PAH activity.")],degraded:!!query}));
    const result=await selectSummaryCitations("PAH","p.Arg408Trp","P00439");
    expect(result.scopes.variant).toBe("error");
    expect(result.citations).toHaveLength(1);
  });
  it("enforces five seconds when an optional provider ignores abort and freezes completed scopes", async () => {
    vi.useFakeTimers();
    mocks.search.mockResolvedValue({citations:[paper("gene","PAH activity.")],degraded:false});
    let finish:(value:any)=>void=()=>{};
    mocks.curated.mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));
    const work=selectSummaryCitations("PAH","p.Arg408Trp","P00439");
    await vi.advanceTimersByTimeAsync(LITERATURE_SUMMARY_BUDGET_MS + 1);
    const selected=await work;
    expect(selected.scopes.curated).toBe("error");
    const digest=literatureSummaryDigest(selected);
    finish({citations:[paper("late","PAH p.Arg408Trp activity.")],state:"complete"});
    await Promise.resolve();
    expect(literatureSummaryDigest(selected)).toBe(digest);
    expect(selected.citations.map(c=>c.id)).toEqual(["gene"]);
  });
  it("stops waiting immediately for an already cancelled caller", async () => {
    const signal=AbortSignal.abort(new Error("cancelled"));
    await expect(boundedLiterature(new Promise(()=>{}),signal)).rejects.toThrow("cancelled");
  });
});

it("retains the first page and marks coverage incomplete when a later page hangs", async () => {
  vi.useFakeTimers();
  mocks.search.mockResolvedValue({ citations: [paper("gene", "PAH activity.")], degraded: false });
  mocks.cursor.mockReturnValue("next"); mocks.count.mockReturnValue(200);
  mocks.page.mockImplementation(() => new Promise(() => {}));
  const work = selectSummaryCitations("PAH", "p.Arg408Trp", "");
  await vi.advanceTimersByTimeAsync(LITERATURE_SUMMARY_BUDGET_MS + 1);
  const selected = await work;
  expect(selected.citations.map(c => c.id)).toEqual(["gene"]);
  expect(selected.coverage).toEqual(expect.arrayContaining([expect.objectContaining({ loaded: 1, matched: 200, truncated: true, state: "error" })]));
});


it("marks a failed later page incomplete without dropping its first-page citations", async () => {
  mocks.search.mockResolvedValue({ citations: [paper("gene", "PAH activity.")], degraded: false });
  mocks.cursor.mockReturnValue("next"); mocks.count.mockReturnValue(200);
  mocks.page.mockRejectedValue(new Error("provider page failed"));
  const selected = await selectSummaryCitations("PAH", "p.Arg408Trp", "");
  expect(selected.citations.map(c => c.id)).toEqual(["gene"]);
  expect(selected.scopes).toMatchObject({ gene: "error", variant: "error" });
  expect(selected.coverage?.every(row => row.state === "error")).toBe(true);
});

it("reads a later page when the budget allows, adds its papers, and reports the scope as complete and not truncated", async () => {
  mocks.search.mockResolvedValue({ citations: [paper("gene", "PAH activity.")], degraded: false });
  mocks.cursor.mockReturnValue("next"); mocks.count.mockReturnValue(2);
  mocks.page.mockResolvedValue({ citations: [paper("gene2", "PAH activity again.")], nextCursor: null });
  const selected = await selectSummaryCitations("PAH", "p.Arg408Trp", "");
  expect(mocks.page).toHaveBeenCalled();
  expect(selected.citations.map(c => c.id)).toEqual(expect.arrayContaining(["gene", "gene2"]));
  expect(selected.scopes).toMatchObject({ gene: "complete", variant: "complete" });
  expect(selected.coverage).toEqual(expect.arrayContaining([expect.objectContaining({ scope: "gene", loaded: 2, matched: 2, truncated: false, state: "complete" })]));
});

it("finishes phase 1 for every scope and preserves complete truncated page-1 state when remaining budget is below the pagination floor", async () => {
  vi.useFakeTimers();
  const slowMs = LITERATURE_SUMMARY_BUDGET_MS - LITERATURE_SUMMARY_PAGINATION_FLOOR_MS + 200;
  mocks.cursor.mockReturnValue("next");
  mocks.count.mockReturnValue(200);
  mocks.search.mockImplementation(
    (_g, _k, _s, query) =>
      new Promise(resolve =>
        setTimeout(
          () => resolve({ citations: [paper(query ? "var1" : "gene1", query ? "PAH p.Arg408Trp activity." : "PAH activity.")], degraded: false }),
          slowMs
        )
      )
  );
  const work = selectSummaryCitations("PAH", "p.Arg408Trp", "");
  await vi.advanceTimersByTimeAsync(slowMs);
  const selected = await work;
  expect(mocks.page).not.toHaveBeenCalled();
  expect(selected.scopes).toEqual({ gene: "complete", variant: "complete", curated: "unavailable" });
  expect(selected.coverage).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ scope: "gene", state: "complete", truncated: true, loaded: 1, matched: 200 }),
      expect.objectContaining({ scope: "variant", state: "complete", truncated: true, loaded: 1, matched: 200 }),
    ])
  );
});

it("skips retrieveRelevantLiterature when the gene scope failed", async () => {
  mocks.search.mockImplementation(async (_g, _k, _s, query) => ({
    citations: query ? [paper("var1", "PAH p.Arg408Trp activity.")] : [],
    degraded: !query,
  }));
  const selected = await selectSummaryCitations("PAH", "p.Arg408Trp", "");
  expect(selected.scopes.gene).toBe("error");
  expect(mocks.ranked).not.toHaveBeenCalled();
});

describe("selectSummaryCitationsCached", () => {
  it("serves warm L1 hits with zero upstream calls and returns deep-cloned snapshots", async () => {
    mocks.search.mockImplementation(async (_g, _k, _s, query) => ({
      citations: [paper(query ? `q:${query.slice(0, 6)}` : "gene", "PAH p.Arg408Trp activity.")],
      degraded: false,
    }));
    mocks.cursor.mockReturnValue("next");
    mocks.count.mockReturnValue(2);
    mocks.page.mockResolvedValue({ citations: [paper("gene2", "PAH activity page 2.")], nextCursor: null });
    mocks.ranked.mockResolvedValue([{ ...paper("gene", "PAH p.Arg408Trp activity."), similarity: 0.91 }]);
    mocks.curated.mockResolvedValue({ citations: [paper("curated1", "PAH p.Arg408Trp curated.")], state: "complete" });

    const first = await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "byok-key", undefined, "byok-key");
    expect(mocks.search).toHaveBeenCalledTimes(3);
    expect(mocks.page).toHaveBeenCalledTimes(3);
    expect(mocks.ranked).toHaveBeenCalledTimes(1);
    expect(mocks.curated).toHaveBeenCalledTimes(1);
    expect(first.citations.length).toBeGreaterThan(0);
    expect(first.coverage?.length).toBeGreaterThan(0);

    first.citations[0].title = "MUTATED";
    first.scopes.gene = "error";
    first.coverage![0].state = "error";

    mocks.search.mockClear();
    mocks.page.mockClear();
    mocks.ranked.mockClear();
    mocks.curated.mockClear();

    const second = await selectSummaryCitationsCached(" pah ", " p.Arg408Trp ", " p00439 ", "another-key", undefined, "another-key");
    expect(mocks.search).not.toHaveBeenCalled();
    expect(mocks.page).not.toHaveBeenCalled();
    expect(mocks.ranked).not.toHaveBeenCalled();
    expect(mocks.curated).not.toHaveBeenCalled();
    expect(second.citations[0].title).toBe("PAH");
    expect(second.scopes.gene).toBe("complete");
    expect(second.coverage![0].state).toBe("complete");
  });

  it("coalesces concurrent cold callers and isolates caller 1 abort from caller 2 and the cache", async () => {
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    mocks.search.mockImplementation(async (_g, _k, _s, query) => {
      await gate;
      return {
        citations: [paper(query ? "variant" : "gene", "PAH p.Arg408Trp activity.")],
        degraded: false,
      };
    });
    mocks.ranked.mockResolvedValue([{ ...paper("gene", "PAH p.Arg408Trp activity."), similarity: 0.88 }]);

    const ctrl1 = new AbortController();
    const ctrl2 = new AbortController();
    const caller1 = selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "key", ctrl1.signal, "key");
    const caller2 = selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "key", ctrl2.signal, "key");

    await Promise.resolve();
    ctrl1.abort(new Error("client disconnected"));
    const res1 = await caller1;
    expect(res1).toEqual({
      citations: [],
      scopes: { gene: "error", variant: "unavailable", curated: "unavailable" },
      withoutEmbeddings: 0,
      coverage: [],
    });

    releaseGate();
    const res2 = await caller2;
    expect(res2.scopes).toEqual({ gene: "complete", variant: "complete", curated: "complete" });
    expect(res2.citations.map((c) => c.id)).toEqual(expect.arrayContaining(["variant", "gene"]));
    expect(mocks.search).toHaveBeenCalledTimes(3);

    mocks.search.mockClear();
    const res3 = await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "key", undefined, "key");
    expect(mocks.search).not.toHaveBeenCalled();
    expect(res3.scopes).toEqual({ gene: "complete", variant: "complete", curated: "complete" });
  });

  it("returns an error-scoped selection immediately for an already-aborted caller without poisoning the cache", async () => {
    mocks.search.mockResolvedValue({ citations: [paper("gene", "PAH p.Arg408Trp activity.")], degraded: false });
    const aborted = AbortSignal.abort(new Error("already gone"));

    const res1 = await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "key", aborted, "key");
    expect(res1).toEqual({
      citations: [],
      scopes: { gene: "error", variant: "unavailable", curated: "unavailable" },
      withoutEmbeddings: 0,
      coverage: [],
    });
    expect(mocks.search).not.toHaveBeenCalled();
    expect(mocks.page).not.toHaveBeenCalled();
    expect(mocks.ranked).not.toHaveBeenCalled();
    expect(mocks.curated).not.toHaveBeenCalled();

    const res2 = await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "key", undefined, "key");
    expect(mocks.search).toHaveBeenCalledTimes(3);
    expect(res2.scopes.gene).toBe("complete");
  });

  it("refuses to cache when gene, variant, curated, or any coverage row is incomplete", async () => {
    mocks.ranked.mockResolvedValue([{ ...paper("p1", "PAH p.Arg408Trp activity."), similarity: 0.88 }]);
    // 1. gene error
    mocks.search.mockImplementation(async (_g, _k, _s, query) => ({
      citations: [paper("p1", "PAH p.Arg408Trp activity.")],
      degraded: !query,
    }));
    const rGene = await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "k", undefined, "k");
    expect(rGene.scopes.gene).toBe("error");
    mocks.search.mockClear();
    await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "k", undefined, "k");
    expect(mocks.search).toHaveBeenCalledTimes(3);

    // 2. variant error
    clearLiteratureSummaryCache();
    mocks.search.mockImplementation(async (_g, _k, _s, query) => ({
      citations: [paper("p2", "PAH p.Arg408Trp activity.")],
      degraded: typeof query === "string" && query.includes("R408W"),
    }));
    const rVar = await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "k", undefined, "k");
    expect(rVar.scopes.variant).toBe("error");
    mocks.search.mockClear();
    await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "k", undefined, "k");
    expect(mocks.search).toHaveBeenCalledTimes(3);

    // 3. curated error
    clearLiteratureSummaryCache();
    mocks.search.mockResolvedValue({ citations: [paper("p3", "PAH p.Arg408Trp activity.")], degraded: false });
    mocks.curated.mockResolvedValue({ citations: [], state: "error" });
    const rCurated = await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "k", undefined, "k");
    expect(rCurated.scopes.curated).toBe("error");
    mocks.search.mockClear();
    await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "k", undefined, "k");
    expect(mocks.search).toHaveBeenCalledTimes(3);

    // 4. focused coverage row error while gene, variant, and curated are complete
    clearLiteratureSummaryCache();
    mocks.curated.mockResolvedValue({ citations: [], state: "complete" });
    mocks.search.mockImplementation(async (_g, _k, _s, query) => ({
      citations: [paper("p4", "PAH p.Arg408Trp activity.")],
      degraded: typeof query === "string" && query.includes("case report"),
    }));
    const rCov = await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "k", undefined, "k");
    expect(rCov.scopes).toEqual({ gene: "complete", variant: "complete", curated: "complete" });
    expect(rCov.coverage?.some((row) => row.scope === "clinical / functional" && row.state === "error")).toBe(true);
    mocks.search.mockClear();
    await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "k", undefined, "k");
    expect(mocks.search).toHaveBeenCalledTimes(3);
  });

  it("refuses to cache an embedding rejection under key:any, but caches under key:none", async () => {
    mocks.search.mockResolvedValue({ citations: [paper("gene", "PAH p.Arg408Trp activity.")], degraded: false });
    mocks.ranked.mockRejectedValueOnce(new Error("embed failed"));

    const failedEmbed = await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "live-key", undefined, "live-key");
    expect(failedEmbed.scopes.gene).toBe("complete");

    mocks.search.mockClear();
    mocks.ranked.mockResolvedValueOnce([{ ...paper("gene", "PAH p.Arg408Trp activity."), similarity: 0.77 }]);
    const retried = await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "live-key", undefined, "live-key");
    expect(mocks.search).toHaveBeenCalledTimes(3);
    expect(retried.citations[0].similarity).toBe(0.77);

    mocks.search.mockClear();
    const cachedHit = await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "live-key", undefined, "live-key");
    expect(mocks.search).not.toHaveBeenCalled();
    expect(cachedHit.citations[0].similarity).toBe(0.77);

    clearLiteratureSummaryCache();
    mocks.ranked.mockRejectedValueOnce(new Error("no key"));
    await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", undefined, undefined, undefined);
    mocks.search.mockClear();
    await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", undefined, undefined, undefined);
    expect(mocks.search).not.toHaveBeenCalled();
  });

  it("isolates key:none and key:any cache entries so adding a BYOK key re-runs with embeddings", async () => {
    mocks.search.mockResolvedValue({ citations: [paper("gene", "PAH p.Arg408Trp activity.")], degraded: false });
    mocks.ranked.mockImplementation(async (_g, _q, apiKey) =>
      apiKey ? [{ ...paper("gene", "PAH p.Arg408Trp activity."), similarity: 0.85 }] : [],
    );

    const noKey = await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", undefined, undefined, undefined);
    expect(noKey.citations[0].similarity).toBeNull();
    expect(mocks.search).toHaveBeenCalledTimes(3);
    expect(mocks.ranked).toHaveBeenCalledTimes(1);

    mocks.search.mockClear();
    mocks.ranked.mockClear();
    const withByok = await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "byok-key", undefined, "byok-key");
    expect(mocks.search).toHaveBeenCalledTimes(3);
    expect(mocks.ranked).toHaveBeenCalledWith("PAH", expect.any(String), "byok-key", expect.any(AbortSignal), Infinity, { throwOnEmbedError: true });
    expect(withByok.citations[0].similarity).toBe(0.85);

    mocks.search.mockClear();
    mocks.ranked.mockClear();
    const noKeyHit = await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", undefined, undefined, undefined);
    const anyKeyHit = await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "server-key", undefined, "server-key");
    expect(mocks.search).not.toHaveBeenCalled();
    expect(mocks.ranked).not.toHaveBeenCalled();
    expect(noKeyHit.citations[0].similarity).toBeNull();
    expect(anyKeyHit.citations[0].similarity).toBe(0.85);
  });

  it("invalidates the selection cache when the gene or variant literature sync timestamp advances", async () => {
    let geneSync: number | null = null;
    let variantSync: number | null = null;
    mocks.lastSync.mockImplementation((key: string) => {
      if (key === "v3::PAH") return geneSync;
      if (key.startsWith("v3::PAH::") && key.includes("R408W")) return variantSync;
      return null;
    });
    mocks.search.mockImplementation(async (_g, _k, _s, query) => {
      if (!query) geneSync = geneSync ?? 1000;
      else if (query.includes("R408W")) variantSync = variantSync ?? 1001;
      return {
        citations: [paper(query ? "variant" : "gene", "PAH p.Arg408Trp activity.")],
        degraded: false,
      };
    });
    mocks.ranked.mockResolvedValue([{ ...paper("gene", "PAH p.Arg408Trp activity."), similarity: 0.9 }]);

    // Cold selection populates sync timestamps during the flight and caches under the post-flight sync key.
    await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "live-key", undefined, "live-key");
    expect(mocks.search).toHaveBeenCalledTimes(3);

    mocks.search.mockClear();
    await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "live-key", undefined, "live-key");
    expect(mocks.search).not.toHaveBeenCalled();

    // Advancing the gene sync timestamp invalidates the cached selection.
    geneSync = 2000;
    await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "live-key", undefined, "live-key");
    expect(mocks.search).toHaveBeenCalledTimes(3);

    mocks.search.mockClear();
    await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "live-key", undefined, "live-key");
    expect(mocks.search).not.toHaveBeenCalled();

    // Advancing the variant sync timestamp also invalidates the cached selection.
    variantSync = 2005;
    await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "live-key", undefined, "live-key");
    expect(mocks.search).toHaveBeenCalledTimes(3);

    mocks.search.mockClear();
    await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "live-key", undefined, "live-key");
    expect(mocks.search).not.toHaveBeenCalled();
  });

  it("coalesces concurrent cold callers on baseKey even if literature sync timestamps change mid-flight", async () => {
    let geneSync: number | null = null;
    let variantSync: number | null = null;
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    mocks.lastSync.mockImplementation((key: string) => {
      if (key === "v3::PAH") return geneSync;
      if (key.startsWith("v3::PAH::") && key.includes("R408W")) return variantSync;
      return null;
    });
    mocks.search.mockImplementation(async (_g, _k, _s, query) => {
      if (!query) geneSync = 1000;
      await gate;
      if (query?.includes("R408W")) variantSync = 1001;
      return {
        citations: [paper(query ? "variant" : "gene", "PAH p.Arg408Trp activity.")],
        degraded: false,
      };
    });
    mocks.ranked.mockResolvedValue([{ ...paper("gene", "PAH p.Arg408Trp activity."), similarity: 0.91 }]);

    const caller1 = selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "live-key", undefined, "live-key");
    // Flush microtasks so caller1 has entered searchGeneLiterature and updated geneSync to 1000.
    await Promise.resolve();
    expect(geneSync).toBe(1000);

    const caller2 = selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "live-key", undefined, "live-key");
    releaseGate();

    const [res1, res2] = await Promise.all([caller1, caller2]);
    expect(res1.scopes.gene).toBe("complete");
    expect(res2.scopes.gene).toBe("complete");
    expect(mocks.search).toHaveBeenCalledTimes(3);

    mocks.search.mockClear();
    await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "live-key", undefined, "live-key");
    expect(mocks.search).not.toHaveBeenCalled();
  });

  it("caches under key:any when retrieveRelevantLiterature resolves [] for cold unembedded rows", async () => {
    mocks.search.mockResolvedValue({ citations: [paper("gene", "PAH p.Arg408Trp activity.")], degraded: false });
    // Cold searchGeneLiterature rows have has_embedding = 0, so retrieveRelevantLiterature(..., { throwOnEmbedError: true }) resolves [] without throwing.
    mocks.ranked.mockResolvedValue([]);

    const coldUnembedded = await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "live-key", undefined, "live-key");
    expect(coldUnembedded.scopes.gene).toBe("complete");
    expect(coldUnembedded.citations[0].similarity).toBeNull();
    expect(mocks.ranked).toHaveBeenCalledWith("PAH", expect.any(String), "live-key", expect.any(AbortSignal), Infinity, { throwOnEmbedError: true });

    mocks.search.mockClear();
    mocks.ranked.mockClear();
    const cachedHit = await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "live-key", undefined, "live-key");
    expect(mocks.search).not.toHaveBeenCalled();
    expect(mocks.ranked).not.toHaveBeenCalled();
    expect(cachedHit.citations[0].similarity).toBeNull();
  });

  it("refuses to cache under key:any when retrieveRelevantLiterature rejects on a query-embedding failure and retries next call", async () => {
    mocks.search.mockResolvedValue({ citations: [paper("gene", "PAH p.Arg408Trp activity.")], degraded: false });
    mocks.ranked.mockRejectedValueOnce(new Error("embedding quota exceeded"));

    const failedEmbed = await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "live-key", undefined, "live-key");
    expect(failedEmbed.scopes.gene).toBe("complete");
    expect(failedEmbed.citations[0].similarity).toBeNull();
    expect(mocks.ranked).toHaveBeenCalledWith("PAH", expect.any(String), "live-key", expect.any(AbortSignal), Infinity, { throwOnEmbedError: true });

    mocks.search.mockClear();
    mocks.ranked.mockResolvedValueOnce([{ ...paper("gene", "PAH p.Arg408Trp activity."), similarity: 0.82 }]);
    const retried = await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "live-key", undefined, "live-key");
    expect(mocks.search).toHaveBeenCalledTimes(3);
    expect(retried.citations[0].similarity).toBe(0.82);

    mocks.search.mockClear();
    const cachedHit = await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "live-key", undefined, "live-key");
    expect(mocks.search).not.toHaveBeenCalled();
    expect(cachedHit.citations[0].similarity).toBe(0.82);
  });

  it("invalidates the selection cache when the clinical / functional scope sync timestamp advances", async () => {
    let geneSync: number | null = null;
    let variantSync: number | null = null;
    let focusedSync: number | null = null;
    mocks.lastSync.mockImplementation((key: string) => {
      if (key === "v3::PAH") return geneSync;
      if (key.startsWith("v3::PAH::") && key.includes("R408W")) return variantSync;
      if (key.startsWith("v3::PAH::") && key.includes("case report")) return focusedSync;
      return null;
    });
    mocks.search.mockImplementation(async (_g, _k, _s, query) => {
      if (!query) geneSync = geneSync ?? 1000;
      else if (query.includes("R408W")) variantSync = variantSync ?? 1001;
      else if (query.includes("case report")) focusedSync = focusedSync ?? 1002;
      return {
        citations: [paper(query ? (query.includes("case report") ? "focused" : "variant") : "gene", "PAH p.Arg408Trp activity.")],
        degraded: false,
      };
    });
    mocks.ranked.mockResolvedValue([{ ...paper("gene", "PAH p.Arg408Trp activity."), similarity: 0.9 }]);

    await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "live-key", undefined, "live-key");
    expect(mocks.search).toHaveBeenCalledTimes(3);

    mocks.search.mockClear();
    await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "live-key", undefined, "live-key");
    expect(mocks.search).not.toHaveBeenCalled();

    // Advancing the 3rd (clinical / functional) sync timestamp invalidates the cached selection.
    focusedSync = 2010;
    await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "live-key", undefined, "live-key");
    expect(mocks.search).toHaveBeenCalledTimes(3);

    mocks.search.mockClear();
    await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "live-key", undefined, "live-key");
    expect(mocks.search).not.toHaveBeenCalled();
  });

  it("skips cache.set when a sync timestamp advances between Phase 1 settlement and flight completion (TOCTOU fence)", async () => {
    let geneSync: number | null = 1000;
    mocks.lastSync.mockImplementation((key: string) => {
      if (key === "v3::PAH") return geneSync;
      return null;
    });
    mocks.search.mockImplementation(async (_g, _k, _s, query) => ({
      citations: [paper(query ? "variant" : `gene-${geneSync}`, "PAH p.Arg408Trp activity.")],
      degraded: false,
    }));
    mocks.ranked.mockImplementationOnce(async () => {
      // Simulate a concurrent force-refresh updating geneSync while ranking is awaiting after Phase 1 settled at 1000.
      geneSync = 2000;
      return [{ ...paper("gene-1000", "PAH p.Arg408Trp activity."), similarity: 0.9 }];
    });

    const staleFlight = await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "live-key", undefined, "live-key");
    expect(staleFlight.citations.map((c) => c.id)).toContain("gene-1000");

    // Because geneSync advanced from 1000 -> 2000 after Phase 1, the stale 1000 selection must not be cached under sync 2000.
    mocks.search.mockClear();
    mocks.ranked.mockResolvedValue([{ ...paper("gene-2000", "PAH p.Arg408Trp activity."), similarity: 0.92 }]);
    const freshFlight = await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "live-key", undefined, "live-key");
    expect(mocks.search).toHaveBeenCalledTimes(3);
    expect(freshFlight.citations.map((c) => c.id)).toContain("gene-2000");
    expect(freshFlight.citations.map((c) => c.id)).not.toContain("gene-1000");

    // Once settled consistently at 2000, subsequent calls hit the cache.
    mocks.search.mockClear();
    const cachedHit = await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "live-key", undefined, "live-key");
    expect(mocks.search).not.toHaveBeenCalled();
    expect(cachedHit.citations.map((c) => c.id)).toContain("gene-2000");
  });

  it("caches empty retrieveRelevantLiterature results when gene papers are empty under key:any or under key:none", async () => {
    // 1. Genuinely empty gene scope under key:any: empty embeddings are expected and cacheable.
    mocks.search.mockResolvedValue({ citations: [], degraded: false });
    mocks.ranked.mockResolvedValue([]);

    await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "live-key", undefined, "live-key");
    expect(mocks.search).toHaveBeenCalledTimes(3);

    mocks.search.mockClear();
    await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", "live-key", undefined, "live-key");
    expect(mocks.search).not.toHaveBeenCalled();

    // 2. Non-empty gene scope under key:none: empty embeddings are expected and cacheable.
    clearLiteratureSummaryCache();
    mocks.search.mockResolvedValue({ citations: [paper("gene", "PAH p.Arg408Trp activity.")], degraded: false });
    mocks.ranked.mockResolvedValue([]);

    await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", undefined, undefined, undefined);
    expect(mocks.search).toHaveBeenCalledTimes(3);

    mocks.search.mockClear();
    await selectSummaryCitationsCached("PAH", "p.Arg408Trp", "P00439", undefined, undefined, undefined);
    expect(mocks.search).not.toHaveBeenCalled();
  });
});

describe("retrieveRelevantLiterature throwOnEmbedError integration (real SQLite)", () => {
  it("resolves [] without throwing when fresh synced rows all have has_embedding = 0, and rejects only on embed error/abort when has_embedding = 1", async () => {
    const rag = await vi.importActual<typeof import("./literature-rag.ts")>("./literature-rag.ts");
    const fetchSpy = vi.spyOn(global, "fetch").mockImplementation(async () =>
      new Response(
        JSON.stringify({
          hitCount: 1,
          resultList: {
            result: [
              {
                id: "1001",
                source: "MED",
                title: "PAH missense variant study",
                abstractText: "PAH p.Arg408Trp markedly reduces enzyme activity.",
                authorString: "Doe J",
                journalTitle: "Hum Mutat",
                pubYear: "2025",
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    try {
      rag.resetDbForTesting();

      // 1. Cold searchGeneLiterature stores fresh rows with has_embedding = 0.
      const searchRes = await rag.searchGeneLiterature("PAH");
      expect(searchRes.degraded).toBe(false);
      expect(searchRes.citations).toHaveLength(1);
      mocks.getGeminiClient.mockImplementation(() => {
        throw new Error("should not call Gemini when no row has an embedding");
      });
      await expect(
        rag.retrieveRelevantLiterature("PAH", "PAH activity", "live-key", undefined, Infinity, {
          throwOnEmbedError: true,
        }),
      ).resolves.toEqual([]);
      expect(mocks.getGeminiClient).not.toHaveBeenCalled();

      // 2. Synced row with has_embedding = 1: embedding failure rejects with throwOnEmbedError, resolves [] without it.
      rag.resetDbForTesting();
      mocks.getGeminiClient.mockReturnValue({
        models: {
          embedContent: vi.fn().mockResolvedValue({
            embeddings: [{ values: new Array(768).fill(0.5) }],
          }),
        },
      });
      const syncedCount = await rag.syncLiteratureForGene("PAH", "live-key");
      expect(syncedCount).toBe(1);

      mocks.getGeminiClient.mockReturnValue({
        models: {
          embedContent: vi.fn().mockRejectedValue(new Error("embed service unavailable")),
        },
      });
      await expect(
        rag.retrieveRelevantLiterature("PAH", "PAH activity", "live-key", undefined, Infinity, {
          throwOnEmbedError: true,
        }),
      ).rejects.toThrow("embed service unavailable");
      await expect(
        rag.retrieveRelevantLiterature("PAH", "PAH activity", "live-key", undefined, Infinity),
      ).resolves.toEqual([]);

      // 3. Aborted signal rejects with throwOnEmbedError and resolves [] when omitted.
      const aborted = AbortSignal.abort(new Error("retrieval aborted"));
      await expect(
        rag.retrieveRelevantLiterature("PAH", "PAH activity", "live-key", aborted, Infinity, {
          throwOnEmbedError: true,
        }),
      ).rejects.toThrow("retrieval aborted");
      await expect(
        rag.retrieveRelevantLiterature("PAH", "PAH activity", "live-key", aborted, Infinity),
      ).resolves.toEqual([]);
    } finally {
      rag.resetDbForTesting();
      fetchSpy.mockRestore();
    }
  });
});
