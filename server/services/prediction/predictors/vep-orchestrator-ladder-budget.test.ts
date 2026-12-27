import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

/**
 * The Ensembl VEP protein-notation ladder must stop when the analysis's allowance is spent.
 *
 * The ladder asks up to seven targets in sequence — the MANE RefSeq transcript, the MANE Ensembl
 * transcript and the canonical Ensembl transcript, each with and without its version, then the bare
 * gene symbol. Each is one `fetchWithRetry` of up to 8s, and a request also waits for the shared
 * rate-limit pause and a per-host slot before its own clock starts, which is why the loop's own
 * comment records 15-30s per target in production. Nothing bounded the SUM, so a slow Ensembl could
 * keep the ladder running well past the 45s core analysis budget (`CORE_TIMEOUT_MS`). The core fetch
 * only RACES the predictor promise: when the race is lost the work carries on, holding an Ensembl
 * slot and a per-host semaphore for every other caller, and the run is filed as timed out anyway.
 *
 * The fix is one allowance for the ladder, `VEP_LADDER_BUDGET_MS`. A target is not STARTED once it is
 * gone, and a target that starts inside it is given the deadline so its own attempt is shortened to
 * fit. The run then falls through to the MyVariant/UniProt fallback with time left, and because the
 * refusal is worded as a timeout `isTransientLookupFailure` marks the result retryable — a ladder
 * that ran out of time has not shown the variant has no scores.
 */
const mocks = vi.hoisted(() => ({
  fetch: vi.fn(), transcripts: vi.fn(), lift: vi.fn(), recover: vi.fn(), local: vi.fn(), localGenomic: vi.fn(),
  l2: new Map<string, unknown>(), save: vi.fn(),
}));
vi.mock("../../infra/http-client.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../infra/http-client.ts")>(), fetchWithRetry: mocks.fetch,
}));
vi.mock("./transcript-resolver.ts", () => ({ getTranscriptsForProtein: mocks.transcripts }));
vi.mock("../dbnsfp_local.ts", () => ({
  isLocalDbnsfpAvailable: () => false,
  isLocalDbnsfpStoreUnreadable: () => false,
  queryLocalDbnsfpVariant: mocks.local,
  queryLocalDbnsfpByGenomic: mocks.localGenomic,
  queryLocalDbnsfpCoordinateReading: async () => null,
  readLocalDbnsfpVersion: vi.fn(() => "dbNSFP 5.3a (local)"),
}));
vi.mock("../../translation/liftover.ts", () => ({ liftCoordinateToCanonical: mocks.lift }));
vi.mock("./locus-resolver.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("./locus-resolver.ts")>(), recoverCanonicalLocus: mocks.recover,
}));
vi.mock("../../infra/analysis-db.ts", () => ({ AnalysisDatabase: {
  getInstance: () => ({
    getExternalCacheAsync: async (key: string) => mocks.l2.has(key) ? { data: mocks.l2.get(key) } : null,
    saveExternalCacheAsync: mocks.save,
  }),
} }));

import { fetchPredictorData, VEP_LADDER_BUDGET_MS } from "./vep-orchestrator.ts";
import { predictorCache } from "../../infra/cache.ts";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** The VEP HGVS targets this run asked, in order. */
const vepTargets = () => mocks.fetch.mock.calls
  .map(([url]) => String(url))
  .filter(url => url.includes("/vep/human/hgvs/"))
  .map(url => decodeURIComponent(url.split("/vep/human/hgvs/")[1].split("?")[0]));

beforeEach(() => {
  vi.clearAllMocks();
  predictorCache.clear();
  mocks.l2.clear();
  mocks.save.mockImplementation(async (key: string, data: unknown) => { mocks.l2.set(key, data); });
  // Three distinct versioned transcripts, so the ladder builds its full seven targets.
  mocks.transcripts.mockResolvedValue({ refseqId: "NM_1.1", ensemblId: "ENST1.1", canonicalEnsemblId: "ENST2.1" });
  mocks.lift.mockResolvedValue(null);
  mocks.localGenomic.mockResolvedValue(null);
  mocks.local.mockResolvedValue(null);
  mocks.recover.mockResolvedValue(null);
});
afterEach(() => vi.useRealTimers());

/**
 * Every target answers 200 with a body that binds nothing.
 *
 * An HTTP answer for a VERSIONED target retires its unversioned twin (`skipUnversionedRoots`) —
 * the same transcript, so asking twice would be waste — which leaves the four the ladder really
 * asks: the MANE RefSeq transcript, the MANE Ensembl transcript, the canonical Ensembl transcript,
 * and the bare gene symbol. That is the list the allowance has to cut short.
 */
function slowEmptyAnswers(costMs: number) {
  mocks.fetch.mockImplementation(async (url: string) => {
    if (url.includes("/vep/human/hgvs/")) {
      vi.setSystemTime(Date.now() + costMs);
      return json([]);
    }
    return url.includes("myvariant") ? json({ hits: [] }) : json({}, 503);
  });
}

describe("the Ensembl VEP ladder's allowance", () => {
  it("asks every target it still needs when each one answers at once", async () => {
    slowEmptyAnswers(0);
    await fetchPredictorData("TEST", "D116G", "P1");
    expect(vepTargets()).toEqual([
      "NM_1.1:p.Asp116Gly", "ENST1.1:p.Asp116Gly", "ENST2.1:p.Asp116Gly", "TEST:p.Asp116Gly",
    ]);
  });

  it("stops asking once the allowance is spent", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    slowEmptyAnswers(12_000);
    await fetchPredictorData("TEST", "D116G", "P1");
    const asked = vepTargets();
    expect(asked.length, "twelve seconds a target cannot fit all four").toBeLessThan(4);
    expect(asked.length, "the allowance is spent, not abandoned at the first target").toBeGreaterThanOrEqual(2);
    expect(asked.length).toBeLessThanOrEqual(Math.ceil(VEP_LADDER_BUDGET_MS / 12_000));
  });

  it("tells each request when the allowance runs out, so its own attempt is shortened to fit", async () => {
    // Time must ADVANCE between targets. With every target answering instantly, a deadline computed
    // fresh per target is indistinguishable from one shared by the ladder — and a fresh one is the
    // whole defect: it gives target four another 30s, so nothing is ever cut short.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    slowEmptyAnswers(9_000);
    const startedAt = Date.now();
    await fetchPredictorData("TEST", "D116G", "P1");
    const vepCalls = mocks.fetch.mock.calls.filter(([url]) => String(url).includes("/vep/human/hgvs/"));
    expect(vepCalls.length, "more than one target, so a shared deadline is observable").toBeGreaterThan(1);
    const deadlines = new Set(vepCalls.map(([, options]) => options.deadlineAt));
    expect(deadlines.size, "ONE deadline for the whole ladder, not one per target").toBe(1);
    const [only] = [...deadlines];
    expect(only, "and it is the allowance counted from the ladder's start").toBeTypeOf("number");
    expect(only as number).toBeLessThanOrEqual(startedAt + VEP_LADDER_BUDGET_MS + 1_000);
    expect(only as number).toBeGreaterThanOrEqual(startedAt + VEP_LADDER_BUDGET_MS - 1_000);
  });

  it("marks a ladder that ran out of time retryable, not a variant without scores", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    slowEmptyAnswers(12_000);
    const result = await fetchPredictorData("TEST", "D116G", "P1");
    expect(result.locusResolution?.retryable, "no provider answered, so another attempt can still change this").toBe(true);
    expect(result.locusResolution?.steps.some(s => /allowance|timed out/i.test(s.detail ?? ""))).toBe(true);
  });
});

/**
 * A ladder the allowance cut short has not learned anything about the variant, so its result must not
 * be stored as the variant's answer — whatever the MyVariant fallback manages to recover afterwards.
 *
 * `retryable` is decided at the end of `fetchPredictorsFallback` and required `canonicalBy === null`:
 * "no route bound the locus". That is the right test for a run that merely failed to place the
 * variant, but it is the wrong one here. The fallback can place the locus (MyVariant's GRCh37 `_id`,
 * lifted and verified by `recoverCanonicalLocus`) while carrying NO scores, because the scores were
 * what the cut-short ladder was being asked for. The run was then saved as final with
 * AlphaMissense and CADD null, which is what PP3 and BP4 read.
 */
describe("a ladder the allowance cut short is never the variant's final answer", () => {
  /** MyVariant places the allele and carries no scores: exactly what a cut-short ladder leaves behind. */
  const locusOnlyHit = { _id: "chr1:g.100C>A", dbnsfp: { hgvsp: ["p.D116G", "p.Asp116Gly"] } };

  beforeEach(() => {
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url.includes("/vep/human/hgvs/")) {
        vi.setSystemTime(Date.now() + 12_000);
        return json([]);
      }
      return url.includes("myvariant") ? json({ total: 1, hits: [locusOnlyHit] }) : json({}, 503);
    });
    // The lift verifies the GRCh37 id, so the fallback DOES bind a canonical locus.
    mocks.recover.mockResolvedValue({
      id: "1-100-C-A", assembly: "GRCh38", canonicalBy: "ensembl-map", steps: [], retryable: false,
    });
  });

  it("stays retryable when the fallback recovers the locus but no source carried a score", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const result = await fetchPredictorData("TEST", "D116G", "P1");
    expect(result.amPathogenicity, "the ladder was cut short, so nothing scored it").toBeNull();
    expect(result.caddPhred).toBeNull();
    expect(result.locusResolution?.canonicalBy, "the locus itself was recovered").toBe("ensembl-map");
    expect(
      result.locusResolution?.retryable,
      "the allowance ran out before the scores were read; another attempt can still find them"
    ).toBe(true);
  });

  it("does not store a cut-short ladder's empty score set for the next reader", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await fetchPredictorData("TEST", "D116G", "P1");
    expect(mocks.save, "a run that ran out of time has not shown the variant has no scores").not.toHaveBeenCalled();
  });
});
