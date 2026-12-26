import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { LRUCache } from "lru-cache";
import { fetchUniprotFeatures, clearUniprotEntryJsonCache } from "../services/external-api/uniprot.ts";
import { fetchBestPdbStructure } from "../services/structure/structure-fetcher.ts";
import { clearAllCaches } from "../services/infra/cache.ts";

/**
 * One rule, checked at the only place it can be broken.
 *
 * `src/shared/serviceStatus.ts` draws the line this project is built on: `error` and `timeout` mean the
 * source gave no answer, so nothing may be read from it and the run is asked again; `not_found` means the
 * source ANSWERED and holds no record, so the run is finished and its answer is kept (14 to 30 days).
 *
 * `core-data-fetcher.ts` tells the two apart in one way only: it hangs a `.catch` on every reader and
 * records `error` when that catch fires. So a reader that handles its own outage and returns an empty
 * value instead of throwing makes that catch unreachable, and an outage is then filed as a fact about the
 * protein. These tests hold each reader to its half of that bargain:
 *
 *   - the source said it holds no record (HTTP 404, or a well-formed empty answer) -> resolve empty
 *   - the source did not answer (5xx, 429, a dropped connection) -> THROW
 *
 * Both halves are asserted for every reader. A fix that simply throws on everything would pass the first
 * half and fail the second, which is the point: "we could not ask" and "it is not there" are both real
 * answers, and neither may be reported as the other.
 */

/** Answers every request with one status, as a provider having a bad day does. */
function answerEveryRequestWith(status: number, body: unknown = { error: "upstream" }) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
  );
}

describe("a provider outage must never be recorded as absence of evidence", () => {
  beforeEach(() => {
    clearAllCaches(true);
    clearUniprotEntryJsonCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("UniProt feature table", () => {
    /**
     * The one that matters most: `uniprotFeatures` is a CRITERION_SOURCE, so when it reads `not_found`
     * the rule engine drops PM1 and the PVS1 critical-domain check WITHOUT withholding them, and
     * `hasRetryableSourceFailure` reports the analysis as finished for 30 days.
     */
    it("throws when UniProt answers 503, instead of reading as an empty feature table", async () => {
      const fetchSpy = answerEveryRequestWith(503);
      await expect(
        fetchUniprotFeatures("P00441", { l1Cache: new LRUCache({ max: 4 }), bypassSqlite: true })
      ).rejects.toThrow();
      expect(fetchSpy).toHaveBeenCalled();
    });

    it("throws when the connection to UniProt drops", async () => {
      vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch failed"));
      await expect(
        fetchUniprotFeatures("P04637", { l1Cache: new LRUCache({ max: 4 }), bypassSqlite: true })
      ).rejects.toThrow();
    });

    /**
     * The other half. UniProt answers 404 for an accession it genuinely does not hold (a withdrawn or
     * demerged entry), and that IS a fact worth keeping. Over-correcting to "throw on any failure" would
     * turn every such entry into a permanently retried analysis.
     */
    it("resolves empty when UniProt answers 404, because that is a real answer", async () => {
      answerEveryRequestWith(404, {});
      await expect(
        fetchUniprotFeatures("Q9ZZZ9", { l1Cache: new LRUCache({ max: 4 }), bypassSqlite: true })
      ).resolves.toBeNull();
    });
  });

  describe("PDBe best experimental structure", () => {
    /**
     * Not a criterion source, but it decides which structure the whole energetics arm models. Read as
     * `not_found`, a PDBe outage silently swaps the experimental chain for the AlphaFold prediction and
     * the run says nothing about it.
     */
    it("throws when PDBe answers 503, instead of reading as no experimental structure", async () => {
      answerEveryRequestWith(503);
      await expect(fetchBestPdbStructure("P00441", 93)).rejects.toThrow();
    });

    it("throws when the connection to PDBe drops", async () => {
      vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch failed"));
      await expect(fetchBestPdbStructure("P04637", 175)).rejects.toThrow();
    });

    /**
     * PDBe answers 404 for an accession with no solved structure at all. That is the common, correct
     * `not_found`, and it must stay cheap: it is cached for an hour rather than asked on every run.
     */
    it("resolves empty when PDBe answers 404, because that is a real answer", async () => {
      answerEveryRequestWith(404, {});
      await expect(fetchBestPdbStructure("Q9ZZZ9", 10)).resolves.toBeNull();
    });

    it("resolves empty when PDBe answers 200 with no rows for the accession", async () => {
      answerEveryRequestWith(200, {});
      await expect(fetchBestPdbStructure("Q8ZZZ8", 10)).resolves.toBeNull();
    });
  });
});
