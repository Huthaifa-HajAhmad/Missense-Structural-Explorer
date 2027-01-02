import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";
import { activeBackgroundTasks, apiRouter } from "../routes.ts";
import { clearAllCaches } from "../services/infra/cache.ts";
import { BiophysicalJobQueue } from "../services/infra/biophysical-queue.ts";
import { clearInFlightRemoteSubmissions } from "./biophysics/generation.ts";

describe("Biophysics Route Endpoints & Helper Unit Tests", () => {
  beforeEach(() => {
    clearAllCaches();
    clearInFlightRemoteSubmissions();
    try {
      BiophysicalJobQueue.initialize(2, async () => ({}));
    } catch (_) {}
  });

  // The queue polls on a real 1 s timer; left running, it fires inside a later suite's fake clock.
  afterAll(() => {
    BiophysicalJobQueue.resetForTesting();
  });

  describe("nearest-residues endpoint", () => {
    it("should return nearest residues correctly sorted by Euclidean distance", async () => {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/nearest-residues");
      expect(route).toBeDefined();
      if (!route || !route.route) throw new Error("Route /nearest-residues not found");
      const handler = route.route.stack[route.route.stack.length - 1].handle;

      const mockPdbText = `
ATOM      1  CA  ASP A   1      1.000   1.000   1.000  1.00  0.00           C
ATOM      2  CA  ALA A   2      2.000   2.000   2.000  1.00  0.00           C
ATOM      3  CA  VAL A   3      5.000   5.000   5.000  1.00  0.00           C
ATOM      4  CA  LEU A   4     10.000  10.000  10.000  1.00  0.00           C
      `.trim();

      let jsonVal: any = null;
      let statusVal: number | null = null;

      const req: any = {
        body: {
          pdbText: mockPdbText,
          targetIndex: 1,
          n: 2
        }
      };
      const res: any = {
        status(code: number) {
          statusVal = code;
          return this;
        },
        json(body: any) {
          jsonVal = body;
          return this;
        }
      };

      await handler(req, res, () => {});

      expect(jsonVal).toBeDefined();
      expect(jsonVal.source).toBe("computed");
      expect(jsonVal.residues.length).toBe(2);
      expect(jsonVal.residues[0].name).toBe("ALA");
      expect(jsonVal.residues[0].index).toBe(2);
      expect(jsonVal.residues[0].distance).toBeCloseTo(1.73, 1);
      expect(jsonVal.residues[1].name).toBe("VAL");
      expect(jsonVal.residues[1].index).toBe(3);
      expect(jsonVal.residues[1].distance).toBeCloseTo(6.93, 1);
    });
  });

  describe("/analyze-variant-biophysical endpoint", () => {
    it("should return biophysical narrative from Gemini successfully", async () => {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/analyze-variant-biophysical");
      expect(route).toBeDefined();
      if (!route || !route.route) throw new Error("Route /analyze-variant-biophysical not found");
      const handler = route.route.stack[route.route.stack.length - 1].handle;

      const geminiServices = await import("../services/llm/gemini.ts");
      const geminiSpy = vi.spyOn(geminiServices, "performGeminiBiophysicalAnalysis").mockResolvedValue({
        biochemicalShift: "mock shift",
        structuralImpact: "mock structural impact"
      } as any);

      let jsonVal: any = null;
      const req: any = {
        body: {
          gene: "PAH",
          variant: "p.Arg408Cys",
          uniprotId: "P00439",
          residueIndex: "408",
          wildType: "Arg",
          mutant: "Cys"
        },
        headers: {}
      };
      const res: any = {
        json(body: any) {
          jsonVal = body;
          return this;
        }
      };

      await handler(req, res, () => {});

      expect(geminiSpy).toHaveBeenCalled();
      expect(jsonVal.biochemicalShift).toBe("mock shift");
      expect(jsonVal.structuralImpact).toBe("mock structural impact");

      geminiSpy.mockRestore();
    });

    it("should gracefully degrade and return fallback strings when Gemini throws an error", async () => {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/analyze-variant-biophysical");
      expect(route).toBeDefined();
      if (!route || !route.route) throw new Error("Route /analyze-variant-biophysical not found");
      const handler = route.route.stack[route.route.stack.length - 1].handle;

      const geminiServices = await import("../services/llm/gemini.ts");
      const geminiSpy = vi.spyOn(geminiServices, "performGeminiBiophysicalAnalysis").mockRejectedValue(new Error("Gemini quota exceeded"));

      let jsonVal: any = null;
      const req: any = {
        body: {
          gene: "PAH",
          variant: "p.Arg408Gly",
          uniprotId: "P00439",
          residueIndex: "408",
          wildType: "Arg",
          mutant: "Gly"
        },
        headers: {}
      };
      const res: any = {
        json(body: any) {
          jsonVal = body;
          return this;
        }
      };

      await handler(req, res, () => {});

      try {
        expect(geminiSpy).toHaveBeenCalled();
        expect(jsonVal.biochemicalShift).toContain("unavailable");
        expect(jsonVal.structuralImpact).toBe(
          "structural impact details unavailable (Gemini service limit or connection error)."
        );
        expect(jsonVal.structuralImpact).not.toContain("Gemini quota exceeded");
      } finally {
        geminiSpy.mockRestore();
      }
    });

    it("should serve directly from cache on subsequent requests", async () => {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/analyze-variant-biophysical");
      expect(route).toBeDefined();
      if (!route || !route.route) throw new Error("Route /analyze-variant-biophysical not found");
      const handler = route.route.stack[route.route.stack.length - 1].handle;

      const geminiServices = await import("../services/llm/gemini.ts");
      const geminiSpy = vi.spyOn(geminiServices, "performGeminiBiophysicalAnalysis").mockResolvedValue({
        biochemicalShift: "mock cache shift",
        structuralImpact: "mock cache structural impact"
      });

      const req: any = {
        body: {
          gene: "PAH",
          variant: "p.Arg408His",
          uniprotId: "P00439",
          residueIndex: "408",
          wildType: "Arg",
          mutant: "His"
        },
        headers: {}
      };

      let firstJsonVal: any = null;
      const res1: any = {
        json(body: any) {
          firstJsonVal = body;
          return this;
        }
      };

      await handler(req, res1, () => {});
      expect(geminiSpy).toHaveBeenCalledTimes(1);
      expect(firstJsonVal.biochemicalShift).toBe("mock cache shift");

      geminiSpy.mockClear();

      let secondJsonVal: any = null;
      const res2: any = {
        json(body: any) {
          secondJsonVal = body;
          return this;
        }
      };

      await handler(req, res2, () => {});
      expect(geminiSpy).not.toHaveBeenCalled();
      expect(secondJsonVal.biochemicalShift).toBe("mock cache shift");

      geminiSpy.mockRestore();
    });

    it("coalesces two concurrent uncached identical requests into one Gemini call", async () => {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/analyze-variant-biophysical");
      expect(route?.route).toBeDefined();
      const handler = route!.route!.stack[route!.route!.stack.length - 1].handle;

      const geminiServices = await import("../services/llm/gemini.ts");
      let release: (value: any) => void = () => {};
      const gate = new Promise(resolve => {
        release = resolve;
      });
      const geminiSpy = vi.spyOn(geminiServices, "performGeminiBiophysicalAnalysis").mockImplementation(() => gate as any);

      try {
        const makeReq = (): any => ({
          body: { gene: "PAH", variant: "p.Arg408Ile", uniprotId: "P00439" },
          headers: {},
        });
        let bodyA: any = null;
        let bodyB: any = null;
        const resA: any = { writableEnded: false, json(b: any) { bodyA = b; this.writableEnded = true; return this; }, on() { return this; }, off() { return this; } };
        const resB: any = { writableEnded: false, json(b: any) { bodyB = b; this.writableEnded = true; return this; }, on() { return this; }, off() { return this; } };

        const pA = handler(makeReq(), resA, () => {});
        const pB = handler(makeReq(), resB, () => {});
        for (let i = 0; i < 10 && geminiSpy.mock.calls.length === 0; i++) {
          await new Promise(r => setImmediate(r));
        }
        expect(geminiSpy).toHaveBeenCalledTimes(1);

        release({ biochemicalShift: "coalesced shift", structuralImpact: "coalesced impact" });
        await Promise.all([pA, pB]);

        expect(bodyA?.biochemicalShift).toBe("coalesced shift");
        expect(bodyB?.biochemicalShift).toBe("coalesced shift");
      } finally {
        geminiSpy.mockRestore();
      }
    });

    it("keeps the shared biophysical call alive when Caller A disconnects while Caller B waits, and aborts when all disconnect", async () => {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/analyze-variant-biophysical");
      expect(route?.route).toBeDefined();
      const handler = route!.route!.stack[route!.route!.stack.length - 1].handle;

      const geminiServices = await import("../services/llm/gemini.ts");
      const makeTrackedRes = () => {
        const listeners = new Map<string, Set<() => void>>();
        const res: any = {
          writableEnded: false,
          statusCode: 200,
          body: undefined as any,
          status(code: number) { this.statusCode = code; return this; },
          json(b: any) { this.body = b; this.writableEnded = true; return this; },
          on(event: string, cb: () => void) {
            let set = listeners.get(event);
            if (!set) { set = new Set(); listeners.set(event, set); }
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
        return { res, disconnect };
      };

      let capturedSignal: AbortSignal | undefined;
      let release: (value: any) => void = () => {};
      const gate = new Promise(resolve => {
        release = resolve;
      });
      const geminiSpy = vi.spyOn(geminiServices, "performGeminiBiophysicalAnalysis").mockImplementation((...args: any[]) => {
        capturedSignal = args[7];
        return gate as any;
      });

      try {
        const makeReq = (variant: string): any => ({
          body: { gene: "PAH", variant, uniprotId: "P00439" },
          headers: {},
        });
        const a = makeTrackedRes();
        const b = makeTrackedRes();
        const pA = handler(makeReq("p.Arg408Leu"), a.res, () => {});
        const pB = handler(makeReq("p.Arg408Leu"), b.res, () => {});
        for (let i = 0; i < 10 && !capturedSignal; i++) {
          await new Promise(r => setImmediate(r));
        }
        expect(geminiSpy).toHaveBeenCalledTimes(1);
        expect(capturedSignal?.aborted).toBe(false);

        a.disconnect();
        await pA;
        expect(capturedSignal?.aborted).toBe(false);

        release({ biochemicalShift: "survived shift", structuralImpact: "survived impact" });
        await pB;
        expect(b.res.statusCode).toBe(200);
        expect(b.res.body?.biochemicalShift).toBe("survived shift");
        expect(a.res.body).toBeUndefined();

        // All waiting callers disconnecting aborts immediately.
        let allDiscSignal: AbortSignal | undefined;
        let releaseNever: (value: any) => void = () => {};
        const gate2 = new Promise(resolve => {
          releaseNever = resolve;
        });
        geminiSpy.mockReset().mockImplementation((...args: any[]) => {
          allDiscSignal = args[7];
          return gate2 as any;
        });
        const c = makeTrackedRes();
        const d = makeTrackedRes();
        const pC = handler(makeReq("p.Arg408Met"), c.res, () => {});
        const pD = handler(makeReq("p.Arg408Met"), d.res, () => {});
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
        releaseNever({ biochemicalShift: "ignored", structuralImpact: "ignored" });
      } finally {
        geminiSpy.mockRestore();
      }
    });

    async function createTestSession(apiKey: string): Promise<string> {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/session/keys");
      expect(route?.route).toBeDefined();
      const handler = route!.route!.stack[route!.route!.stack.length - 1].handle;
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

    it("isolates concurrent uncached biophysical flights across distinct BYOK credentials", async () => {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/analyze-variant-biophysical");
      expect(route?.route).toBeDefined();
      const handler = route!.route!.stack[route!.route!.stack.length - 1].handle;

      const prevSecret = process.env.APP_SESSION_SECRET;
      process.env.APP_SESSION_SECRET = "test-session-secret-biophysics-flight-isolation";
      const geminiServices = await import("../services/llm/gemini.ts");
      const validateSpy = vi.spyOn(geminiServices, "validateGeminiApiKey").mockResolvedValue(undefined);

      const badKey = "AIzaSyBadKeyTest0001";
      const goodKey = "AIzaSyGoodKeyTest0002";
      let rejectBad: (err: any) => void = () => {};
      let resolveGood: (value: any) => void = () => {};
      const badGate = new Promise((_, reject) => { rejectBad = reject; });
      const goodGate = new Promise(resolve => { resolveGood = resolve; });
      const geminiSpy = vi.spyOn(geminiServices, "performGeminiBiophysicalAnalysis").mockImplementation((...args: any[]) => {
        const customKey = args[6];
        return (customKey === badKey ? badGate : goodGate) as any;
      });

      try {
        const badSession = await createTestSession(badKey);
        const goodSession = await createTestSession(goodKey);

        const reqA: any = { body: { gene: "PAH", variant: "p.Arg408Asn", uniprotId: "P00439" }, headers: { "x-gemini-session-id": badSession } };
        const reqB: any = { body: { gene: "PAH", variant: "p.Arg408Asn", uniprotId: "P00439" }, headers: { "x-gemini-session-id": goodSession } };
        let bodyA: any = null;
        let bodyB: any = null;
        const resA: any = { writableEnded: false, json(b: any) { bodyA = b; this.writableEnded = true; return this; }, on() { return this; }, off() { return this; } };
        const resB: any = { writableEnded: false, json(b: any) { bodyB = b; this.writableEnded = true; return this; }, on() { return this; }, off() { return this; } };

        const pA = handler(reqA, resA, () => {});
        const pB = handler(reqB, resB, () => {});
        for (let i = 0; i < 20 && geminiSpy.mock.calls.length < 2; i++) {
          await new Promise(r => setImmediate(r));
        }

        rejectBad(new Error("API key not valid"));
        resolveGood({ biochemicalShift: "good byok shift", structuralImpact: "good byok impact" });
        await Promise.all([pA, pB]);

        expect(geminiSpy).toHaveBeenCalledTimes(2);
        expect(bodyA?.biochemicalShift).toContain("unavailable");
        expect(bodyB?.biochemicalShift).toBe("good byok shift");
        expect(bodyB?.structuralImpact).toBe("good byok impact");
      } finally {
        geminiSpy.mockRestore();
        validateSpy.mockRestore();
        if (prevSecret === undefined) delete process.env.APP_SESSION_SECRET;
        else process.env.APP_SESSION_SECRET = prevSecret;
      }
    });

    it("isolates concurrent uncached biophysical flights between a failing BYOK key and the server envKey", async () => {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/analyze-variant-biophysical");
      expect(route?.route).toBeDefined();
      const handler = route!.route!.stack[route!.route!.stack.length - 1].handle;

      const prevSecret = process.env.APP_SESSION_SECRET;
      const prevEnvKey = process.env.GEMINI_API_KEY;
      process.env.APP_SESSION_SECRET = "test-session-secret-biophysics-env-isolation";
      process.env.GEMINI_API_KEY = "AIzaSyServerEnvKeyForTest0123456789";
      const geminiServices = await import("../services/llm/gemini.ts");
      const validateSpy = vi.spyOn(geminiServices, "validateGeminiApiKey").mockResolvedValue(undefined);

      const badKey = "AIzaSyBadKeyTest0001";
      let rejectBad: (err: any) => void = () => {};
      let resolveEnv: (value: any) => void = () => {};
      const badGate = new Promise((_, reject) => { rejectBad = reject; });
      const envGate = new Promise(resolve => { resolveEnv = resolve; });
      const geminiSpy = vi.spyOn(geminiServices, "performGeminiBiophysicalAnalysis").mockImplementation((...args: any[]) => {
        const customKey = args[6];
        return (customKey === badKey ? badGate : envGate) as any;
      });

      try {
        const badSession = await createTestSession(badKey);

        const reqA: any = { body: { gene: "PAH", variant: "p.Arg408Gln", uniprotId: "P00439" }, headers: { "x-gemini-session-id": badSession } };
        const reqB: any = { body: { gene: "PAH", variant: "p.Arg408Gln", uniprotId: "P00439" }, headers: {} };
        let bodyA: any = null;
        let bodyB: any = null;
        const resA: any = { writableEnded: false, json(b: any) { bodyA = b; this.writableEnded = true; return this; }, on() { return this; }, off() { return this; } };
        const resB: any = { writableEnded: false, json(b: any) { bodyB = b; this.writableEnded = true; return this; }, on() { return this; }, off() { return this; } };

        const pA = handler(reqA, resA, () => {});
        const pB = handler(reqB, resB, () => {});
        for (let i = 0; i < 20 && geminiSpy.mock.calls.length < 2; i++) {
          await new Promise(r => setImmediate(r));
        }

        rejectBad(new Error("Quota exceeded"));
        resolveEnv({ biochemicalShift: "env shift", structuralImpact: "env impact" });
        await Promise.all([pA, pB]);

        expect(geminiSpy).toHaveBeenCalledTimes(2);
        expect(bodyA?.biochemicalShift).toContain("unavailable");
        expect(bodyB?.biochemicalShift).toBe("env shift");
        expect(bodyB?.structuralImpact).toBe("env impact");
      } finally {
        geminiSpy.mockRestore();
        validateSpy.mockRestore();
        if (prevSecret === undefined) delete process.env.APP_SESSION_SECRET;
        else process.env.APP_SESSION_SECRET = prevSecret;
        if (prevEnvKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = prevEnvKey;
      }
    });
  });

  describe("retired Phase 6 stability endpoints and synchronous /thermompnn-submit", () => {
    it("unregisters retired DynaMut2, DDMut, Tamarind, and ThermoMPNN polling routes", () => {
      for (const path of ["/dynamut2-submit", "/ddmut-submit", "/dynamut2-job/:jobId", "/ddmut-job/:jobId", "/thermompnn-job/:jobId", "/test-tamarind-connection"]) {
        expect(apiRouter.stack.find(s => s.route && s.route.path === path), `${path} should be removed`).toBeUndefined();
      }
    });

    it("rejects wild-type residue mismatch on /thermompnn-submit with 422", async () => {
      const thermoRoute = apiRouter.stack.find(s => s.route && s.route.path === "/thermompnn-submit");
      expect(thermoRoute).toBeDefined();
      if (!thermoRoute?.route) throw new Error("Expected route.route to be defined");
      const handler = thermoRoute.route.stack[thermoRoute.route.stack.length - 1].handle;
      let statusCode = 200;
      let jsonVal: any = null;
      const req: any = {
        headers: {},
        body: {
          wtPdb: "ATOM      1  CA  ARG A 408      1.000   1.000   1.000  1.00  0.00           C\nEND",
          mutation: "L408W"
        }
      };
      const res: any = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(body: any) {
          jsonVal = body;
          return this;
        }
      };

      await handler(req, res, () => {});
      expect(statusCode).toBe(422);
      expect(jsonVal?.error?.code).toBe("UNPROCESSABLE_ENTITY");
    });

    it("scores the AlphaFold model of an accession, not coordinates another route stored under the bare accession", async () => {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/thermompnn-submit");
      if (!route?.route) throw new Error("Route /thermompnn-submit not found");
      const handler = route.route.stack[route.route.stack.length - 1].handle;
      const { pdbCache } = await import("../services/infra/cache.ts");
      // An experimental chain that lacks residue 408, and the AlphaFold model that has it.
      pdbCache.set("P00439", "ATOM      1  CA  SER A 150      1.000   1.000   1.000  1.00  0.00           C\nEND");
      pdbCache.set("af_pdb_P00439", "ATOM      1  CA  ARG A 408      1.000   1.000   1.000  1.00  0.00           C\nEND");
      const biophysics = await import("../services/stability/biophysics.ts");
      const spy = vi.spyOn(biophysics, "submitThermoMpnnJob").mockResolvedValue({ jobId: null, status: "done", prediction: 0.91 });

      let jsonVal: any = null;
      await handler(
        { headers: {}, body: { uniprotId: "P00439", mutation: "R408W" } } as any,
        { status() { return this; }, json(b: any) { jsonVal = b; return this; } } as any,
        () => {}
      );

      expect(jsonVal).toMatchObject({ thermompnnStatus: "done", prediction: 0.91 });
      spy.mockRestore();
    });

    it("returns a synchronous prediction on /thermompnn-submit without a pollable job id", async () => {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/thermompnn-submit");
      expect(route).toBeDefined();
      if (!route?.route) throw new Error("Route /thermompnn-submit not found");
      const handler = route.route.stack[route.route.stack.length - 1].handle;

      const biophysics = await import("../services/stability/biophysics.ts");
      const spy = vi.spyOn(biophysics, "submitThermoMpnnJob").mockResolvedValue({
        jobId: null,
        status: "done",
        prediction: 0.91,
      });

      let jsonVal: any = null;
      await handler({
        headers: {},
        body: {
          wtPdb: "ATOM      1  CA  ARG B 408      1.000   1.000   1.000  1.00  0.00           C\nEND",
          mutation: "R408W",
        },
      } as any, { status() { return this; }, json(b: any) { jsonVal = b; return this; } } as any, () => {});

      expect(spy).toHaveBeenCalledWith(expect.any(String), "RB408W");
      expect(jsonVal).toMatchObject({
        thermompnnStatus: "done",
        prediction: 0.91,
        error: null,
      });
      spy.mockRestore();
    });

    it("guards /thermompnn-submit with analyzeVariantLimiter and deduplicates concurrent identical retries", async () => {
      const { analyzeVariantLimiter } = await import("../middleware.ts");
      const { inFlightThermoRetries } = await import("./biophysics/polling.ts");
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/thermompnn-submit");
      expect(route?.route).toBeDefined();
      const handles = route!.route!.stack.map((layer: any) => layer.handle);
      expect(handles).toContain(analyzeVariantLimiter);

      const handler = handles[handles.length - 1];
      const biophysics = await import("../services/stability/biophysics.ts");
      let resolveSidecar!: (val: any) => void;
      const sidecarGate = new Promise(resolve => {
        resolveSidecar = resolve;
      });
      const spy = vi.spyOn(biophysics, "submitThermoMpnnJob").mockImplementation(() => sidecarGate as any);

      try {
        const payload = {
          wtPdb: "ATOM      1  CA  ARG A 408      1.000   1.000   1.000  1.00  0.00           C\nEND",
          mutation: "R408W",
        };
        const outA: { json?: any } = {};
        const outB: { json?: any } = {};
        const pA = handler({ headers: {}, body: payload } as any, { status() { return this; }, json(b: any) { outA.json = b; return this; } } as any, () => {});
        const pB = handler({ headers: {}, body: payload } as any, { status() { return this; }, json(b: any) { outB.json = b; return this; } } as any, () => {});

        // Wait a microtask tick for parseResiduesFromPdbMaybeAsync to settle and hit submitThermoMpnnJob
        for (let i = 0; i < 10 && spy.mock.calls.length === 0; i++) {
          await new Promise(r => setTimeout(r, 5));
        }
        expect(spy).toHaveBeenCalledTimes(1);
        expect(inFlightThermoRetries.size).toBe(1);

        resolveSidecar({ jobId: null, status: "done", prediction: 1.42 });
        await Promise.all([pA, pB]);

        expect(outA.json).toMatchObject({ thermompnnStatus: "done", prediction: 1.42 });
        expect(outB.json).toMatchObject({ thermompnnStatus: "done", prediction: 1.42 });
        expect(inFlightThermoRetries.size).toBe(0);
      } finally {
        spy.mockRestore();
        inFlightThermoRetries.clear();
      }
    });
  });

  describe("job routes and pdbRef resolution", () => {
    // 2026-12-27 (#364): `GET /jobs/events` — a server-sent-events stream of job progress — was removed,
    // along with `POST /pocket-detect` and `GET /biophysics/pocket-job/:jobId`. The browser's last
    // subscriber went with `src/hooks/useJobPoller.ts` on 2026-11-24 (`a9cc9342`); it follows every job
    // by polling now. The four tests that covered the stream (handshake,
    // sign-in and pause gating, the five-minute lifetime, and bad `jobs` parameters) went with it.
    //
    // Paths are flattened before the check. Express accepts an array of paths, so re-registering as
    // `apiRouter.get(["/jobs/events"], ...)` would store `["/jobs/events"]`, which is not equal to the
    // string and would slip past a plain `not.toContain`. The matching HTTP checks, which also catch a
    // route registered under any other spelling, are in `public-endpoints.test.ts`.
    it("no longer registers the job event stream or the duplicate pocket routes", () => {
      const paths = apiRouter.stack
        .filter((s: any) => s.route)
        .flatMap((s: any) => (Array.isArray(s.route.path) ? s.route.path : [s.route.path]));
      for (const gone of ["/jobs/events", "/pocket-detect", "/biophysics/pocket-job/:jobId"]) {
        expect(paths, `${gone} was removed in #364`).not.toContain(gone);
      }
    });

    it("refuses non-admin cancellation of SYSTEM_OWNER prewarm jobs", async () => {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/jobs/:jobId/cancel");
      if (!route || !route.route) throw new Error("Route /jobs/:jobId/cancel not found");
      const handler = route.route.stack[route.route.stack.length - 1].handle;

      const { BiophysicalJobQueue } = await import("../services/infra/biophysical-queue.ts");
      const queue = BiophysicalJobQueue.getInstance();
      const ownerSpy = vi.spyOn(queue, "getJobOwner").mockResolvedValueOnce("__system__" as any);
      const cancelSpy = vi.spyOn(queue, "cancelFor");

      let statusCode = 200;
      let jsonVal: any = null;
      const res: any = {
        status: (code: number) => { statusCode = code; return res; },
        json: (data: any) => { jsonVal = data; return res; }
      };
      await handler({ params: { jobId: "sys-prewarm-1" }, principal: { kind: "service", userId: "service" } } as any, res, () => {});
      expect(statusCode).toBe(403);
      expect(jsonVal.error.code).toBe("FORBIDDEN");
      expect(cancelSpy).not.toHaveBeenCalled();

      ownerSpy.mockRestore();
      cancelSpy.mockRestore();
    });

    it("should resolve pdbRef through the structure resolver in /pocket-finder", async () => {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/pocket-finder");
      expect(route).toBeDefined();
      if (!route || !route.route) throw new Error("Route /pocket-finder not found");
      const handler = route.route.stack[route.route.stack.length - 1].handle;

      const resolver = await import("../services/structure/structure-resolver.ts");
      const mockPdbText = "ATOM      1  CA  ASP A   1      1.000   1.000   1.000  1.00  0.00           C\nEND";
      const resolveSpy = vi.spyOn(resolver, "resolveStructure").mockResolvedValue({ pdbText: mockPdbText, provenance: { source: "alphafold" } } as any);

      let jsonVal: any = null;
      let statusCode = 200;
      const req: any = {
        body: {
          pdbRef: "P00439",
          targetIndex: 1
        },
        headers: {}
      };
      const res: any = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(body: any) {
          jsonVal = body;
          return this;
        }
      };

      await handler(req, res, () => {});
      expect(statusCode).toBe(200);
      expect(jsonVal.status).toBe("queued");
      expect(jsonVal.pocketJobId).toBeDefined();
      resolveSpy.mockRestore();
    });

    it("queues /pocket-finder with the polymer CA count without splitting the PDB text again", async () => {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/pocket-finder");
      if (!route?.route) throw new Error("Route /pocket-finder not found");
      const handler = route.route.stack[route.route.stack.length - 1].handle;

      // Five polymer residues: 1, 2, 2A (insertion code), chain B 1 and residue 3. The alternate
      // location, the side-chain atom, the calcium ion (HETATM "CA") and the short line add none.
      // Residue 3's lines end at column 26, once before a CRLF and once at the end of the text: the
      // carriage return is not part of the residue.
      const pdbText = [
        "ATOM      1  CA  ASP A   1      1.250   1.000   1.000  1.00  0.00           C",
        "ATOM      2  CB  ASP A   1      1.500   1.500   1.000  1.00  0.00           C",
        "ATOM      3  CA AALA A   2      2.250   2.000   2.000  0.50  0.00           C",
        "ATOM      4  CA BALA A   2      2.350   2.000   2.000  0.50  0.00           C",
        "ATOM      5  CA  GLY A   2A     3.250   3.000   3.000  1.00  0.00           C",
        "ATOM      6  CA  VAL B   1      5.250   5.000   5.000  1.00  0.00           C",
        "HETATM    7 CA    CA A 101      7.250   7.000   7.000  1.00  0.00          CA",
        "ATOM      8",
        "ATOM      9  CA  SER A   3",
        "END",
        "ATOM     10  CA  SER A   3",
      ].join("\r\n");

      const queue = BiophysicalJobQueue.getInstance();
      const pushSpy = vi.spyOn(queue, "pushJob");
      // oxlint-disable-next-line typescript/unbound-method -- applied to its string with Reflect.apply below
      const originalSplit = String.prototype.split;
      let newlineSplits = 0;
      const splitSpy = vi.spyOn(String.prototype, "split").mockImplementation(function (this: string, ...args: any[]) {
        if (args[0] === "\n" && this.valueOf() === pdbText) newlineSplits++;
        return Reflect.apply(originalSplit, this, args);
      });

      try {
        let body: any = null;
        await handler(
          { body: { pdbText, targetIndex: 1, targetChain: "A" }, headers: {} } as any,
          { status() { return this; }, json(b: any) { body = b; return this; } } as any,
          () => {}
        );
        expect(body.status).toBe("queued");
        expect(pushSpy.mock.calls[0][2]?.residues).toBe(5);
        expect(newlineSplits).toBe(0);
      } finally {
        splitSpy.mockRestore();
        pushSpy.mockRestore();
      }
    });

    it("should fall back to AlphaFold when target residue is missing from initial experimental PDB text", async () => {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/pocket-finder");
      expect(route).toBeDefined();
      if (!route || !route.route) throw new Error("Route /pocket-finder not found");
      const handler = route.route.stack[route.route.stack.length - 1].handle;

      // Mock experimental PDB that only has residue 1-10, while targetIndex is 586
      const partialPdbText = "ATOM      1  CA  ASP A   1      1.000   1.000   1.000  1.00  0.00           C\nEND";
      const fullAlphafoldText = "ATOM      1  CA  ASP A 586      5.000   5.000   5.000  1.00  0.00           C\nEND";

      const structFetcher = await import("../services/structure/structure-fetcher.ts");
      const afSpy = vi.spyOn(structFetcher, "fetchAlphafoldPdb").mockResolvedValue(fullAlphafoldText);

      let jsonVal: any = null;
      let statusCode = 200;
      const req: any = {
        body: {
          pdbText: partialPdbText,
          pdbRef: "Q9H116",
          targetIndex: 586
        },
        headers: {}
      };
      const res: any = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(body: any) {
          jsonVal = body;
          return this;
        }
      };

      await handler(req, res, () => {});
      expect(afSpy).toHaveBeenCalledWith("Q9H116");
      expect(statusCode).toBe(200);
      expect(jsonVal.status).toBe("queued");
      expect(jsonVal.pocketJobId).toBeDefined();

      afSpy.mockRestore();
    });
  });

  describe("/generate-mutant with no usable structure", () => {
    // RYR1 p.Arg614Cys, 2026-11-18: the experimental chain did not serve position 614 and AlphaFold has
    // no model for a 5,038-residue protein. Nothing was sent, yet the reply said "Invalid PDB content".
    const NO_STRUCTURE =
      "We could not obtain a usable structure for residue 614 of P21817: no experimental chain or AlphaFold model could be used, or a structure provider did not answer. The structure-based engines did not run; trying again later may help.";
    const call = async (body: any) => {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/generate-mutant");
      if (!route || !route.route) throw new Error("Route /generate-mutant not found");
      const handler = route.route.stack[route.route.stack.length - 1].handle;
      const out: { status: number; body: any } = { status: 200, body: null };
      const res: any = {
        status(code: number) { out.status = code; return this; },
        json(b: any) { out.body = b; return this; },
      };
      await handler({ body, headers: {} } as any, res, () => {});
      return out;
    };

    it("says no usable structure was obtained when the resolver finds none, without blaming a sent structure", async () => {
      const resolver = await import("../services/structure/structure-resolver.ts");
      const spy = vi.spyOn(resolver, "resolveStructure").mockResolvedValue(null);
      try {
        const out = await call({ mutation: "RA614C", uniprotId: "P21817" });
        expect(out.status).toBe(422);
        expect(out.body.error.code).toBe("NO_STRUCTURE");
        expect(out.body.error.message).toBe(NO_STRUCTURE);
      } finally {
        spy.mockRestore();
      }
    });

    it("gives the same careful answer when a structure provider fails", async () => {
      const resolver = await import("../services/structure/structure-resolver.ts");
      const spy = vi.spyOn(resolver, "resolveStructure").mockRejectedValue(new Error("PDBe answered 503"));
      try {
        const out = await call({ mutation: "RA614C", uniprotId: "P21817" });
        expect(out.status).toBe(422);
        expect(out.body.error.message).toBe(NO_STRUCTURE);
      } finally {
        spy.mockRestore();
      }
    });

    it("still calls a sent structure without coordinates invalid", async () => {
      const resolver = await import("../services/structure/structure-resolver.ts");
      const spy = vi.spyOn(resolver, "resolveStructure").mockResolvedValue(null);
      try {
        const out = await call({ mutation: "RA614C", uniprotId: "P21817", wtPdb: "HEADER only, no coordinates" });
        expect(out.status).toBe(400);
        expect(out.body.error.message).toContain("Invalid PDB content");
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe("/generate-mutant cache-hit companion dispatch", () => {
    it("should trigger local ThermoMPNN submission when FoldX has a cache hit and thermompnn is missing", async () => {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/generate-mutant");
      expect(route).toBeDefined();
      if (!route || !route.route) throw new Error("Route /generate-mutant not found");
      const handler = route.route.stack[route.route.stack.length - 1].handle;

      const biophysicsModule = await import("../services/stability/biophysics.ts");
      const tmSpy = vi.spyOn(biophysicsModule, "submitThermoMpnnJob").mockResolvedValue({
        jobId: null,
        status: "done",
        prediction: 0.72,
      });

      const mockCachedResult = {
        pdb: "ATOM      1  CA  SER A 489      1.000   1.000   1.000  1.00  0.00           C\nEND",
        ddG: 1.25,
        status: "success",
        energetics: {
          foldx: 1.25,
          foldxMean: 1.25,
          vdw: 0.5,
          electrostatics: 0.1,
          rasp: -0.2,
          thermompnn: null,
          stabilityoracle: 0.4,
        }
      };

      const cacheSpy = vi.spyOn(biophysicsModule, "getMutantFromCache").mockResolvedValue(mockCachedResult as any);

      const mockPdbText = "ATOM      1  CA  SER A 489      1.000   1.000   1.000  1.00  0.00           C\nEND";
      let jsonVal: any = null;
      let statusCode = 200;
      const req: any = {
        body: {
          wtPdb: mockPdbText,
          mutation: "SA489C",
          uniprotId: "Q9H116"
        },
        headers: {}
      };
      const res: any = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(body: any) {
          jsonVal = body;
          return this;
        }
      };

      await handler(req, res, () => {});

      expect(statusCode).toBe(200);
      expect(jsonVal).toBeDefined();
      expect(tmSpy).toHaveBeenCalled();
      expect(jsonVal.thermompnnStatus).toBe("done");
      expect(jsonVal.energetics.foldx).toBe(1.25);
      expect(jsonVal.energetics.thermompnn).toBe(0.72);
      expect(jsonVal.dynamut2JobId).toBeUndefined();
      expect(jsonVal.ddmutJobId).toBeUndefined();

      tmSpy.mockRestore();
      cacheSpy.mockRestore();
    });

    it("should preserve completed ThermoMPNN value from cache without resubmitting", async () => {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/generate-mutant");
      expect(route).toBeDefined();
      if (!route || !route.route) throw new Error("Route /generate-mutant not found");
      const handler = route.route.stack[route.route.stack.length - 1].handle;

      const biophysicsModule = await import("../services/stability/biophysics.ts");
      const tmSpy = vi.spyOn(biophysicsModule, "submitThermoMpnnJob");

      const mockCachedResult = {
        pdb: "ATOM      1  CA  SER A 489      1.000   1.000   1.000  1.00  0.00           C\nEND",
        ddG: 1.25,
        status: "success",
        energetics: {
          foldx: 1.25,
          foldxMean: 1.25,
          vdw: 0.5,
          electrostatics: 0.1,
          rasp: -0.2,
          thermompnn: 0.8,
          stabilityoracle: 0.4,
        }
      };

      const cacheSpy = vi.spyOn(biophysicsModule, "getMutantFromCache").mockResolvedValue(mockCachedResult as any);

      const mockPdbText = "ATOM      1  CA  SER A 489      1.000   1.000   1.000  1.00  0.00           C\nEND";
      let jsonVal: any = null;
      let statusCode = 200;
      const req: any = {
        body: {
          wtPdb: mockPdbText,
          mutation: "SA489C",
          uniprotId: "Q9H116"
        },
        headers: {}
      };
      const res: any = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(body: any) {
          jsonVal = body;
          return this;
        }
      };

      await handler(req, res, () => {});

      expect(statusCode).toBe(200);
      expect(jsonVal).toBeDefined();
      expect(tmSpy).not.toHaveBeenCalled();
      expect(jsonVal.thermompnnStatus).toBe("done");
      expect(jsonVal.energetics.thermompnn).toBe(0.8);

      tmSpy.mockRestore();
      cacheSpy.mockRestore();
    });

    it("should handle slow sidecar ThermoMPNN submissions (>1.5s) by returning pending status and collecting via /remote-submissions/:token", async () => {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/generate-mutant");
      const subRoute = apiRouter.stack.find(s => s.route && s.route.path === "/remote-submissions/:token");
      if (!route?.route || !subRoute?.route) throw new Error("routes not found");
      const handler = route.route.stack[route.route.stack.length - 1].handle;
      const subHandler = subRoute.route.stack[subRoute.route.stack.length - 1].handle;

      const biophysicsModule = await import("../services/stability/biophysics.ts");
      const tmSpy = vi.spyOn(biophysicsModule, "submitThermoMpnnJob").mockImplementation(
        () => new Promise(resolve => setTimeout(() => resolve({ jobId: null, status: "done", prediction: 0.91 }), 2500))
      );
      const cacheSpy = vi.spyOn(biophysicsModule, "getMutantFromCache").mockResolvedValue({
        pdb: "ATOM      1  CA  SER A 489      1.000   1.000   1.000  1.00  0.00           C\nEND",
        ddG: 1.25,
        status: "success",
        energetics: { foldx: 1.25, foldxMean: 1.25, rasp: -0.2, thermompnn: null, stabilityoracle: 0.4 }
      } as any);

      const mkRes = () => {
        const out: any = { statusCode: 200, body: null };
        out.status = (c: number) => { out.statusCode = c; return out; };
        out.json = (b: any) => { out.body = b; return out; };
        return out;
      };
      const res = mkRes();
      await handler({
        body: { wtPdb: "ATOM      1  CA  SER A 489      1.000   1.000   1.000  1.00  0.00           C\nEND", mutation: "SA489C", uniprotId: "Q9H116" },
        headers: {}
      } as any, res, () => {});

      expect(res.body.thermompnnStatus).toBe("pending");
      expect(res.body.energetics.pendingTools).toContain("ThermoMPNN");
      expect(res.body.energetics.evidenceComplete).toBe(false);
      expect(res.body.energetics.consensusVerdict).not.toContain("Preliminary");
      expect(typeof res.body.remoteSubmissionToken).toBe("string");

      const subRes = mkRes();
      await subHandler({ params: { token: res.body.remoteSubmissionToken }, headers: {} } as any, subRes, () => {});
      expect(subRes.body.settled).toBe(true);
      expect(subRes.body.thermompnnStatus).toBe("done");
      expect(subRes.body.thermompnnVal).toBe(0.91);

      tmSpy.mockRestore();
      cacheSpy.mockRestore();
    }, 15000);

    it("rejects an unknown remote-submission token", async () => {
      const subRoute = apiRouter.stack.find(s => s.route && s.route.path === "/remote-submissions/:token");
      if (!subRoute?.route) throw new Error("route not found");
      const subHandler = subRoute.route.stack[subRoute.route.stack.length - 1].handle;
      let code = 200;
      const res: any = { status(c: number) { code = c; return this; }, json() { return this; } };
      await subHandler({ params: { token: "00000000-0000-4000-8000-000000000000" }, headers: {} } as any, res, () => {});
      expect(code).toBe(404);
    });

    /**
     * The defect behind "RaSP almost never shows a result": the queue worker looks RaSP up AFTER FoldX
     * has cached its record, so every cached record carries `rasp: null`, and the cache-hit path
     * served it without ever querying the index.
     */
    it("looks RaSP up on a cache hit instead of serving the cached null", async () => {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/generate-mutant");
      if (!route?.route) throw new Error("Route /generate-mutant not found");
      const handler = route.route.stack[route.route.stack.length - 1].handle;
      const biophysicsModule = await import("../services/stability/biophysics.ts");
      const cacheSpy = vi.spyOn(biophysicsModule, "getMutantFromCache").mockResolvedValue({
        pdb: "ATOM      1  CA  SER A 489      1.000   1.000   1.000  1.00  0.00           C\nEND",
        ddG: 1.25,
        status: "success",
        energetics: { foldx: 1.25, foldxMean: 1.25, rasp: null, raspReason: undefined, thermompnn: 0.8, stabilityoracle: 0.4 }
      } as any);
      const raspSpy = vi.spyOn(biophysicsModule, "runRaspLocal").mockResolvedValue({ score: 1.7 });
      // A structure the server resolved is in UniProt numbering, so the lookups by position apply to it.
      const resolver = await import("../services/structure/structure-resolver.ts");
      const resolveSpy = vi.spyOn(resolver, "resolveStructure").mockResolvedValue({ pdbText: "ATOM      1  CA  SER A 489      1.000   1.000   1.000  1.00  0.00           C\nEND", provenance: { source: "alphafold", chainId: "A" } } as any);

      let body: any = null;
      await handler({
        body: { mutation: "SA489C", uniprotId: "Q9H116" },
        headers: {}
      } as any, { status() { return this; }, json(b: any) { body = b; return this; } } as any, () => {});

      expect(raspSpy).toHaveBeenCalledWith("", "", "A", 489, "S", "C", "Q9H116");
      expect(body.energetics.rasp).toBe(1.7);

      resolveSpy.mockRestore();
      raspSpy.mockRestore();
      cacheSpy.mockRestore();
    });

    it("does not mutate the live cached record or persist transient companion outages during cache-hit backfills", async () => {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/generate-mutant");
      if (!route?.route) throw new Error("Route /generate-mutant not found");
      const handler = route.route.stack[route.route.stack.length - 1].handle;

      const protvarModule = await import("../services/external-api/protvar.ts");
      const biophysicsModule = await import("../services/stability/biophysics.ts");

      const liveCachedEntry: any = {
        pdb: "ATOM      1  CA  SER A 489      1.000   1.000   1.000  1.00  0.00           C\nEND",
        ddG: 1.25,
        status: "success",
        energetics: {
          foldx: 1.25,
          foldxMean: 1.25,
          rasp: null,
          raspReason: undefined,
          thermompnn: 0.8,
          stabilityoracle: 0.4,
        }
      };

      const cacheSpy = vi.spyOn(biophysicsModule, "getMutantFromCache").mockResolvedValue(liveCachedEntry);
      const writeSpy = vi.spyOn(biophysicsModule, "writeMutantToCache").mockImplementation(() => {});
      const raspSpy = vi.spyOn(biophysicsModule, "runRaspLocal").mockResolvedValue({
        score: null,
        reason: biophysicsModule.RASP_STORE_UNAVAILABLE_REASON
      });
      const protvarSpy = vi.spyOn(protvarModule, "fetchProtVarFoldx").mockResolvedValue({
        status: "found",
        ddg: 0.9,
        plddt: 92,
        model: "AF-Q9H116-F1",
      } as any);

      const resolver = await import("../services/structure/structure-resolver.ts");
      const resolveSpy = vi.spyOn(resolver, "resolveStructure").mockResolvedValue({ pdbText: "ATOM      1  CA  SER A 489      1.000   1.000   1.000  1.00  0.00           C\nEND", provenance: { source: "alphafold", chainId: "A" } } as any);

      let body: any = null;
      await handler({
        body: { mutation: "SA489C", uniprotId: "Q9H116" },
        headers: {}
      } as any, { status() { return this; }, json(b: any) { body = b; return this; } } as any, () => {});
      resolveSpy.mockRestore();

      expect(body.energetics.raspError).toBe(biophysicsModule.RASP_STORE_UNAVAILABLE_REASON);
      expect(body.energetics.protvar).toBe(0.9);
      // Live in-memory cache object must remain untouched
      expect(liveCachedEntry.energetics.raspError).toBeUndefined();
      expect(liveCachedEntry.energetics.protvar).toBeUndefined();
      // Persistent cache backfill for ProtVar must not carry the transient RaSP outage
      expect(writeSpy).toHaveBeenCalledTimes(1);
      const persistedArg = writeSpy.mock.calls[0][1] as any;
      expect(persistedArg.energetics.protvar).toBe(0.9);
      expect(persistedArg.energetics.raspError).toBeUndefined();
      expect(persistedArg.energetics.raspStatus).toBeUndefined();

      protvarSpy.mockRestore();
      raspSpy.mockRestore();
      writeSpy.mockRestore();
      cacheSpy.mockRestore();
    });

    it("should gracefully handle ThermoMPNN sidecar unavailability on cache hits without crashing", async () => {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/generate-mutant");
      expect(route).toBeDefined();
      if (!route || !route.route) throw new Error("Route /generate-mutant not found");
      const handler = route.route.stack[route.route.stack.length - 1].handle;

      const biophysicsModule = await import("../services/stability/biophysics.ts");
      const tmSpy = vi.spyOn(biophysicsModule, "submitThermoMpnnJob").mockResolvedValue({
        jobId: null,
        status: "unavailable",
        prediction: null,
        error: "Sidecar offline",
      });

      const mockCachedResult = {
        pdb: "ATOM      1  CA  SER A 489      1.000   1.000   1.000  1.00  0.00           C\nEND",
        ddG: 1.25,
        status: "success",
        energetics: {
          foldx: 1.25,
          foldxMean: 1.25,
          thermompnn: null,
        }
      };

      const cacheSpy = vi.spyOn(biophysicsModule, "getMutantFromCache").mockResolvedValue(mockCachedResult as any);

      const mockPdbText = "ATOM      1  CA  SER A 489      1.000   1.000   1.000  1.00  0.00           C\nEND";
      let jsonVal: any = null;
      let statusCode = 200;
      const req: any = {
        body: {
          wtPdb: mockPdbText,
          mutation: "SA489C",
          uniprotId: "Q9H116"
        },
        headers: {}
      };
      const res: any = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(body: any) {
          jsonVal = body;
          return this;
        }
      };

      await handler(req, res, () => {});

      expect(statusCode).toBe(200);
      expect(jsonVal).toBeDefined();
      expect(jsonVal.thermompnnStatus).toBe("unavailable");

      tmSpy.mockRestore();
      cacheSpy.mockRestore();
    });

    it("parallelizes all 4 missing cache-hit companion backfills and persists one merged cache write", async () => {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/generate-mutant");
      if (!route?.route) throw new Error("Route /generate-mutant not found");
      const handler = route.route.stack[route.route.stack.length - 1].handle;

      const protvarModule = await import("../services/external-api/protvar.ts");
      const biophysicsModule = await import("../services/stability/biophysics.ts");
      const resolver = await import("../services/structure/structure-resolver.ts");

      const wtPdb = "ATOM      1  CA  SER A 489      1.000   1.000   1.000  1.00  0.00           C\nEND";
      const initialEntry: any = {
        pdb: wtPdb,
        ddG: 1.25,
        status: "success",
        energetics: {
          foldx: 1.25,
          foldxMean: 1.25,
          repairMode: "full",
          thermompnn: null,
          stabilityoracle: null,
          rasp: null,
        }
      };
      let storedRecord: any = structuredClone(initialEntry);
      const events: string[] = [];
      const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
      const originalFetch = globalThis.fetch;

      const cacheSpy = vi.spyOn(biophysicsModule, "getMutantFromCache").mockImplementation(async () => storedRecord);
      const backfillReadSpy = vi.spyOn(biophysicsModule, "getMutantFromCacheForBackfill").mockImplementation(async () => storedRecord);
      const writeSpy = vi.spyOn(biophysicsModule, "writeMutantToCache").mockImplementation((_k: string, next: any) => {
        storedRecord = next;
      });
      const resolveSpy = vi.spyOn(resolver, "resolveStructure").mockResolvedValue({
        pdbText: wtPdb,
        provenance: { source: "alphafold", chainId: "A" }
      } as any);
      const tmSpy = vi.spyOn(biophysicsModule, "submitThermoMpnnJob").mockImplementation(async () => {
        events.push("tm:start");
        await delay(120);
        events.push("tm:end");
        return { jobId: null, status: "done", prediction: -0.55 };
      });
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        if (String(input).includes("/predict/stabilityoracle")) {
          events.push("so:start");
          await delay(120);
          events.push("so:end");
          return new Response(
            JSON.stringify({
              status: "success",
              ddG: 0.45,
              isStabilizing: false,
              contactsAnalyzed: 12,
              provenance: "StabilityOracle",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return originalFetch(input, init);
      });
      const raspSpy = vi.spyOn(biophysicsModule, "runRaspLocal").mockImplementation(async () => {
        events.push("rasp:start");
        await delay(40);
        events.push("rasp:end");
        return { score: 1.35, source: "alphafold" } as any;
      });
      const protvarSpy = vi.spyOn(protvarModule, "fetchProtVarFoldx").mockImplementation(async () => {
        events.push("pv:start");
        await delay(120);
        events.push("pv:end");
        return { status: "found", ddg: 1.1, plddt: 93, model: "AF-Q9H116-F1" } as any;
      });

      try {
        let body: any = null;
        await handler(
          { body: { mutation: "SA489C", uniprotId: "Q9H116" }, headers: {} } as any,
          { status() { return this; }, json(b: any) { body = b; return this; } } as any,
          () => {}
        );

        expect(events.indexOf("so:start")).toBeGreaterThanOrEqual(0);
        expect(events.indexOf("rasp:start")).toBeGreaterThanOrEqual(0);
        expect(events.indexOf("pv:start")).toBeGreaterThanOrEqual(0);
        expect(events.indexOf("tm:end")).toBeGreaterThanOrEqual(0);
        expect(events.indexOf("so:start")).toBeLessThan(events.indexOf("tm:end"));
        expect(events.indexOf("rasp:start")).toBeLessThan(events.indexOf("tm:end"));
        expect(events.indexOf("pv:start")).toBeLessThan(events.indexOf("tm:end"));

        expect(writeSpy).toHaveBeenCalledTimes(1);
        expect(storedRecord.energetics).toMatchObject({
          thermompnn: -0.55,
          stabilityoracle: 0.45,
          stabilityoracleStatus: "done",
          rasp: 1.35,
          raspStatus: "done",
          protvar: 1.1,
          protvarStatus: "done",
        });
        expect(initialEntry.energetics.thermompnn).toBeNull();
        expect(initialEntry.energetics.stabilityoracle).toBeNull();
        expect(initialEntry.energetics.rasp).toBeNull();
        expect(initialEntry.energetics.protvar).toBeUndefined();
        expect(body.energetics).toMatchObject({
          thermompnn: -0.55,
          stabilityoracle: 0.45,
          rasp: 1.35,
          protvar: 1.1,
        });
      } finally {
        protvarSpy.mockRestore();
        raspSpy.mockRestore();
        fetchSpy.mockRestore();
        tmSpy.mockRestore();
        resolveSpy.mockRestore();
        writeSpy.mockRestore();
        backfillReadSpy.mockRestore();
        cacheSpy.mockRestore();
      }
    });

    it("serves a result of another FoldX version from its own entry, and adds ThermoMPNN to that entry", async () => {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/generate-mutant");
      if (!route?.route) throw new Error("Route /generate-mutant not found");
      const handler = route.route.stack[route.route.stack.length - 1].handle;
      const biophysicsModule = await import("../services/stability/biophysics.ts");
      const cache = await import("../services/stability/foldx/cache.ts");
      const { buildFoldxCacheKey } = await import("../services/infra/foldx-job-registry.ts");

      const wtPdb = "ATOM      1  CA  SER A 489      1.000   1.000   1.000  1.00  0.00           C\nEND";
      const versionedKey = buildFoldxCacheKey(wtPdb, "SA489C", { toolVersion: "5.0" });
      cache.writeMutantToCache(versionedKey, {
        pdb: wtPdb, ddG: 1.25, status: "success",
        energetics: { foldx: 1.25, foldxMean: 1.25, repairMode: "full", rasp: -0.2, thermompnn: null, stabilityoracle: 0.4 },
        computeProvenance: { computedOn: "agent", hostClass: null, toolVersion: "5.0", ownerId: "u1", shared: true, validated: true },
      });
      const tmSpy = vi.spyOn(biophysicsModule, "submitThermoMpnnJob").mockResolvedValue({ jobId: null, status: "done", prediction: -0.55 });
      const pushSpy = vi.spyOn(BiophysicalJobQueue.getInstance(), "pushJob");

      try {
        let body: any = null;
        await handler(
          { body: { wtPdb, mutation: "SA489C" }, headers: {} } as any,
          { status() { return this; }, json(b: any) { body = b; return this; } } as any,
          () => {}
        );
        expect(pushSpy).not.toHaveBeenCalled();
        expect(body.ddG).toBe(1.25);
        expect(body.energetics.thermompnn).toBe(-0.55);
        expect(cache.peekMutantCacheForTests(versionedKey).energetics.thermompnn).toBe(-0.55);
        expect(cache.peekMutantCacheForTests(buildFoldxCacheKey(wtPdb, "SA489C"))).toBeUndefined();
      } finally {
        pushSpy.mockRestore();
        tmSpy.mockRestore();
        cache.clearMutantCacheForTests();
      }
    });

    it("keeps transient companion failures on the response only while persisting succeeding companions in one merged write", async () => {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/generate-mutant");
      if (!route?.route) throw new Error("Route /generate-mutant not found");
      const handler = route.route.stack[route.route.stack.length - 1].handle;

      const protvarModule = await import("../services/external-api/protvar.ts");
      const biophysicsModule = await import("../services/stability/biophysics.ts");
      const resolver = await import("../services/structure/structure-resolver.ts");

      const wtPdb = "ATOM      1  CA  SER A 489      1.000   1.000   1.000  1.00  0.00           C\nEND";
      const initialEntry: any = {
        pdb: wtPdb,
        ddG: 1.25,
        status: "success",
        energetics: {
          foldx: 1.25,
          foldxMean: 1.25,
          repairMode: "full",
          thermompnn: null,
          stabilityoracle: null,
          rasp: null,
        }
      };
      let storedRecord: any = structuredClone(initialEntry);
      const originalFetch = globalThis.fetch;

      const cacheSpy = vi.spyOn(biophysicsModule, "getMutantFromCache").mockImplementation(async () => storedRecord);
      const backfillReadSpy = vi.spyOn(biophysicsModule, "getMutantFromCacheForBackfill").mockImplementation(async () => storedRecord);
      const writeSpy = vi.spyOn(biophysicsModule, "writeMutantToCache").mockImplementation((_k: string, next: any) => {
        storedRecord = next;
      });
      const resolveSpy = vi.spyOn(resolver, "resolveStructure").mockResolvedValue({
        pdbText: wtPdb,
        provenance: { source: "alphafold", chainId: "A" }
      } as any);
      const tmSpy = vi.spyOn(biophysicsModule, "submitThermoMpnnJob").mockResolvedValue({
        jobId: null,
        status: "done",
        prediction: 0.62,
      });
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        if (String(input).includes("/predict/stabilityoracle")) {
          throw new Error("ECONNREFUSED");
        }
        return originalFetch(input, init);
      });
      const raspSpy = vi.spyOn(biophysicsModule, "runRaspLocal").mockResolvedValue({
        score: 1.4,
        source: "alphafold",
      } as any);
      const protvarSpy = vi.spyOn(protvarModule, "fetchProtVarFoldx").mockRejectedValue(new Error("ProtVar HTTP 503"));

      try {
        let body: any = null;
        await handler(
          { body: { mutation: "SA489C", uniprotId: "Q9H116" }, headers: {} } as any,
          { status() { return this; }, json(b: any) { body = b; return this; } } as any,
          () => {}
        );

        expect(body.energetics).toMatchObject({
          thermompnn: 0.62,
          rasp: 1.4,
          protvarStatus: "error",
          protvarError: "ProtVar HTTP 503",
          protvar: null,
          stabilityoracleStatus: "unavailable",
          stabilityoracleError: "ECONNREFUSED",
          stabilityoracle: null,
        });

        expect(writeSpy).toHaveBeenCalledTimes(1);
        expect(storedRecord.energetics).toMatchObject({
          thermompnn: 0.62,
          rasp: 1.4,
          raspStatus: "done",
          stabilityoracle: null,
        });
        expect(storedRecord.energetics.protvarStatus).toBeUndefined();
        expect(storedRecord.energetics.protvarError).toBeUndefined();
        expect(storedRecord.energetics.protvar).toBeUndefined();
        expect(storedRecord.energetics.stabilityoracleStatus).toBeUndefined();
        expect(storedRecord.energetics.stabilityoracleError).toBeUndefined();
      } finally {
        protvarSpy.mockRestore();
        raspSpy.mockRestore();
        fetchSpy.mockRestore();
        tmSpy.mockRestore();
        resolveSpy.mockRestore();
        writeSpy.mockRestore();
        backfillReadSpy.mockRestore();
        cacheSpy.mockRestore();
      }
    });

    it("persists fast companions once at the 1,500 ms cutoff and merges late ThermoMPNN via getMutantFromCacheForBackfill without clobbering", async () => {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/generate-mutant");
      const subRoute = apiRouter.stack.find(s => s.route && s.route.path === "/remote-submissions/:token");
      if (!route?.route || !subRoute?.route) throw new Error("routes not found");
      const handler = route.route.stack[route.route.stack.length - 1].handle;
      const subHandler = subRoute.route.stack[subRoute.route.stack.length - 1].handle;

      const protvarModule = await import("../services/external-api/protvar.ts");
      const biophysicsModule = await import("../services/stability/biophysics.ts");
      const resolver = await import("../services/structure/structure-resolver.ts");

      const wtPdb = "ATOM      1  CA  SER A 489      1.000   1.000   1.000  1.00  0.00           C\nEND";
      let storedRecord: any = {
        pdb: wtPdb,
        ddG: 1.25,
        status: "success",
        energetics: {
          foldx: 1.25,
          foldxMean: 1.25,
          repairMode: "full",
          thermompnn: null,
          stabilityoracle: null,
          rasp: null,
        }
      };
      const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
      const originalFetch = globalThis.fetch;
      let resolveThermo!: (v: any) => void;
      const deferredThermo = new Promise<any>(resolve => {
        resolveThermo = resolve;
      });

      // Second sharing-gated lookup returns null so any non-backfill re-read would clobber fast companions.
      const cacheSpy = vi.spyOn(biophysicsModule, "getMutantFromCache")
        .mockResolvedValueOnce(storedRecord)
        .mockResolvedValue(null);
      const backfillReadSpy = vi.spyOn(biophysicsModule, "getMutantFromCacheForBackfill").mockImplementation(async () => storedRecord);
      const writeSpy = vi.spyOn(biophysicsModule, "writeMutantToCache").mockImplementation((_k: string, next: any) => {
        storedRecord = next;
      });
      const resolveSpy = vi.spyOn(resolver, "resolveStructure").mockResolvedValue({
        pdbText: wtPdb,
        provenance: { source: "alphafold", chainId: "A" }
      } as any);
      const tmSpy = vi.spyOn(biophysicsModule, "submitThermoMpnnJob").mockImplementation(() => deferredThermo);
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        if (String(input).includes("/predict/stabilityoracle")) {
          await delay(20);
          return new Response(
            JSON.stringify({
              status: "success",
              ddG: 0.45,
              isStabilizing: false,
              contactsAnalyzed: 12,
              provenance: "StabilityOracle",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return originalFetch(input, init);
      });
      const raspSpy = vi.spyOn(biophysicsModule, "runRaspLocal").mockImplementation(async () => {
        await delay(20);
        return { score: 1.35, source: "alphafold" } as any;
      });
      const protvarSpy = vi.spyOn(protvarModule, "fetchProtVarFoldx").mockImplementation(async () => {
        await delay(20);
        return { status: "found", ddg: 1.1, plddt: 93, model: "AF-Q9H116-F1" } as any;
      });

      const mkRes = () => {
        const out: any = { statusCode: 200, body: null };
        out.status = (c: number) => { out.statusCode = c; return out; };
        out.json = (b: any) => { out.body = b; return out; };
        return out;
      };

      try {
        const res = mkRes();
        await handler(
          { body: { mutation: "SA489C", uniprotId: "Q9H116" }, headers: {} } as any,
          res,
          () => {}
        );

        expect(res.body.thermompnnStatus).toBe("pending");
        expect(typeof res.body.remoteSubmissionToken).toBe("string");
        expect(writeSpy).toHaveBeenCalledTimes(1);
        expect(storedRecord.energetics).toMatchObject({
          stabilityoracle: 0.45,
          rasp: 1.35,
          protvar: 1.1,
          thermompnn: null,
        });

        resolveThermo({ jobId: null, status: "done", prediction: -0.88 });
        const subRes = mkRes();
        await subHandler({ params: { token: res.body.remoteSubmissionToken }, headers: {} } as any, subRes, () => {});

        expect(subRes.body).toEqual({
          settled: true,
          thermompnnStatus: "done",
          thermompnnError: null,
          thermompnnVal: -0.88,
        });
        expect(backfillReadSpy).toHaveBeenCalled();
        expect(writeSpy).toHaveBeenCalledTimes(2);
        expect(storedRecord.energetics).toMatchObject({
          thermompnn: -0.88,
          stabilityoracle: 0.45,
          rasp: 1.35,
          protvar: 1.1,
        });
      } finally {
        resolveThermo({ jobId: null, status: "unavailable", prediction: null });
        protvarSpy.mockRestore();
        raspSpy.mockRestore();
        fetchSpy.mockRestore();
        tmSpy.mockRestore();
        resolveSpy.mockRestore();
        writeSpy.mockRestore();
        backfillReadSpy.mockRestore();
        cacheSpy.mockRestore();
      }
    }, 15000);

    it("does not clobber existing finite companion scores or done statuses in base.energetics during concurrent cache-hit backfill, while merging genuinely new finite values and done upgrades", async () => {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/generate-mutant");
      if (!route?.route) throw new Error("Route /generate-mutant not found");
      const handler = route.route.stack[route.route.stack.length - 1].handle;

      const protvarModule = await import("../services/external-api/protvar.ts");
      const biophysicsModule = await import("../services/stability/biophysics.ts");
      const resolver = await import("../services/structure/structure-resolver.ts");

      const wtPdb = "ATOM      1  CA  SER A 489      1.000   1.000   1.000  1.00  0.00           C\nEND";
      const staleReadEntry: any = {
        pdb: wtPdb,
        ddG: 1.25,
        status: "success",
        energetics: {
          foldx: 1.25,
          foldxMean: 1.25,
          repairMode: "full",
          thermompnn: null,
          stabilityoracle: null,
          rasp: null,
          protvar: null,
          protvarFoldx: null,
          protvarStatus: "pending",
        }
      };
      let storedRecord: any = {
        pdb: wtPdb,
        ddG: 1.25,
        status: "success",
        energetics: {
          foldx: 1.25,
          foldxMean: 1.25,
          repairMode: "full",
          thermompnn: -0.55,
          thermompnnStatus: "done",
          rasp: 1.35,
          raspStatus: "done",
          raspSource: "experimental",
          protvar: 1.1,
          protvarFoldx: 1.1,
          protvarStatus: "done",
          protvarPlddt: 93,
          protvarModel: "AF-Q9H116-F1",
          protvarReason: null,
          stabilityoracle: null,
          stabilityoracleStatus: "pending",
        }
      };
      const originalFetch = globalThis.fetch;

      const cacheSpy = vi.spyOn(biophysicsModule, "getMutantFromCache").mockResolvedValue(staleReadEntry);
      const backfillReadSpy = vi.spyOn(biophysicsModule, "getMutantFromCacheForBackfill").mockImplementation(async () => storedRecord);
      const writeSpy = vi.spyOn(biophysicsModule, "writeMutantToCache").mockImplementation((_k: string, next: any) => {
        storedRecord = next;
      });
      const resolveSpy = vi.spyOn(resolver, "resolveStructure").mockResolvedValue({
        pdbText: wtPdb,
        provenance: { source: "alphafold", chainId: "A" }
      } as any);
      const tmSpy = vi.spyOn(biophysicsModule, "submitThermoMpnnJob").mockResolvedValue({
        jobId: null,
        status: "done",
        prediction: Number.NaN,
      });
      const raspSpy = vi.spyOn(biophysicsModule, "runRaspLocal").mockResolvedValue({
        score: Number.NaN,
        source: "alphafold",
      } as any);
      const protvarSpy = vi.spyOn(protvarModule, "fetchProtVarFoldx").mockResolvedValue({
        status: "absent",
        reason: "ProtVar has no FoldX prediction for S489C",
      } as any);
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        if (String(input).includes("/predict/stabilityoracle")) {
          return new Response(
            JSON.stringify({
              status: "success",
              ddG: 0.45,
              isStabilizing: false,
              contactsAnalyzed: 12,
              provenance: "StabilityOracle",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return originalFetch(input, init);
      });

      try {
        let body: any = null;
        await handler(
          { body: { mutation: "SA489C", uniprotId: "Q9H116" }, headers: {} } as any,
          { status() { return this; }, json(b: any) { body = b; return this; } } as any,
          () => {}
        );

        expect(body).toBeTruthy();
        expect(writeSpy).toHaveBeenCalledTimes(1);
        expect(storedRecord.energetics).toMatchObject({
          thermompnn: -0.55,
          thermompnnStatus: "done",
          rasp: 1.35,
          raspStatus: "done",
          raspSource: "experimental",
          protvar: 1.1,
          protvarFoldx: 1.1,
          protvarStatus: "done",
          protvarPlddt: 93,
          protvarModel: "AF-Q9H116-F1",
          protvarReason: null,
          stabilityoracle: 0.45,
          stabilityoracleStatus: "done",
          stabilityoracleError: null,
        });
      } finally {
        fetchSpy.mockRestore();
        protvarSpy.mockRestore();
        raspSpy.mockRestore();
        tmSpy.mockRestore();
        resolveSpy.mockRestore();
        writeSpy.mockRestore();
        backfillReadSpy.mockRestore();
        cacheSpy.mockRestore();
      }
    });

    it("ignores absent/non-numeric scores and non-done status regressions across thermompnn, rasp, stabilityoracle, and protvarFoldx while applying finite values and done upgrades", async () => {
      const route = apiRouter.stack.find(s => s.route && s.route.path === "/generate-mutant");
      if (!route?.route) throw new Error("Route /generate-mutant not found");
      const handler = route.route.stack[route.route.stack.length - 1].handle;

      const protvarModule = await import("../services/external-api/protvar.ts");
      const biophysicsModule = await import("../services/stability/biophysics.ts");
      const resolver = await import("../services/structure/structure-resolver.ts");

      const wtPdb = "ATOM      1  CA  SER A 489      1.000   1.000   1.000  1.00  0.00           C\nEND";
      const staleReadEntry: any = {
        pdb: wtPdb,
        ddG: 1.25,
        status: "success",
        energetics: {
          foldx: 1.25,
          foldxMean: 1.25,
          repairMode: "full",
          thermompnn: null,
          thermompnnStatus: "pending",
          rasp: null,
          raspStatus: "unavailable",
          stabilityoracle: null,
          stabilityoracleStatus: "error",
          protvar: null,
          protvarFoldx: null,
          protvarStatus: "pending",
        }
      };
      let storedRecord: any = {
        pdb: wtPdb,
        ddG: 1.25,
        status: "success",
        energetics: {
          foldx: 1.25,
          foldxMean: 1.25,
          repairMode: "full",
          thermompnn: -0.55,
          thermompnnStatus: "done",
          rasp: 1.35,
          raspStatus: "done",
          stabilityoracle: 0.45,
          stabilityoracleStatus: "done",
          protvar: 1.1,
          protvarFoldx: 1.1,
          protvarStatus: "done",
        }
      };
      const originalFetch = globalThis.fetch;

      const cacheSpy = vi.spyOn(biophysicsModule, "getMutantFromCache").mockResolvedValue(staleReadEntry);
      const backfillReadSpy = vi.spyOn(biophysicsModule, "getMutantFromCacheForBackfill").mockImplementation(async () => storedRecord);
      const writeSpy = vi.spyOn(biophysicsModule, "writeMutantToCache").mockImplementation((_k: string, next: any) => {
        storedRecord = next;
      });
      const resolveSpy = vi.spyOn(resolver, "resolveStructure").mockResolvedValue({
        pdbText: wtPdb,
        provenance: { source: "alphafold", chainId: "A" }
      } as any);
      const tmSpy = vi.spyOn(biophysicsModule, "submitThermoMpnnJob").mockResolvedValue({
        jobId: null,
        status: "unavailable",
        prediction: null,
      });
      const raspSpy = vi.spyOn(biophysicsModule, "runRaspLocal").mockResolvedValue({
        score: null,
        reason: "Not covered",
      } as any);
      const protvarSpy = vi.spyOn(protvarModule, "fetchProtVarFoldx").mockResolvedValue({
        status: "absent",
        reason: "Absent",
      } as any);
      const protvarFieldsSpy = vi.spyOn(protvarModule, "protvarJobFields").mockReturnValue({
        thermompnn: null,
        thermompnnStatus: "pending",
        rasp: Number.NaN,
        raspStatus: "unavailable",
        stabilityoracle: Number.POSITIVE_INFINITY,
        stabilityoracleStatus: "error",
        protvarVal: null,
        protvarFoldx: null,
        protvarStatus: "error",
      } as any);
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        if (String(input).includes("/predict/stabilityoracle")) {
          throw new Error("ECONNREFUSED");
        }
        return originalFetch(input, init);
      });

      try {
        await handler(
          { body: { mutation: "SA489C", uniprotId: "Q9H116" }, headers: {} } as any,
          { status() { return this; }, json() { return this; } } as any,
          () => {}
        );

        expect(storedRecord.energetics).toMatchObject({
          thermompnn: -0.55,
          thermompnnStatus: "done",
          rasp: 1.35,
          raspStatus: "done",
          stabilityoracle: 0.45,
          stabilityoracleStatus: "done",
          protvar: 1.1,
          protvarFoldx: 1.1,
          protvarStatus: "done",
        });

        storedRecord = structuredClone(staleReadEntry);
        writeSpy.mockClear();
        tmSpy.mockResolvedValue({
          jobId: null,
          status: "done",
          prediction: -0.55,
        });
        raspSpy.mockResolvedValue({
          score: 1.35,
          source: "alphafold",
        } as any);
        fetchSpy.mockImplementation(async (input, init) => {
          if (String(input).includes("/predict/stabilityoracle")) {
            return new Response(
              JSON.stringify({
                status: "success",
                ddG: 0.45,
                isStabilizing: false,
                contactsAnalyzed: 12,
                provenance: "StabilityOracle",
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }
          return originalFetch(input, init);
        });
        protvarFieldsSpy.mockReturnValue({
          thermompnnStatus: "done",
          protvarVal: 1.1,
          protvarFoldx: 1.1,
          protvarStatus: "done",
          protvarPlddt: 93,
          protvarModel: "AF-Q9H116-F1",
          protvarReason: null,
          protvarError: null,
        } as any);

        await handler(
          { body: { mutation: "SA489C", uniprotId: "Q9H116" }, headers: {} } as any,
          { status() { return this; }, json() { return this; } } as any,
          () => {}
        );

        expect(writeSpy).toHaveBeenCalledTimes(1);
        expect(storedRecord.energetics).toMatchObject({
          thermompnn: -0.55,
          thermompnnStatus: "done",
          rasp: 1.35,
          raspStatus: "done",
          stabilityoracle: 0.45,
          stabilityoracleStatus: "done",
          protvar: 1.1,
          protvarFoldx: 1.1,
          protvarStatus: "done",
        });
      } finally {
        fetchSpy.mockRestore();
        protvarFieldsSpy.mockRestore();
        protvarSpy.mockRestore();
        raspSpy.mockRestore();
        tmSpy.mockRestore();
        resolveSpy.mockRestore();
        writeSpy.mockRestore();
        backfillReadSpy.mockRestore();
        cacheSpy.mockRestore();
      }
    });
  });
});

/**
 * During a deploy two processes serve requests, so a token handed out by the old one can be collected from
 * the new one. Here the test's own SQLite connection plays the other process.
 */
describe("remote submissions across a deployment handover", () => {
  const wtPdb = "ATOM      1  CA  SER A 489      1.000   1.000   1.000  1.00  0.00           C\nEND";
  const TOKEN = "11111111-2222-4333-8444-555555555555";
  const CREATE_TABLE =
    "CREATE TABLE IF NOT EXISTS remote_submissions (token TEXT PRIMARY KEY, status TEXT NOT NULL, outcome_json TEXT, expires_at INTEGER NOT NULL)";
  let dir: string;
  let dbPath: string;
  let other: DatabaseSync | null = null;

  const handlerOf = (routePath: string) => {
    const route = apiRouter.stack.find(s => s.route && s.route.path === routePath)?.route;
    if (!route) throw new Error(`Route ${routePath} not found`);
    return route.stack[route.stack.length - 1].handle as (...args: any[]) => Promise<void>;
  };

  const mockRes = () => {
    const res: any = new EventEmitter();
    res.statusCode = 200;
    res.body = null;
    res.status = (code: number) => { res.statusCode = code; return res; };
    res.json = (body: any) => { res.body = body; return res; };
    return res;
  };

  const collect = (token: string, res = mockRes()) =>
    handlerOf("/remote-submissions/:token")({ params: { token }, headers: {} }, res, () => {}).then(() => res);

  const otherProcess = () => {
    other ??= new DatabaseSync(dbPath);
    other.exec("PRAGMA busy_timeout = 5000;");
    other.exec(CREATE_TABLE);
    return other;
  };

  const storedRow = (token: string) =>
    otherProcess().prepare("SELECT status, outcome_json, expires_at FROM remote_submissions WHERE token = ?").get(token) as any;

  const insertPending = (expiresAt = Date.now() + 60_000) =>
    otherProcess().prepare("INSERT INTO remote_submissions (token, status, expires_at) VALUES (?, 'pending', ?)").run(TOKEN, expiresAt);

  /** One cache hit whose ThermoMPNN call is still running when the 1.5 s reply window closes. */
  const cacheHitWithSlowThermo = async () => {
    const biophysics = await import("../services/stability/biophysics.ts");
    let settle!: { resolve: (value: any) => void; reject: (error: Error) => void };
    vi.spyOn(biophysics, "submitThermoMpnnJob").mockImplementation(
      () => new Promise((resolve, reject) => { settle = { resolve, reject }; })
    );
    vi.spyOn(biophysics, "getMutantFromCache").mockResolvedValue({
      pdb: wtPdb,
      ddG: 1.25,
      status: "success",
      energetics: { foldx: 1.25, foldxMean: 1.25, rasp: -0.2, thermompnn: null, stabilityoracle: 0.4 }
    } as any);
    const res = mockRes();
    const replied = handlerOf("/generate-mutant")(
      { body: { wtPdb, mutation: "SA489C", uniprotId: "Q9H116" }, headers: {} }, res, () => {}
    );
    await vi.waitFor(() => expect(settle).toBeDefined());
    return { res, replied, settle };
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "remote-submissions-"));
    dbPath = path.join(dir, "shared_state.sqlite");
    vi.stubEnv("SHARED_STATE_DB_PATH", dbPath);
    clearAllCaches();
    clearInFlightRemoteSubmissions();
    activeBackgroundTasks.length = 0;
    // These tests count fake timers, so no job queue (with its 1 s poll) may be running.
    BiophysicalJobQueue.resetForTesting();
  });

  afterEach(() => {
    vi.useRealTimers();
    BiophysicalJobQueue.resetForTesting();
    vi.restoreAllMocks();
    clearInFlightRemoteSubmissions();
    vi.unstubAllEnvs();
    other?.close();
    other = null;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("starts with no job queue left running, so the queue's 1 s poll cannot land on a fake clock", () => {
    // A queue from an earlier suite keeps a real 1 s timer. If it fires while a test fakes
    // `setTimeout`, it re-arms on the fake clock and the timer counts below read 1 instead of 0.
    expect(() => BiophysicalJobQueue.getInstance()).toThrow(/not initialized/);
  });

  it("counts a pending ThermoMPNN refresh as background work and leaves its answer for the next process", async () => {
    const { res, replied, settle } = await cacheHitWithSlowThermo();
    expect(activeBackgroundTasks).toHaveLength(1);
    await replied;

    const token = res.body.remoteSubmissionToken;
    expect(activeBackgroundTasks).toHaveLength(1);
    expect(storedRow(token)).toMatchObject({ status: "pending", outcome_json: null });
    expect(storedRow(token).expires_at).toBeGreaterThan(Date.now());

    const task = activeBackgroundTasks[0];
    settle.resolve({ jobId: null, status: "done", prediction: 0.91 });
    await task.promise;
    expect(activeBackgroundTasks).toHaveLength(0);
    expect(storedRow(token).status).toBe("settled");

    // A process that never held the token in memory still answers it.
    clearInFlightRemoteSubmissions();
    const collected = await collect(token);
    expect(collected.body).toEqual({ settled: true, thermompnnStatus: "done", thermompnnError: null, thermompnnVal: 0.91 });
  }, 15000);

  it("stops counting a ThermoMPNN refresh that failed and stores the failure", async () => {
    const { res, replied, settle } = await cacheHitWithSlowThermo();
    await replied;
    expect(activeBackgroundTasks).toHaveLength(1);

    const task = activeBackgroundTasks[0];
    settle.reject(new Error("sidecar went away"));
    await task.promise;
    expect(activeBackgroundTasks).toHaveLength(0);
    expect(JSON.parse(storedRow(res.body.remoteSubmissionToken).outcome_json)).toEqual({
      thermompnnStatus: "error", thermompnnError: "sidecar went away", thermompnnVal: null
    });
  }, 15000);

  it("ends the refresh when shutdown aborts it, so the next process does not wait for an answer that cannot come", async () => {
    const { res, replied } = await cacheHitWithSlowThermo();
    await replied;
    expect(activeBackgroundTasks).toHaveLength(1);

    const task = activeBackgroundTasks[0];
    task.controller.abort();
    await task.promise;
    expect(activeBackgroundTasks).toHaveLength(0);
    clearInFlightRemoteSubmissions();
    const collected = await collect(res.body.remoteSubmissionToken);
    expect(collected.body).toMatchObject({ settled: true, thermompnnStatus: "error", thermompnnVal: null });
    expect(collected.body.thermompnnError).toMatch(/restarted/);
  }, 15000);

  it("waits for a submission another process is still running", async () => {
    insertPending();
    const pending = collect(TOKEN);
    setTimeout(() => {
      otherProcess()
        .prepare("UPDATE remote_submissions SET status = 'settled', outcome_json = ? WHERE token = ?")
        .run(JSON.stringify({ thermompnnStatus: "done", thermompnnError: null, thermompnnVal: 1.5 }), TOKEN);
    }, 400);
    const res = await pending;
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ settled: true, thermompnnStatus: "done", thermompnnError: null, thermompnnVal: 1.5 });
  });

  it("refuses an expired submission and deletes its row", async () => {
    insertPending(Date.now() - 1);
    const res = await collect(TOKEN);
    expect(res.statusCode).toBe(404);
    expect(storedRow(TOKEN)).toBeUndefined();
  });

  it("stops polling and answers nothing when the client disconnects", async () => {
    insertPending();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const res = mockRes();
    const pending = collect(TOKEN, res);
    await vi.advanceTimersByTimeAsync(600);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    res.destroyed = true;
    res.emit("close");
    await pending;
    expect(res.statusCode).toBe(200);
    expect(res.body).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports an unsettled submission once the 75 s wait is over", async () => {
    insertPending();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const res = mockRes();
    const pending = collect(TOKEN, res);
    await vi.advanceTimersByTimeAsync(74_900);
    expect(res.body).toBeNull();
    await vi.advanceTimersByTimeAsync(200);
    await pending;
    expect(res.body).toEqual({ settled: false });
    expect(vi.getTimerCount()).toBe(0);
  });

  // Keep this test last: it reloads the module registry, so later `import()` calls would get new copies.
  it("does not open the shared database when the module is imported", async () => {
    vi.resetModules();
    const reloaded = await import("../routes.ts");
    expect(reloaded.apiRouter).not.toBe(apiRouter);
    expect(fs.existsSync(dbPath)).toBe(false);
  });
});
