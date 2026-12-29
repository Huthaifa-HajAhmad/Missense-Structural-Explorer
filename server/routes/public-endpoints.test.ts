import { describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { apiRouter } from "../routes.ts";
import { requestLogger, validateContentType } from "../middleware.ts";
import { isPublicEndpointPath, PUBLIC_ENDPOINTS } from "./state.ts";

describe("HTTP Pipeline & Middleware Invariants (Tier 1)", () => {
  let app: express.Express;
  let server: Server;
  let baseUrl: string;
  let realFetch: typeof globalThis.fetch;
  const TEST_API_TOKEN = "test-token-fixed-length-32-chars-ok!";
  const TEST_SESSION_SECRET = "test-session-secret-fixed-32-chars!";

  beforeAll(async () => {
    process.env.APP_API_TOKEN = TEST_API_TOKEN;
    process.env.APP_SESSION_SECRET = TEST_SESSION_SECRET;
    realFetch = globalThis.fetch;
    globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const rawUrl = typeof input === "string" || input instanceof URL ? String(input) : input.url;
      try {
        const { hostname } = new URL(rawUrl);
        if (hostname !== "127.0.0.1" && hostname !== "localhost") {
          return Promise.resolve(new Response(JSON.stringify({ status: "ok" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }));
        }
      } catch {
        return realFetch(input, init);
      }
      return realFetch(input, init);
    }) as typeof globalThis.fetch;

    app = express();
    app.use(express.json());
    app.use(requestLogger);
    app.use(validateContentType);

    // Mount apiRouter both at /api/v1 (production primary) and at root (legacy/internal)
    app.use("/api/v1", apiRouter);
    app.use(apiRouter);

    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  describe("Public Endpoints Authentication Bypass", () => {
    it("GET /api/v1/capabilities should return 200 OK without requiring authentication", async () => {
      const res = await fetch(`${baseUrl}/api/v1/capabilities`);
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.status).toBe("ok");
      expect(Array.isArray(json.engines)).toBe(true);
      // Named, not counted: adding an engine should fail with a readable diff, not "10 to be 9".
      expect(json.engines.map((e: { id: string }) => e.id)).toEqual([
        "foldx_linux_elf",
        "foldx_windows",
        "box64",
        "rasp",
        "thermompnn",
        "stabilityoracle",
        "japanfold",
        "p2rank",
        "dbnsfp_local",
      ]);
      const thermompnn = json.engines.find((e: { id: string }) => e.id === "thermompnn");
      expect(thermompnn?.details?.tamarindRemoteConfigured).toBeUndefined();
      expect(thermompnn?.details?.preferredProvider).toBeUndefined();
      expect(json.egress?.credentials?.teamTokens?.tamarind).toBeUndefined();
      expect(json.egress?.credentials?.teamTokens?.japanfold).toBeDefined();
    });

    it("GET /capabilities should return 200 OK without requiring authentication", async () => {
      const res = await fetch(`${baseUrl}/capabilities`);
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.status).toBe("ok");
      expect(Array.isArray(json.engines)).toBe(true);
    });

    it("GET /api/v1/health should return 200 OK without requiring authentication", async () => {
      const res = await fetch(`${baseUrl}/api/v1/health`);
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.status).toBe("ok");
    });

    it("GET /api/v1/diagnostics should return 200 OK with cacheDiagnostics", async () => {
      const res = await fetch(`${baseUrl}/api/v1/diagnostics`);
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.status).toBe("ok");
      expect(json.cacheDiagnostics).toBeDefined();
    });

    it("GET /api/v1/docs and GET /api/v1/openapi.json should bypass authCheck", async () => {
      const docsRes = await fetch(`${baseUrl}/api/v1/docs`);
      expect(docsRes.status).toBe(200);
      const html = await docsRes.text();
      expect(html.toLowerCase()).toContain("<!doctype html>");

      const specRes = await fetch(`${baseUrl}/api/v1/openapi.json`);
      expect(specRes.status).toBe(200);
      const spec = await specRes.json();
      expect(spec.openapi).toBe("3.1.0");
    });

    it("POST /api/v1/session/keys should bypass authCheck and reach handler (returning 400 for empty body)", async () => {
      const res = await fetch(`${baseUrl}/api/v1/session/keys`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({})
      });
      // 400 means authCheck allowed the request through to handler validation, not 401
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.error).toBeDefined();
      expect(json.error.code).toBe("BAD_REQUEST");
    });

    it("GET /api/v1/sidecar-health should return 200 OK without requiring authentication", async () => {
      const res = await fetch(`${baseUrl}/api/v1/sidecar-health`);
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.reachable).toBeDefined();
    });

    // Six registrations were removed on 2026-12-27 (issue #364): nothing called them, and the owner
    // chose to shrink the public surface rather than keep reads and a stream no client still made. Two of
    // these tests used to assert `/debug/cache-stats` answered 200 for an authorised caller.
    //
    // The check is the catch-all in `routes.ts`, not the status code on its own. Several of these
    // paths had a live sibling that also answers 404 — `/pocket-job/:jobId` says "Pocket job not
    // found", and `GET /setup` answered 404 whenever no setup secret was set — so a 404 alone would
    // not tell a removed route from a re-registered one. Only the catch-all writes
    // "Endpoint <METHOD> <url> not found", so matching that message proves nothing is registered.
    //
    // `GET /me/preferences` is not in this list: `/me/*` needs a signed-in person, and the sign-in
    // guard answers 401 before the router can reach its catch-all, so its absence is only visible
    // with a session cookie. `auth.test.ts` holds that one.
    it.each([
      ["GET", "/api/v1/setup"],
      ["GET", "/setup"],
      ["GET", "/api/v1/debug/cache-stats"],
      ["GET", "/debug/cache-stats"],
      ["GET", "/api/v1/jobs/events?jobs=job-1"],
      ["GET", "/api/v1/biophysics/pocket-job/job-1"],
      ["POST", "/api/v1/pocket-detect"],
    ])("no longer registers %s %s, for anyone, authorised or not", async (method, path) => {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { Authorization: `Bearer ${TEST_API_TOKEN}`, "Content-Type": "application/json" },
        ...(method === "POST" ? { body: "{}" } : {}),
      });
      expect(res.status, "the route was removed, so an authorised caller gets nothing either").toBe(404);
      const body = await res.json();
      expect(
        body.error?.message,
        "a 404 from the catch-all, not from a handler that found nothing",
      ).toMatch(/^Endpoint (GET|POST) .* not found$/);
    });

    it("GET /api/v1/remote-submissions/:token and /remote-submissions/:token should not require auth", async () => {
      const missingUuid = "00000000-0000-4000-8000-000000000000";
      const v1Res = await fetch(`${baseUrl}/api/v1/remote-submissions/${missingUuid}`);
      expect(v1Res.status).toBe(404);
      const legacyRes = await fetch(`${baseUrl}/remote-submissions/${missingUuid}`);
      expect(legacyRes.status).toBe(404);
    });
  });

  describe("Protected Endpoints Security Enforcement", () => {
    it.each([
      ["POST", "/biophysics/verify-stability"],
      ["POST", "/esmfold"],
      ["POST", "/validate-biohub-token"],
      ["POST", "/dynamut2-submit"],
      ["POST", "/ddmut-submit"],
      ["POST", "/test-tamarind-connection"],
      ["GET", "/dynamut2-job/12345"],
      ["GET", "/ddmut-job/12345"],
      ["GET", "/thermompnn-job/12345"],
    ])(
      "%s %s is retired: not public, and 404 even for a signed-in caller",
      async (method, route) => {
        expect(PUBLIC_ENDPOINTS).not.toContain(`/api/v1${route}`);
        expect(PUBLIC_ENDPOINTS).not.toContain(route);
        const res = await fetch(`${baseUrl}/api/v1${route}`, {
          method,
          headers: {
            ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
            Authorization: `Bearer ${TEST_API_TOKEN}`,
          },
          ...(method === "POST" ? { body: "{}" } : {}),
        });
        expect(res.status).toBe(404);
      }
    );

    it("Non-public unregistered endpoint should be rejected by authCheck with 401 before 404", async () => {
      const res = await fetch(`${baseUrl}/api/v1/private-admin-route`, {
        method: "GET"
      });
      expect(res.status).toBe(401);
      const json = await res.json();
      expect(json.error.code).toBe("UNAUTHORIZED");
    });
  });

  describe("Content-Type Enforcement", () => {
    it("POST /api/v1/session/refresh with non-JSON Content-Type should return 415", async () => {
      const res = await fetch(`${baseUrl}/api/v1/session/refresh`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: "malformed payload"
      });
      expect(res.status).toBe(415);
      const json = await res.json();
      expect(json.error.code).toBe("UNSUPPORTED_MEDIA_TYPE");
    });
  });

  describe("Route Coverage Parity", () => {
    it("PUBLIC_ENDPOINTS should explicitly list all critical health and capability routes", () => {
      expect(PUBLIC_ENDPOINTS).toContain("/capabilities");
      expect(PUBLIC_ENDPOINTS).toContain("/api/v1/capabilities");
      expect(PUBLIC_ENDPOINTS).toContain("/health");
      expect(PUBLIC_ENDPOINTS).toContain("/api/v1/health");
      expect(PUBLIC_ENDPOINTS).toContain("/diagnostics");
      expect(PUBLIC_ENDPOINTS).toContain("/api/v1/diagnostics");
      expect(PUBLIC_ENDPOINTS).toContain("/docs");
      expect(PUBLIC_ENDPOINTS).toContain("/api/v1/docs");
      expect(PUBLIC_ENDPOINTS).toContain("/openapi.json");
      expect(PUBLIC_ENDPOINTS).toContain("/api/v1/openapi.json");
      expect(PUBLIC_ENDPOINTS).not.toContain("/api/docs");
      expect(PUBLIC_ENDPOINTS).not.toContain("/debug/cache-stats");
      expect(PUBLIC_ENDPOINTS).not.toContain("/api/v1/debug/cache-stats");
      expect(PUBLIC_ENDPOINTS).toContain("/sidecar-health");
      expect(PUBLIC_ENDPOINTS).toContain("/api/v1/sidecar-health");
      expect(PUBLIC_ENDPOINTS).toContain("/structure/multimer");
      expect(PUBLIC_ENDPOINTS).toContain("/api/v1/structure/multimer");
      expect(PUBLIC_ENDPOINTS).toContain("/structure/multimer/import");
      expect(PUBLIC_ENDPOINTS).toContain("/api/v1/structure/multimer/import");
      expect(PUBLIC_ENDPOINTS).toContain("/ppi/binding-affinity");
      expect(PUBLIC_ENDPOINTS).toContain("/api/v1/ppi/binding-affinity");
      expect(PUBLIC_ENDPOINTS).toContain("/alphagenome/region-saturation");
      expect(PUBLIC_ENDPOINTS).toContain("/api/v1/alphagenome/region-saturation");
      expect(PUBLIC_ENDPOINTS).toContain("/alphagenome/verify-connection");
      expect(PUBLIC_ENDPOINTS).toContain("/api/v1/alphagenome/verify-connection");
      expect(PUBLIC_ENDPOINTS).not.toContain("/debug/clear-caches");
      expect(PUBLIC_ENDPOINTS).not.toContain("/api/v1/debug/clear-caches");
    });

    it("POST /api/v1/structure/multimer should bypass authCheck without token", async () => {
      const res = await fetch(`${baseUrl}/api/v1/structure/multimer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({})
      });
      // Bypasses 401 Unauthorized; reaches validation and returns 400 Bad Request
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.error.code).toBe("BAD_REQUEST");
    });

    it("POST /api/v1/ppi/binding-affinity should bypass authCheck without token", async () => {
      const res = await fetch(`${baseUrl}/api/v1/ppi/binding-affinity`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({})
      });
      // Bypasses 401 Unauthorized; reaches validation and returns 400 Bad Request
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.error.code).toBe("BAD_REQUEST");
    });

    it("POST /api/v1/alphagenome/region-saturation should bypass authCheck without token", async () => {
      const res = await fetch(`${baseUrl}/api/v1/alphagenome/region-saturation`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({})
      });
      // Bypasses 401 Unauthorized; reaches validation and returns 400 Bad Request
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.error.code).toBe("BAD_REQUEST");
    });

    it("POST /api/v1/alphagenome/verify-connection should bypass authCheck without token", async () => {
      const res = await fetch(`${baseUrl}/api/v1/alphagenome/verify-connection`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({})
      });
      // Bypasses 401 Unauthorized; reaches handler and returns 400 Bad Request when key is absent
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.error.code).toBe("BAD_REQUEST");
      expect(json.error.message).toContain("API Key is required");
    });
  });
});

/**
 * `/debug/cache-stats` was once reachable by anyone, and moving it behind the token gate is what this
 * block was written to pin. The route itself was removed on 2026-12-27 (issue #364), so the assertion
 * now rides on its sibling `/debug/clear-caches`, which is still there and still gated. The claim is
 * unchanged: a debug read is not for visitors, and a signed-in reader is let through earlier by
 * `accountAccess`, so the gate costs the app nothing.
 *
 * `/diagnostics` stays on this list in every mode, because being exempt from the token gate is a
 * separate question from who may read it. Who may read it is decided at the route, by the
 * `requireSignInWhenAccountsOn` guard (server/auth/middleware.ts), which refuses an anonymous reader in
 * `accounts` mode only — `auth.test.ts` pins all three modes. That split matters here: this file checks
 * the list, and a test of the list alone would not notice the guard being dropped.
 */
describe("debug telemetry is not anonymous", () => {
  it("does not exempt the debug routes from the token gate", () => {
    expect(isPublicEndpointPath("/debug/clear-caches"), "a signed-in reader passes earlier, by principal").toBe(false);
    expect(isPublicEndpointPath("/api/v1/debug/clear-caches")).toBe(false);
  });

  it("keeps /diagnostics exempt from the token gate, which is not the same as readable", () => {
    expect(isPublicEndpointPath("/diagnostics"), "the route's own guard decides who may read it").toBe(true);
  });

  it("still exempts the endpoints an uptime check needs", () => {
    for (const path of ["/health", "/version"]) expect(isPublicEndpointPath(path), path).toBe(true);
  });
});
