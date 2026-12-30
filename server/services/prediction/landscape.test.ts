import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

// Isolate the post-fetch statistics from the network-bound modules.
vi.mock("./dbnsfp_local.ts", () => ({
  isLocalDbnsfpAvailable: vi.fn(() => false),
  isLocalDbnsfpStoreUnreadable: vi.fn(() => false),
  queryLocalDbnsfpVariant: vi.fn(async () => null),
  queryLocalDbnsfpLandscapeRows: vi.fn(async () => null),
  readLocalDbnsfpVersion: vi.fn(() => null)
}));
vi.mock("../external-api/uniprot.ts", () => ({
  resolveGeneToUniprot: vi.fn(async () => "P00439"),
  // Residue 5 is D.
  fetchUniprotSequence: vi.fn(async () => "MKVLDVGLGNCGVFSLLDKN")
}));

import { fetchLandscape, fetchLandscapeOverview } from "./landscape.ts";
import { landscapeCache } from "../infra/cache.ts";
import { fetchUniprotSequence } from "../external-api/uniprot.ts";
import { noteRateLimited } from "../infra/cache-scope.ts";
import {
  aggregateLandscape,
  candidateFromMyVariantHit,
  selectReferenceTranscript,
  type SnvCandidate
} from "./landscape-aggregate.ts";

const hit = (id: string, over: Record<string, unknown>) => ({ _id: id, dbnsfp: { aa: { ref: "D" }, ...over } });

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

describe("fetchLandscape", () => {
  it("computes mean / min / max / count per residue and averages conservation over nucleotides", async () => {
    const fetchSpy = vi.spyOn(global, "fetch");
    fetchSpy.mockResolvedValueOnce(
      jsonResponse({
        hits: [
          // Two alts at the same nucleotide: its conservation is counted once.
          hit("chr1:g.100A>G", { aa: { ref: "D", alt: "G", pos: 5 }, revel: { score: 0.2 }, alphamissense: { score: 0.1 }, "gerp++": { rs: 2 }, phylop: { "100way_vertebrate": { score: 1 } } }),
          hit("chr1:g.100A>C", { aa: { ref: "D", alt: "A", pos: 5 }, revel: { score: 0.8 }, alphamissense: { score: 0.9 }, "gerp++": { rs: 2 }, phylop: { "100way_vertebrate": { score: 1 } } }),
          hit("chr1:g.101T>C", { aa: { ref: "D", alt: "V", pos: 5 }, revel: { score: 0.5 }, alphamissense: { score: 0.5 }, "gerp++": { rs: 5 }, phylop: { "100way_vertebrate": { score: 4 } } })
        ]
      })
    );
    fetchSpy.mockResolvedValueOnce(jsonResponse({ src: { dbnsfp: { version: "4.4a" } } }));

    const { positions, meta } = await fetchLandscape("PAH", 5, 5);
    expect(positions).toHaveLength(1);
    const p = positions[0];
    expect(p.revelMean).toBeCloseTo(0.5);
    expect(p.revelMin).toBe(0.2);
    expect(p.revelMax).toBe(0.8);
    expect(p.revelCount).toBe(3);
    expect(p.amCount).toBe(3);
    // Nucleotides 100 (2) and 101 (5), not rows (2, 2, 5).
    expect(p.gerp).toBeCloseTo(3.5);
    expect(p.phylop).toBeCloseTo(2.5);
    expect(p.nucleotideCount).toBe(2);
    expect(p.aaref).toBe("D");
    expect(p.refMismatch).toBe(false);
    expect(meta.source).toBe("myvariant");
    expect(meta.sourceVersion).toBe("dbNSFP 4.4a");
    // "gerp++" must survive the query string: unencoded, '+' decodes to a space.
    expect(String(fetchSpy.mock.calls[0][0])).toContain("dbnsfp.gerp%2B%2B");
    fetchSpy.mockRestore();
  });
});

describe("fetchLandscape: what is cached (WP-I2)", () => {
  const oneHit = () =>
    jsonResponse({ hits: [hit("chr1:100A>G", { aa: { ref: "D", alt: "G", pos: 5 }, revel: { score: 0.2 }, alphamissense: { score: 0.1 } })] });
  const twoCalls = async (gene: string) => {
    const fetchSpy = vi.spyOn(global, "fetch").mockImplementation(async (url: any) =>
      String(url).includes("metadata") ? jsonResponse({ src: { dbnsfp: { version: "4.4a" } } }) : oneHit()
    );
    const first = await fetchLandscape(gene, 5, 5);
    const second = await fetchLandscape(gene, 5, 5);
    fetchSpy.mockRestore();
    return [first, second];
  };

  it("caches a complete landscape", async () => {
    const [first, second] = await twoCalls(`GATEOK${Date.now()}`);
    expect(first.meta.cached).toBe(false);
    expect(second.meta.cached).toBe(true);
  });

  it("does not cache one built while a provider was limiting requests", async () => {
    vi.mocked(fetchUniprotSequence).mockImplementation(async () => {
      noteRateLimited("rest.uniprot.org");
      return "MKVLDVGLGNCGVFSLLDKN";
    });
    try {
      const [, second] = await twoCalls(`GATELIM${Date.now()}`);
      expect(second.meta.cached).toBe(false);
    } finally {
      vi.mocked(fetchUniprotSequence).mockImplementation(async () => "MKVLDVGLGNCGVFSLLDKN");
    }
  });

  it("does not cache one whose reference sequence came back empty", async () => {
    vi.mocked(fetchUniprotSequence).mockImplementation(async () => "");
    try {
      const [, second] = await twoCalls(`GATEEMPTY${Date.now()}`);
      expect(second.meta.cached).toBe(false);
    } finally {
      vi.mocked(fetchUniprotSequence).mockImplementation(async () => "MKVLDVGLGNCGVFSLLDKN");
    }
  });
});

describe("remote fallback is explicit", () => {
  it("answers empty, and names why, when the local store is silent and LANDSCAPE_REMOTE_FALLBACK is off", async () => {
    const previous = process.env.LANDSCAPE_REMOTE_FALLBACK;
    process.env.LANDSCAPE_REMOTE_FALLBACK = "off";
    const fetchSpy = vi.spyOn(global, "fetch");
    try {
      const { positions, meta } = await fetchLandscape("FALLBACKOFF", 5, 5);
      expect(positions).toEqual([]);
      expect(meta.source).toBe("none");
      expect(meta.qualityFlags).toContain("remote-fallback-off");
      // The silent release switch this switch exists to prevent.
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      if (previous === undefined) delete process.env.LANDSCAPE_REMOTE_FALLBACK;
      else process.env.LANDSCAPE_REMOTE_FALLBACK = previous;
    }
  });
});

describe("nucleotide identity", () => {
  // myvariant.info ids carry no "g." separator. The old pattern required `g.<pos><ref>><alt>`, so
  // live myvariant candidates had `nucleotideKey: null` and the same nucleotide's three alt SNVs
  // were counted as three nucleotides in the codon-mean GERP++ / phyloP.
  it("reads the nucleotide out of myvariant's own id shape (chr7:117287507G>A)", () => {
    const a = candidateFromMyVariantHit(hit("chr7:117287507G>A", { aa: { ref: "D", alt: "G", pos: 5 }, "gerp++": { rs: 2 }, phylop: { "100way_vertebrate": { score: 1 } } }))!;
    const b = candidateFromMyVariantHit(hit("chr7:117287507G>C", { aa: { ref: "D", alt: "A", pos: 5 }, "gerp++": { rs: 2 }, phylop: { "100way_vertebrate": { score: 1 } } }))!;
    const c = candidateFromMyVariantHit(hit("chr7:117287508T>C", { aa: { ref: "D", alt: "V", pos: 5 }, "gerp++": { rs: 5 }, phylop: { "100way_vertebrate": { score: 4 } } }))!;
    expect(a.nucleotideKey).toBe("chr7:117287507");
    expect(b.nucleotideKey).toBe("chr7:117287507");
    const { positions } = aggregateLandscape([a, b, c], { start: 5, end: 5, sequence: null, choice: { transcript: null, basis: "unknown" } });
    // Nucleotides 117287507 (2) and 117287508 (5), not the three SNV rows (2, 2, 5).
    expect(positions[0].nucleotideCount).toBe(2);
    expect(positions[0].gerp).toBeCloseTo(3.5);
    expect(positions[0].phylop).toBeCloseTo(2.5);
  });
});

describe("window query", () => {
  it("asks for each residue by exact term, never a range (SOD1 p.Ala5Val lost residues 4-9)", async () => {
    const fetchSpy = vi.spyOn(global, "fetch");
    fetchSpy.mockImplementation(async () => jsonResponse({ hits: [] }));
    await fetchLandscape("SOD1", 1, 45);
    const urls = fetchSpy.mock.calls.map((c) => decodeURIComponent(String(c[0])).replace(/\+/g, " "));
    const queries = urls.filter((u) => u.includes("/v1/query"));
    // 45 residues are split over two requests of at most 40 terms.
    expect(queries).toHaveLength(2);
    for (const q of queries) {
      // myvariant.info indexes aa.pos as text: "[1 TO 31]" excludes "5" because "5" > "31".
      expect(q).not.toMatch(/\[\d+ TO \d+\]/);
    }
    const terms = queries.flatMap((q) => q.match(/dbnsfp\.aa\.pos:\d+/g) ?? []);
    expect(terms).toHaveLength(45);
    expect(terms).toContain("dbnsfp.aa.pos:5");
    expect(terms).toContain("dbnsfp.aa.pos:45");
    fetchSpy.mockRestore();
  });
});

describe("per-transcript aggregation", () => {
  // One SNV listed on three transcripts: MANE residue 116, an isoform residue 98, and a third.
  const multi = candidateFromMyVariantHit(
    hit("chr16:g.66823281T>C", {
      aa: { ref: "D", alt: "G", pos: [116, 98, 116] },
      ensembl: { transcriptid: ["ENST_MANE", "ENST_ISO2", "ENST_ISO3"] },
      mane: ["MANE Select", ".", "."],
      revel: { score: [0.231, 0.4, 0.231] },
      alphamissense: { score: [0.362, 0.5, 0.362] }
    })
  )!;

  it("reads an SNV once, on the MANE transcript, at that transcript's index", () => {
    const choice = selectReferenceTranscript([multi], null);
    expect(choice).toEqual({ transcript: "ENST_MANE", basis: "mane" });
    const { positions } = aggregateLandscape([multi], { start: 90, end: 120, sequence: null, choice });
    const at98 = positions.find((p) => p.residx === 98)!;
    const at116 = positions.find((p) => p.residx === 116)!;
    expect(at98.revelCount).toBe(0);
    expect(at116.revelCount).toBe(1);
    expect(at116.revelMean).toBeCloseTo(0.231);
    expect(at116.amMean).toBeCloseTo(0.362);
    expect(at116.substitutions).toEqual([{ alt: "G", am: 0.362, revel: 0.231, revelSnvs: [0.231] }]);
  });

  it("never counts more SNVs at a residue than a codon admits, however many transcripts list it", () => {
    const candidates: SnvCandidate[] = [];
    const alts = ["G", "N", "E", "V", "A", "H", "Y", "N", "G"]; // 9 SNVs, 7 distinct amino acids
    for (let i = 0; i < 48; i++) {
      // 48 rows: 9 SNVs at MANE residue 116, the rest another isoform's residue 116.
      const own = i < 9;
      candidates.push(
        candidateFromMyVariantHit(
          hit(`chr16:g.${own ? 1000 + Math.floor(i / 3) : 5000 + i}A>${"CGT"[i % 3]}`, {
            aa: { ref: "D", alt: own ? alts[i] : "G", pos: own ? [116, 200] : [300, 116] },
            ensembl: { transcriptid: ["ENST_MANE", "ENST_ISO2"] },
            mane: ["MANE Select", "."],
            revel: { score: [0.3, 0.3] },
            alphamissense: { score: [own ? 0.1 * (i + 1) : 0.99, 0.5] }
          })
        )!
      );
    }
    const choice = selectReferenceTranscript(candidates, null);
    const { positions, qualityFlags } = aggregateLandscape(candidates, { start: 116, end: 116, sequence: null, choice });
    // Summaries are over the 7 distinct substitutions, never over other isoforms' rows.
    expect(positions[0].amCount).toBe(7);
    expect(positions[0].substitutions).toHaveLength(7);
    expect(positions[0].amMax).toBeLessThan(0.99);
    expect(qualityFlags).not.toContain("overcount:116");
  });

  it("weighs a substitution once when two SNVs give the same amino acid", () => {
    const a = candidateFromMyVariantHit(hit("chr1:g.10A>G", { aa: { ref: "D", alt: "G", pos: 5 }, revel: { score: 0.2 }, alphamissense: { score: 0.9 } }))!;
    const b = candidateFromMyVariantHit(hit("chr1:g.11T>C", { aa: { ref: "D", alt: "G", pos: 5 }, revel: { score: 0.4 }, alphamissense: { score: 0.9 } }))!;
    const c = candidateFromMyVariantHit(hit("chr1:g.12A>T", { aa: { ref: "D", alt: "V", pos: 5 }, revel: { score: 0.6 }, alphamissense: { score: 0.1 } }))!;
    const { positions } = aggregateLandscape([a, b, c], { start: 5, end: 5, sequence: null, choice: { transcript: null, basis: "unknown" } });
    expect(positions[0].amCount).toBe(2);
    expect(positions[0].amMean).toBeCloseTo(0.5); // (0.9 + 0.1) / 2, not (0.9 + 0.9 + 0.1) / 3
    expect(positions[0].substitutions).toEqual([
      // REVEL keeps the higher SNV for the summary and both SNVs for the variant cross-check.
      { alt: "G", am: 0.9, revel: 0.4, revelSnvs: [0.2, 0.4] },
      { alt: "V", am: 0.1, revel: 0.6, revelSnvs: [0.6] }
    ]);
  });

  it("flags a residue with more SNVs than one codon admits", () => {
    const many = Array.from({ length: 10 }, (_, i) =>
      candidateFromMyVariantHit(hit(`chr1:g.${100 + i}A>G`, { aa: { ref: "D", alt: "G", pos: 5 }, revel: { score: 0.3 } }))!
    );
    const { qualityFlags } = aggregateLandscape(many, { start: 5, end: 5, sequence: null, choice: { transcript: null, basis: "unknown" } });
    expect(qualityFlags).toContain("overcount:5");
  });

  it("falls back to agreement with the displayed sequence when dbNSFP carries no transcript flag", () => {
    const seq = "A".repeat(97) + "K" + "A".repeat(17) + "D"; // 98 = K, 116 = D
    const unflagged = candidateFromMyVariantHit(
      hit("chr16:g.1T>C", {
        aa: { ref: "D", alt: "G", pos: [98, 116] },
        ensembl: { transcriptid: ["ENST_ISO2", "ENST_CANON"] },
        revel: { score: [0.1, 0.9] }
      })
    )!;
    const choice = selectReferenceTranscript([unflagged], seq);
    expect(choice).toEqual({ transcript: "ENST_CANON", basis: "sequence-match" });
  });

  it("flags residues whose dbNSFP reference residue disagrees with the displayed sequence", () => {
    const c = candidateFromMyVariantHit(hit("chr1:g.1A>G", { aa: { ref: "W", alt: "R", pos: 5 }, revel: { score: 0.5 } }))!;
    const { positions, qualityFlags } = aggregateLandscape([c], {
      start: 5,
      end: 5,
      sequence: "MKVLDV",
      choice: { transcript: null, basis: "unknown" }
    });
    expect(positions[0].refMismatch).toBe(true);
    expect(qualityFlags).toContain("ref-mismatch:1");
  });

  it("skips synonymous and stop-gain SNVs for scores but keeps their nucleotide's conservation", () => {
    const syn = candidateFromMyVariantHit(hit("chr1:g.1A>G", { aa: { ref: "D", alt: "D", pos: 5 }, revel: { score: 0.9 }, "gerp++": { rs: 4 } }))!;
    const stop = candidateFromMyVariantHit(hit("chr1:g.2A>T", { aa: { ref: "D", alt: "X", pos: 5 }, revel: { score: 0.9 } }))!;
    const { positions } = aggregateLandscape([syn, stop], { start: 5, end: 5, sequence: null, choice: { transcript: null, basis: "unknown" } });
    expect(positions[0].revelCount).toBe(0);
    expect(positions[0].gerp).toBe(4);
  });
});

describe("fetchLandscape max candidate position", () => {
  it("handles 140,000+ transcript readings without overflowing the call stack when sequence is null", async () => {
    vi.mocked(fetchUniprotSequence).mockResolvedValueOnce("");
    const hits = Array.from({ length: 10_000 }, (_, i) => ({
      _id: `chr1:${1000 + i}A>G`,
      dbnsfp: {
        aa: {
          ref: "D",
          alt: "G",
          pos: Array.from({ length: 14 }, (__, t) => (i === 9_999 && t === 13 ? 140_000 : 1 + (i % 500)))
        },
        ensembl: { transcriptid: Array.from({ length: 14 }, (__, t) => `ENST${String(t + 1).padStart(11, "0")}`) },
        revel: { score: Array.from({ length: 14 }, () => 0.4) }
      }
    }));
    const fetchSpy = vi.spyOn(global, "fetch").mockImplementation(async (url: any) =>
      String(url).includes("metadata")
        ? jsonResponse({ src: { dbnsfp: { version: "4.4a" } } })
        : jsonResponse({ hits })
    );
    try {
      const { meta } = await fetchLandscape(`STACKTEST${Date.now()}`);
      expect(meta.window?.end).toBe(140_000);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("fetchLandscapeOverview", () => {
  const oneHit = () =>
    jsonResponse({
      hits: [
        hit("chr1:100A>G", {
          aa: { ref: "D", alt: "G", pos: 5 },
          revel: { score: 0.2 },
          alphamissense: { score: 0.1 }
        })
      ]
    });

  it("writes only the slim _overview_ cache entry on cold miss (no double-write to _full_)", async () => {
    const gene = `OVCOLD${Date.now()}`;
    const fetchSpy = vi.spyOn(global, "fetch").mockImplementation(async (url: any) =>
      String(url).includes("metadata") ? jsonResponse({ src: { dbnsfp: { version: "4.4a" } } }) : oneHit()
    );
    try {
      const first = await fetchLandscapeOverview(gene, "P00439");
      expect(first.meta.cached).toBe(false);
      expect(first.positions[4].substitutions).toBeUndefined();
      expect(landscapeCache.get(`${gene}_P00439_overview_schema:v7`)).toBeDefined();
      expect(landscapeCache.get(`${gene}_P00439_full_schema:v7`)).toBeUndefined();

      const callsAfterFirst = fetchSpy.mock.calls.length;
      const second = await fetchLandscapeOverview(gene, "P00439");
      expect(second.meta.cached).toBe(true);
      expect(second.positions[4].substitutions).toBeUndefined();
      expect(fetchSpy.mock.calls.length).toBe(callsAfterFirst);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("derives and caches _overview_ from an already cached _full_ entry without re-fetching", async () => {
    const gene = `OVFROMFULL${Date.now()}`;
    const fetchSpy = vi.spyOn(global, "fetch").mockImplementation(async (url: any) =>
      String(url).includes("metadata") ? jsonResponse({ src: { dbnsfp: { version: "4.4a" } } }) : oneHit()
    );
    try {
      const full = await fetchLandscape(gene, undefined, undefined, "P00439");
      expect(full.positions[4].substitutions).toHaveLength(1);
      const callsAfterFull = fetchSpy.mock.calls.length;

      const overview = await fetchLandscapeOverview(gene, "P00439");
      expect(overview.meta.cached).toBe(true);
      expect(overview.positions[4].substitutions).toBeUndefined();
      expect(landscapeCache.get(`${gene}_P00439_overview_schema:v7`)).toBeDefined();
      expect(fetchSpy.mock.calls.length).toBe(callsAfterFull);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("inherits remaining TTL from a nearly-expired in-memory _full_ entry instead of resetting to full TTL", async () => {
    const gene = `OVTTLL1${Date.now()}`;
    const fullKey = `${gene}_P00439_full_schema:v7`;
    const overviewKey = `${gene}_P00439_overview_schema:v7`;
    const fetchSpy = vi.spyOn(global, "fetch").mockImplementation(async (url: any) =>
      String(url).includes("metadata") ? jsonResponse({ src: { dbnsfp: { version: "4.4a" } } }) : oneHit()
    );
    try {
      const full = await fetchLandscape(gene, undefined, undefined, "P00439");
      const shortTtlMs = 200;
      landscapeCache.set(fullKey, full, { ttl: shortTtlMs });

      const overview = await fetchLandscapeOverview(gene, "P00439");
      expect(overview.meta.cached).toBe(true);
      expect(overview.positions[4].substitutions).toBeUndefined();

      const status: { ttl?: number; start?: number } = {};
      expect(landscapeCache.get(overviewKey, { status })).toBeDefined();
      const remainingOverviewTtl = status.ttl! - (performance.now() - status.start!);
      expect(remainingOverviewTtl).toBeGreaterThan(0);
      expect(remainingOverviewTtl).toBeLessThanOrEqual(shortTtlMs);

      await new Promise((resolve) => setTimeout(resolve, shortTtlMs + 50));
      expect(landscapeCache.get(fullKey)).toBeUndefined();
      expect(landscapeCache.get(overviewKey)).toBeUndefined();
    } finally {
      landscapeCache.delete(fullKey);
      landscapeCache.delete(overviewKey);
      fetchSpy.mockRestore();
    }
  });

  it("inherits SQLite expires_at and hydrates L1 with remaining TTL when deriving _overview_ from _full_", async () => {
    const gene = `OVTTLL2${Date.now()}`;
    const fullKey = `${gene}_P00439_full_schema:v7`;
    const overviewKey = `${gene}_P00439_overview_schema:v7`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mse-landscape-ttl-"));
    const dbPath = path.join(tmpDir, "landscape_cache.sqlite");
    const prevNodeEnv = process.env.NODE_ENV;
    const prevDbPath = process.env.LANDSCAPE_CACHE_DB_PATH;
    const fetchSpy = vi.spyOn(global, "fetch").mockImplementation(async (url: any) =>
      String(url).includes("metadata") ? jsonResponse({ src: { dbnsfp: { version: "4.4a" } } }) : oneHit()
    );
    const seedDb = new DatabaseSync(dbPath);
    try {
      const full = await fetchLandscape(gene, undefined, undefined, "P00439");
      const callsAfterFull = fetchSpy.mock.calls.length;
      const fullExpiresAt = Date.now() + 60_000;

      seedDb.exec(`
        CREATE TABLE IF NOT EXISTS landscape_data (
          key TEXT PRIMARY KEY,
          data TEXT NOT NULL,
          expires_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_landscape_expiry ON landscape_data(expires_at);
      `);
      seedDb
        .prepare("INSERT OR REPLACE INTO landscape_data (key, data, expires_at) VALUES (?, ?, ?)")
        .run(fullKey, JSON.stringify(full), fullExpiresAt);

      landscapeCache.delete(fullKey);
      landscapeCache.delete(overviewKey);
      process.env.LANDSCAPE_CACHE_DB_PATH = dbPath;
      process.env.NODE_ENV = "development";

      const overview = await fetchLandscapeOverview(gene, "P00439");
      expect(overview.meta.cached).toBe(true);
      expect(overview.positions[4].substitutions).toBeUndefined();
      expect(fetchSpy.mock.calls.length).toBe(callsAfterFull);

      const overviewRow = seedDb
        .prepare("SELECT expires_at FROM landscape_data WHERE key = ?")
        .get(overviewKey) as { expires_at: number } | undefined;
      expect(overviewRow?.expires_at).toBe(fullExpiresAt);

      const fullStatus: { ttl?: number; start?: number } = {};
      const overviewStatus: { ttl?: number; start?: number } = {};
      expect(landscapeCache.get(fullKey, { status: fullStatus })).toBeDefined();
      expect(landscapeCache.get(overviewKey, { status: overviewStatus })).toBeDefined();
      const remainingFullTtl = fullStatus.ttl! - (performance.now() - fullStatus.start!);
      const remainingOverviewTtl = overviewStatus.ttl! - (performance.now() - overviewStatus.start!);
      expect(remainingFullTtl).toBeGreaterThan(0);
      expect(remainingFullTtl).toBeLessThanOrEqual(60_000);
      expect(remainingOverviewTtl).toBeGreaterThan(0);
      expect(remainingOverviewTtl).toBeLessThanOrEqual(60_000);
    } finally {
      seedDb.close();
      landscapeCache.delete(fullKey);
      landscapeCache.delete(overviewKey);
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevDbPath === undefined) delete process.env.LANDSCAPE_CACHE_DB_PATH;
      else process.env.LANDSCAPE_CACHE_DB_PATH = prevDbPath;
      fetchSpy.mockRestore();
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // landscape.ts keeps its singleton SQLite handle open on Windows until process exit.
      }
    }
  });
});
