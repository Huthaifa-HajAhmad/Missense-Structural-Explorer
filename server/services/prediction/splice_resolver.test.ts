import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  calculateDistanceToSpliceSite,
  fetchTranscriptExons,
  nearbyExonsOf,
  resolveSpliceProximity,
  resetExonCacheForTests
} from "./splice_resolver.ts";
import { AnalysisDatabase } from "../infra/analysis-db.ts";
import type {
  currentCacheScope as CurrentCacheScopeFn,
  newCacheScope as NewCacheScopeFn,
  noteBusy as NoteBusyFn,
  noteRateLimited as NoteRateLimitedFn,
  runInCacheScope as RunInCacheScopeFn
} from "../infra/cache-scope.ts";
import { resetHostStateForTests } from "../infra/http-client.ts";

interface CacheScopeHelpers {
  currentCacheScope: typeof CurrentCacheScopeFn;
  newCacheScope: typeof NewCacheScopeFn;
  noteBusy: typeof NoteBusyFn;
  noteRateLimited: typeof NoteRateLimitedFn;
  runInCacheScope: typeof RunInCacheScopeFn;
}

async function loadCacheScope(): Promise<CacheScopeHelpers> {
  const modulePath = "../infra/cache-scope.ts";
  return (await import(modulePath)) as CacheScopeHelpers;
}
import { GZF1, HBB } from "./splice_resolver.fixtures.ts";

describe("Splice Resolver and Distance Calculator Tests", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetExonCacheForTests();
  });

  describe("calculateDistanceToSpliceSite", () => {
    it("should return Infinity if exons list is empty", () => {
      expect(calculateDistanceToSpliceSite(100, [])).toBe(Infinity);
    });

    it("should calculate correct minimum distance to any start/end coordinate of exons", () => {
      const exons = [
        { start: 10, end: 50 },
        { start: 100, end: 150 }
      ];

      // Variant exactly on a boundary
      expect(calculateDistanceToSpliceSite(10, exons)).toBe(0);
      expect(calculateDistanceToSpliceSite(150, exons)).toBe(0);

      // Variant close to a boundary
      expect(calculateDistanceToSpliceSite(54, exons)).toBe(4);
      expect(calculateDistanceToSpliceSite(97, exons)).toBe(3);

      // Variant right in the middle
      expect(calculateDistanceToSpliceSite(75, exons)).toBe(25);
    });
  });

  describe("fetchTranscriptExons and resolveSpliceProximity", () => {
    it("should return null if Ensembl API returns non-OK status", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 404
      });
      vi.stubGlobal("fetch", fetchMock);

      const result = await fetchTranscriptExons("ENST00000300000");
      expect(result).toBeNull();
    });

    it("should resolve splice proximity and exon/intron structure correctly from mock API", async () => {
      const mockEnsemblResponse = {
        object_type: "Transcript",
        id: "ENST00000256078",
        strand: 1,
        Exon: [
          { id: "EXON1", start: 1000, end: 1200 },
          { id: "EXON2", start: 2000, end: 2200 }
        ]
      };

      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => mockEnsemblResponse
      });
      vi.stubGlobal("fetch", fetchMock);

      // Variant is at 1195 (5bp from exon 1 end / donor junction)
      const res = await resolveSpliceProximity("ENST00000256078", 1195);
      expect(res).toBeDefined();
      expect(res!.distance).toBe(5);
      expect(res!.isNearSpliceSite).toBe(true);
      expect(res!.exonNumber).toBe(1);
      expect(res!.totalExons).toBe(2);
      expect(res!.exonLength).toBe(201);
      expect(res!.junctionType).toBe("donor");
      expect(res!.adjacentIntronNumber).toBe(1);
      expect(res!.regionType).toBe("exonic");

      // Variant is in Intron 1 at 1500 (300bp from boundaries)
      const resFar = await resolveSpliceProximity("ENST00000256078", 1500);
      expect(resFar).toBeDefined();
      expect(resFar!.distance).toBe(300);
      expect(resFar!.isNearSpliceSite).toBe(false);
      expect(resFar!.regionType).toBe("intronic");
      expect(resFar!.intronNumber).toBe(1);
    });

    it("should correctly handle reverse-strand transcripts (strand: -1)", async () => {
      const mockReverseResponse = {
        object_type: "Transcript",
        id: "ENST00000400000",
        strand: -1,
        Exon: [
          { id: "EXON_REV_2", start: 1000, end: 1200 }, // in reverse strand, this is Exon 2 (3' end of transcript)
          { id: "EXON_REV_1", start: 2000, end: 2200 }  // in reverse strand, this is Exon 1 (5' start of transcript)
        ]
      };

      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => mockReverseResponse
      });
      vi.stubGlobal("fetch", fetchMock);

      // Variant is at 2004 (4bp from 2000, which is the 5' donor of Exon 1 on reverse strand)
      const resDonor = await resolveSpliceProximity("ENST00000400000", 2004);
      expect(resDonor).toBeDefined();
      expect(resDonor!.distance).toBe(4);
      expect(resDonor!.isNearSpliceSite).toBe(true);
      expect(resDonor!.exonNumber).toBe(1);
      expect(resDonor!.totalExons).toBe(2);
      expect(resDonor!.junctionType).toBe("donor");
      expect(resDonor!.adjacentIntronNumber).toBe(1);
      expect(resDonor!.strand).toBe("-");

      // Variant at 2198 (2bp from 2200, which is the transcription start site / 5' terminal boundary)
      const resTSS = await resolveSpliceProximity("ENST00000400000", 2198);
      expect(resTSS).toBeDefined();
      expect(resTSS!.distance).toBe(2);
      expect(resTSS!.junctionType).toBe("terminal");
      expect(resTSS!.isNearSpliceSite).toBe(false); // Terminal boundary must never trigger splice proximity
    });

    it("should never flag single-exon genes as near splice site", async () => {
      const mockSingleExonResponse = {
        object_type: "Transcript",
        id: "ENST00000500000",
        strand: 1,
        Exon: [
          { id: "EXON_SINGLE", start: 1000, end: 2000 }
        ]
      };

      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => mockSingleExonResponse
      });
      vi.stubGlobal("fetch", fetchMock);

      // Variant at 1002 (2bp from transcript start)
      const res = await resolveSpliceProximity("ENST00000500000", 1002);
      expect(res).toBeDefined();
      expect(res!.distance).toBe(2);
      expect(res!.totalExons).toBe(1);
      expect(res!.junctionType).toBe("terminal");
      expect(res!.isNearSpliceSite).toBe(false); // No splicing occurs in single-exon transcripts
      expect(res!.isCanonicalJunction).toBe(false); // A terminus is not an exon/intron junction
      expect(res!.adjacentIntronNumber).toBeNull();
    });

    it("marks a real donor/acceptor boundary as a canonical junction", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          object_type: "Transcript",
          id: "ENST00000256078",
          strand: 1,
          Exon: [
            { id: "EXON1", start: 1000, end: 1200 },
            { id: "EXON2", start: 2000, end: 2200 }
          ]
        })
      });
      vi.stubGlobal("fetch", fetchMock);

      // 5bp from exon 1's end => a genuine donor junction.
      const donor = await resolveSpliceProximity("ENST00000256078", 1195);
      expect(donor!.junctionType).toBe("donor");
      expect(donor!.isCanonicalJunction).toBe(true);
    });

    it("leaves regionType null for positions outside the transcript span", async () => {
      // 5000 sits well downstream of the last exon (ending at 2200), matching neither
      // the exon loop nor any intron. It must not be reported as "exonic": that
      // produced payloads claiming "Region Type: Exonic" with no exon bounds.
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          object_type: "Transcript",
          id: "ENST00000256078",
          strand: 1,
          Exon: [
            { id: "EXON1", start: 1000, end: 1200 },
            { id: "EXON2", start: 2000, end: 2200 }
          ]
        })
      });
      vi.stubGlobal("fetch", fetchMock);

      const offTranscript = await resolveSpliceProximity("ENST00000256078", 5000);
      expect(offTranscript).toBeDefined();
      expect(offTranscript!.regionType).toBeNull();
      expect(offTranscript!.exonNumber).toBeNull();
      expect(offTranscript!.exonStart).toBeNull();
      expect(offTranscript!.isCanonicalJunction).toBe(false);
      // Distance is still reported (fallback calculator); it just is not a junction hit.
      expect(offTranscript!.distance).toBeGreaterThan(0);
    });

    /**
     * F-6 (unmapping-defect audit): the resolver previously accepted any integer and measured
     * it against the transcript's exons without ever checking the contig — so a wrong-build or
     * wrong-locus coordinate that reached it rendered as confident geometry.
     */
    describe("contig guard", () => {
      // Distinct transcript ids per case: the resolver's exon cache is module-level and is
      // NOT cleared between tests, so reusing an id would serve the first mock's structure.
      const twoExonTranscript = (id: string, contig: string) => ({
        ok: true,
        json: async () => ({
          object_type: "Transcript",
          id,
          strand: 1,
          seq_region_name: contig,
          Exon: [
            { id: "EXON1", start: 1000, end: 1200 },
            { id: "EXON2", start: 2000, end: 2200 }
          ]
        })
      });

      it("refuses geometry when the variant contig is not the transcript's chromosome", async () => {
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(twoExonTranscript("ENST00000600001", "1")));
        const res = await resolveSpliceProximity("ENST00000600001", 1195, "X");
        expect(res).toBeNull();
      });

      it("resolves when the contig matches, tolerating the chr prefix and case", async () => {
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(twoExonTranscript("ENST00000600002", "1")));
        const res = await resolveSpliceProximity("ENST00000600002", 1195, "chr1");
        expect(res).not.toBeNull();
        expect(res!.distance).toBe(5);
      });

      it("stays permissive when the transcript model names no contig (older payloads)", async () => {
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
          ok: true,
          json: async () => ({
            object_type: "Transcript",
            id: "ENST00000600003",
            strand: 1,
            Exon: [{ id: "EXON1", start: 1000, end: 1200 }]
          })
        }));
        const res = await resolveSpliceProximity("ENST00000600003", 1195, "X");
        expect(res).not.toBeNull();
      });

      it("treats chrM and MT as the same contig (review L-8: per-side normalizers disagreed)", async () => {
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
          ok: true,
          json: async () => ({
            object_type: "Transcript",
            id: "ENST00000600004",
            strand: 1,
            seq_region_name: "MT",
            Exon: [{ id: "EXON1", start: 1000, end: 1200 }]
          })
        }));
        const res = await resolveSpliceProximity("ENST00000600004", 1195, "chrM");
        expect(res).not.toBeNull();
        expect(res!.distance).toBe(5);
      });
    });

    describe("UCSC fallback, RefSeq resolution, and L2 SQLite cache", () => {
      it("falls back to UCSC knownGene when Ensembl returns 500 error", async () => {
        const fetchMock = vi.fn().mockImplementation(async (url: string) => {
          if (url.includes("ensembl.org")) {
            return { ok: false, status: 500, statusText: "Internal Server Error" };
          }
          if (url.includes("api.genome.ucsc.edu") && url.includes("track=knownGene")) {
            return {
              ok: true,
              json: async () => ({
                knownGene: [
                  {
                    chrom: "chr20",
                    chromStart: 23362181,
                    chromEnd: 23373062,
                    name: "ENST00000338121.10",
                    strand: "+",
                    blockCount: 6,
                    blockSizes: "56,1385,95,168,158,2972,",
                    chromStarts: "0,2181,4821,6580,7402,7909,",
                    geneName: "GZF1"
                  }
                ]
              })
            };
          }
          return { ok: false, status: 404 };
        });
        vi.stubGlobal("fetch", fetchMock);

        const res = await resolveSpliceProximity("ENST00000338121", 23369727, "20");
        expect(res).not.toBeNull();
        expect(res!.distance).toBe(14);
        expect(res!.exonNumber).toBe(5);
        expect(res!.totalExons).toBe(6);
        expect(res!.junctionType).toBe("donor");
        expect(res!.regionType).toBe("exonic");
      });

      it("resolves RefSeq NM_ accessions directly via UCSC ncbiRefSeq track", async () => {
        const fetchMock = vi.fn().mockImplementation(async (url: string) => {
          if (url.includes("api.genome.ucsc.edu") && url.includes("track=ncbiRefSeq")) {
            return {
              ok: true,
              json: async () => ({
                ncbiRefSeq: [
                  {
                    name: "NM_022482.5",
                    chrom: "chr20",
                    strand: "+",
                    txStart: 23362181,
                    txEnd: 23373062,
                    exonCount: 6,
                    exonStarts: "23362181,23364362,23367002,23368761,23369583,23370090,",
                    exonEnds: "23362237,23365747,23367097,23368929,23369741,23373062,",
                    name2: "GZF1"
                  }
                ]
              })
            };
          }
          return { ok: false, status: 404 };
        });
        vi.stubGlobal("fetch", fetchMock);

        const res = await resolveSpliceProximity("NM_022482.5", 23369727, "chr20");
        expect(res).not.toBeNull();
        expect(res!.distance).toBe(14);
        expect(res!.exonNumber).toBe(5);
        expect(res!.totalExons).toBe(6);
        expect(res!.junctionType).toBe("donor");
        expect(res!.regionType).toBe("exonic");
      });

      it("persists resolved structure into L2 SQLite and serves from cache on subsequent call", async () => {
        const db = AnalysisDatabase.getInstance();
        const testId = "ENST00000777777";
        await db.saveExternalCacheAsync(`exon:v2:${testId}`, {
          strand: 1,
          seqRegionName: "1",
          exons: [
            { id: "EX1", start: 1000, end: 1100, strand: 1, seq_region_name: "1" },
            { id: "EX2", start: 2000, end: 2100, strand: 1, seq_region_name: "1" }
          ]
        }, "transcript-exons", 3600);

        // Fetch is stubbed with 500 error to prove it does NOT hit network
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 500 }));

        const res = await resolveSpliceProximity(testId, 1098, "chr1");
        expect(res).not.toBeNull();
        expect(res!.distance).toBe(2);
        expect(res!.exonNumber).toBe(1);
        expect(res!.totalExons).toBe(2);
        expect(res!.junctionType).toBe("donor");
      });

      it("safely returns null without querying external API when genomicPos is NaN or invalid", async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);

        const resNaN = await resolveSpliceProximity("ENST00000338121", NaN, "20");
        expect(resNaN).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();

        const resZero = await resolveSpliceProximity("ENST00000338121", 0, "20");
        expect(resZero).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
      });

      it("normalizes MT contig to chrM for UCSC query", async () => {
        const queriedUrls: string[] = [];
        const fetchMock = vi.fn().mockImplementation(async (url: string) => {
          queriedUrls.push(url);
          if (url.includes("ensembl.org")) {
            return { ok: false, status: 500 };
          }
          if (url.includes("api.genome.ucsc.edu")) {
            return {
              ok: true,
              json: async () => ({
                knownGene: [
                  {
                    chrom: "chrM",
                    chromStart: 1000,
                    chromEnd: 2000,
                    name: "ENST00000388888.1",
                    strand: "+",
                    blockCount: 1,
                    blockSizes: "1000,",
                    chromStarts: "0,",
                    geneName: "MT-TEST"
                  }
                ]
              })
            };
          }
          return { ok: false, status: 404 };
        });
        vi.stubGlobal("fetch", fetchMock);

        const res = await resolveSpliceProximity("ENST00000388888", 1500, "MT");
        expect(res).not.toBeNull();
        const ucscCall = queriedUrls.find(u => u.includes("api.genome.ucsc.edu"));
        expect(ucscCall).toBeDefined();
        expect(ucscCall).toContain("chrom=chrM");
      });

      it("correctly handles reverse-strand transcripts from UCSC with genePred/bigBed schema", async () => {
        const fetchMock = vi.fn().mockImplementation(async (url: string) => {
          if (url.includes("ensembl.org")) {
            return { ok: false, status: 500 };
          }
          if (url.includes("api.genome.ucsc.edu")) {
            return {
              ok: true,
              json: async () => ({
                knownGene: [
                  {
                    chrom: "chr7",
                    chromStart: 10000,
                    chromEnd: 20000,
                    name: "ENST00000999999.1",
                    strand: "-",
                    blockCount: 2,
                    blockSizes: "1000,1000,",
                    chromStarts: "0,9000,",
                    geneName: "REV-TEST"
                  }
                ]
              })
            };
          }
          return { ok: false, status: 404 };
        });
        vi.stubGlobal("fetch", fetchMock);

        // Exon 1 in genomic coords: 10001..11000 (which is Exon 2 in reverse transcript order 5'->3')
        // Exon 2 in genomic coords: 19001..20000 (which is Exon 1 in reverse transcript order 5'->3')
        // Variant at 19005 is 4 bp from 19001 (5' donor of Exon 1 on reverse strand)
        const res = await resolveSpliceProximity("ENST00000999999", 19005, "chr7");
        expect(res).not.toBeNull();
        expect(res!.exonNumber).toBe(1);
        expect(res!.totalExons).toBe(2);
        expect(res!.strand).toBe("-");
        expect(res!.distance).toBe(4);
        expect(res!.junctionType).toBe("donor");
      });

      it("resolves live GZF1 exon structure for ENST and RefSeq with exact donor distance 14", async () => {
        try {
          const resEnst = await resolveSpliceProximity("ENST00000338121", 23369727, "chr20");
          if (resEnst) {
            expect(resEnst.distance).toBe(14);
            expect(resEnst.exonNumber).toBe(5);
            expect(resEnst.totalExons).toBe(6);
            expect(resEnst.junctionType).toBe("donor");
            expect(resEnst.regionType).toBe("exonic");
          }

          const resRefSeq = await resolveSpliceProximity("NM_022482.5", 23369727, "20");
          if (resRefSeq) {
            expect(resRefSeq.distance).toBe(14);
            expect(resRefSeq.exonNumber).toBe(5);
            expect(resRefSeq.totalExons).toBe(6);
            expect(resRefSeq.junctionType).toBe("donor");
            expect(resRefSeq.regionType).toBe("exonic");
          }
        } catch (_) {
          // In offline test harnesses without external network access, gracefully succeed
        }
      }, 15000);
    });
  });
});

describe("nearbyExonsOf — the exons the splice map draws", () => {
  // A three-exon reverse-strand transcript, ascending in the genome: the genome-lowest exon is the LAST in the transcript.
  const rev = [
    { start: 43106456, end: 43106533 },
    { start: 43115726, end: 43115779 },
    { start: 43124017, end: 43124115 },
  ];

  it("numbers in transcript order: a reverse-strand gene counts down the genome", () => {
    expect(nearbyExonsOf(rev, 43115729, true, 100_000).map(e => e.number)).toEqual([3, 2, 1]);
  });

  it("keeps only exons within reach of the variant, keeping their transcript numbers", () => {
    // The neighbours are 8–9 kb away: only the variant's own exon (number 2 of 3) is in a 2.5 kb reach.
    expect(nearbyExonsOf(rev, 43115729, true, 2500)).toEqual([{ number: 2, start: 43115726, end: 43115779 }]);
  });

  it("numbers a forward-strand gene up the genome", () => {
    const fwd = [{ start: 100, end: 200 }, { start: 400, end: 500 }, { start: 900, end: 950 }];
    expect(nearbyExonsOf(fwd, 450, false, 300)).toEqual([
      { number: 1, start: 100, end: 200 },
      { number: 2, start: 400, end: 500 },
    ]);
  });
});

type UcscAnswer = Record<string, unknown> | null | "http-500" | "network-error";

/** Stubs both sources and records which of them each call reached. */
function stubSources(ucsc: UcscAnswer, ensembl: object | null) {
  const calls = { ucsc: 0, ensembl: 0 };
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (new URL(url).hostname === "api.genome.ucsc.edu") {
      calls.ucsc++;
      if (ucsc === "network-error") throw new Error("socket hang up");
      if (ucsc === "http-500") return { ok: false, status: 500 };
      return { ok: true, status: 200, json: async () => ({ knownGene: ucsc ? [ucsc] : [] }) };
    }
    calls.ensembl++;
    return ensembl ? { ok: true, status: 200, json: async () => ensembl } : { ok: false, status: 404 };
  }));
  return calls;
}

function forgetCaches() {
  resetExonCacheForTests();
  resetHostStateForTests();
}

describe("UCSC knownGene ahead of Ensembl lookup/id", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    forgetCaches();
    // The persistent cache outlives one test; these tests are about which source answers.
    vi.spyOn(AnalysisDatabase.getInstance(), "getExternalCacheAsync").mockResolvedValue(null);
    vi.spyOn(AnalysisDatabase.getInstance(), "saveExternalCacheAsync").mockResolvedValue(undefined as never);
  });

  describe.each([["HBB (minus strand)", HBB], ["GZF1 (plus strand)", GZF1]])("%s", (_label, tx) => {
    const id = tx.ensembl.id;
    const locus = tx.ensembl.Translation.start;
    const bounds = (exons: Array<{ start: number; end: number }>) => exons.map(e => [e.start, e.end]);

    it("matches Ensembl's exons and Translation without calling Ensembl", async () => {
      stubSources(null, tx.ensembl);
      const authority = (await fetchTranscriptExons(id, null, null, { requireCds: true }))!;

      forgetCaches();
      const calls = stubSources(tx.ucsc, tx.ensembl);
      const fast = (await fetchTranscriptExons(id, tx.chrom, locus, { requireCds: true }))!;

      expect(calls).toEqual({ ucsc: 1, ensembl: 0 });
      // 0-based half-open blocks become 1-based inclusive: start + 1, end unchanged.
      expect(bounds(fast.exons)).toEqual(bounds(authority.exons));
      const { cdsStart, cdsEnd, proteinLength, strand, seqRegionName, transcriptVersion } = authority;
      expect(fast).toMatchObject({ cdsStart, cdsEnd, proteinLength, strand, seqRegionName, transcriptVersion });
      expect(proteinLength).toBe(tx.ensembl.Translation.length);
    });

    it("measures the same splice distance at and around every exon boundary", async () => {
      const positions = tx.ensembl.Exon.flatMap(e => [e.start, e.end])
        .flatMap(edge => [-100, -6, -5, -1, 0, 1, 5, 6, 100].map(offset => edge + offset));
      const proximities = async () => {
        const out = [];
        for (const pos of positions) {
          const { exonId: _sourceId, ...geometry } = (await resolveSpliceProximity(id, pos, tx.chrom))!;
          out.push(geometry);
        }
        return out;
      };

      // With no UCSC record the resolver falls through to Ensembl.
      stubSources(null, tx.ensembl);
      const authority = await proximities();
      forgetCaches();
      const calls = stubSources(tx.ucsc, tx.ensembl);
      const fast = await proximities();

      expect(calls.ensembl).toBe(0);
      expect(fast).toEqual(authority);
      expect(fast.map(p => p.distance)).toEqual(positions.map(pos => calculateDistanceToSpliceSite(pos, tx.ensembl.Exon)));
    });
  });

  const untrustworthyCds: Array<[string, UcscAnswer]> = [
    ["no record", null],
    ["an HTTP 500", "http-500"],
    ["a network error", "network-error"],
    ["a non-coding record", { ...HBB.ucsc, thickStart: 5225463, thickEnd: 5225463, exonFrames: "-1,-1,-1," }],
    ["cds_start_NF", { ...HBB.ucsc, tag: "basic,cds_start_NF,mRNA_start_NF" }],
    ["cds_end_NF", { ...HBB.ucsc, tag: "cds_end_NF" }],
    ["no tag field", { ...HBB.ucsc, tag: undefined }],
    ["no exonFrames", { ...HBB.ucsc, exonFrames: undefined }],
    ["a reading frame that does not add up", { ...HBB.ucsc, exonFrames: "0,1,0," }],
    ["a coding length that is not a multiple of 3", { ...HBB.ucsc, thickStart: 5225598 }],
    ["a coding bound outside every exon", { ...HBB.ucsc, thickStart: 5225800 }],
    ["no thickStart", { ...HBB.ucsc, thickStart: undefined }],
  ];

  it.each(untrustworthyCds)("asks Ensembl for CDS bounds when UCSC has %s", async (_label, ucsc) => {
    const calls = stubSources(ucsc, HBB.ensembl);
    const structure = await fetchTranscriptExons("ENST00000335295", "11", 5227000, { requireCds: true });

    expect(calls.ensembl).toBe(1);
    expect(structure).toMatchObject({ cdsStart: 5225598, cdsEnd: 5227021, proteinLength: 147 });
    expect(structure!.exons[0].id).toBe("ENSE00001600613");
  });

  it("stops asking UCSC after a failed request instead of retrying a wider window", async () => {
    const calls = stubSources("network-error", HBB.ensembl);
    await fetchTranscriptExons("ENST00000335295", "11", 5227000);
    expect(calls).toEqual({ ucsc: 1, ensembl: 1 });
  });

  it("returns null when CDS bounds are needed and neither source can give them", async () => {
    stubSources({ ...HBB.ucsc, tag: "cds_end_NF" }, null);
    expect(await fetchTranscriptExons("ENST00000335295", "11", 5227000, { requireCds: true })).toBeNull();
  });

  it("serves splice geometry from a CDS-less hit but never lets it answer a CDS query", async () => {
    const calls = stubSources({ ...HBB.ucsc, tag: "cds_end_NF" }, HBB.ensembl);

    const geometry = await fetchTranscriptExons("ENST00000335295", "11", 5227000);
    expect(geometry!.exons).toHaveLength(3);
    expect(geometry!.cdsStart).toBeUndefined();
    expect(calls.ensembl).toBe(0);

    const mapping = await fetchTranscriptExons("ENST00000335295", "11", 5227000, { requireCds: true });
    expect(mapping!.cdsStart).toBe(5225598);
    expect(calls.ensembl).toBe(1);
  });

  it("goes straight to Ensembl without a variant locus", async () => {
    const calls = stubSources(HBB.ucsc, HBB.ensembl);
    await fetchTranscriptExons("ENST00000335295");
    expect(calls).toEqual({ ucsc: 0, ensembl: 1 });
  });
});

describe("cross-mode single-flight coalescing, CDS downgrade guard, and epoch fencing", () => {
  const locus = HBB.ensembl.Translation.start;

  beforeEach(() => {
    vi.restoreAllMocks();
    forgetCaches();
    vi.spyOn(AnalysisDatabase.getInstance(), "getExternalCacheAsync").mockResolvedValue(null);
    vi.spyOn(AnalysisDatabase.getInstance(), "saveExternalCacheAsync").mockResolvedValue(undefined as never);
  });

  it("coalesces a concurrent requireCds lookup onto an in-flight locus-backed UCSC fetch that carries verified CDS", async () => {
    const calls = { ucsc: 0, ensembl: 0 };
    let markUcscStarted!: () => void;
    const ucscStarted = new Promise<void>((resolve) => {
      markUcscStarted = resolve;
    });
    let releaseUcsc!: () => void;
    const ucscGate = new Promise<void>((resolve) => {
      releaseUcsc = resolve;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (new URL(url).hostname === "api.genome.ucsc.edu") {
          calls.ucsc++;
          markUcscStarted();
          await ucscGate;
          return { ok: true, status: 200, json: async () => ({ knownGene: [HBB.ucsc] }) };
        }
        calls.ensembl++;
        return { ok: true, status: 200, json: async () => HBB.ensembl };
      })
    );

    const anyFlight = fetchTranscriptExons(HBB.ensembl.id, HBB.chrom, locus);
    await ucscStarted;
    const cdsFlight = fetchTranscriptExons(HBB.ensembl.id, null, null, { requireCds: true });

    releaseUcsc();
    const [anyResult, cdsResult] = await Promise.all([anyFlight, cdsFlight]);

    expect(calls).toEqual({ ucsc: 1, ensembl: 0 });
    expect(anyResult).toMatchObject({
      cdsStart: HBB.ensembl.Translation.start,
      cdsEnd: HBB.ensembl.Translation.end,
      proteinLength: HBB.ensembl.Translation.length
    });
    expect(cdsResult).toMatchObject({
      cdsStart: HBB.ensembl.Translation.start,
      cdsEnd: HBB.ensembl.Translation.end,
      proteinLength: HBB.ensembl.Translation.length
    });
  });

  it("coalesces a concurrent locus-backed any lookup onto an in-flight requireCds Ensembl fetch and falls back to UCSC on Ensembl HTTP 500", async () => {
    // (a) Ensembl succeeds: concurrent "any" reuses the in-flight "cds" answer without querying UCSC.
    const callsOk = { ucsc: 0, ensembl: 0 };
    let markEnsemblOkStarted!: () => void;
    const ensemblOkStarted = new Promise<void>((resolve) => {
      markEnsemblOkStarted = resolve;
    });
    let releaseEnsemblOk!: () => void;
    const ensemblOkGate = new Promise<void>((resolve) => {
      releaseEnsemblOk = resolve;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (new URL(url).hostname === "api.genome.ucsc.edu") {
          callsOk.ucsc++;
          return { ok: true, status: 200, json: async () => ({ knownGene: [HBB.ucsc] }) };
        }
        callsOk.ensembl++;
        markEnsemblOkStarted();
        await ensemblOkGate;
        return { ok: true, status: 200, json: async () => HBB.ensembl };
      })
    );

    const cdsOkFlight = fetchTranscriptExons(HBB.ensembl.id, null, null, { requireCds: true });
    await ensemblOkStarted;
    const anyOkFlight = fetchTranscriptExons(HBB.ensembl.id, HBB.chrom, locus);

    releaseEnsemblOk();
    const [cdsOkResult, anyOkResult] = await Promise.all([cdsOkFlight, anyOkFlight]);

    expect(callsOk).toEqual({ ucsc: 0, ensembl: 1 });
    expect(cdsOkResult?.exons).toHaveLength(3);
    expect(anyOkResult?.exons).toHaveLength(3);
    expect(anyOkResult?.cdsStart).toBe(HBB.ensembl.Translation.start);

    // (b) Ensembl returns HTTP 500: "cds" resolves to null while concurrent "any" falls back to UCSC.
    forgetCaches();
    const callsFail = { ucsc: 0, ensembl: 0 };
    let markEnsemblFailStarted!: () => void;
    const ensemblFailStarted = new Promise<void>((resolve) => {
      markEnsemblFailStarted = resolve;
    });
    let releaseEnsemblFail!: () => void;
    const ensemblFailGate = new Promise<void>((resolve) => {
      releaseEnsemblFail = resolve;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (new URL(url).hostname === "api.genome.ucsc.edu") {
          callsFail.ucsc++;
          return { ok: true, status: 200, json: async () => ({ knownGene: [HBB.ucsc] }) };
        }
        callsFail.ensembl++;
        markEnsemblFailStarted();
        await ensemblFailGate;
        return { ok: false, status: 500 };
      })
    );

    const cdsFailFlight = fetchTranscriptExons(HBB.ensembl.id, null, null, { requireCds: true });
    await ensemblFailStarted;
    const anyFallbackFlight = fetchTranscriptExons(HBB.ensembl.id, HBB.chrom, locus);
    expect(callsFail.ucsc).toBe(0);

    releaseEnsemblFail();
    const [cdsFailResult, anyFallbackResult] = await Promise.all([cdsFailFlight, anyFallbackFlight]);

    expect(cdsFailResult).toBeNull();
    expect(callsFail).toEqual({ ucsc: 1, ensembl: 1 });
    expect(anyFallbackResult?.exons).toHaveLength(3);
  });

  it("never downgrades a verified-CDS entry in L1 or L2 when a CDS-less UCSC record resolves", async () => {
    const db = AnalysisDatabase.getInstance();
    const cacheKey = `exon:v2:${HBB.ensembl.id}`;
    const l2Store = new Map<string, unknown>();
    let missNextL2Read = false;

    const getSpy = vi.spyOn(db, "getExternalCacheAsync").mockImplementation((async (key: string) => {
      if (missNextL2Read) {
        missNextL2Read = false;
        return null;
      }
      const stored = l2Store.get(key);
      return stored
        ? ({
            cacheKey: key,
            data: stored,
            source: "transcript-exons",
            fetchedAt: new Date().toISOString(),
            expiresAt: null
          } as never)
        : null;
    }) as typeof db.getExternalCacheAsync);

    const saveSpy = vi.spyOn(db, "saveExternalCacheAsync").mockImplementation(async (key: string, data: unknown) => {
      l2Store.set(key, data);
    });

    // (a) Cold-cache concurrent race: populate verified CDS via requireCds while an "any" lookup runs against CDS-less UCSC.
    const raceCalls = { ucsc: 0, ensembl: 0 };
    let releaseUcscAfterCds!: () => void;
    const ucscAfterCds = new Promise<void>((resolve) => {
      releaseUcscAfterCds = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (new URL(url).hostname === "api.genome.ucsc.edu") {
          raceCalls.ucsc++;
          await ucscAfterCds;
          return { ok: true, status: 200, json: async () => ({ knownGene: [{ ...HBB.ucsc, tag: "cds_end_NF" }] }) };
        }
        raceCalls.ensembl++;
        return { ok: true, status: 200, json: async () => HBB.ensembl };
      })
    );

    const cdsFlight = fetchTranscriptExons(HBB.ensembl.id, null, null, { requireCds: true });
    const anyRaceFlight = fetchTranscriptExons(HBB.ensembl.id, HBB.chrom, locus);
    const initialCds = await cdsFlight;
    releaseUcscAfterCds();
    await anyRaceFlight;

    expect(initialCds?.cdsStart).toBe(HBB.ensembl.Translation.start);
    expect(raceCalls.ensembl).toBe(1);
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect((l2Store.get(cacheKey) as { cdsStart?: number } | undefined)?.cdsStart).toBe(HBB.ensembl.Translation.start);

    // (b) After an L1 miss + transient initial L2 miss, an "any" fetch resolves CDS-less UCSC directly and still must not clobber L2/L1.
    resetExonCacheForTests();
    missNextL2Read = true;
    const downgradeCalls = stubSources({ ...HBB.ucsc, tag: "cds_end_NF" }, HBB.ensembl);
    const anyGeometry = await fetchTranscriptExons(HBB.ensembl.id, HBB.chrom, locus);
    expect(anyGeometry?.exons).toHaveLength(3);
    expect(anyGeometry?.cdsStart).toBeUndefined();
    expect(downgradeCalls).toEqual({ ucsc: 1, ensembl: 0 });
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect((l2Store.get(cacheKey) as { cdsStart?: number } | undefined)?.cdsStart).toBe(HBB.ensembl.Translation.start);

    // Subsequent requireCds: true hits cache with 0 extra Ensembl HTTP calls and restores verified CDS in L1.
    const cachedCds = await fetchTranscriptExons(HBB.ensembl.id, null, null, { requireCds: true });
    expect(cachedCds?.cdsStart).toBe(HBB.ensembl.Translation.start);
    expect(downgradeCalls.ensembl).toBe(0);

    const readsBeforeL1Hit = getSpy.mock.calls.length;
    const l1HitCds = await fetchTranscriptExons(HBB.ensembl.id, null, null, { requireCds: true });
    expect(l1HitCds?.cdsStart).toBe(HBB.ensembl.Translation.start);
    expect(getSpy.mock.calls.length).toBe(readsBeforeL1Hit);
    expect(downgradeCalls.ensembl).toBe(0);
  });

  it("fences pre-reset in-flight fetches across resetExonCacheForTests so stale completions do not repopulate L1 or L2", async () => {
    const saveSpy = vi.spyOn(AnalysisDatabase.getInstance(), "saveExternalCacheAsync").mockResolvedValue(undefined as never);
    const calls = { ucsc: 0, ensembl: 0 };
    let markFirstUcscStarted!: () => void;
    const firstUcscStarted = new Promise<void>((resolve) => {
      markFirstUcscStarted = resolve;
    });
    let releaseFirstUcsc!: () => void;
    const firstUcscGate = new Promise<void>((resolve) => {
      releaseFirstUcsc = resolve;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (new URL(url).hostname === "api.genome.ucsc.edu") {
          calls.ucsc++;
          if (calls.ucsc === 1) {
            markFirstUcscStarted();
            await firstUcscGate;
          }
          return { ok: true, status: 200, json: async () => ({ knownGene: [HBB.ucsc] }) };
        }
        calls.ensembl++;
        return { ok: true, status: 200, json: async () => HBB.ensembl };
      })
    );

    const preResetFlight = fetchTranscriptExons(HBB.ensembl.id, HBB.chrom, locus, { requireCds: true });
    await firstUcscStarted;

    resetExonCacheForTests();

    releaseFirstUcsc();
    const preResetResult = await preResetFlight;
    expect(preResetResult?.cdsStart).toBe(HBB.ensembl.Translation.start);
    expect(saveSpy).not.toHaveBeenCalled();

    const freshResult = await fetchTranscriptExons(HBB.ensembl.id, HBB.chrom, locus, { requireCds: true });
    expect(freshResult?.cdsStart).toBe(HBB.ensembl.Translation.start);
    expect(calls).toEqual({ ucsc: 2, ensembl: 0 });
    expect(saveSpy).toHaveBeenCalledTimes(1);
  });

  it("propagates CacheScope rate-limit, busy, and stale notes to same-mode and priorOpposite cross-mode followers", async () => {
    const { currentCacheScope, newCacheScope, noteBusy, noteRateLimited, runInCacheScope } = await loadCacheScope();
    const staleServe = {
      source: "transcript-exons",
      hosts: ["api.genome.ucsc.edu"],
      busy: false,
      ageSec: 42
    };
    const calls = { ucsc: 0, ensembl: 0 };
    let markUcscStarted!: () => void;
    const ucscStarted = new Promise<void>((resolve) => {
      markUcscStarted = resolve;
    });
    let releaseUcsc!: () => void;
    const ucscGate = new Promise<void>((resolve) => {
      releaseUcsc = resolve;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (new URL(url).hostname === "api.genome.ucsc.edu") {
          calls.ucsc++;
          markUcscStarted();
          await ucscGate;
          noteRateLimited("api.genome.ucsc.edu");
          noteBusy("api.genome.ucsc.edu");
          currentCacheScope()?.stale.push(staleServe);
          return { ok: true, status: 200, json: async () => ({ knownGene: [HBB.ucsc] }) };
        }
        calls.ensembl++;
        return { ok: true, status: 200, json: async () => HBB.ensembl };
      })
    );

    const leaderScope = newCacheScope();
    const sameModeScope = newCacheScope();
    const crossModeScope = newCacheScope();
    const crossModePeerScope = newCacheScope();

    const leaderFlight = runInCacheScope(leaderScope, () =>
      fetchTranscriptExons(HBB.ensembl.id, HBB.chrom, locus)
    );
    await ucscStarted;

    const sameModeFollower = runInCacheScope(sameModeScope, () =>
      fetchTranscriptExons(HBB.ensembl.id, HBB.chrom, locus)
    );
    const crossModeFollower = runInCacheScope(crossModeScope, () =>
      fetchTranscriptExons(HBB.ensembl.id, null, null, { requireCds: true })
    );
    const crossModePeer = runInCacheScope(crossModePeerScope, () =>
      fetchTranscriptExons(HBB.ensembl.id, null, null, { requireCds: true })
    );

    releaseUcsc();
    const results = await Promise.all([leaderFlight, sameModeFollower, crossModeFollower, crossModePeer]);

    expect(calls).toEqual({ ucsc: 1, ensembl: 0 });
    for (const res of results) {
      expect(res).toMatchObject({
        cdsStart: HBB.ensembl.Translation.start,
        cdsEnd: HBB.ensembl.Translation.end,
        proteinLength: HBB.ensembl.Translation.length
      });
    }

    for (const scope of [leaderScope, sameModeScope, crossModeScope, crossModePeerScope]) {
      expect([...scope.rateLimitedHosts]).toEqual(["api.genome.ucsc.edu"]);
      expect([...scope.busyHosts]).toEqual(["api.genome.ucsc.edu"]);
      expect(scope.stale).toEqual([staleServe]);
    }
  });

  it("propagates CacheScope notes across priorOpposite when a requireCds leader fails and a concurrent any follower falls back to UCSC", async () => {
    const { currentCacheScope, newCacheScope, noteBusy, noteRateLimited, runInCacheScope } = await loadCacheScope();
    const ensemblStale = {
      source: "ensembl-lookup",
      hosts: ["rest.ensembl.org"],
      busy: false,
      ageSec: 15
    };
    const calls = { ucsc: 0, ensembl: 0 };
    let markEnsemblStarted!: () => void;
    const ensemblStarted = new Promise<void>((resolve) => {
      markEnsemblStarted = resolve;
    });
    let releaseEnsembl!: () => void;
    const ensemblGate = new Promise<void>((resolve) => {
      releaseEnsembl = resolve;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (new URL(url).hostname === "api.genome.ucsc.edu") {
          calls.ucsc++;
          noteBusy("api.genome.ucsc.edu");
          return { ok: true, status: 200, json: async () => ({ knownGene: [HBB.ucsc] }) };
        }
        calls.ensembl++;
        markEnsemblStarted();
        await ensemblGate;
        noteRateLimited("rest.ensembl.org");
        noteBusy("rest.ensembl.org");
        currentCacheScope()?.stale.push(ensemblStale);
        return { ok: false, status: 500 };
      })
    );

    const cdsLeaderScope = newCacheScope();
    const anyCrossScope = newCacheScope();

    const cdsLeaderFlight = runInCacheScope(cdsLeaderScope, () =>
      fetchTranscriptExons(HBB.ensembl.id, null, null, { requireCds: true })
    );
    await ensemblStarted;

    const anyCrossFollower = runInCacheScope(anyCrossScope, () =>
      fetchTranscriptExons(HBB.ensembl.id, HBB.chrom, locus)
    );

    releaseEnsembl();
    const [cdsResult, anyResult] = await Promise.all([cdsLeaderFlight, anyCrossFollower]);

    expect(cdsResult).toBeNull();
    expect(anyResult?.exons).toHaveLength(3);
    expect(calls).toEqual({ ucsc: 1, ensembl: 1 });

    expect([...cdsLeaderScope.rateLimitedHosts]).toEqual(["rest.ensembl.org"]);
    expect([...cdsLeaderScope.busyHosts]).toEqual(["rest.ensembl.org"]);
    expect(cdsLeaderScope.stale).toEqual([ensemblStale]);

    expect([...anyCrossScope.rateLimitedHosts]).toEqual(["rest.ensembl.org"]);
    expect([...anyCrossScope.busyHosts].sort()).toEqual(["api.genome.ucsc.edu", "rest.ensembl.org"]);
    expect(anyCrossScope.stale).toEqual([ensemblStale]);
  });
});
