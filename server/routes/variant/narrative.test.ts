import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiRouter } from "../../routes.ts";
import { literatureSummaryDigest } from "../../services/llm/literature-summary.ts";
import { buildLiteratureSummary } from "../../../src/shared/literatureSummary.ts";
vi.mock("../../services/llm/literature-summary.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../services/llm/literature-summary.ts")>(),
  selectSummaryCitations: vi.fn(async () => ({ citations: [], scopes: { gene: "complete", variant: "complete", curated: "unavailable" }, withoutEmbeddings: 0 })),
}));
import * as externalServices from "../../services/external.ts";
import * as geminiService from "../../services/llm/gemini.ts";
import { geminiCache } from "../shared.ts";
import dotenv from "dotenv";
import { encryptSession } from "../../utils/crypto-session.ts";

function getNarrativeHandler(): any {
  const route: any = apiRouter.stack.find(
    (layer: any) => layer.route && layer.route.path === "/analyze-variant-narrative"
  );
  expect(route).toBeDefined();
  return route.route.stack[route.route.stack.length - 1].handle;
}

/**
 * Fake req/res that record where listeners are attached, so we can prove the route no longer
 * listens for a client disconnect on the request object.
 */
function makeHarness() {
  const reqListeners = new Map<string, Array<() => void>>();
  const resListeners = new Map<string, Array<() => void>>();

  const req: any = {
    body: { gene: "PAH", variant: "p.Arg408Trp" },
    headers: {},
    on(event: string, cb: () => void) {
      const list = reqListeners.get(event) ?? [];
      list.push(cb);
      reqListeners.set(event, list);
      return this;
    },
  };

  const res: any = {
    writableEnded: false,
    body: undefined as any,
    json(body: any) {
      this.body = body;
      return this;
    },
    getHeader() {
      return undefined;
    },
    on(event: string, cb: () => void) {
      const list = resListeners.get(event) ?? [];
      list.push(cb);
      resListeners.set(event, list);
      return this;
    },
  };

  return {
    req,
    res,
    /** Simulate Node emitting the body-completed 'close' on the request stream. */
    emitRequestClose: () => (reqListeners.get("close") ?? []).forEach((cb) => cb()),
    requestCloseListenerCount: () => (reqListeners.get("close") ?? []).length,
  };
}

describe("Variant narrative route wiring", () => {
  beforeEach(() => {
    geminiCache.clear();
    geminiService.resetModelHealth();
  });

  it("resolves the optional UniProt accession before invoking Gemini", async () => {
    const handler = getNarrativeHandler();

    const resolveSpy = vi.spyOn(externalServices, "resolveGeneToUniprot").mockResolvedValue("P00439");
    const geminiSpy = vi.spyOn(geminiService, "performGeminiAnalysis").mockResolvedValue({
      analysis: "Resolved narrative output",
      insights: {
        biochemicalShift: "shift",
        structuralImpact: "impact",
        plausibility: "unknown",
        acmgCriteria: []
      }
    } as any);

    const { req, res } = makeHarness();
    const responseBody = () => res.body;

    try {
      await handler(req, res, () => {});
      expect(resolveSpy).toHaveBeenCalledWith("PAH");
      expect(geminiSpy).toHaveBeenCalledWith(
        "PAH",
        "p.Arg408Trp",
        "P00439",
        "408",
        "Arg",
        "Trp",
        undefined,
        undefined,
        "standard",
        undefined,
        expect.any(AbortSignal),
        undefined,
        undefined,
        undefined,
        // The run's per-source outcomes. The prompt needs them to tell "ClinVar holds nothing" from
        // "the ClinVar query failed" — both arrive as a null record. No `serviceStatus` in this
        // request body, so the route forwards null rather than omitting the argument.
        null,
        // The deep-model observations. This request carries none, so the synthesis is given the fast
        // evidence set exactly as before — and the prompt renders no deep block for it.
        null,
        expect.objectContaining({ citations: [], scopes: expect.any(Object) })
      );
      expect(responseBody().analysis).toBe("Resolved narrative output");
    } finally {
      resolveSpy.mockRestore();
      geminiSpy.mockRestore();
    }
  });

  /**
   * Root-cause regression test.
   *
   * Node emits 'close' on `req` as soon as its body has been fully read, and express.json() has
   * already done that before the handler runs. The old code registered
   * `req.on("close", () => { if (!res.writableEnded) controller.abort(); })`, so the guard passed
   * on the next tick and every synthesis was cancelled before it reached the provider — which is
   * why the report was permanently "AI Explanation Service Offline / Deadline exceeded".
   */
  it("does not cancel synthesis when the request stream closes after its body is read", async () => {
    const handler = getNarrativeHandler();

    const resolveSpy = vi.spyOn(externalServices, "resolveGeneToUniprot").mockResolvedValue("P00439");

    let capturedSignal: AbortSignal | undefined;
    let releaseAnalysis: (value: any) => void = () => {};
    const analysisGate = new Promise((resolve) => {
      releaseAnalysis = resolve;
    });

    const geminiSpy = vi.spyOn(geminiService, "performGeminiAnalysis").mockImplementation(
      (async (...args: any[]) => {
        capturedSignal = args[10];
        return analysisGate;
      }) as any
    );

    const { req, res, emitRequestClose, requestCloseListenerCount } = makeHarness();

    try {
      const handlerPromise = handler(req, res, () => {});
      // Let the handler reach the provider call.
      await new Promise((resolve) => setImmediate(resolve));

      // The route must not be listening for a request-stream close at all.
      expect(requestCloseListenerCount()).toBe(0);

      // Even if Node's body-completed 'close' fires, the signal must stay live.
      emitRequestClose();
      expect(capturedSignal).toBeDefined();
      expect(capturedSignal!.aborted).toBe(false);

      releaseAnalysis({
        analysis: "Live narrative",
        insights: { biochemicalShift: "s", structuralImpact: "i", plausibility: "p", acmgCriteria: [] },
      });
      await handlerPromise;

      expect(res.body.isFallback).toBe(false);
      expect(res.body.analysis).toBe("Live narrative");
    } finally {
      resolveSpy.mockRestore();
      geminiSpy.mockRestore();
    }
  });

  it("returns a structured, prose-free fallback when synthesis fails", async () => {
    const handler = getNarrativeHandler();

    const resolveSpy = vi.spyOn(externalServices, "resolveGeneToUniprot").mockResolvedValue("P00439");
    const geminiSpy = vi.spyOn(geminiService, "performGeminiAnalysis").mockRejectedValue(
      new geminiService.GeminiError(
        "PROVIDER_OVERLOADED",
        "Gemini reports that the requested models are overloaded.",
        503,
        {
          providerDetail: "This model is currently experiencing high demand.",
          attemptedModels: ["gemini-3.5-flash", "gemini-2.5-flash"],
        }
      )
    );

    const { req, res } = makeHarness();

    try {
      await handler(req, res, () => {});
      const body = res.body;

      // Structured degradation contract the Report UI branches on.
      expect(body.isFallback).toBe(true);
      expect(body.fallbackReason).toBe("PROVIDER_OVERLOADED");
      expect(body.fallbackRetryable).toBe(true);
      expect(body.fallbackMessage).toBeTruthy();
      expect(body.attemptedModels).toEqual(["gemini-3.5-flash", "gemini-2.5-flash"]);
      expect(body.providerDetail).toContain("high demand");

      // The report body must stay a clinical document.
      expect(body.analysis).toContain("Rule-Based Clinical Summary");
      expect(body.analysis).not.toContain("AI Explanation Service Offline");
      expect(body.analysis).not.toContain("Fallback Report Loaded");
      // ...and must not leak provider plumbing.
      expect(body.analysis).not.toContain("high demand");
      expect(body.analysis).not.toContain('{"error"');
      expect(body.analysis).not.toContain("503");

      expect(body.insights.biochemicalShift).toBe("Not synthesized");
      expect(Array.isArray(body.insights.acmgCriteria)).toBe(true);
    } finally {
      resolveSpy.mockRestore();
      geminiSpy.mockRestore();
    }
  });

  it("marks a missing credential as non-retryable and unconfigured", async () => {
    const handler = getNarrativeHandler();

    const resolveSpy = vi.spyOn(externalServices, "resolveGeneToUniprot").mockResolvedValue("P00439");
    const geminiSpy = vi.spyOn(geminiService, "performGeminiAnalysis").mockRejectedValue(
      new geminiService.GeminiError("API_KEY_MISSING", "No Gemini API key is configured.", 401)
    );

    const { req, res } = makeHarness();

    try {
      await handler(req, res, () => {});
      const body = res.body;

      expect(body.isFallback).toBe(true);
      expect(body.fallbackReason).toBe("API_KEY_MISSING");
      // Retrying without changing the configuration cannot help.
      expect(body.fallbackRetryable).toBe(false);
      expect(body.analysis).not.toContain("Gemini API Key Not Configured");
      expect(body.analysis).toContain("Rule-Based Clinical Summary");
    } finally {
      resolveSpy.mockRestore();
      geminiSpy.mockRestore();
    }
  });

  it("reports the engine's own verdict, not one re-derived from the status", async () => {
    const handler = getNarrativeHandler();

    const resolveSpy = vi.spyOn(externalServices, "resolveGeneToUniprot").mockResolvedValue("P00439");
    const geminiSpy = vi.spyOn(geminiService, "performGeminiAnalysis").mockRejectedValue(
      new geminiService.GeminiError(
        "MODEL_UNAVAILABLE",
        "Gemini analysis failed for an unclassified reason.",
        503,
        {
          providerDetail: "unclassified",
          attemptedModels: ["gemini-3.7-flash"],
          failureKind: "unknown",
        }
      )
    );

    const { req, res } = makeHarness();

    try {
      await handler(req, res, () => {});
      const body = res.body;

      // Status 503 on its own classifies as "overload". The engine classified this failure as
      // "unknown", and that verdict — not the status — is what the client's reason must carry;
      // otherwise a slow-but-working provider is reported as "AI service busy, retry shortly".
      expect(body.fallbackReason).toBe("SERVICE_UNAVAILABLE");
      expect(body.fallbackMessage).toMatch(/unclassified/i);
      // Retryability comes from the shared vocabulary, which says an unclassified failure is
      // worth another attempt. Deriving it from `isTransientFailure` here withheld the
      // "Re-synthesize" affordance for exactly the storm this surface was hardened for.
      expect(body.fallbackRetryable).toBe(true);
      // The message must not carry the overload label the old derivation produced: it is what
      // the panel renders, so "overloaded" here would be the same misreport one layer down.
      expect(body.fallbackMessage).not.toMatch(/overload/i);
    } finally {
      resolveSpy.mockRestore();
      geminiSpy.mockRestore();
    }
  });

  it("reports a retired ladder as an unavailable model, not as an unclassified failure", async () => {
    const handler = getNarrativeHandler();

    const resolveSpy = vi.spyOn(externalServices, "resolveGeneToUniprot").mockResolvedValue("P00439");
    const geminiSpy = vi.spyOn(geminiService, "performGeminiAnalysis").mockRejectedValue(
      new geminiService.GeminiError(
        "MODEL_UNAVAILABLE",
        "Gemini analysis failed for an unclassified reason.",
        503,
        {
          providerDetail: "models/gemini-2.5-pro is not found",
          attemptedModels: ["gemini-2.5-pro"],
          failureKind: "not_found",
        }
      )
    );

    const { req, res } = makeHarness();

    try {
      await handler(req, res, () => {});
      const body = res.body;

      // `not_found` is the version of the 503-coded MODEL_UNAVAILABLE branch that can be acted
      // on: the reader is told to check the model configuration, and a retry without changing it
      // cannot help.
      expect(body.fallbackReason).toBe("MODEL_UNAVAILABLE");
      expect(body.fallbackMessage).toMatch(/model configuration/i);
      expect(body.fallbackRetryable).toBe(false);
    } finally {
      resolveSpy.mockRestore();
      geminiSpy.mockRestore();
    }
  });

  it("treats an unexpected transport failure as a retryable service error", async () => {
    const handler = getNarrativeHandler();

    const resolveSpy = vi.spyOn(externalServices, "resolveGeneToUniprot").mockResolvedValue("P00439");
    const geminiSpy = vi
      .spyOn(geminiService, "performGeminiAnalysis")
      .mockRejectedValue(new Error("socket hang up"));

    const { req, res } = makeHarness();

    try {
      await handler(req, res, () => {});
      const body = res.body;

      expect(body.isFallback).toBe(true);
      expect(body.fallbackReason).toBe("NETWORK_ERROR");
      expect(body.fallbackRetryable).toBe(true);
      expect(body.analysis).not.toContain("socket hang up");
    } finally {
      resolveSpy.mockRestore();
      geminiSpy.mockRestore();
    }
  });
});

describe("Variant narrative route — Gemini credential states", () => {
  const SERVER_KEY = "server-held-gemini-key-0123456789";
  const BROWSER_KEY = "browser-held-gemini-key-0123456789";
  const SECRET = "test-session-secret-fixed-32-chars!";
  /** Position of `customApiKey` in the arguments of `performGeminiAnalysis`. */
  const CUSTOM_KEY_ARG = 9;

  const token = (expiresAt: number) => encryptSession({ apiKey: BROWSER_KEY, expiresAt }, SECRET);
  const succeed = () =>
    vi.spyOn(geminiService, "performGeminiAnalysis").mockResolvedValue({
      analysis: "Live narrative",
      insights: { biochemicalShift: "s", structuralImpact: "i", plausibility: "p", acmgCriteria: [] },
    } as any);

  async function run(sessionId?: string) {
    const { req, res } = makeHarness();
    if (sessionId) req.headers["x-gemini-session-id"] = sessionId;
    res.status = function (code: number) {
      this.statusCode = code;
      return this;
    };
    await getNarrativeHandler()(req, res, () => {});
    return res;
  }

  beforeEach(() => {
    geminiCache.clear();
    geminiService.resetModelHealth();
    vi.stubEnv("APP_SESSION_SECRET", SECRET);
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.spyOn(externalServices, "resolveGeneToUniprot").mockResolvedValue("P00439");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("synthesizes with the browser session's key when the server has none", async () => {
    const gemini = succeed();

    const res = await run(token(Date.now() + 60_000));

    expect(res.body.isFallback).toBe(false);
    expect(gemini.mock.calls[0][CUSTOM_KEY_ARG]).toBe(BROWSER_KEY);
  });

  it("synthesizes with the server key when no session is sent", async () => {
    vi.stubEnv("GEMINI_API_KEY", SERVER_KEY);
    const gemini = succeed();

    const res = await run();

    expect(res.body.isFallback).toBe(false);
    expect(gemini.mock.calls[0][CUSTOM_KEY_ARG]).toBeUndefined();
  });

  it("answers 401 SESSION_EXPIRED for an expired session instead of using the server key", async () => {
    vi.stubEnv("GEMINI_API_KEY", SERVER_KEY);
    const gemini = succeed();

    const res = await run(token(Date.now() - 1_000));

    expect(res.statusCode).toBe(401);
    expect(res.body.error.code).toBe("SESSION_EXPIRED");
    expect(gemini).not.toHaveBeenCalled();
  });

  it("returns the rule-based report as API_KEY_MISSING when nothing is configured", async () => {
    const res = await run();

    expect(res.body.isFallback).toBe(true);
    expect(res.body.fallbackReason).toBe("API_KEY_MISSING");
  });

  it("never re-reads .env while serving a request", async () => {
    const reload = vi.spyOn(dotenv, "config");
    succeed();

    await run();

    expect(reload).not.toHaveBeenCalled();
    expect(process.env.GEMINI_API_KEY).toBe("");
  });
});
