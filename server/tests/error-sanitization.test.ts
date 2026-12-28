import { describe, expect, it, vi, afterEach } from "vitest";
import { jsonErrorHandler } from "../express-config.ts";
import { AdapterRegistry } from "../services/external-api/adapters/registry.ts";
import {
  ClinVarAdapter,
  DbnsfpAdapter,
  UniProtAdapter,
  SidecarAdapter,
  EuropePmcAdapter,
  MyVariantAdapter,
  AlphaGenomeAdapter,
} from "../services/external-api/adapters/service-adapters.ts";

const SECRET_DETAIL = "SQLITE_CANTOPEN: /srv/data/analyses.sqlite (10.0.1.5:8000)";

function mockRes() {
  const status = vi.fn().mockReturnThis();
  const json = vi.fn().mockReturnThis();
  return { status, json, headersSent: false, writableEnded: false } as any;
}

describe("500 error and probe message sanitization (#356)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("jsonErrorHandler never echoes raw err.message or internal error codes on 5xx responses", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = mockRes();

    jsonErrorHandler(Object.assign(new Error(SECRET_DETAIL), { code: "SQLITE_CANTOPEN" }), {} as any, res, vi.fn());

    expect(res.status).toHaveBeenCalledWith(500);
    const body = res.json.mock.calls[0]![0];
    expect(JSON.stringify(body)).not.toContain("/srv/data");
    expect(JSON.stringify(body)).not.toContain("10.0.1.5");
    expect(body.error.code).toBe("INTERNAL_SERVER_ERROR");
    expect(body.error.message).toBe("An internal server error occurred.");
    expect(errSpy).toHaveBeenCalled();
  });

  it("jsonErrorHandler preserves explicit non-500 app codes on 502 while sanitizing message, and handles null throws", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res502 = mockRes();
    jsonErrorHandler(Object.assign(new Error(SECRET_DETAIL), { status: 502, code: "UPSTREAM_GATEWAY_FAILURE" }), {} as any, res502, vi.fn());
    expect(res502.status).toHaveBeenCalledWith(502);
    expect(res502.json.mock.calls[0]![0].error).toEqual({
      code: "UPSTREAM_GATEWAY_FAILURE",
      message: "An internal server error occurred.",
    });

    const resNull = mockRes();
    jsonErrorHandler(null, {} as any, resNull, vi.fn());
    expect(resNull.status).toHaveBeenCalledWith(500);
    expect(resNull.json.mock.calls[0]![0].error).toEqual({
      code: "INTERNAL_SERVER_ERROR",
      message: "An internal server error occurred.",
    });
    expect(errSpy).toHaveBeenCalledTimes(2);
  });

  it("service-adapters healthCheck probes never expose raw transport/path error messages", async () => {
    // Keep DbnsfpAdapter deterministic even on checkouts that have data/dbnsfp_v5.sqlite locally.
    vi.stubEnv("ENABLE_LOCAL_DBNSFP", "false");
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error(SECRET_DETAIL));

    const adapters = [
      new ClinVarAdapter(),
      new DbnsfpAdapter(),
      new UniProtAdapter(),
      new SidecarAdapter(),
      new EuropePmcAdapter(),
      new MyVariantAdapter(),
    ];

    for (const adapter of adapters) {
      const status = await adapter.healthCheck();
      expect(status.healthy, adapter.id).toBe(false);
      expect(status.message, `${adapter.id} message must not leak paths`).not.toContain("/srv/data");
      expect(status.message, `${adapter.id} message must not leak host:port`).not.toContain("10.0.1.5");
    }

    vi.stubEnv("ALPHAGENOME_API_KEY", "test-key");
    const { alphagenomeCache } = await import("../services/external-api/alphagenome-bridge.ts");
    vi.spyOn(alphagenomeCache, "size", "get").mockImplementationOnce(() => {
      throw new Error(SECRET_DETAIL);
    });
    const ag = await new AlphaGenomeAdapter().healthCheck();
    expect(ag.healthy).toBe(false);
    expect(ag.message).toBe("AlphaGenome bridge unavailable");
  });

  it("preserves numeric HTTP status codes in safeProbeError while stripping raw text", async () => {
    vi.stubEnv("ENABLE_LOCAL_DBNSFP", "false");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(SECRET_DETAIL, { status: 503 }));
    const status = await new DbnsfpAdapter().healthCheck();
    expect(status.healthy).toBe(false);
    expect(status.message).toBe("HTTP 503");
  });

  it("AdapterRegistry.checkAllHealth sanitizes unexpected adapter throws", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const registry = new AdapterRegistry();
    registry.register({
      id: "broken",
      name: "Broken",
      version: "1.0",
      cacheKey: () => "broken",
      fetch: async () => null,
      healthCheck: async () => { throw new Error(SECRET_DETAIL); },
    });
    const health = await registry.checkAllHealth(undefined, true);
    expect(health.broken.healthy).toBe(false);
    expect(health.broken.message).toBe("Health check failed");
    expect(warnSpy).toHaveBeenCalled();
  });
});
