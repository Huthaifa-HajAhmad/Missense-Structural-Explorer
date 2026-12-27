import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * ONE allowance for the whole translate call, started before the first provider request.
 *
 * The route documents a 52s ceiling (`TRANSLATE_TOTAL_BUDGET_MS`) that the canonical-build lift and
 * the coordinate ladder share, so their sum stays inside the client's 60s
 * (`src/api/structureApi.ts`). The identifier step — which rewrites `rs…`, `VCV…` and
 * gene-qualified cDNA into a plain notation — ran BEFORE the clock was started and carried no
 * deadline of its own, so its two 12s attempts per provider request were added to the 52s rather
 * than taken out of it. A slow dbSNP or ClinVar lookup could therefore leave a request the client
 * had already abandoned still working on the server.
 *
 * These tests pin the two halves of the arithmetic: the identifier step is given a deadline inside
 * the allowance, and the ladder is handed what the identifier step left rather than a fresh 40s.
 */
const mocks = vi.hoisted(() => ({ intake: vi.fn(), resolve: vi.fn(), explainer: vi.fn() }));

vi.mock("../../services/translation/identifier-intake.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../services/translation/identifier-intake.ts")>()),
  resolveIdentifierIntake: mocks.intake,
  currentEnsemblTranscriptNotation: mocks.explainer,
}));
vi.mock("../../services/translation/coordinate-resolver.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../services/translation/coordinate-resolver.ts")>()),
  resolveCoordinate: mocks.resolve,
}));

import { apiRouter } from "../../routes.ts";
import { clearAllCaches } from "../../services/infra/cache.ts";
import { CoordinateResolutionError } from "../../services/translation/types.ts";
import {
  INTAKE_IDENTIFIER_BUDGET_MS,
  TRANSLATE_TOTAL_BUDGET_MS,
} from "../../services/translation/intake-assembly.ts";
import { DEFAULT_RESOLUTION_BUDGET_MS } from "../../services/translation/coordinate-resolver.ts";

const handler = () => {
  const route: any = apiRouter.stack.find((l: any) => l.route && l.route.path === "/translate-variant");
  if (!route) throw new Error("translate-variant route is not registered");
  return route.route.stack[route.route.stack.length - 1].handle;
};

/** Drives the handler for one notation and reports what each step was given. */
async function translate(variant: string) {
  const req: any = { body: { variant }, headers: {} };
  const res: any = {
    status() { return this; },
    json() { return this; },
    setHeader() { return this; },
    getHeader() { return undefined; },
  };
  const startedAt = Date.now();
  await handler()(req, res, () => {});
  return {
    startedAt,
    intakeDeadlineAt: mocks.intake.mock.calls[0]?.[2] as number | undefined,
    ladderBudgetMs: mocks.resolve.mock.calls[0]?.[3]?.budgetMs as number | undefined,
    explainerDeadlineAt: mocks.explainer.mock.calls[0]?.[1] as number | undefined,
  };
}

describe("POST /translate-variant — one allowance for the whole call", () => {
  beforeEach(() => {
    clearAllCaches(true);
    vi.clearAllMocks();
    // The ladder's answer is irrelevant here; refusing it ends the handler at the point of interest.
    mocks.resolve.mockRejectedValue(new CoordinateResolutionError("upstream_unavailable", "stubbed"));
    mocks.explainer.mockResolvedValue(null);
  });

  it("gives the identifier step a deadline inside the request allowance", async () => {
    mocks.intake.mockResolvedValue({ status: "rewritten", notation: "7-140753336-A-T" });
    const { startedAt, intakeDeadlineAt } = await translate("rs113488022");
    expect(intakeDeadlineAt, "the identifier step is told when the request runs out").toBeTypeOf("number");
    expect(intakeDeadlineAt! - startedAt).toBeLessThanOrEqual(INTAKE_IDENTIFIER_BUDGET_MS + 1_000);
    expect(intakeDeadlineAt! - startedAt).toBeLessThanOrEqual(TRANSLATE_TOTAL_BUDGET_MS);
  });

  it("hands the ladder what the identifier step left, not a fresh budget", async () => {
    const spent = 20_000;
    mocks.intake.mockImplementation(async () => {
      // Stands in for a slow dbSNP lookup, without waiting for one.
      vi.setSystemTime(Date.now() + spent);
      return { status: "rewritten", notation: "7-140753336-A-T" };
    });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { ladderBudgetMs } = await translate("rs113488022");
      expect(ladderBudgetMs, "the ladder is budgeted").toBeTypeOf("number");
      // What is LEFT, not merely "no more than the ceiling": an upper bound alone is also satisfied by
      // a fixed small number, and by the floor, so it does not show the subtraction happened at all.
      expect(ladderBudgetMs!).toBeLessThanOrEqual(TRANSLATE_TOTAL_BUDGET_MS - spent);
      expect(ladderBudgetMs!, "the time the identifier step did not use").toBeGreaterThanOrEqual(
        TRANSLATE_TOTAL_BUDGET_MS - spent - 1_000
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a plain coordinate, which needs no identifier lookup, unchanged", async () => {
    mocks.intake.mockResolvedValue({ status: "unchanged", notation: "7-140753336-A-T" });
    const { ladderBudgetMs } = await translate("7-140753336-A-T");
    // Nothing was spent, so the ladder keeps its own full allowance (the ceiling the route caps it at).
    expect(ladderBudgetMs).toBe(DEFAULT_RESOLUTION_BUDGET_MS);
  });
});

/**
 * The route's FAILURE path makes a provider request of its own, and it spends the same allowance.
 *
 * When the ladder gives up — including because the 52s ran out — the route asks Ensembl whether the
 * submitted transcript version is retired, so it can explain the failure instead of blaming the
 * providers. That lookup is two 12s attempts, and it was made with no deadline at all, after the
 * allowance was already spent and the client was at or past its own 60s limit.
 */
describe("POST /translate-variant — the failure path is inside the allowance too", () => {
  beforeEach(() => {
    clearAllCaches(true);
    vi.clearAllMocks();
    mocks.intake.mockResolvedValue({ status: "unchanged", notation: "ENST00000646891.1:c.1799T>A" });
    mocks.resolve.mockRejectedValue(new CoordinateResolutionError("upstream_unavailable", "stubbed"));
    mocks.explainer.mockResolvedValue(null);
  });

  it("tells the retired-version explainer when the request runs out", async () => {
    /**
     * The clock is moved forward inside the identifier step, which is what makes this test mean
     * anything. With a stub that answers instantly, the request's own deadline and a FRESH
     * `Date.now() + TRANSLATE_TOTAL_BUDGET_MS` are the same number, so the earlier version of this
     * test passed with either — both reviewers proved it by making the route hand over a fresh
     * allowance and watching all four tests pass. After 20s have gone by, the two are 20s apart and
     * only the request's own deadline lands on `startedAt + TRANSLATE_TOTAL_BUDGET_MS`.
     *
     * The band is a second wide because `shouldAdvanceTime` lets real time move the fake clock, so
     * the test's reading and the route's are not the same instant. A second is far narrower than the
     * 20s that separates the right answer from the wrong one.
     */
    const spent = 20_000;
    mocks.intake.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + spent);
      return { status: "unchanged", notation: "ENST00000646891.1:c.1799T>A" };
    });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { startedAt, explainerDeadlineAt } = await translate("ENST00000646891.1:c.1799T>A");
      expect(mocks.explainer, "the failure path asks Ensembl").toHaveBeenCalled();
      expect(explainerDeadlineAt, "and it is given a deadline at all").toBeTypeOf("number");
      const fromRequestStart = explainerDeadlineAt! - startedAt;
      expect(fromRequestStart, "the explainer is given THIS request's deadline").toBeGreaterThan(
        TRANSLATE_TOTAL_BUDGET_MS - 1_000
      );
      expect(fromRequestStart, "and not a fresh allowance taken when the ladder gave up").toBeLessThan(
        TRANSLATE_TOTAL_BUDGET_MS + 1_000
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
