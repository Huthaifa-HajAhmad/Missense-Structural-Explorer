import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { corsDecision, jsonErrorHandler } from "../express-config.ts";
import { DEFAULT_PUBLIC_BASE_URL } from "../auth/config.ts";
import { closeAccountsDb, createUser } from "../auth/store.ts";
import { hashPassword } from "../auth/password.ts";
import {
  restoreEnvVar,
  startFullStackTestServer,
  type FullStackTestServer,
} from "./helpers/create-test-server.ts";

describe("Full-stack Express security, CORS/CSRF alignment, CSP, and error redaction", () => {
  let harness: FullStackTestServer;

  beforeAll(async () => {
    harness = await startFullStackTestServer({
      customizeApp(app) {
        app.get("/__test/custom-error", () => {
          throw Object.assign(new Error("Synthetic upstream failure"), {
            status: 502,
            code: "UPSTREAM_GATEWAY_FAILURE",
          });
        });
        app.get("/__test/mid-stream-error", (_req, res, next) => {
          res.status(200);
          res.setHeader("Content-Type", "application/x-ndjson");
          res.flushHeaders();
          res.write('{"type":"progress","step":1}\n');
          next(new Error("Stream severed mid-flight"));
        });
      },
    });
  });

  afterAll(async () => {
    await harness.close();
  });

  beforeEach(() => {
    closeAccountsDb();
    process.env.APP_API_TOKEN = harness.apiToken;
  });

  it("aligns corsDecision with DEFAULT_PUBLIC_BASE_URL when PUBLIC_BASE_URL is unset", () => {
    const cleanEnv: NodeJS.ProcessEnv = { NODE_ENV: "test" };
    const defaultOrigin = new URL(DEFAULT_PUBLIC_BASE_URL).origin;
    expect(corsDecision(defaultOrigin, cleanEnv)).toEqual({
      allowed: true,
      credentials: true,
    });
    // Arbitrary duckdns/trycloudflare subdomains allow plain CORS without credentials.
    expect(corsDecision("https://random-preview.trycloudflare.com", cleanEnv)).toEqual({
      allowed: true,
      credentials: false,
    });
    expect(corsDecision("https://evil.example", cleanEnv)).toEqual({
      allowed: false,
      credentials: false,
    });
    expect(corsDecision(undefined, cleanEnv)).toEqual({
      allowed: true,
      credentials: true,
    });
  });

  it("exposes stale/credential headers to trusted origins and strips CORS on disallowed or null origins without 500s", async () => {
    const trustedOrigin = new URL(process.env.PUBLIC_BASE_URL || DEFAULT_PUBLIC_BASE_URL).origin;

    const trustedRes = await fetch(`${harness.baseUrl}/api/v1/health`, {
      headers: { Origin: trustedOrigin },
    });
    expect(trustedRes.status).toBe(200);
    expect(trustedRes.headers.get("access-control-allow-origin")).toBe(trustedOrigin);
    expect(trustedRes.headers.get("access-control-allow-credentials")).toBe("true");
    const exposed = trustedRes.headers.get("access-control-expose-headers") ?? "";
    expect(exposed.toLowerCase()).toContain("x-mse-stale");
    expect(exposed.toLowerCase()).toContain("x-mse-credentials");

    for (const untrusted of ["https://evil.example", "null"]) {
      const res = await fetch(`${harness.baseUrl}/api/v1/health`, {
        headers: { Origin: untrusted },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
      expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    }
  });

  it("applies helmet Content-Security-Policy and X-Request-ID correlation headers on real HTTP responses", async () => {
    const res = await fetch(`${harness.baseUrl}/api/v1/version`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-request-id")).toBeTruthy();
  });

  /**
   * The app is the single source of these headers. Caddy used to set four of its own in front of it,
   * and production answered with contradictions: `x-frame-options: DENY` beside `SAMEORIGIN`, and
   * `x-xss-protection: 0` beside `1; mode=block`. The doubled HSTS header also blocks submission to the
   * browser preload list, which the header itself asks for.
   */
  it("sends one HSTS header, asking for preload, and keeps the legacy XSS filter switched off", async () => {
    const res = await fetch(`${harness.baseUrl}/api/v1/version`);
    const hsts = res.headers.get("strict-transport-security") ?? "";
    expect(hsts, "a second header would arrive comma-joined").not.toContain(",");
    expect(hsts).toContain("max-age=31536000");
    expect(hsts).toContain("includeSubDomains");
    expect(hsts, "Caddy asked for preload; losing it would weaken the live header").toContain("preload");
    // 0 disables it deliberately. The legacy auditor could itself be used to leak data, so the modern
    // advice is to switch it off and rely on the Content-Security-Policy above.
    expect(res.headers.get("x-xss-protection")).toBe("0");
  });

  it("enforces 403 CROSS_SITE_REQUEST on cookie-authenticated writes from foreign Origin while allowing same-origin writes", async () => {
    const prevMode = process.env.AUTH_MODE;
    process.env.AUTH_MODE = "accounts";
    try {
      const password = "correct horse battery staple";
      createUser({
        email: "researcher@lab.example",
        displayName: "Researcher",
        passwordHash: await hashPassword(password),
        role: "member",
        now: Date.now(),
      });

      const loginRes = await fetch(`${harness.baseUrl}/api/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "researcher@lab.example", password }),
      });
      expect(loginRes.status).toBe(200);
      const cookie = loginRes.headers
        .getSetCookie()
        .find((c) => c.startsWith("mse_session="))!
        .split(";")[0];

      // Foreign Origin carrying the session cookie must be rejected by crossSiteWrite.
      const csrfRes = await fetch(`${harness.baseUrl}/api/v1/me/preferences`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          Origin: "https://evil.example",
        },
        body: JSON.stringify({ shareResults: false }),
      });
      expect(csrfRes.status).toBe(403);
      const csrfJson = await csrfRes.json();
      expect(csrfJson.error.code).toBe("CROSS_SITE_REQUEST");

      // Same-host Origin succeeds.
      const okRes = await fetch(`${harness.baseUrl}/api/v1/me/preferences`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          Origin: harness.baseUrl,
        },
        body: JSON.stringify({ shareResults: false }),
      });
      expect(okRes.status).toBe(200);
    } finally {
      restoreEnvVar("AUTH_MODE", prevMode);
    }
  });

  it("redacts malformed JSON bodies containing secret tokens in jsonErrorHandler and preserves custom error codes", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const secretLeakCandidate = "JPF_LIVE_SECRET_TOKEN_DO_NOT_ECHO_987654";
      const badJsonRes = await fetch(`${harness.baseUrl}/api/v1/translate-variant`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${harness.apiToken}`,
        },
        body: `{"japanfoldApiKey":"${secretLeakCandidate}", broken_json`,
      });
      expect(badJsonRes.status).toBe(400);
      const badBodyText = await badJsonRes.text();
      expect(badBodyText).not.toContain(secretLeakCandidate);
      expect(JSON.parse(badBodyText).error).toMatchObject({
        code: "BAD_REQUEST",
        message: "Request body is not valid JSON.",
      });
      const loggedText = JSON.stringify(errSpy.mock.calls);
      expect(loggedText).not.toContain(secretLeakCandidate);

      // Direct unit check for body-parser errors where err.message ITSELF quotes a secret token.
      const quotedSecret = "SECRET_QUOTED_INSIDE_SYNTAX_ERR_MSG_42";
      let capturedReply = "";
      jsonErrorHandler(
        Object.assign(new SyntaxError(`Unexpected token at {"token":"${quotedSecret}"}`), {
          type: "entity.parse.failed",
          status: 400,
          body: `{"token":"${quotedSecret}"}`,
        }),
        {} as any,
        {
          headersSent: false,
          writableEnded: false,
          status() {
            return this;
          },
          json(payload: unknown) {
            capturedReply = JSON.stringify(payload);
            return this;
          },
          end() {},
        } as any,
        (() => {}) as any
      );
      expect(capturedReply).not.toContain(quotedSecret);
      expect(JSON.stringify(errSpy.mock.calls)).not.toContain(quotedSecret);

      // Custom error code & status propagation (kills err.code || "INTERNAL_SERVER_ERROR" mutant).
      const customRes = await fetch(`${harness.baseUrl}/__test/custom-error`);
      expect(customRes.status).toBe(502);
      const customBody = await customRes.json();
      expect(customBody.error.code).toBe("UPSTREAM_GATEWAY_FAILURE");
    } finally {
      errSpy.mockRestore();
    }
  });

  it("terminates partially-streamed responses cleanly when an error occurs after headersSent", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const received = await new Promise<string>((resolve, reject) => {
        http
          .get(`${harness.baseUrl}/__test/mid-stream-error`, (res) => {
            let buf = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => {
              buf += chunk;
            });
            res.on("end", () => resolve(buf));
            res.on("error", reject);
          })
          .on("error", reject);
      });
      expect(received).toContain('{"type":"progress","step":1}');

      // Direct unit check that jsonErrorHandler ONLY calls res.end() when headersSent && !writableEnded.
      const endSpy = vi.fn();
      const statusSpy = vi.fn().mockReturnThis();
      const jsonSpy = vi.fn().mockReturnThis();
      jsonErrorHandler(
        new Error("Normal pre-header failure"),
        {} as any,
        { headersSent: false, writableEnded: false, status: statusSpy, json: jsonSpy, end: endSpy } as any,
        (() => {}) as any
      );
      expect(endSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });
});
