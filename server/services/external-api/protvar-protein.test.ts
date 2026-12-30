import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock("../infra/http-client.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../infra/http-client.ts")>(), fetchWithRetry: fetchMock,
}));

import { clearProtVarProteinCache, fetchProtVarProteinAlleles } from "./protvar-protein.ts";

/** Trimmed from ProtVar's live answer to `GET /ProtVar/api/mapping?q=P22607 G380R` (2026-11-16). */
const derived = (alt: string, cadd: number, overrides: Record<string, unknown> = {}, variant: Record<string, unknown> = {}) => ({
  chromosome: "4", position: 1804392, refBase: "G", altBase: alt, ...variant,
  genes: [{
    geneName: "FGFR3", caddScore: cadd,
    isoforms: [
      { accession: "P22607", canonical: true, isoformPosition: 380, refAA: "Gly", variantAA: "Arg", refCodon: "Ggg", variantCodon: `${alt === "A" ? "A" : "C"}gg`, codonPosition: 1, transcripts: [{ enst: "ENST00000440486.8" }], ...overrides },
      { accession: "P22607-2", canonical: false, isoformPosition: 382, refAA: "Gly", variantAA: "Arg" },
    ],
  }],
});
const body = (variants: unknown[], last = true) => ({ content: { inputs: [{ type: "PROTEIN", messages: [], derivedGenomicVariants: variants }], last } });
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });

beforeEach(() => { clearProtVarProteinCache(); fetchMock.mockReset(); });

describe("fetchProtVarProteinAlleles", () => {
  it("lists every GRCh38 allele that gives the change on the canonical isoform, with its CADD", async () => {
    fetchMock.mockResolvedValue(json(body([derived("C", 24.5), derived("A", 25.7)])));
    const result = await fetchProtVarProteinAlleles("P22607", 380, "G", "R");
    expect(String(fetchMock.mock.calls[0][0])).toContain(`mapping?q=${encodeURIComponent("P22607 G380R")}`);
    expect(result).toEqual({
      status: "found",
      alleles: [
        { id: "4-1804392-G-C", caddPhred: 24.5, transcript: "ENST00000440486.8", cdna: "ENST00000440486.8:c.1138G>C" },
        { id: "4-1804392-G-A", caddPhred: 25.7, transcript: "ENST00000440486.8", cdna: "ENST00000440486.8:c.1138G>A" },
      ],
    });
  });

  it("ignores an allele that does not give this change on the requested canonical protein", async () => {
    fetchMock.mockResolvedValue(json(body([derived("C", 24.5), derived("T", 20, { variantAA: "Trp" }), derived("A", 25.7, { isoformPosition: 381 })])));
    const result = await fetchProtVarProteinAlleles("P22607", 380, "G", "R");
    expect(result.status === "found" && result.alleles.map(a => a.id)).toEqual(["4-1804392-G-C"]);
  });

  it("writes the cDNA change from the transcript-strand codons, on a reverse-strand gene too", async () => {
    // Genomic C>T on a reverse-strand gene is G>A on the transcript: the codons carry that strand.
    fetchMock.mockResolvedValue(json(body([derived("T", 20, { refCodon: "gGg", variantCodon: "gAg", codonPosition: 2, isoformPosition: 12 }, { refBase: "C" })])));
    const result = await fetchProtVarProteinAlleles("P22607", 12, "G", "R");
    expect(result).toMatchObject({ status: "found", alleles: [{ id: "4-1804392-C-T", cdna: "ENST00000440486.8:c.35G>A" }] });
  });

  it("gives no cDNA rather than a guess when the codon data is missing or inconsistent", async () => {
    fetchMock.mockResolvedValue(json(body([derived("C", 24.5, { refCodon: undefined, codonPosition: undefined })])));
    const result = await fetchProtVarProteinAlleles("P22607", 380, "G", "R");
    expect(result.status === "found" && result.alleles[0].cdna).toBeNull();
  });

  it("accepts a chr-prefixed contig and lower-case bases", async () => {
    fetchMock.mockResolvedValue(json(body([derived("c", 24.5, {}, { chromosome: "chr4", refBase: "g" })])));
    const result = await fetchProtVarProteinAlleles("P22607", 380, "G", "R");
    expect(result.status === "found" && result.alleles.map(a => a.id)).toEqual(["4-1804392-G-C"]);
  });

  it("reports an incomplete answer instead of a partial list", async () => {
    fetchMock.mockResolvedValue(json(body([derived("C", 24.5)], false)));
    expect(await fetchProtVarProteinAlleles("P22607", 380, "G", "R")).toMatchObject({ status: "incomplete" });
  });

  it("reports no allele as absent, and throws on a transport failure", async () => {
    fetchMock.mockResolvedValueOnce(json(body([])));
    expect(await fetchProtVarProteinAlleles("P22607", 380, "G", "R")).toMatchObject({ status: "absent" });
    fetchMock.mockResolvedValueOnce(json({}, 503));
    await expect(fetchProtVarProteinAlleles("P22607", 380, "G", "R")).rejects.toThrow(/503/);
  });

  it("passes a caller's own time limit through, so running out of it does not count against ProtVar", async () => {
    fetchMock.mockResolvedValue(json(body([derived("C", 24.5)])));
    const limit = { deadlineAt: Date.now() + 2500, cappedByCaller: true };
    await fetchProtVarProteinAlleles("P22607", 380, "G", "R", limit);
    expect(fetchMock.mock.calls[0][1]).toMatchObject(limit);
  });

  it("caches found alleles with defensive copies, skips incomplete and absent outcomes, and supports cache clearing", async () => {
    fetchMock.mockResolvedValue(json(body([derived("C", 24.5), derived("A", 25.7)])));
    const first = await fetchProtVarProteinAlleles("P22607", 380, "G", "R");
    expect(first.status).toBe("found");
    if (first.status === "found") {
      first.alleles[0].caddPhred = 0;
      first.alleles.pop();
    }
    const second = await fetchProtVarProteinAlleles("P22607", 380, "G", "R");
    expect(second).toEqual({
      status: "found",
      alleles: [
        { id: "4-1804392-G-C", caddPhred: 24.5, transcript: "ENST00000440486.8", cdna: "ENST00000440486.8:c.1138G>C" },
        { id: "4-1804392-G-A", caddPhred: 25.7, transcript: "ENST00000440486.8", cdna: "ENST00000440486.8:c.1138G>A" },
      ],
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    clearProtVarProteinCache();
    fetchMock.mockResolvedValueOnce(json(body([derived("C", 24.5)], false)));
    expect(await fetchProtVarProteinAlleles("P22607", 380, "G", "R")).toMatchObject({ status: "incomplete" });
    fetchMock.mockResolvedValueOnce(json(body([])));
    expect(await fetchProtVarProteinAlleles("P22607", 380, "G", "R")).toMatchObject({ status: "absent" });
    fetchMock.mockResolvedValueOnce(json(body([derived("C", 24.5)])));
    expect(await fetchProtVarProteinAlleles("P22607", 380, "G", "R")).toMatchObject({ status: "found" });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("retries an uncapped follower when a tightly capped leader expires", async () => {
    fetchMock.mockImplementation(async (_url: string, init?: { deadlineAt?: number; signal?: AbortSignal }) => {
      if (init?.deadlineAt !== undefined) {
        return await new Promise<Response>((_resolve, reject) => {
          const timer = setTimeout(() => reject(new DOMException("attempt timeout", "TimeoutError")), 45);
          init.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
            },
            { once: true }
          );
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
      return json(body([derived("C", 24.5)]));
    });

    const cappedLeader = fetchProtVarProteinAlleles("P22607", 380, "G", "R", {
      deadlineAt: Date.now() + 25,
      cappedByCaller: true,
    });
    const uncappedFollower = fetchProtVarProteinAlleles("P22607", 380, "G", "R");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await expect(cappedLeader).rejects.toMatchObject({ name: "TimeoutError" });
    expect(await uncappedFollower).toMatchObject({ status: "found", alleles: [{ id: "4-1804392-G-C" }] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((fetchMock.mock.calls[1][1] as { deadlineAt?: number } | undefined)?.deadlineAt).toBeUndefined();
  });

  it("rejects a tightly capped follower on its deadline without aborting an uncapped leader", async () => {
    let leaderSignal: AbortSignal | undefined;
    fetchMock.mockImplementation(async (_url: string, init?: { signal?: AbortSignal }) => {
      leaderSignal = init?.signal;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 80);
        init?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
          },
          { once: true }
        );
      });
      return json(body([derived("C", 24.5)]));
    });

    const uncappedLeader = fetchProtVarProteinAlleles("P22607", 380, "G", "R");
    const cappedFollower = fetchProtVarProteinAlleles("P22607", 380, "G", "R", {
      deadlineAt: Date.now() + 20,
      cappedByCaller: true,
    });

    await expect(cappedFollower).rejects.toMatchObject({ name: "TimeoutError" });
    expect(leaderSignal?.aborted).toBe(false);
    expect(await uncappedLeader).toMatchObject({ status: "found", alleles: [{ id: "4-1804392-G-C" }] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not stack duplicate predictorCache.clear wrappers when re-evaluating the module", async () => {
    const clearSpy = vi.fn();
    const fakeRegistry = {
      registerCache: vi.fn(),
      onClear: vi.fn(),
      predictorCache: { clear: clearSpy },
    };
    vi.doMock("../infra/cache.ts", () => ({ defaultCacheRegistry: fakeRegistry }));
    try {
      vi.resetModules();
      await import("./protvar-protein.ts");
      const afterFirstImport = fakeRegistry.predictorCache.clear;
      vi.resetModules();
      await import("./protvar-protein.ts");
      const afterSecondImport = fakeRegistry.predictorCache.clear;
      expect(afterFirstImport).not.toBe(clearSpy);
      expect(afterSecondImport).toBe(afterFirstImport);
      fakeRegistry.predictorCache.clear();
      expect(clearSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.doUnmock("../infra/cache.ts");
      vi.resetModules();
    }
  });

  it("clears the latest module instance cache via predictorCache.clear after module re-evaluation", async () => {
    const cacheMod = "../infra/cache.ts";
    const protvarMod = "./protvar-protein.ts";
    const clearSpy = vi.fn();
    const sharedRegistry = {
      registerCache: vi.fn(),
      onClear: vi.fn(),
      predictorCache: { clear: clearSpy },
    };
    vi.doMock(cacheMod, () => ({ defaultCacheRegistry: sharedRegistry }));
    try {
      vi.resetModules();
      await import(protvarMod);
      const afterFirstImport = sharedRegistry.predictorCache.clear;

      vi.resetModules();
      const secondInstance = (await import(protvarMod)) as {
        fetchProtVarProteinAlleles: typeof fetchProtVarProteinAlleles;
      };
      expect(sharedRegistry.predictorCache.clear).toBe(afterFirstImport);

      fetchMock.mockResolvedValueOnce(json(body([derived("C", 24.5)])));
      const cachedFirst = await secondInstance.fetchProtVarProteinAlleles("P22607", 380, "G", "R");
      expect(cachedFirst).toMatchObject({ status: "found", alleles: [{ id: "4-1804392-G-C" }] });
      const cachedSecond = await secondInstance.fetchProtVarProteinAlleles("P22607", 380, "G", "R");
      expect(cachedSecond).toMatchObject({ status: "found", alleles: [{ id: "4-1804392-G-C" }] });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      sharedRegistry.predictorCache.clear();
      expect(clearSpy).toHaveBeenCalledTimes(1);

      fetchMock.mockResolvedValueOnce(json(body([derived("A", 25.7)])));
      const afterClear = await secondInstance.fetchProtVarProteinAlleles("P22607", 380, "G", "R");
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(afterClear).toMatchObject({ status: "found", alleles: [{ id: "4-1804392-G-A" }] });
    } finally {
      vi.doUnmock(cacheMod);
      vi.resetModules();
    }
  });
});
