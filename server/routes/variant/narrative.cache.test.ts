import { beforeEach, describe, expect, it, vi } from "vitest";

/** The prompt version the route sees. A test changes it to stand in for a prompt edit. */
const promptVersion = vi.hoisted(() => ({ current: 1 }));
vi.mock("../../../src/shared/narrativeSynthesis.ts", async importOriginal => {
  const original = await importOriginal<typeof import("../../../src/shared/narrativeSynthesis.ts")>();
  return Object.defineProperty({ ...original }, "NARRATIVE_PROMPT_SCHEMA_VERSION", { get: () => promptVersion.current, enumerable: true });
});
vi.mock("../../services/llm/literature-summary.ts", async importOriginal => {
  const selectSummaryCitations = vi.fn(async () => ({ citations: [], scopes: { gene: "complete" as const, variant: "complete" as const, curated: "unavailable" as const }, withoutEmbeddings: 0 }));
  return {
    ...await importOriginal<typeof import("../../services/llm/literature-summary.ts")>(),
    selectSummaryCitations,
    selectSummaryCitationsCached: selectSummaryCitations,
  };
});
import { apiRouter } from "../../routes.ts";
import * as externalServices from "../../services/external.ts";
import * as geminiService from "../../services/llm/gemini.ts";
import { geminiCache } from "../shared.ts";

/**
 * A narrative is cached for 24 hours. When the prompt changes, a cached narrative written under the old
 * prompt must not be served: the user would never see the fix.
 */
async function ask(userDirections?: string): Promise<void> {
  const route: any = apiRouter.stack.find((layer: any) => layer.route?.path === "/analyze-variant-narrative");
  const handler = route.route.stack[route.route.stack.length - 1].handle;
  const req: any = { body: { gene: "PAH", variant: "p.Arg408Trp", ...(userDirections !== undefined ? { userDirections } : {}) }, headers: {}, on: () => req };
  const res: any = { writableEnded: false, json: () => res, getHeader: () => undefined, on: () => res };
  await handler(req, res, () => {});
}

describe("narrative cache and the prompt version", () => {
  const analysis = vi.spyOn(geminiService, "performGeminiAnalysis");

  beforeEach(() => {
    geminiCache.clear();
    promptVersion.current = 1;
    analysis.mockReset().mockResolvedValue({ analysis: "text", insights: { biochemicalShift: "", structuralImpact: "", plausibility: "unknown", acmgCriteria: [] } } as any);
    vi.spyOn(externalServices, "resolveGeneToUniprot").mockResolvedValue("P00439");
  });


  it("writes the narrative again after the prompt version changes", async () => {
    await ask();
    promptVersion.current = 2;
    await ask();
    expect(analysis).toHaveBeenCalledTimes(2);
  });

  it("hashes userDirections in the cache key and never logs the clinical text on a cache hit", async () => {
    const clinicalText = "child with developmental delay and hypotonia";
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await ask(clinicalText);
      await ask(clinicalText);
      expect(analysis).toHaveBeenCalledTimes(1);

      const keys = [...geminiCache.keys()];
      expect(keys.length).toBe(1);
      expect(keys[0]).not.toContain(clinicalText);

      const logged = logSpy.mock.calls.flat().join(" ");
      expect(logged).toContain("[Cache Hit]");
      expect(logged).toContain("PAH");
      expect(logged).toContain("p.Arg408Trp");
      expect(logged).not.toContain(clinicalText);

      // Different directions must still miss the cache.
      await ask("different phenotype note");
      expect(analysis).toHaveBeenCalledTimes(2);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("distinguishes edits in characters 1,001..2,000 in directionsHash and forwards all 2,000 chars", async () => {
    const prefix = "a".repeat(1000);
    const dirA = prefix + "b".repeat(999) + "X";
    const dirB = prefix + "b".repeat(999) + "Y";
    expect(dirA).toHaveLength(2000);
    expect(dirB).toHaveLength(2000);

    await ask(dirA);
    await ask(dirB);

    expect(analysis).toHaveBeenCalledTimes(2);
    expect([...geminiCache.keys()]).toHaveLength(2);
    expect(analysis.mock.calls[0]?.[6]).toBe(dirA);
    expect(analysis.mock.calls[1]?.[6]).toBe(dirB);
  });

  function makeTrackedCall(userDirections?: string, sessionId?: string) {
    const route: any = apiRouter.stack.find((layer: any) => layer.route?.path === "/analyze-variant-narrative");
    const handler = route.route.stack[route.route.stack.length - 1].handle;
    const listeners = new Map<string, Set<() => void>>();
    const req: any = {
      body: { gene: "PAH", variant: "p.Arg408Trp", ...(userDirections !== undefined ? { userDirections } : {}) },
      headers: sessionId ? { "x-gemini-session-id": sessionId } : {},
      on: () => req,
    };
    const res: any = {
      writableEnded: false,
      statusCode: 200,
      body: undefined as any,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(body: any) {
        this.body = body;
        this.writableEnded = true;
        return this;
      },
      getHeader: () => undefined,
      on(event: string, cb: () => void) {
        let set = listeners.get(event);
        if (!set) {
          set = new Set();
          listeners.set(event, set);
        }
        set.add(cb);
        return this;
      },
      off(event: string, cb: () => void) {
        listeners.get(event)?.delete(cb);
        return this;
      },
    };
    const disconnect = () => {
      for (const cb of [...(listeners.get("close") ?? [])]) cb();
    };
    return { run: () => handler(req, res, () => {}), res, disconnect };
  }

  it("coalesces two concurrent uncached identical requests into one Gemini call", async () => {
    let release: (value: any) => void = () => {};
    const gate = new Promise(resolve => {
      release = resolve;
    });
    analysis.mockReset().mockImplementation(() => gate as any);

    const a = makeTrackedCall("same direction");
    const b = makeTrackedCall("same direction");
    const pA = a.run();
    const pB = b.run();

    for (let i = 0; i < 10 && analysis.mock.calls.length === 0; i++) {
      await new Promise(r => setImmediate(r));
    }
    expect(analysis).toHaveBeenCalledTimes(1);

    release({
      analysis: "Coalesced synthesis",
      insights: { biochemicalShift: "s", structuralImpact: "i", plausibility: "p", acmgCriteria: [] },
    });
    await Promise.all([pA, pB]);

    expect(a.res.statusCode).toBe(200);
    expect(b.res.statusCode).toBe(200);
    expect(a.res.body?.analysis).toBe("Coalesced synthesis");
    expect(b.res.body?.analysis).toBe("Coalesced synthesis");
  });

  it("keeps the shared Gemini call alive when Caller A disconnects while Caller B waits, and aborts when all disconnect", async () => {
    let capturedSignal: AbortSignal | undefined;
    let release: (value: any) => void = () => {};
    const gate = new Promise(resolve => {
      release = resolve;
    });
    analysis.mockReset().mockImplementation((...args: any[]) => {
      capturedSignal = args[10];
      return gate as any;
    });

    const a = makeTrackedCall("shared disconnect test");
    const b = makeTrackedCall("shared disconnect test");
    const pA = a.run();
    const pB = b.run();

    for (let i = 0; i < 10 && !capturedSignal; i++) {
      await new Promise(r => setImmediate(r));
    }
    expect(analysis).toHaveBeenCalledTimes(1);
    expect(capturedSignal?.aborted).toBe(false);

    a.disconnect();
    await pA;
    expect(capturedSignal?.aborted).toBe(false);

    release({
      analysis: "Survived caller A disconnect",
      insights: { biochemicalShift: "s", structuralImpact: "i", plausibility: "p", acmgCriteria: [] },
    });
    await pB;

    expect(b.res.statusCode).toBe(200);
    expect(b.res.body?.analysis).toBe("Survived caller A disconnect");
    expect(a.res.body).toBeUndefined();

    // Now test all waiting callers disconnecting aborts immediately.
    geminiCache.clear();
    let allDiscSignal: AbortSignal | undefined;
    let releaseNever: (value: any) => void = () => {};
    const gate2 = new Promise(resolve => {
      releaseNever = resolve;
    });
    analysis.mockReset().mockImplementation((...args: any[]) => {
      allDiscSignal = args[10];
      return gate2 as any;
    });

    const c = makeTrackedCall("all disconnect test");
    const d = makeTrackedCall("all disconnect test");
    const pC = c.run();
    const pD = d.run();
    for (let i = 0; i < 10 && !allDiscSignal; i++) {
      await new Promise(r => setImmediate(r));
    }
    expect(allDiscSignal?.aborted).toBe(false);
    c.disconnect();
    await pC;
    expect(allDiscSignal?.aborted).toBe(false);
    d.disconnect();
    await pD;
    expect(allDiscSignal?.aborted).toBe(true);
    releaseNever({ analysis: "ignored", insights: { biochemicalShift: "", structuralImpact: "", plausibility: "unknown", acmgCriteria: [] } });
  });

  async function createTestSession(apiKey: string): Promise<string> {
    const route: any = apiRouter.stack.find((layer: any) => layer.route?.path === "/session/keys");
    const handler = route.route.stack[route.route.stack.length - 1].handle;
    let body: any;
    const res: any = {
      statusCode: 200,
      status(code: number) { this.statusCode = code; return this; },
      json(data: any) { body = data; return this; },
    };
    await handler({ body: { apiKey }, headers: {} } as any, res, () => {});
    if (res.statusCode !== 200 || !body?.sessionId) {
      throw new Error(`Failed to create test session (${res.statusCode}): ${JSON.stringify(body)}`);
    }
    return body.sessionId;
  }

  it("isolates concurrent uncached narrative flights across distinct BYOK credentials", async () => {
    const prevSecret = process.env.APP_SESSION_SECRET;
    process.env.APP_SESSION_SECRET = "test-session-secret-narrative-flight-isolation";
    const validateSpy = vi.spyOn(geminiService, "validateGeminiApiKey").mockResolvedValue(undefined);
    try {
      const badKey = "AIzaSyBadKeyTest0001";
      const goodKey = "AIzaSyGoodKeyTest0002";
      const badSession = await createTestSession(badKey);
      const goodSession = await createTestSession(goodKey);

      let rejectBad: (err: any) => void = () => {};
      let resolveGood: (value: any) => void = () => {};
      const badGate = new Promise((_, reject) => { rejectBad = reject; });
      const goodGate = new Promise(resolve => { resolveGood = resolve; });

      analysis.mockReset().mockImplementation((...args: any[]) => {
        const customKey = args[9];
        return (customKey === badKey ? badGate : goodGate) as any;
      });

      const a = makeTrackedCall("cross-cred byok test", badSession);
      const b = makeTrackedCall("cross-cred byok test", goodSession);
      const pA = a.run();
      const pB = b.run();

      for (let i = 0; i < 20 && analysis.mock.calls.length < 2; i++) {
        await new Promise(r => setImmediate(r));
      }

      rejectBad(new geminiService.GeminiError("API_KEY_INVALID", "API key not valid", 400, { failureKind: "auth" }));
      resolveGood({
        analysis: "Good BYOK synthesis",
        insights: { biochemicalShift: "ok", structuralImpact: "ok", plausibility: "likely", acmgCriteria: [] },
      });
      await Promise.all([pA, pB]);

      expect(analysis).toHaveBeenCalledTimes(2);
      expect(a.res.body?.isFallback).toBe(true);
      expect(b.res.body?.isFallback).toBeFalsy();
      expect(b.res.body?.analysis).toBe("Good BYOK synthesis");
    } finally {
      validateSpy.mockRestore();
      if (prevSecret === undefined) delete process.env.APP_SESSION_SECRET;
      else process.env.APP_SESSION_SECRET = prevSecret;
    }
  });

  it("isolates concurrent uncached narrative flights between a failing BYOK key and the server envKey", async () => {
    const prevSecret = process.env.APP_SESSION_SECRET;
    const prevEnvKey = process.env.GEMINI_API_KEY;
    process.env.APP_SESSION_SECRET = "test-session-secret-narrative-env-isolation";
    process.env.GEMINI_API_KEY = "AIzaSyServerEnvKeyForTest0123456789";
    const validateSpy = vi.spyOn(geminiService, "validateGeminiApiKey").mockResolvedValue(undefined);
    try {
      const badKey = "AIzaSyBadKeyTest0001";
      const badSession = await createTestSession(badKey);

      let rejectBad: (err: any) => void = () => {};
      let resolveEnv: (value: any) => void = () => {};
      const badGate = new Promise((_, reject) => { rejectBad = reject; });
      const envGate = new Promise(resolve => { resolveEnv = resolve; });

      analysis.mockReset().mockImplementation((...args: any[]) => {
        const customKey = args[9];
        return (customKey === badKey ? badGate : envGate) as any;
      });

      const a = makeTrackedCall("cross-cred env test", badSession);
      const b = makeTrackedCall("cross-cred env test");
      const pA = a.run();
      const pB = b.run();

      for (let i = 0; i < 20 && analysis.mock.calls.length < 2; i++) {
        await new Promise(r => setImmediate(r));
      }

      rejectBad(new geminiService.GeminiError("QUOTA_EXCEEDED", "Quota exceeded", 429, { failureKind: "quota" }));
      resolveEnv({
        analysis: "Server envKey synthesis",
        insights: { biochemicalShift: "env", structuralImpact: "env", plausibility: "likely", acmgCriteria: [] },
      });
      await Promise.all([pA, pB]);

      expect(analysis).toHaveBeenCalledTimes(2);
      expect(a.res.body?.isFallback).toBe(true);
      expect(b.res.body?.isFallback).toBeFalsy();
      expect(b.res.body?.analysis).toBe("Server envKey synthesis");
    } finally {
      validateSpy.mockRestore();
      if (prevSecret === undefined) delete process.env.APP_SESSION_SECRET;
      else process.env.APP_SESSION_SECRET = prevSecret;
      if (prevEnvKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevEnvKey;
    }
  });
});
