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
const mocks = vi.hoisted(() => ({ intake: vi.fn(), resolve: vi.fn() }));

vi.mock("../../services/translation/identifier-intake.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../services/translation/identifier-intake.ts")>()),
  resolveIdentifierIntake: mocks.intake,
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
  };
}

describe("POST /translate-variant — one allowance for the whole call", () => {
  beforeEach(() => {
    clearAllCaches(true);
    vi.clearAllMocks();
    // The ladder's answer is irrelevant here; refusing it ends the handler at the point of interest.
    mocks.resolve.mockRejectedValue(new CoordinateResolutionError("upstream_unavailable", "stubbed"));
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
      expect(ladderBudgetMs!).toBeLessThanOrEqual(TRANSLATE_TOTAL_BUDGET_MS - spent);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a plain coordinate, which needs no identifier lookup, unchanged", async () => {
    mocks.intake.mockResolvedValue({ status: "unchanged", notation: "7-140753336-A-T" });
    const { ladderBudgetMs } = await translate("7-140753336-A-T");
    expect(ladderBudgetMs).toBeGreaterThan(0);
  });
});
