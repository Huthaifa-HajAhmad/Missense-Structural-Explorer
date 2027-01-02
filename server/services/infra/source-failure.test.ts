import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { guideSourceFailure } from "../../../src/shared/sourceFailure.ts";
import { sanitizeErrorMessage } from "../../utils/security.ts";
import { EgressWaitExceededError } from "./egress-governor.ts";
import { fetchWithRetry, resetHostStateForTests } from "./http-client.ts";
import { ProviderRateLimitedError } from "./provider-pause.ts";
import { askSource, SourceAnswerError } from "./source-failure.ts";

const question = { source: "UniProt", step: "numbering", subject: "p.Ser252Asn" } as const;

describe("askSource: one place decides why a source gave no answer", () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetHostStateForTests();
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  const causeOf = async (ask: () => Promise<unknown>, budgetMs?: number) => {
    const answer = await askSource({ ...question, budgetMs }, ask);
    if (answer.ok) throw new Error("expected a failure");
    return answer.failure;
  };

  it("returns the answer, and logs nothing, when the source answers", async () => {
    await expect(askSource(question, async () => 7)).resolves.toEqual({ ok: true, value: 7 });
    expect(warn).not.toHaveBeenCalled();
  });

  it("reports a source that is still silent at the limit as a timeout, with the time it was given", async () => {
    const failure = await causeOf(() => new Promise(() => {}), 30);
    expect(failure).toMatchObject({ source: "UniProt", step: "numbering", subject: "p.Ser252Asn", cause: "timeout" });
    expect(failure.elapsedMs).toBeGreaterThanOrEqual(25);
  });

  // Through the real HTTP client, so a change to what it throws cannot silently turn every cause into "internal".
  it.each([
    ["a lost connection", () => { throw new TypeError("fetch failed"); }, { cause: "unreachable" }],
    ["an error page", () => new Response("", { status: 500 }), { cause: "server-error", httpStatus: 500 }],
    ["a rate limit", () => new Response("", { status: 429 }), { cause: "rate-limited" }],
  ])("recognises %s", async (_label, reply, expected) => {
    vi.spyOn(global, "fetch").mockImplementation(async () => reply());
    expect(await causeOf(() => fetchWithRetry("https://rest.uniprot.org/x", {}, 1))).toMatchObject(expected);
  });

  // A caller's deadline can leave no time for a second attempt. The first attempt's cause must survive that.
  it.each([
    ["a slow error page", async () => { await new Promise(resolve => setTimeout(resolve, 1_050)); return new Response("", { status: 503 }); },
      { cause: "server-error", httpStatus: 503 }],
    ["a lost connection", async () => { throw new TypeError("fetch failed"); }, { cause: "unreachable" }],
  ])("keeps the cause of %s when no time is left to try again", async (_label, reply, expected) => {
    const fetchSpy = vi.spyOn(global, "fetch").mockImplementation(reply);
    const failure = await causeOf(() => fetchWithRetry("https://rest.uniprot.org/x", { deadlineAt: Date.now() + 1_700 }, 3, 10));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(failure).toMatchObject(expected);
  });

  it("does not call a missing isoform answer a missing record, because the entry was already read", async () => {
    expect(await causeOf(async () => { throw new SourceAnswerError("not found", 404); }))
      .toMatchObject({ cause: "server-error", httpStatus: 404 });
  });

  it("recognises our own pause after repeated failures as an unreachable source", async () => {
    vi.spyOn(global, "fetch").mockRejectedValue(new TypeError("fetch failed"));
    for (let i = 0; i < 5; i++) await fetchWithRetry("https://rest.uniprot.org/x", {}, 1).catch(() => {});
    expect(await causeOf(() => fetchWithRetry("https://rest.uniprot.org/x", {}, 1))).toMatchObject({ cause: "unreachable" });
  });

  it.each([
    ["an attempt that ran out of time", new DOMException("attempt timeout", "TimeoutError"), { cause: "timeout" }],
    ["a reply that is not an answer", new SourceAnswerError("empty body"), { cause: "unusable-answer" }],
    ["a reply that is not JSON", new SyntaxError("Unexpected token <"), { cause: "unusable-answer" }],
    ["a provider-wide pause", new ProviderRateLimitedError("rest.uniprot.org", "UniProt", 42, 429), { cause: "rate-limited", retryAfterSeconds: 42 }],
    ["our own queue being full", new EgressWaitExceededError("uniprot", "UniProt", 900), { cause: "rate-limited" }],
    // A mistake in this app must never be blamed on the source.
    ["a bug in this app", new TypeError("Cannot read properties of undefined (reading 'id')"), { cause: "internal" }],
  ])("recognises %s", async (_label, error, expected) => {
    expect(await causeOf(async () => { throw error; })).toMatchObject(expected);
  });

  it("recognises a record the source does not hold", async () => {
    const answer = await askSource({ source: "UniProt", step: "sequence", subject: "Q00000" }, async () => { throw new SourceAnswerError("no entry", 404); });
    expect(answer).toMatchObject({ ok: false, failure: { cause: "no-record", httpStatus: 404 } });
  });

  it("logs the source, step, cause, time and original error", async () => {
    await causeOf(async () => { throw new SourceAnswerError("empty body"); });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(/UniProt.*numbering.*unusable-answer.*\d+ ms.*empty body/);
  });
});

describe("guideSourceFailure: what the reader is told", () => {
  const causes = ["timeout", "unreachable", "server-error", "rate-limited", "unusable-answer", "no-record", "internal"] as const;
  const steps = ["gene-lookup", "sequence", "numbering"] as const;
  const guide = (cause: (typeof causes)[number], step: (typeof steps)[number] = "numbering") =>
    guideSourceFailure({ source: "UniProt", step, subject: "p.Ser252Asn", cause, elapsedMs: 8000 });

  it("names the slow source, clears the variant and offers a retry", () => {
    const timeout = guide("timeout");
    expect(timeout.title).toBe("UniProt did not answer in time");
    expect(timeout.message).toContain("p.Ser252Asn");
    expect(timeout.message).toContain("not run");
    expect(timeout.message).toContain("not a problem with your variant");
    expect(timeout.canRetry).toBe(true);
  });

  it("does not blame the source for an error in this app", () => {
    const internal = guide("internal");
    expect(`${internal.title} ${internal.message}`).not.toContain("UniProt");
  });

  it("does not offer a retry for a record the source does not hold", () => {
    expect(guide("no-record").canRetry).toBe(false);
    expect(guide("no-record").message).not.toContain("not a problem with your variant");
  });

  it("survives the server's message filter for every cause and step", () => {
    for (const cause of causes) for (const step of steps) {
      const { title, message } = guide(cause, step);
      expect(sanitizeErrorMessage(`${title}. ${message}`)).toBe(`${title}. ${message}`);
    }
  });
});
