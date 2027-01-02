import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  cosineSimilarity,
  getEmbedding,
  syncLiteratureForGene,
  retrieveRelevantLiterature,
  getGeneCitations,
  formatQueryForEuropePmc,
  cleanLiteratureText,
  literatureCacheKey,
  isLiteratureCacheStale,
  isLiteratureEmbeddingStale,
  getLastLiteratureSync,
  getLiteratureHitCount,
  recordLiteratureSync,
  buildPaperUrl,
  searchGeneLiterature,
  migrateLiteratureSchema,
  resetDbForTesting,
  LITERATURE_CACHE_SCHEMA_VERSION,
  fetchCitationsByPmids,
  fetchLiteraturePage
} from "./literature-rag.ts";

// Mock the Gemini client to avoid external API calls during testing
vi.mock("./gemini-client.ts", () => {
  return {
    getGeminiClient: () => {
      return {
        models: {
          embedContent: async ({ contents }: { contents: string | string[] }) => {
            const items = Array.isArray(contents) ? contents : [contents];
            return {
              embeddings: items.map((text) => {
                // Generate deterministic mock vectors based on keyword contents
                const isPathogenic = text.toLowerCase().includes("pathogenic");
                const isPAH = text.toLowerCase().includes("pah");
                // Construct mock 1024-dimensional vectors
                const values = new Array(1024).fill(0.1);
                if (isPathogenic) values[0] = 0.9;
                if (isPAH) values[1] = 0.8;
                return { values };
              })
            };
          }
        }
      };
    }
  };
});

describe("Literature RAG and Vector Search Service Unit Tests", () => {
  beforeEach(() => {
    resetDbForTesting();
    // NOTE: this suite used to `fs.rmSync` the shared database here and in afterEach, which
    // deleted the developer's real `data/shared_state.sqlite`. The module already uses an
    // in-memory database under NODE_ENV=test (literature-rag.ts:11), so resetting the
    // singleton alone gives a clean store and the file deletions were pure data loss.
  });

  afterEach(() => {
    resetDbForTesting();
  });

  describe("curated PMID hydration", () => {
    it("fetches exact IDs without a gene filter and leaves search membership untouched", async () => {
      const fetchMock = vi.spyOn(global, "fetch").mockResolvedValue(new Response(JSON.stringify({
        hitCount: 1, resultList: { result: [{ id: "123", source: "MED", title: "Old protein nomenclature", abstractText: "No contemporary gene or variant notation.", pubYear: "1990" }] },
      })));
      try {
        const citations = await fetchCitationsByPmids(["123", "123"]);
        expect(citations.map(c => c.id)).toEqual(["123"]);
        const query = new URL(String(fetchMock.mock.calls[0][0])).searchParams.get("query");
        expect(query).toBe("(EXT_ID:123) AND SRC:MED");
        expect(isLiteratureCacheStale("PAH")).toBe(true);
      } finally { fetchMock.mockRestore(); }
    });
    it("refuses incomplete or unexpected identifiers instead of presenting a complete curated lookup", async () => {
      const fetchMock = vi.spyOn(global, "fetch").mockResolvedValue(new Response(JSON.stringify({resultList:{result:[{id:"999",title:"Wrong paper",abstractText:"Text"}]}})));
      try { await expect(fetchCitationsByPmids(["123"])).rejects.toThrow("every curated PMID"); }
      finally { fetchMock.mockRestore(); }
    });
  });

  describe("cosineSimilarity", () => {
    it("should return 1 for identical vectors", () => {
      const a = new Float32Array([1.0, 2.0, 3.0]);
      const b = new Float32Array([1.0, 2.0, 3.0]);
      expect(cosineSimilarity(a, b)).toBeCloseTo(1.0, 4);
    });

    it("should return 0 for perpendicular vectors", () => {
      const a = new Float32Array([1.0, 0.0]);
      const b = new Float32Array([0.0, 1.0]);
      expect(cosineSimilarity(a, b)).toBe(0);
    });

    it("should compute correct cosine similarity values", () => {
      const a = new Float32Array([3.0, 4.0]);
      const b = new Float32Array([4.0, 3.0]);
      // Dot product = 24. NormA = 5. NormB = 5. Similarity = 24/25 = 0.96
      expect(cosineSimilarity(a, b)).toBeCloseTo(0.96, 4);
    });
  });

  describe("getEmbedding", () => {
    it("should parse the current @google/genai embeddings array response", async () => {
      const embedding = await getEmbedding("test PAH mutation text");
      expect(embedding).toBeInstanceOf(Float32Array);
      expect(embedding).toHaveLength(1024);
      expect(embedding[1]).toBeCloseTo(0.8, 4); // PAH flag should be active
    });

    it("should preserve compatibility with the legacy singular embedding response", async () => {
      const geminiModule = await import("./gemini-client.ts");
      const legacyClient = vi.spyOn(geminiModule, "getGeminiClient").mockReturnValue({
        models: {
          embedContent: vi.fn().mockResolvedValue({ embedding: { values: [1, 0, 0] } })
        }
      } as any);

      try {
        const embedding = await getEmbedding("legacy response");
        expect(Array.from(embedding)).toEqual([1, 0, 0]);
      } finally {
        legacyClient.mockRestore();
      }
    });
  });

  describe("syncLiteratureForGene and retrieval", () => {
    it("should query mock API, insert abstracts, and fetch them", async () => {
      // Mock global fetch for Europe PMC REST API
      const mockEuropePmcResult = {
        resultList: {
          result: [
            {
              pmid: "123456",
              title: "Pathogenic PAH mutation characterization",
              abstractText: "We found that PAH mutation p.Arg408His causes folding disruption.",
            authorString: "Smith J, Doe J",
            journalTitle: "J Biol Chem",
              pubYear: "2023",
              pubTypeList: { pubType: ["Case Reports"] },
              meshHeadingList: { meshHeading: [{ descriptorName: "Phenylketonurias" }] },
              keywordList: { keyword: ["PAH", "folding"] }
            },
            {
              pmid: "789012",
              title: "Functional study of mutations",
              abstractText: "This functional study analyzes benign protein variants.",
              authorString: "Johnson A",
              journalTitle: "Nature Gen",
              pubYear: "2024"
            }
          ]
        }
      };

      const originalFetch = global.fetch;
      global.fetch = vi.fn().mockImplementation(() => {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(mockEuropePmcResult)
        } as Response);
      });

      try {
        // 1. Sync
        const count = await syncLiteratureForGene("PAH");
        expect(count).toBe(2);

        // 2. Fetch citations for list view
        const citationsList = await getGeneCitations("PAH");
        expect(citationsList).toHaveLength(2);
        expect(citationsList[0].id).toBe("789012"); // Ordered by year descending
        expect(citationsList.find(citation => citation.id === "123456")).toMatchObject({
          publicationTypes: ["Case Reports"],
          meshHeadings: ["Phenylketonurias"],
          authorKeywords: ["PAH", "folding"],
        });

        // 3. Perform RAG query
        // Query contains "pathogenic", so Smith J's paper (which contains "Pathogenic") should score higher.
        const rankedCitations = await retrieveRelevantLiterature("PAH", "pathogenic PAH");
        expect(rankedCitations).toHaveLength(2);
        expect(rankedCitations[0].id).toBe("123456"); // First because similarity is higher
        expect(rankedCitations[0].similarity).toBeGreaterThan(rankedCitations[1].similarity);
      } finally {
        // Restore fetch even on assertion failure, or every later suite runs mocked.
        global.fetch = originalFetch;
      }
    });

    it("should format PubMed/MeSH syntax into clean Europe PMC queries", () => {
      const defaultQ = formatQueryForEuropePmc(undefined, "CNNM2");
      expect(defaultQ).toContain("CNNM2");
      expect(defaultQ).toContain("mutation");

      const pubmedQ = '(CNNM2[Gene]) AND ("missense"[All Fields] OR "mutation"[All Fields] OR p.ser489cys)';
      const formatted = formatQueryForEuropePmc(pubmedQ, "CNNM2");
      expect(formatted).not.toContain("[Gene]");
      expect(formatted).not.toContain("[All Fields]");
      expect(formatted).toContain("CNNM2");
      expect(formatted).toContain("p.ser489cys");
    });
  });

  describe("cleanLiteratureText", () => {
    it("strips raw inline tags, keeping the text between them", () => {
      expect(cleanLiteratureText("Role of <i>Abca1</i> in lipid transport")).toBe(
        "Role of Abca1 in lipid transport"
      );
    });

    it("decodes entity-encoded tags first, then strips them (the &lt;i&gt; screenshot bug)", () => {
      expect(
        cleanLiteratureText(
          "Biomarkers in liver fibrosis: transcriptomic analysis and &lt;i&gt;In Vivo&lt;/i&gt; validation."
        )
      ).toBe("Biomarkers in liver fibrosis: transcriptomic analysis and In Vivo validation.");
    });

    it("decodes &amp; only after tag stripping", () => {
      expect(cleanLiteratureText("ATP &amp; energy via &lt;b&gt;flux&lt;/b&gt;")).toBe(
        "ATP & energy via flux"
      );
    });

    it("turns headings into paragraph breaks without gluing the following text", () => {
      expect(cleanLiteratureText("<h4>Background</h4>We screened patients.")).toBe(
        "Background\n\nWe screened patients."
      );
    });

    it("returns an empty string for empty input", () => {
      expect(cleanLiteratureText("")).toBe("");
    });
  });

  describe("literatureCacheKey, staleness, and hit counts", () => {
    it("normalizes the gene and scopes keys per query", () => {
      expect(literatureCacheKey(" acot9 ")).toBe(`v${LITERATURE_CACHE_SCHEMA_VERSION}::ACOT9`);
      expect(literatureCacheKey("ACOT9", "   ")).toBe(`v${LITERATURE_CACHE_SCHEMA_VERSION}::ACOT9`);
      expect(literatureCacheKey("ACOT9", "p.Lys272Asn")).toBe(`v${LITERATURE_CACHE_SCHEMA_VERSION}::ACOT9::p.Lys272Asn`);
    });

    it("treats a never-synced set as stale and a recorded sync as fresh", () => {
      const key = literatureCacheKey("GENEX", "custom query");
      expect(isLiteratureCacheStale(key)).toBe(true);
      recordLiteratureSync(key, "GENEX AND custom query", 1204);
      expect(isLiteratureCacheStale(key)).toBe(false);
      expect(getLiteratureHitCount(key)).toBe(1204);
    });
  });

  describe("buildPaperUrl", () => {
    it("routes each identifier source to its canonical page", () => {
      expect(buildPaperUrl("42433374", { source: "MED" })).toBe(
        "https://pubmed.ncbi.nlm.nih.gov/42433374/"
      );
      expect(buildPaperUrl("PPR998877", { source: "PPR" })).toBe(
        "https://europepmc.org/article/PPR/PPR998877"
      );
      expect(buildPaperUrl("PMC1234567", { source: "PMC" })).toBe(
        "https://www.ncbi.nlm.nih.gov/pmc/articles/PMC1234567/"
      );
      expect(buildPaperUrl("weird-id", {})).toContain("europepmc.org/search?query=weird-id");
    });
  });

  describe("searchGeneLiterature caching", () => {
    const emptyPage = { resultList: { result: [] }, hitCount: 0 };

    it("serves a fresh cached search without re-querying, and force bypasses it", async () => {
      const originalFetch = global.fetch;
      const fetchMock = vi
        .fn()
        .mockResolvedValue({ ok: true, json: () => Promise.resolve(emptyPage) } as Response);
      global.fetch = fetchMock;
      try {
        // First run: the set was never fetched, so this goes upstream.
        await searchGeneLiterature("TP53", undefined, undefined, "tp53 AND custom");
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // Second run: the entry is fresh, so it is served from cache.
        await searchGeneLiterature("TP53", undefined, undefined, "tp53 AND custom");
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // force=true (the Sync button) bypasses the fresh cache and re-queries.
        await searchGeneLiterature("TP53", undefined, undefined, "tp53 AND custom", true);
        expect(fetchMock).toHaveBeenCalledTimes(2);
      } finally {
        global.fetch = originalFetch;
      }
    });

    it("reports degraded=true when the upstream call fails, instead of a silent fallback", async () => {
      const originalFetch = global.fetch;
      global.fetch = vi.fn().mockRejectedValue(new Error("network down")) as any;
      try {
        const result = await searchGeneLiterature("TP53", undefined, undefined, "tp53 AND custom", true);
        expect(result.degraded).toBe(true);
        expect(Array.isArray(result.citations)).toBe(true);
      } finally {
        global.fetch = originalFetch;
      }
    });

    it("coalesces concurrent searches and keeps the live fetch alive when only one caller aborts", async () => {
      const originalFetch = global.fetch;
      let releaseFetch!: (value: Response) => void;
      const fetchMock = vi.fn().mockImplementation(
        () => new Promise<Response>((resolve) => { releaseFetch = resolve; })
      );
      global.fetch = fetchMock;
      try {
        const c1 = new AbortController();
        const c2 = new AbortController();
        const p1 = searchGeneLiterature("COALESCE", undefined, c1.signal);
        const p2 = searchGeneLiterature("COALESCE", undefined, c2.signal);
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

        c1.abort();
        await expect(p1).resolves.toEqual({
          citations: [], degraded: true, hitCount: null, nextCursor: null, syncedAt: null,
        });

        releaseFetch(new Response(JSON.stringify({
          hitCount: 1,
          resultList: {
            result: [{ id: "555", pmid: "555", source: "MED", title: "COALESCE live hit", abstractText: "COALESCE activity.", pubYear: "2026" }],
          },
        })));
        const r2 = await p2;
        expect(r2.degraded).toBe(false);
        expect(r2.citations.map(c => c.id)).toEqual(["555"]);
      } finally {
        global.fetch = originalFetch;
      }
    });

    it("lets a later caller join the newest search when a forced one starts while another is running", async () => {
      const originalFetch = global.fetch;
      const releases: Array<(value: Response) => void> = [];
      const fetchMock = vi.fn().mockImplementation(() => new Promise<Response>(resolve => { releases.push(resolve); }));
      const page = (id: string) => new Response(JSON.stringify({
        hitCount: 1,
        resultList: { result: [{ id, pmid: id, source: "MED", title: `Hit ${id}`, abstractText: "FORCEJOIN study.", pubYear: "2026" }] },
      }));
      global.fetch = fetchMock;
      try {
        const first = searchGeneLiterature("FORCEJOIN");
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
        const forced = searchGeneLiterature("FORCEJOIN", undefined, undefined, undefined, true);
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

        // A third, ordinary caller arrives while both run. It must join the forced (newest) search.
        const joiner = searchGeneLiterature("FORCEJOIN");
        await Promise.resolve();
        expect(fetchMock).toHaveBeenCalledTimes(2);

        releases[1](page("222"));
        expect((await forced).citations.map(c => c.id)).toEqual(["222"]);
        expect((await joiner).citations.map(c => c.id)).toEqual(["222"]);

        releases[0](page("111"));
        expect((await first).citations.map(c => c.id)).toEqual(["111"]);
      } finally {
        global.fetch = originalFetch;
      }
    });

    it("retries a transient 503 or HTML error page once and recovers", async () => {
      const originalFetch = global.fetch;
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response("<html>gateway error</html>", { status: 200 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({
          hitCount: 1,
          resultList: {
            result: [{ id: "556", pmid: "556", source: "MED", title: "Recovered hit", abstractText: "RETRYG study.", pubYear: "2026" }],
          },
        })));
      global.fetch = fetchMock;
      try {
        const result = await searchGeneLiterature("RETRYG", undefined, undefined, "RETRYG AND variant", true);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(result.degraded).toBe(false);
        expect(result.citations.map(c => c.id)).toEqual(["556"]);
      } finally {
        global.fetch = originalFetch;
      }
    });
  });

  describe("fetchCitationsByPmids resilience and embedding skip", () => {
    it("retries a transient 503 and survives latency past 5 seconds", async () => {
      vi.useFakeTimers();
      const originalFetch = global.fetch;
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response("", { status: 503 }))
        .mockImplementationOnce(() => new Promise<Response>((resolve) => {
          setTimeout(() => {
            resolve(new Response(JSON.stringify({
              hitCount: 1,
              resultList: { result: [{ id: "123", source: "MED", title: "Slow curated hit", abstractText: "Text.", pubYear: "2024" }] },
            })));
          }, 6_000);
        }));
      global.fetch = fetchMock;
      try {
        const work = fetchCitationsByPmids(["123"]);
        await vi.advanceTimersByTimeAsync(7_000);
        const rows = await work;
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(rows.map(r => r.id)).toEqual(["123"]);
      } finally {
        global.fetch = originalFetch;
        vi.useRealTimers();
      }
    });

    it("skips Gemini embedding calls when cached rows carry no embeddings", async () => {
      const originalFetch = global.fetch;
      global.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
        hitCount: 1,
        resultList: { result: [{ id: "801", pmid: "801", source: "MED", title: "NOEMBED hit", abstractText: "NOEMBED text.", pubYear: "2026" }] },
      }))) as any;
      const geminiModule = await import("./gemini-client.ts");
      // A rejected key completes the embedding sweep with no vectors, so the rows stay unembedded.
      const embedSpy = vi.fn().mockRejectedValue(Object.assign(new Error("Unauthorized"), { status: 401 }));
      const clientSpy = vi.spyOn(geminiModule, "getGeminiClient").mockReturnValue({
        models: { embedContent: embedSpy },
      } as any);
      try {
        await syncLiteratureForGene("NOEMBED");
        embedSpy.mockClear();
        const ranked = await retrieveRelevantLiterature("NOEMBED", "NOEMBED query");
        expect(ranked).toEqual([]);
        expect(embedSpy).not.toHaveBeenCalled();
      } finally {
        clientSpy.mockRestore();
        global.fetch = originalFetch;
      }
    });
  });

  describe("formatQueryForEuropePmc gene scoping (word boundary)", () => {
    it("leaves a query that mentions the gene as a whole word unscoped", () => {
      expect(formatQueryForEuropePmc("efface the marks with ACE inhibitors", "ACE")).toBe(
        "efface the marks with ACE inhibitors"
      );
      expect(formatQueryForEuropePmc("HLA-B expression in patients", "HLA-B")).toBe(
        "HLA-B expression in patients"
      );
    });

    it("still scopes when the gene appears only inside another token", () => {
      expect(formatQueryForEuropePmc("the FACEBOOK story", "ACE")).toBe("(the FACEBOOK story) AND ACE");
      // `HLA-B27` contains `HLA-B` as a substring but is not a mention of the gene —
      // the old substring check returned this unscoped.
      expect(formatQueryForEuropePmc("HLA-B27 and arthritis", "HLA-B")).toBe(
        "(HLA-B27 and arthritis) AND HLA-B"
      );
    });
  });

  describe("migrateLiteratureSchema re-open idempotence", () => {
    // Regression guard for the startup backfill: it must attribute only membership-less
    // legacy rows to the default key, and stay a no-op on repeat opens — a custom-query
    // paper must never gain default-key membership, no matter how many restarts happen.
    it("attributes only membership-less rows, and is stable across re-opens", async () => {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(":memory:");
      try {
        // Legacy shape: no `has_embedding` / `url` columns, no syncs table.
        db.exec(`
          CREATE TABLE literature_abstracts (
            id TEXT PRIMARY KEY,
            gene TEXT NOT NULL,
            title TEXT NOT NULL,
            abstract TEXT NOT NULL,
            authors TEXT,
            journal TEXT,
            year INTEGER,
            embedding BLOB NOT NULL,
            created_at INTEGER NOT NULL
          );
          CREATE TABLE literature_query_members (
            cache_key TEXT NOT NULL,
            paper_id TEXT NOT NULL,
            added_at INTEGER NOT NULL,
            PRIMARY KEY (cache_key, paper_id)
          );
        `);
        const insertPaper = db.prepare(
          "INSERT INTO literature_abstracts (id, gene, title, abstract, embedding, created_at) VALUES (?, ?, ?, ?, ?, ?)"
        );
        const zero = Buffer.alloc(768 * 4);
        insertPaper.run("111", "TP53", "Legacy paper", "Abstract", zero, 1);
        insertPaper.run("222", "TP53", "Custom-only paper", "Abstract", zero, 2);
        db.prepare(
          "INSERT INTO literature_query_members (cache_key, paper_id, added_at) VALUES (?, ?, ?)"
        ).run("TP53::tp53 AND custom", "222", 3);

        const members = () =>
          (db.prepare("SELECT cache_key, paper_id FROM literature_query_members").all() as Array<{ cache_key: string; paper_id: string }>);

        migrateLiteratureSchema(db);
        expect(members()).toContainEqual({ cache_key: "TP53", paper_id: "111" });
        expect(members().filter((m) => m.paper_id === "222")).toEqual([
          { cache_key: "TP53::tp53 AND custom", paper_id: "222" }
        ]);

        // A second open (restart) must change nothing.
        migrateLiteratureSchema(db);
        expect(members()).toHaveLength(2);
      } finally {
        db.close();
      }
    });
  });

  describe("searchGeneLiterature live ordering", () => {
    it("returns live results in cache order (year DESC), not upstream page order", async () => {
      const originalFetch = global.fetch;
      const page = {
        resultList: {
          result: [
            {
              pmid: "100",
              title: "Older study",
              abstractText: "Abstract one.",
              authorString: "Smith J",
              journalTitle: "J One",
              pubYear: "2020"
            },
            {
              pmid: "200",
              title: "Newer study",
              abstractText: "Abstract two.",
              authorString: "Jones A",
              journalTitle: "J Two",
              pubYear: "2024"
            }
          ]
        },
        hitCount: 2
      };
      const fetchMock = vi
        .fn()
        .mockResolvedValue({ ok: true, json: () => Promise.resolve(page) } as Response);
      global.fetch = fetchMock;
      try {
        // Upstream page order is 2020-then-2024; the live read must come back in the
        // same year-DESC order the cached SELECT (and every later render) uses.
        const result = await searchGeneLiterature("TP53", undefined, undefined, "tp53 AND ordering", true);
        expect(result.degraded).toBe(false);
        expect(result.citations.map((c) => c.id)).toEqual(["200", "100"]);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // Second run is served from the fresh cache with identical ordering and no fetch.
        const cached = await searchGeneLiterature("TP53", undefined, undefined, "tp53 AND ordering");
        expect(cached.degraded).toBe(false);
        expect(cached.citations.map((c) => c.id)).toEqual(["200", "100"]);
        expect(fetchMock).toHaveBeenCalledTimes(1);
      } finally {
        global.fetch = originalFetch;
      }
    });
  });

  describe("retrieveRelevantLiterature stale cache refresh", () => {
    it("re-syncs stale gene cache even when older papers already exist", async () => {
      const originalFetch = global.fetch;
      let tNow = 1_700_000_000_000;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => tNow);
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          hitCount: 1,
          resultList: {
            result: [{
              id: "9001",
              pmid: "9001",
              source: "MED",
              title: "STALEREFRESH pathogenic mechanism",
              abstractText: "Pathogenic STALEREFRESH study.",
              authorString: "Doe J",
              journalTitle: "J Biol",
              pubYear: "2024"
            }]
          }
        })
      } as unknown as Response);
      global.fetch = fetchMock;
      try {
        // First call syncs 1 paper when cache is empty.
        const first = await retrieveRelevantLiterature("STALEREFRESH", "STALEREFRESH pathogenic", undefined, undefined, 5);
        expect(first.length).toBeGreaterThanOrEqual(1);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // Within TTL, cached papers are returned without refetching.
        const fresh = await retrieveRelevantLiterature("STALEREFRESH", "STALEREFRESH pathogenic", undefined, undefined, 5);
        expect(fresh.length).toBeGreaterThanOrEqual(1);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // Past the 7-day TTL, retrieveRelevantLiterature must re-sync even though count > 0.
        tNow += 8 * 24 * 60 * 60 * 1000;
        const refreshed = await retrieveRelevantLiterature("STALEREFRESH", "STALEREFRESH pathogenic", undefined, undefined, 5);
        expect(refreshed.length).toBeGreaterThanOrEqual(1);
        expect(fetchMock).toHaveBeenCalledTimes(2);
      } finally {
        nowSpy.mockRestore();
        global.fetch = originalFetch;
      }
    });
  });

  describe("embedding freshness is tracked apart from browse freshness", () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const START = 1_700_000_000_000;
    const page = (ids: string[], extra: Record<string, unknown> = {}) =>
      new Response(JSON.stringify({
        hitCount: ids.length,
        resultList: {
          result: ids.map(id => ({ id, pmid: id, source: "MED", title: `Paper ${id}`, abstractText: "Pathogenic study.", pubYear: "2025" })),
        },
        ...extra,
      }));
    let now = START;
    let fetchMock: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      now = START;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      fetchMock = vi.spyOn(global, "fetch").mockImplementation(async () => page(["7001", "7002"]));
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("embeds a gene that was only browsed, instead of ranking nothing for seven days", async () => {
      const key = literatureCacheKey("BROWSEFIRST");
      await searchGeneLiterature("BROWSEFIRST");
      expect(getLastLiteratureSync(key)).toBe(START);
      expect(isLiteratureCacheStale(key)).toBe(false);
      expect(isLiteratureEmbeddingStale(key)).toBe(true);

      const ranked = await retrieveRelevantLiterature("BROWSEFIRST", "pathogenic");
      expect(ranked.map(c => c.id).sort()).toEqual(["7001", "7002"]);
      expect(fetchMock).toHaveBeenCalledTimes(2); // the browse, then the embedding sync
      expect(isLiteratureEmbeddingStale(key)).toBe(false);

      await retrieveRelevantLiterature("BROWSEFIRST", "pathogenic");
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("keeps the embedding time when a later browse refreshes the same set", async () => {
      const key = literatureCacheKey("BROWSELATER");
      await syncLiteratureForGene("BROWSELATER");
      now += 6 * DAY_MS;
      await searchGeneLiterature("BROWSELATER", undefined, undefined, undefined, true);
      expect(getLastLiteratureSync(key)).toBe(now);
      expect(isLiteratureEmbeddingStale(key)).toBe(false);

      // Eight days after the embedding and two after the browse: only the embedding has expired, which
      // shows the browse neither cleared the embedding time nor moved it forward.
      now += 2 * DAY_MS;
      expect(isLiteratureCacheStale(key)).toBe(false);
      expect(isLiteratureEmbeddingStale(key)).toBe(true);
    });

    it("records an empty sweep as embedded, so a gene with no papers is not searched on every read", async () => {
      fetchMock.mockImplementation(async () => page([]));
      expect(await retrieveRelevantLiterature("NOPAPERS", "pathogenic")).toEqual([]);
      expect(await retrieveRelevantLiterature("NOPAPERS", "pathogenic")).toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it.each([
      { label: "waits 60 s after a transient failure", gene: "BROWSE503", message: "Service Unavailable", status: 503, staleAfterCooldown: true },
      { label: "waits the full week after a rejected key", gene: "BROWSE401", message: "Unauthorized", status: 401, staleAfterCooldown: false },
    ])("$label, even when a browse refreshes the set in between", async ({ gene, message, status, staleAfterCooldown }) => {
      const geminiModule = await import("./gemini-client.ts");
      const embedContent = vi.fn().mockRejectedValue(Object.assign(new Error(message), { status }));
      vi.spyOn(geminiModule, "getGeminiClient").mockReturnValue({ models: { embedContent } } as any);
      const key = literatureCacheKey(gene);

      await searchGeneLiterature(gene);
      expect(await retrieveRelevantLiterature(gene, "pathogenic")).toEqual([]);
      expect(embedContent).toHaveBeenCalledTimes(1);

      now += 30_000;
      await searchGeneLiterature(gene, undefined, undefined, undefined, true);
      expect(await retrieveRelevantLiterature(gene, "pathogenic")).toEqual([]);
      expect(embedContent).toHaveBeenCalledTimes(1);

      now += 31_000;
      expect(isLiteratureCacheStale(key)).toBe(false);
      expect(isLiteratureEmbeddingStale(key)).toBe(staleAfterCooldown);
      await retrieveRelevantLiterature(gene, "pathogenic");
      expect(embedContent).toHaveBeenCalledTimes(staleAfterCooldown ? 2 : 1);

      now = START + 8 * DAY_MS;
      expect(isLiteratureEmbeddingStale(key)).toBe(true);
    });

    it("adds embedded_at to an existing syncs table and keeps its rows", async () => {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(":memory:");
      try {
        db.exec(`
          CREATE TABLE literature_abstracts (id TEXT PRIMARY KEY, gene TEXT NOT NULL, created_at INTEGER NOT NULL);
          CREATE TABLE literature_query_members (cache_key TEXT NOT NULL, paper_id TEXT NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (cache_key, paper_id));
          CREATE TABLE literature_syncs (cache_key TEXT PRIMARY KEY, query TEXT NOT NULL, synced_at INTEGER NOT NULL, hit_count INTEGER, next_cursor TEXT);
          INSERT INTO literature_syncs VALUES ('v3::PAH', 'PAH', 123, 40, 'c1');
        `);
        migrateLiteratureSchema(db);
        migrateLiteratureSchema(db); // a second start must not add the column again
        expect(db.prepare("SELECT * FROM literature_syncs").all()).toEqual([
          { cache_key: "v3::PAH", query: "PAH", synced_at: 123, hit_count: 40, next_cursor: "c1", embedded_at: null },
        ]);
      } finally {
        db.close();
      }
    });

    it("returns the count, cursor and sync time of the sweep that produced the list", async () => {
      fetchMock.mockImplementation(async () => page(["7001"], { hitCount: 40, nextCursorMark: "c1" }));
      const live = await searchGeneLiterature("METADATA");
      expect(live).toMatchObject({ degraded: false, hitCount: 40, nextCursor: "c1", syncedAt: START });

      now += 1_000;
      const cached = await searchGeneLiterature("METADATA");
      expect(cached).toEqual(live);

      // A later forced sweep replaces the stored values but not a result already handed out.
      fetchMock.mockImplementation(async () => page(["7002"], { hitCount: 1 }));
      const forced = await searchGeneLiterature("METADATA", undefined, undefined, undefined, true);
      expect(forced).toMatchObject({ hitCount: 1, nextCursor: null, syncedAt: now });
      expect(forced.citations.map(c => c.id)).toEqual(["7002"]);
      expect(live).toMatchObject({ hitCount: 40, nextCursor: "c1", syncedAt: START });
    });

    it("returns the metadata of a fresh empty set, and none for a degraded one", async () => {
      fetchMock.mockImplementation(async () => page([]));
      await searchGeneLiterature("EMPTYMETA");
      expect(await searchGeneLiterature("EMPTYMETA")).toEqual({
        citations: [], degraded: false, hitCount: 0, nextCursor: null, syncedAt: START,
      });

      fetchMock.mockImplementation(async () => new Response("", { status: 400 }));
      expect(await searchGeneLiterature("EMPTYMETA", undefined, undefined, undefined, true)).toEqual({
        citations: [], degraded: true, hitCount: null, nextCursor: null, syncedAt: null,
      });
    });
  });

  describe("syncLiteratureForGene batch embedding", () => {
    const makePapers = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        id: String(5000 + i),
        pmid: String(5000 + i),
        source: "MED",
        title: `BATCHGENE paper ${i}`,
        abstractText: `Functional variant evidence ${i}.`,
        authorString: "Doe J",
        journalTitle: "J Batch",
        pubYear: "2025",
      }));

    it("embeds 25 papers in a single batch embedContent call", async () => {
      const geminiModule = await import("./gemini-client.ts");
      const embedContent = vi.fn(async ({ contents }: { contents: string | string[] }) => {
        const list = Array.isArray(contents) ? contents : [contents];
        return { embeddings: list.map((_, idx) => ({ values: Array.from({ length: 768 }, (__, j) => (j === 0 ? idx + 1 : 0.01)) })) };
      });
      const spy = vi.spyOn(geminiModule, "getGeminiClient").mockReturnValue({ models: { embedContent } } as any);
      const originalFetch = global.fetch;
      global.fetch = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ hitCount: 25, resultList: { result: makePapers(25) } }))
      ) as any;
      try {
        const count = await syncLiteratureForGene("BATCHGENE1");
        expect(count).toBe(25);
        expect(embedContent).toHaveBeenCalledTimes(1);
        expect(Array.isArray(embedContent.mock.calls[0][0].contents)).toBe(true);
        expect(embedContent.mock.calls[0][0].contents).toHaveLength(25);
      } finally {
        spy.mockRestore();
        global.fetch = originalFetch;
      }
    });

    it("degrades directly to zero-vector rows on 429 without fanning out 25 per-item retries", async () => {
      const geminiModule = await import("./gemini-client.ts");
      const err429 = Object.assign(new Error("Too Many Requests"), { status: 429 });
      const embedContent = vi.fn().mockRejectedValue(err429);
      const spy = vi.spyOn(geminiModule, "getGeminiClient").mockReturnValue({ models: { embedContent } } as any);
      const originalFetch = global.fetch;
      global.fetch = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ hitCount: 25, resultList: { result: makePapers(25) } }))
      ) as any;
      try {
        const count = await syncLiteratureForGene("BATCH429");
        expect(count).toBe(25);
        expect(embedContent).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
        global.fetch = originalFetch;
      }
    });

    it("falls back per item on count mismatch so valid papers still receive embeddings", async () => {
      const geminiModule = await import("./gemini-client.ts");
      let calls = 0;
      const embedContent = vi.fn(async ({ contents }: { contents: string | string[] }) => {
        calls++;
        if (Array.isArray(contents)) return { embeddings: [{ values: new Array(768).fill(0.2) }] };
        if (contents.includes("paper 1")) throw new Error("Single abstract invalid");
        return { embeddings: [{ values: new Array(768).fill(0.3) }] };
      });
      const spy = vi.spyOn(geminiModule, "getGeminiClient").mockReturnValue({ models: { embedContent } } as any);
      const originalFetch = global.fetch;
      global.fetch = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ hitCount: 3, resultList: { result: makePapers(3) } }))
      ) as any;
      try {
        const count = await syncLiteratureForGene("BATCHFALLBACK");
        expect(count).toBe(3);
        expect(calls).toBe(4); // 1 batch + 3 single fallbacks
      } finally {
        spy.mockRestore();
        global.fetch = originalFetch;
      }
    });

    it("stores citations with a 60s retry cooldown when batch embedding fails transiently", async () => {
      const geminiModule = await import("./gemini-client.ts");
      const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
      let tNow = 1_700_000_000_000;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => tNow);
      const err429 = Object.assign(new Error("Too Many Requests"), { status: 429 });
      const embedContent = vi
        .fn()
        .mockRejectedValueOnce(err429)
        .mockImplementation(async ({ contents }: { contents: string | string[] }) => {
          const list = Array.isArray(contents) ? contents : [contents];
          return {
            embeddings: list.map((_, idx) => ({
              values: Array.from({ length: 768 }, (__, j) => (j === 0 ? idx + 1 : 0.01)),
            })),
          };
        });
      const spy = vi.spyOn(geminiModule, "getGeminiClient").mockReturnValue({ models: { embedContent } } as any);
      const originalFetch = global.fetch;
      const fetchMock = vi.fn().mockImplementation(async () =>
        new Response(JSON.stringify({ hitCount: 3, resultList: { result: makePapers(3) } }))
      );
      global.fetch = fetchMock as any;
      try {
        const key = literatureCacheKey("BATCHCOOLDOWN");
        const count = await syncLiteratureForGene("BATCHCOOLDOWN");
        expect(count).toBe(3);
        expect(await getGeneCitations("BATCHCOOLDOWN")).toHaveLength(3);
        expect(getLastLiteratureSync(key)).toBe(tNow - SEVEN_DAYS_MS + 60_000);
        expect(isLiteratureCacheStale(key)).toBe(false);

        // Still inside the 60s cooldown window.
        tNow += 59_000;
        expect(isLiteratureCacheStale(key)).toBe(false);

        // Past the 60s cooldown, retry re-runs sync and upgrades embeddings instead of skipping for 7 days.
        tNow += 2_000;
        expect(isLiteratureCacheStale(key)).toBe(true);
        const ranked = await retrieveRelevantLiterature("BATCHCOOLDOWN", "functional variant");
        expect(ranked).toHaveLength(3);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(embedContent).toHaveBeenCalledTimes(3); // 1 failed batch + 1 retry batch + 1 query embed
        expect(getLastLiteratureSync(key)).toBe(tNow);
        expect(isLiteratureCacheStale(key)).toBe(false);
      } finally {
        nowSpy.mockRestore();
        spy.mockRestore();
        global.fetch = originalFetch;
      }
    });

    it.each([
      {
        label: "missing GEMINI_API_KEY config error",
        gene: "BATCHNOKEY",
        viaClientThrow: true,
        err: new Error("GEMINI_API_KEY environment variable is required and must not be a placeholder value."),
      },
      {
        label: "401 Unauthorized embed error",
        gene: "BATCH401",
        viaClientThrow: false,
        err: Object.assign(new Error("Unauthorized"), { status: 401 }),
      },
      {
        label: "403 Forbidden embed error",
        gene: "BATCH403",
        viaClientThrow: false,
        err: Object.assign(new Error("Forbidden"), { status: 403 }),
      },
    ])(
      "keeps full 7-day sync TTL and stores unembedded citations on $label",
      async ({ gene, viaClientThrow, err }) => {
        const geminiModule = await import("./gemini-client.ts");
        const tNow = 1_700_000_000_000;
        let currentNow = tNow;
        const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
        const embedContent = vi.fn().mockRejectedValue(err);
        const spy = viaClientThrow
          ? vi.spyOn(geminiModule, "getGeminiClient").mockImplementation(() => {
              throw err;
            })
          : vi.spyOn(geminiModule, "getGeminiClient").mockReturnValue({ models: { embedContent } } as any);
        const originalFetch = global.fetch;
        const fetchMock = vi.fn().mockImplementation(async () =>
          new Response(JSON.stringify({ hitCount: 3, resultList: { result: makePapers(3) } }))
        );
        global.fetch = fetchMock as any;
        try {
          const key = literatureCacheKey(gene);
          const count = await syncLiteratureForGene(gene);
          expect(count).toBe(3);
          expect(await getGeneCitations(gene)).toHaveLength(3);
          expect(getLastLiteratureSync(key)).toBe(tNow);
          expect(isLiteratureCacheStale(key)).toBe(false);

          // Past 60s, the cache must remain fresh so unauthenticated calls do not re-fetch Europe PMC.
          currentNow += 61_000;
          expect(isLiteratureCacheStale(key)).toBe(false);
          // Returns [] without invoking query embedding, confirming rows were stored with has_embedding = 0.
          expect(await retrieveRelevantLiterature(gene, "functional variant")).toEqual([]);
          expect(fetchMock).toHaveBeenCalledTimes(1);
          expect(viaClientThrow ? spy : embedContent).toHaveBeenCalledTimes(1);
        } finally {
          nowSpy.mockRestore();
          spy.mockRestore();
          global.fetch = originalFetch;
        }
      }
    );

    it.each([
      {
        label: "503 Service Unavailable",
        gene: "BATCH503COOLDOWN",
        err: Object.assign(new Error("Service Unavailable"), { status: 503 }),
      },
      {
        label: "request timeout",
        gene: "BATCHTIMEOUTCOOLDOWN",
        err: new Error("Request timed out"),
      },
    ])("still stamps the 60s retry window on transient $label errors", async ({ gene, err }) => {
      const geminiModule = await import("./gemini-client.ts");
      const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
      const tNow = 1_700_000_000_000;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => tNow);
      const embedContent = vi.fn().mockRejectedValue(err);
      const spy = vi.spyOn(geminiModule, "getGeminiClient").mockReturnValue({ models: { embedContent } } as any);
      const originalFetch = global.fetch;
      global.fetch = vi.fn().mockImplementation(async () =>
        new Response(JSON.stringify({ hitCount: 3, resultList: { result: makePapers(3) } }))
      ) as any;
      try {
        const key = literatureCacheKey(gene);
        const count = await syncLiteratureForGene(gene);
        expect(count).toBe(3);
        expect(await getGeneCitations(gene)).toHaveLength(3);
        expect(getLastLiteratureSync(key)).toBe(tNow - SEVEN_DAYS_MS + 60_000);
        expect(isLiteratureCacheStale(key)).toBe(false);
        expect(embedContent).toHaveBeenCalledTimes(1);
      } finally {
        nowSpy.mockRestore();
        spy.mockRestore();
        global.fetch = originalFetch;
      }
    });
  });
});

describe("Europe PMC circuit breaker", () => {
  const OPEN_MESSAGE = "circuit breaker is OPEN";
  const COOLDOWN_MS = 60_000;
  const answer = (ids: string[]) => new Response(JSON.stringify({
    hitCount: ids.length,
    resultList: { result: ids.map(id => ({ id, source: "MED", title: `Paper ${id}`, abstractText: "Text.", pubYear: "2025" })) },
  }));
  let now = 1_700_000_000_000;
  let fetchMock: ReturnType<typeof vi.spyOn>;

  /** Every entry point that reaches Europe PMC, called while the breaker refuses requests. */
  async function expectEveryCallerRefused() {
    const sent = fetchMock.mock.calls.length;
    await expect(fetchLiteraturePage("BREAKER", undefined, "cursor")).rejects.toThrow(OPEN_MESSAGE);
    await expect(fetchCitationsByPmids(["1"])).rejects.toThrow(OPEN_MESSAGE);
    expect(await syncLiteratureForGene("BREAKER")).toBe(0);
    expect((await searchGeneLiterature("BREAKER", undefined, undefined, undefined, true)).degraded).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(sent);
  }

  beforeEach(async () => {
    resetDbForTesting();
    now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.spyOn(Math, "random").mockReturnValue(0.5); // no random spread: the cooldown is exactly 60 s
    fetchMock = vi.spyOn(global, "fetch").mockImplementation(async () => new Response("", { status: 400 }));
    for (let i = 0; i < 5; i++) {
      await expect(fetchCitationsByPmids(["1"])).rejects.toThrow("400");
    }
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resetDbForTesting();
  });

  it("sends one trial after the cooldown, refuses the others meanwhile, and closes when it succeeds", async () => {
    now += COOLDOWN_MS / 2;
    await expectEveryCallerRefused();

    // The refused callers above sent nothing, so they must not have moved the end of the cooldown.
    now += COOLDOWN_MS / 2 + 1;
    let finishTrial!: (value: Response) => void;
    fetchMock.mockImplementation(() => new Promise<Response>(resolve => { finishTrial = resolve; }));
    const trial = fetchCitationsByPmids(["1"]);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(6));

    await expectEveryCallerRefused();
    await expectEveryCallerRefused(); // a refusal must not hand the trial to the next caller either

    finishTrial(answer(["1"]));
    expect((await trial).map(c => c.id)).toEqual(["1"]);

    fetchMock.mockImplementation(async () => answer(["1"]));
    await Promise.all([fetchCitationsByPmids(["1"]), fetchLiteraturePage("BREAKER", undefined, "cursor")]);
    expect(fetchMock).toHaveBeenCalledTimes(8);
  });

  it("opens again for a full cooldown when the trial fails", async () => {
    now += COOLDOWN_MS + 1;
    await expect(fetchCitationsByPmids(["1"])).rejects.toThrow("400");
    await expectEveryCallerRefused();
    now += COOLDOWN_MS;
    await expectEveryCallerRefused();
    now += 1;
    fetchMock.mockImplementation(async () => answer(["1"]));
    await expect(fetchCitationsByPmids(["1"])).resolves.toHaveLength(1);
  });

  it("closes when the trial is answered, even if the answer lacks a requested PMID", async () => {
    now += COOLDOWN_MS + 1;
    fetchMock.mockImplementation(async () => answer(["999"]));
    await expect(fetchCitationsByPmids(["1"])).rejects.toThrow("every curated PMID");
    await expect(fetchLiteraturePage("BREAKER", undefined, "cursor")).resolves.toMatchObject({ hitCount: 1 });
  });
});
