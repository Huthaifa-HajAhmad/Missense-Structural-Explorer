import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { LRUCache } from "lru-cache";
import { fetchUniprotFeatures, clearUniprotEntryJsonCache } from "../services/external-api/uniprot.ts";
import { fetchBestPdbStructure } from "../services/structure/structure-fetcher.ts";
import { fetchStringInteractionsWithStatus } from "../services/external-api/string.ts";
import { clearAllCaches } from "../services/infra/cache.ts";
import { setBackoffScaleForTests, resetHostStateForTests } from "../services/infra/http-client.ts";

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
 * protein.
 *
 * Each reader therefore owes both halves of one bargain:
 *
 *   - the source answered and holds no record -> resolve empty
 *   - the source gave no answer -> THROW (STRING is the exception; see its section)
 *
 * Both halves are asserted for every reader, because "we could not ask" and "it is not there" are both
 * real answers and neither may be reported as the other. Where the boundary sits is decided by what each
 * provider actually does, not by what seems reasonable: the cases below were checked against the live
 * services, and two of them are not what they look like.
 */

/** Answers every request with one status, as a provider having a bad day does. */
function answerEveryRequestWith(status: number, body: unknown = { error: "upstream" }) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
  );
}

describe("a provider outage must never be recorded as absence of evidence", () => {
  beforeEach(() => {
    // Without these, a mocked 5xx serves real retry backoff and leaves this host's circuit breaker
    // tripped for every later test in the same worker.
    setBackoffScaleForTests(0);
    resetHostStateForTests();
    clearAllCaches(true);
    clearUniprotEntryJsonCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetHostStateForTests();
  });

  describe("UniProt feature table", () => {
    /**
     * The one that matters most: `uniprotFeatures` is a CRITERION_SOURCE, so when it reads `not_found`
     * the rule engine drops PM1 and the PVS1 critical-domain check WITHOUT withholding them, and
     * `hasRetryableSourceFailure` reports the analysis as finished for 30 days.
     */
    it.each([503, 500, 429, 403])("throws when UniProt answers %i, naming the status", async (status) => {
      answerEveryRequestWith(status);
      await expect(
        fetchUniprotFeatures("P00441", { l1Cache: new LRUCache({ max: 4 }), bypassSqlite: true })
      ).rejects.toThrow(/UniProt did not answer|circuit breaker|HTTP/i);
    });

    it("throws when the connection to UniProt drops", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch failed"));
      await expect(
        fetchUniprotFeatures("P04637", { l1Cache: new LRUCache({ max: 4 }), bypassSqlite: true })
      ).rejects.toThrow();
      expect(fetchSpy).toHaveBeenCalled();
    });

    /**
     * The other half, and NOT the one it first appears to be.
     *
     * Checked live: an accession UniProt no longer carries answers 200 with `entryType: "Inactive"`,
     * not 404. So the real "UniProt holds no feature table" is a 200 whose body is a withdrawn entry,
     * and that is the only answer allowed to read as absence. Deleting this test and treating every
     * failure as an outage would make a withdrawn accession retry for ever.
     */
    it("resolves empty when UniProt answers with a withdrawn entry, because that is a real answer", async () => {
      const fetchSpy = answerEveryRequestWith(200, {
        entryType: "Inactive",
        primaryAccession: "Q9ZZZ9",
        inactiveReason: { inactiveReasonType: "DELETED" },
      });
      await expect(
        fetchUniprotFeatures("Q9ZZZ9", { l1Cache: new LRUCache({ max: 4 }), bypassSqlite: true })
      ).resolves.toBeNull();
      expect(fetchSpy).toHaveBeenCalled();
    });

    /** A 200 that is not an entry at all is not a protein with no features either. */
    it("resolves empty when UniProt answers 200 with a body that is not an entry", async () => {
      answerEveryRequestWith(200, {});
      await expect(
        fetchUniprotFeatures("Q8ZZZ8", { l1Cache: new LRUCache({ max: 4 }), bypassSqlite: true })
      ).resolves.toBeNull();
    });
  });

  describe("PDBe best experimental structure", () => {
    /**
     * Not a criterion source, but it decides which structure the whole stability arm models. Read as
     * `not_found`, a PDBe outage silently swaps the experimental chain for the AlphaFold prediction and
     * the run says nothing about it.
     */
    it.each([503, 500, 429, 403])("throws when PDBe answers %i", async (status) => {
      answerEveryRequestWith(status);
      await expect(fetchBestPdbStructure("P00441", 93)).rejects.toThrow(/did not answer|circuit breaker/i);
    });

    it("throws when the connection to PDBe drops", async () => {
      vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch failed"));
      await expect(fetchBestPdbStructure("P04637", 175)).rejects.toThrow(/did not answer/i);
    });

    /**
     * PDBe answers 404 for an accession with no solved structure at all. That is the common, correct
     * `not_found`, and it must stay cheap: it is cached for an hour rather than asked on every run.
     */
    it("resolves empty when PDBe answers 404, because that is a real answer", async () => {
      const fetchSpy = answerEveryRequestWith(404, {});
      await expect(fetchBestPdbStructure("Q9ZZZ9", 10)).resolves.toBeNull();
      expect(fetchSpy).toHaveBeenCalled();
    });

    it("resolves empty when PDBe answers 200 with no rows for the accession", async () => {
      answerEveryRequestWith(200, { Q8ZZZ8: [] });
      await expect(fetchBestPdbStructure("Q8ZZZ8", 10)).resolves.toBeNull();
    });

    /**
     * The quieter half of the same bug. PDBe can list chains and the examination of them still fail —
     * here because the UniProt sequence the wild-type check needs never arrives. No chain was ruled
     * out and none was chosen, so nothing is known; read as "no usable chain", it again hands the run
     * the predicted model with no word about it.
     */
    it("throws when the listed chains could not be examined at all", async () => {
      const spanning = {
        pdb_id: "7fdv", chain_id: "A", experimental_method: "Electron Microscopy", resolution: 3.26,
        tax_id: 9606, unp_start: 1, unp_end: 678, start: 1, end: 678, coverage: 1,
      };
      vi.spyOn(globalThis, "fetch").mockImplementation(async (url: any) => {
        const u = String(url);
        if (u.includes("mappings/best_structures")) {
          return new Response(JSON.stringify({ P45844: [spanning] }), { status: 200 });
        }
        if (u.includes("uniprot/unipdb")) {
          return new Response(JSON.stringify({
            P45844: { length: 678, data: [{ accession: "7fdv", dataType: "bestChain", residues: [{ startIndex: 1, endIndex: 678, observed: "Y" }] }] },
          }), { status: 200 });
        }
        // The wild-type residue cannot be read, so no chain can be verified against it.
        return new Response("busy", { status: 503 });
      });
      await expect(fetchBestPdbStructure("P45844", 358)).rejects.toThrow(/did not complete/i);
    });
  });

  describe("STRING interaction network", () => {
    /**
     * STRING is the one reader that must NOT throw: it already carries its own outcome, because the
     * analysis stage wants the partner list AND whether STRING was reached. `core-data-fetcher.ts`
     * reads `status === "failed"` and records `error` from it, so the rule is the same rule — the
     * answer simply carries it instead of the call stack.
     */
    it("reports an outage as failed, not as a gene with no interactors", async () => {
      answerEveryRequestWith(503);
      const answer = await fetchStringInteractionsWithStatus("TP53", {
        l1Cache: new LRUCache({ max: 4 }), bypassSqlite: true,
      });
      expect(answer.status).toBe("failed");
      expect(answer.partners).toEqual([]);
    });

    /**
     * The half a reviewer caught by querying the live service: STRING answers 404 with
     * `[{"Error": "not found", ...}]` for a name it does not carry in this taxon. That is an answer
     * ABOUT THE GENE. Reading it as an outage made every unknown symbol look like a STRING failure.
     */
    it("reports a name STRING does not carry as a real answer, not as an outage", async () => {
      answerEveryRequestWith(404, [{ Error: "not found", ErrorMessage: "STRING did not find a protein" }]);
      const answer = await fetchStringInteractionsWithStatus("ZZZNOTAGENE9", {
        l1Cache: new LRUCache({ max: 4 }), bypassSqlite: true,
      });
      expect(answer.status, "STRING answered: it does not carry this name").toBe("ok");
      expect(answer.partners).toEqual([]);
    });
  });
});
