import { describe, it, expect, vi, beforeEach } from "vitest";
import { fetchClinVarData } from "./clinvar.ts";
import { clearAllCaches } from "../infra/cache.ts";

/**
 * NCBI reports a backend failure as HTTP 200 with an error body, not as a 5xx — at BOTH of its steps.
 *
 * `fetchClinVarData` asks esearch for matching record ids and then esummary for those records. Neither
 * step read a whole-reply failure. The search step's schema read `idlist` only, so an error body gave
 * an empty id list; the summary step's schema left `result` optional and `summaryData.result || {}`
 * turned a missing payload into an empty one, so no id matched. Both outcomes reach the same line:
 * `fetchClinVarData` returns the classification string "Not found in ClinVar", `core-data-fetcher.ts`
 * derives the service status `not_found` from exactly that string — a confirmed absence, which is not
 * retryable — and the whole analysis is saved as finished and kept for 30 days while the panel says
 * ClinVar holds no submission for the variant. PS1, PP5 and BP6 all read that record.
 *
 * What the summary step DID already read is a per-entry `error` ("cannot get document summary" for an
 * id ClinVar does not hold), which is a different fault: that reply is an answer about one record.
 *
 * The rule used here does not depend on which wording NCBI sends, because that varies and was not
 * measured: a reply with no result payload has not answered, whatever it carries instead. The observed
 * search wording is `esearchresult.ERROR: "Can't run executor"` (seen 2026-11-05 on this endpoint).
 */
const answer = (body: unknown) =>
  vi.spyOn(global, "fetch").mockResolvedValue({ ok: true, status: 200, json: async () => body } as any);

describe("ClinVar search answering HTTP 200 with an error body", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearAllCaches(true);
  });

  it("refuses an `ERROR` body instead of reporting the variant as absent", async () => {
    answer({ esearchresult: { ERROR: "Can't run executor" } });
    await expect(fetchClinVarData("PAH", "p.Arg408Trp", { bypassSqlite: true }))
      .rejects.toThrow(/Can't run executor/);
  });

  it("refuses a reply that carries no search result at all", async () => {
    answer({ header: { type: "esearch", version: "0.3" } });
    await expect(fetchClinVarData("PAH", "p.Arg408Trp", { bypassSqlite: true }))
      .rejects.toThrow(/ClinVar search/);
  });

  it("refuses a search result that names no id list, which is not the same as an empty one", async () => {
    // `{count: "0", idlist: []}` is a real zero-hit answer; a result with no `idlist` key at all is the
    // shape the old schema turned into an empty list, so both halves have to be held apart.
    answer({ esearchresult: { count: "0" } });
    await expect(fetchClinVarData("PAH", "p.Arg408Trp", { bypassSqlite: true }))
      .rejects.toThrow(/ClinVar search/);
  });

  it("still reports a genuine zero-hit search as absent, which is an answer", async () => {
    answer({ esearchresult: { count: "0", idlist: [] } });
    const res = await fetchClinVarData("PAH", "p.Arg408Trp", { bypassSqlite: true });
    expect(res.classification).toBe("Not found in ClinVar");
    expect(res.uid).toBeNull();
  });
});

/**
 * A reply with no `result` payload is the summary step's version of the same fault.
 *
 * `idList` is already non-empty here — the search answered and named records — so a summary that comes
 * back without them has not answered about them.
 */
describe("ClinVar summary answering HTTP 200 without the records the search named", () => {
  /** esearch first, then esummary: the two calls `fetchClinVarData` makes, in order. */
  const searchThenSummary = (summary: unknown) => {
    let call = 0;
    return vi.spyOn(global, "fetch").mockImplementation(async () => ({
      ok: true,
      status: 200,
      json: async () => (call++ === 0 ? { esearchresult: { count: "1", idlist: ["12345"] } } : summary),
    }) as any);
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    clearAllCaches(true);
  });

  it("refuses a summary with a top-level error instead of reporting the variant as absent", async () => {
    searchThenSummary({ error: "API rate limit exceeded" });
    await expect(fetchClinVarData("PAH", "p.Arg408Trp", { bypassSqlite: true }))
      .rejects.toThrow(/API rate limit exceeded/);
  });

  it("refuses a summary that carries no result payload at all", async () => {
    searchThenSummary({ esummaryresult: ["Empty id list - nothing todo"] });
    await expect(fetchClinVarData("PAH", "p.Arg408Trp", { bypassSqlite: true }))
      .rejects.toThrow(/ClinVar summary/);
  });

  it("still reports records ClinVar does not hold as absent: a per-entry `error` is an answer", async () => {
    searchThenSummary({ result: { uids: ["12345"], "12345": { uid: "12345", error: "cannot get document summary" } } });
    const res = await fetchClinVarData("PAH", "p.Arg408Trp", { bypassSqlite: true });
    expect(res.classification).toBe("Not found in ClinVar");
  });

  it("still reports a summary that answers with records none of which match as absent", async () => {
    searchThenSummary({ result: { uids: ["12345"], "12345": { uid: "12345", title: "NM_000277.3(PAH):c.1A>G (p.Met1Val)" } } });
    const res = await fetchClinVarData("PAH", "p.Arg408Trp", { bypassSqlite: true });
    expect(res.classification).toBe("Not found in ClinVar");
  });
});

/**
 * NCBI writes the search failure at the top level for some faults and inside `esearchresult` for
 * others, so both places are read. Without this, dropping `searchData.ERROR` changes nothing.
 */
describe("ClinVar search answering with a top-level error field", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearAllCaches(true);
  });

  it("refuses a top-level `ERROR` even when the reply also carries an empty id list", async () => {
    answer({ ERROR: "Can't run executor", esearchresult: { count: "0", idlist: [] } });
    await expect(fetchClinVarData("PAH", "p.Arg408Trp", { bypassSqlite: true }))
      .rejects.toThrow(/Can't run executor/);
  });
});
