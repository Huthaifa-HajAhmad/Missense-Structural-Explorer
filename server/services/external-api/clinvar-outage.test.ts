import { describe, it, expect, vi, beforeEach } from "vitest";
import { fetchClinVarData } from "./clinvar.ts";
import { clearAllCaches } from "../infra/cache.ts";

/**
 * NCBI reports an esearch backend failure as HTTP 200 with an `ERROR` string, not as a 5xx.
 *
 * The summary step already knows this (`clinvar.ts`: "A summary carries its refusals as a 200 with an
 * `error` body"). The SEARCH step did not: its schema read `idlist` only, so an error body produced an
 * empty id list, which `fetchClinVarData` returns as "Not found in ClinVar". `core-data-fetcher.ts`
 * then derives the service status `not_found` from exactly that string — a confirmed absence, which is
 * not retryable, so the whole analysis is saved as finished and kept for 30 days while the panel says
 * "ClinVar holds no submission for this variant". PS1, PP5 and BP6 all read that record.
 *
 * `esearchresult.ERROR` is NCBI's own wording under index load ("Can't run executor", measured
 * 2026-11-05 on the same endpoint), and a reply with no `esearchresult` at all is the same thing: the
 * search did not answer. Both must throw, so the orchestrator's existing catch marks the source
 * `error` and the analysis stays retryable.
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

  it("still reports a genuine zero-hit search as absent, which is an answer", async () => {
    answer({ esearchresult: { count: "0", idlist: [] } });
    const res = await fetchClinVarData("PAH", "p.Arg408Trp", { bypassSqlite: true });
    expect(res.classification).toBe("Not found in ClinVar");
    expect(res.uid).toBeNull();
  });
});
