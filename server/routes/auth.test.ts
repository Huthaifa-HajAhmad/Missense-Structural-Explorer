import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import express from "express";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { apiRouter } from "../routes.ts";
import { requestLogger, validateContentType } from "../middleware.ts";
import {
  accountsDb,
  closeAccountsDb,
  createUser,
  deleteSession,
  getAttempt,
  getPasswordHash,
  getUserCredentials,
  hashToken,
  insertAgentToken,
  insertSession,
  putAttempt,
  setPasswordHash,
  updateUser,
} from "../auth/store.ts";
import { hashPassword, verifyPassword } from "../auth/password.ts";
import * as passwordMod from "../auth/password.ts";
import { authEnvironmentProblems, authSettings, defaultAuthMode } from "../auth/config.ts";
import { edgeClientIpMiddleware } from "../express-config.ts";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { encryptSession } from "../utils.ts";

/**
 * WP-A acceptance (doc/COMPUTE_ROUTING_PLAN.md section 7): the password provider end to end, the
 * first-admin setup, throttling, AUTH_MODE gating, CSRF and the agent path, over real HTTP.
 */

const SETUP_SECRET = "setup-secret-for-tests-0123456789";
const API_TOKEN = "test-token-fixed-length-32-chars-ok!";
const PASSWORD = "correct horse battery";

let server: Server;
let base: string;
let defaultPasswordHash = "";
/** The only variables this suite changes; restored key by key rather than by swapping process.env. */
const MUTATED_ENV = [
  "AUTH_MODE",
  "AUTH_PROVIDER",
  "ADMIN_SETUP_SECRET",
  "SESSION_IDLE_HOURS",
  "SESSION_TTL_DAYS",
  "NODE_ENV",
  "ALLOW_LEGACY_AUTH_IN_PRODUCTION",
  "EDGE_SHARED_SECRET",
] as const;
let savedEnv: Partial<Record<(typeof MUTATED_ENV)[number], string | undefined>>;

beforeAll(async () => {
  defaultPasswordHash = await hashPassword(PASSWORD);
  process.env.APP_API_TOKEN = API_TOKEN;
  process.env.APP_SESSION_SECRET = "test-session-secret-fixed-32-chars!";
  const app = express();
  // As in production behind Caddy: Express takes the LAST X-Forwarded-For entry.
  app.set("trust proxy", 1);
  app.use(requestLogger);
  app.use(validateContentType);
  app.use("/api/v1", apiRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  savedEnv = Object.fromEntries(MUTATED_ENV.map((k) => [k, process.env[k]]));
  closeAccountsDb(); // a fresh, empty in-memory workspace per test
  delete process.env.AUTH_MODE;
  delete process.env.ADMIN_SETUP_SECRET;
});

afterEach(() => {
  vi.useRealTimers();
  for (const k of MUTATED_ENV) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

interface Call {
  status: number;
  body: any;
  cookie: string | null;
  headers: Headers;
}

async function call(method: string, path: string, opts: { body?: unknown; cookie?: string | null; headers?: Record<string, string> } = {}): Promise<Call> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  if (opts.cookie) headers.cookie = opts.cookie;
  const res = await fetch(`${base}${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const set = res.headers.getSetCookie().find((c) => c.startsWith("mse_session="));
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, cookie: set ? set.split(";")[0] : null, headers: res.headers };
}

async function seedUser(email: string, role: "admin" | "member" = "member") {
  return createUser({ email, displayName: email.split("@")[0], passwordHash: defaultPasswordHash, role, now: Date.now() });
}

async function signIn(email: string, password = PASSWORD): Promise<string> {
  const r = await call("POST", "/auth/login", { body: { email, password } });
  expect(r.status).toBe(200);
  expect(r.cookie).toBeTruthy();
  return r.cookie as string;
}

describe("first admin through /setup", () => {
  it("does not exist without ADMIN_SETUP_SECRET", async () => {
    // 2026-12-27 (#364): GET /setup was removed. The browser learns the same thing from
    // `setupAvailable` on GET /auth/session, which is the only reader the frontend ever had.
    // Both halves are asserted: the route is gone, and the replacement reports the same state.
    // A 404 alone would not prove the route is gone, because the old handler answered 404 too
    // whenever no setup secret was set; only the catch-all in routes.ts writes "Endpoint ... not found".
    expect((await call("GET", "/setup")).body.error.message).toMatch(/^Endpoint GET .* not found$/);
    expect((await call("GET", "/auth/session")).body).toMatchObject({ setupAvailable: false });
  });

  it("creates exactly one admin with the right secret, then disappears for good", async () => {
    process.env.ADMIN_SETUP_SECRET = SETUP_SECRET;
    expect((await call("GET", "/auth/session")).body).toMatchObject({ setupAvailable: true });
    // Still gone with the secret set, where the old handler would have answered 200 {needed:true}.
    expect((await call("GET", "/setup")).body.error.message).toMatch(/^Endpoint GET .* not found$/);

    const wrong = await call("POST", "/setup", { body: { secret: "nope", email: "owner@lab.org", displayName: "Owner", password: PASSWORD } });
    expect(wrong.status).toBe(401);

    const ok = await call("POST", "/setup", { body: { secret: SETUP_SECRET, email: "Owner@Lab.org", displayName: "Owner", password: PASSWORD } });
    expect(ok.status).toBe(201);
    expect(ok.body.user).toMatchObject({ email: "owner@lab.org", role: "admin" });
    expect(ok.body.user.passwordHash).toBeUndefined();
    expect(ok.cookie).toBeTruthy();

    // Setup has closed for good: the first admin exists (2026-12-27, #364 — see the note above).
    expect((await call("GET", "/auth/session")).body).toMatchObject({ setupAvailable: false });
    const again = await call("POST", "/setup", { body: { secret: SETUP_SECRET, email: "x@lab.org", displayName: "X", password: PASSWORD } });
    expect(again.status).toBe(404);
  });

  it("throttles a guessed secret", async () => {
    process.env.ADMIN_SETUP_SECRET = SETUP_SECRET;
    for (let i = 0; i < 5; i++) {
      await call("POST", "/setup", { body: { secret: `guess-${i}`, email: "o@lab.org", displayName: "O", password: PASSWORD } });
    }
    const locked = await call("POST", "/setup", { body: { secret: SETUP_SECRET, email: "o@lab.org", displayName: "O", password: PASSWORD } });
    expect(locked.status).toBe(429);
  });
});

describe("invite → accept → sign in → me → sign out", () => {
  it("round-trips, and the invite works once", async () => {
    await seedUser("admin@lab.org", "admin");
    const admin = await signIn("admin@lab.org");

    const invite = await call("POST", "/admin/invites", { cookie: admin, body: { email: "new@lab.org" } });
    expect(invite.status).toBe(201);
    expect(invite.body.inviteUrl).toMatch(/\/#invite=[A-Za-z0-9_-]{43}$/);
    const token = invite.body.inviteUrl.split("#invite=")[1];

    expect((await call("POST", "/auth/invite-info", { body: { token } })).body).toEqual({ email: "new@lab.org", role: "member" });

    const short = await call("POST", "/auth/accept-invite", { body: { token, password: "short", displayName: "New" } });
    expect(short.status).toBe(400);
    expect(short.body.error.message).toMatch(/at least 12/);

    const accepted = await call("POST", "/auth/accept-invite", { body: { token, password: PASSWORD, displayName: "New Person" } });
    expect(accepted.status).toBe(201);
    expect(accepted.body.user).toMatchObject({ email: "new@lab.org", displayName: "New Person", role: "member" });
    expect((await call("POST", "/auth/accept-invite", { body: { token, password: PASSWORD, displayName: "Again" } })).status).toBe(404);

    const cookie = await signIn("new@lab.org");
    const me = await call("GET", "/auth/me", { cookie });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ user: { email: "new@lab.org" }, mode: "legacy", quota: { queuedPerUser: 25, serverSecondsPerDay: null } });

    expect((await call("POST", "/auth/logout", { cookie, body: {} })).status).toBe(204);
    expect((await call("GET", "/auth/me", { cookie })).status).toBe(401);
  });

  it("refuses an invite for an existing account without burning it", async () => {
    await seedUser("admin@lab.org", "admin");
    const admin = await signIn("admin@lab.org");
    expect((await call("POST", "/admin/invites", { cookie: admin, body: { email: "admin@lab.org" } })).status).toBe(409);
  });
});

describe("sign-in protection", () => {
  it("an unknown email is indistinguishable from a wrong password", async () => {
    await seedUser("real@lab.org");
    const wrong = await call("POST", "/auth/login", { body: { email: "real@lab.org", password: "wrong password!!" } });
    const unknown = await call("POST", "/auth/login", { body: { email: "ghost@lab.org", password: "wrong password!!" } });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(unknown.body.error.code).toBe(wrong.body.error.code);
    expect(unknown.body.error.message).toBe(wrong.body.error.message);
  });

  it("locks an account after 5 failures, even for the right password", async () => {
    await seedUser("real@lab.org");
    for (let i = 0; i < 5; i++) await call("POST", "/auth/login", { body: { email: "real@lab.org", password: `wrong-password-${i}` } });
    const locked = await call("POST", "/auth/login", { body: { email: "real@lab.org", password: PASSWORD } });
    expect(locked.status).toBe(429);
    expect(locked.body.error.message).toMatch(/Try again in 15 minutes/);
  }, 20_000);

  it("a forged X-Forwarded-For cannot dodge the address limit", async () => {
    // Caddy appends the real address last; the attacker controls only the entries before it.
    for (let i = 0; i < 20; i++) {
      await call("POST", "/auth/login", {
        body: { email: `target${i}@lab.org`, password: "guess-guess-guess" },
        headers: { "x-forwarded-for": `10.0.0.${i}, 203.0.113.7` },
      });
    }
    const next = await call("POST", "/auth/login", {
      body: { email: "fresh@lab.org", password: "guess-guess-guess" },
      headers: { "x-forwarded-for": "198.51.100.99, 203.0.113.7" },
    });
    expect(next.status).toBe(429);
  }, 30_000);

  it("never logs a password", async () => {
    await seedUser("real@lab.org");
    const log = vi.spyOn(console, "log");
    const secret = "do-not-log-this-password";
    await call("POST", "/auth/login", { body: { email: "real@lab.org", password: secret } });
    await signIn("real@lab.org");
    const printed = log.mock.calls.flat().join(" ");
    log.mockRestore();
    expect(printed).not.toContain(secret);
    expect(printed).not.toContain(PASSWORD);
  });

  it("caps 60 parallel wrong password guesses at 5 checked attempts", async () => {
    await seedUser("burst@lab.org");
    const spy = vi.spyOn(passwordMod, "verifyPassword");
    try {
      const results = await Promise.all(
        Array.from({ length: 60 }, (_, i) =>
          call("POST", "/auth/login", {
            body: { email: "burst@lab.org", password: `wrong-guess-${i}` },
            headers: { "x-forwarded-for": `198.51.100.${i + 1}` },
          }),
        ),
      );
      const checked = results.filter((r) => r.status === 401).length;
      const locked = results.filter((r) => r.status === 429).length;
      expect(checked).toBeLessThanOrEqual(5);
      expect(locked).toBe(60 - checked);
      expect(spy.mock.calls.length).toBeLessThanOrEqual(5);
    } finally {
      spy.mockRestore();
    }
  }, 30_000);

  it("lets two parallel correct sign-ins succeed without adding to or clearing the address counter", async () => {
    await seedUser("alice@lab.org");
    const ip = "203.0.113.55";
    putAttempt(`ip:${ip}`, 3, Date.now(), null);
    const [r1, r2] = await Promise.all([
      call("POST", "/auth/login", { body: { email: "alice@lab.org", password: PASSWORD }, headers: { "x-forwarded-for": ip } }),
      call("POST", "/auth/login", { body: { email: "alice@lab.org", password: PASSWORD }, headers: { "x-forwarded-for": ip } }),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(getAttempt(`ip:${ip}`)?.count).toBe(3);
    expect(getAttempt("email:alice@lab.org")).toBeNull();
  }, 20_000);

  it("caps parallel wrong guesses on /auth/change-password and /setup at 5", async () => {
    await seedUser("cp@lab.org");
    const cookie = await signIn("cp@lab.org");
    const cpResults = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        call("POST", "/auth/change-password", {
          cookie,
          body: { current: `wrong-curr-${i}`, next: "a new long password" },
          headers: { "x-forwarded-for": `198.51.100.${i + 20}` },
        }),
      ),
    );
    expect(cpResults.filter((r) => r.status === 401).length).toBeLessThanOrEqual(5);
    expect(cpResults.filter((r) => r.status === 429).length).toBeGreaterThanOrEqual(7);

    closeAccountsDb();
    process.env.ADMIN_SETUP_SECRET = SETUP_SECRET;
    const setupResults = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        call("POST", "/setup", {
          body: { secret: `wrong-secret-${i}`, email: "a@lab.org", displayName: "A", password: PASSWORD },
          headers: { "x-forwarded-for": "203.0.113.88" },
        }),
      ),
    );
    expect(setupResults.filter((r) => r.status === 401).length).toBeLessThanOrEqual(5);
    expect(setupResults.filter((r) => r.status === 429).length).toBeGreaterThanOrEqual(7);
  }, 30_000);
});

describe("edge client IP middleware", () => {
  const EDGE_SECRET = "edge-shared-secret-value-0123456789abcdef";

  async function probe(headers: Record<string, string>) {
    const app = express();
    app.set("trust proxy", 1);
    app.use(edgeClientIpMiddleware);
    app.get("/probe", (req, res) => {
      res.json({
        ip: req.ip,
        edgeAuth: req.headers["x-edge-auth"] ?? null,
        edgeClientIp: req.headers["x-edge-client-ip"] ?? null,
      });
    });
    const s = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
    });
    try {
      const r = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/probe`, { headers });
      return r.json() as Promise<{ ip: string; edgeAuth: string | null; edgeClientIp: string | null }>;
    } finally {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  }

  it("trusts X-Edge-Client-IP only with the right secret and valid IP, and always strips both headers", async () => {
    process.env.EDGE_SHARED_SECRET = EDGE_SECRET;
    const ok = await probe({
      "x-forwarded-for": "172.70.1.1",
      "x-edge-auth": EDGE_SECRET,
      "x-edge-client-ip": "203.0.113.42",
    });
    expect(ok).toEqual({ ip: "203.0.113.42", edgeAuth: null, edgeClientIp: null });

    const wrong = await probe({
      "x-forwarded-for": "172.70.1.1",
      "x-edge-auth": "wrong-secret",
      "x-edge-client-ip": "203.0.113.42",
    });
    expect(wrong).toEqual({ ip: "172.70.1.1", edgeAuth: null, edgeClientIp: null });

    const forged = await probe({
      "x-forwarded-for": "172.70.1.1",
      "x-edge-auth": EDGE_SECRET,
      "x-edge-client-ip": "1.2.3.4, 5.6.7.8",
    });
    expect(forged).toEqual({ ip: "172.70.1.1", edgeAuth: null, edgeClientIp: null });

    delete process.env.EDGE_SHARED_SECRET;
    const unset = await probe({
      "x-forwarded-for": "172.70.1.1",
      "x-edge-auth": EDGE_SECRET,
      "x-edge-client-ip": "203.0.113.42",
    });
    expect(unset).toEqual({ ip: "172.70.1.1", edgeAuth: null, edgeClientIp: null });
  });

  it("refuses a short EDGE_SHARED_SECRET at startup", () => {
    process.env.EDGE_SHARED_SECRET = "too-short";
    expect(authEnvironmentProblems().some((p) => p.includes("EDGE_SHARED_SECRET"))).toBe(true);
    process.env.EDGE_SHARED_SECRET = EDGE_SECRET;
    expect(authEnvironmentProblems()).toEqual([]);
  });
});

describe("token check before hashing and scrypt concurrency cap", () => {
  it("rejects invalid invite and reset tokens with 404 without calling hashPassword", async () => {
    const spy = vi.spyOn(passwordMod, "hashPassword");
    try {
      const badInvite = await call("POST", "/auth/accept-invite", {
        body: { token: "nonexistent-invite-token-123456", displayName: "No One", password: "a valid long password" },
      });
      expect(badInvite.status).toBe(404);
      expect(badInvite.body.error.code).toBe("INVITE_INVALID");

      const badReset = await call("POST", "/auth/reset", {
        body: { token: "nonexistent-reset-token-123456", password: "a valid long password" },
      });
      expect(badReset.status).toBe(404);
      expect(badReset.body.error.code).toBe("RESET_INVALID");
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("caps concurrent crypto.scrypt calls at 2", async () => {
    let inFlight = 0;
    let peak = 0;
    const origScrypt = crypto.scrypt;
    const spy = vi.spyOn(crypto, "scrypt").mockImplementation(((...args: any[]) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      const cb = args[args.length - 1];
      setTimeout(() => {
        inFlight--;
        cb(null, Buffer.alloc(64, 1));
      }, 25);
    }) as any);
    try {
      const results = await Promise.all(Array.from({ length: 6 }, (_, i) => hashPassword(`pw-number-${i}-long-enough`)));
      expect(results).toHaveLength(6);
      expect(peak).toBeLessThanOrEqual(2);
    } finally {
      spy.mockImplementation(origScrypt as any);
      spy.mockRestore();
    }
  });
});

describe("admin controls", () => {
  it("a disabled user's cookie stops working on the next request", async () => {
    await seedUser("admin@lab.org", "admin");
    const member = await seedUser("m@lab.org");
    const admin = await signIn("admin@lab.org");
    const cookie = await signIn("m@lab.org");
    expect((await call("GET", "/auth/me", { cookie })).status).toBe(200);
    expect((await call("PATCH", `/admin/users/${member.id}`, { cookie: admin, body: { status: "disabled" } })).status).toBe(200);
    expect((await call("GET", "/auth/me", { cookie })).status).toBe(401);
    expect((await call("POST", "/auth/login", { body: { email: "m@lab.org", password: PASSWORD } })).status).toBe(401);
  });

  it("a reset link works once and signs out the user's other sessions", async () => {
    await seedUser("admin@lab.org", "admin");
    const member = await seedUser("m@lab.org");
    const admin = await signIn("admin@lab.org");
    const oldSession = await signIn("m@lab.org");

    const link = await call("POST", `/admin/users/${member.id}/reset-link`, { cookie: admin, body: {} });
    expect(link.status).toBe(201);
    const token = link.body.resetUrl.split("#reset=")[1];

    const reset = await call("POST", "/auth/reset", { body: { token, password: "a brand new password" } });
    expect(reset.status).toBe(200);
    expect(reset.cookie).toBeTruthy();
    expect((await call("GET", "/auth/me", { cookie: oldSession })).status).toBe(401);
    expect((await call("POST", "/auth/reset", { body: { token, password: "another new password" } })).status).toBe(404);
    expect((await call("POST", "/auth/login", { body: { email: "m@lab.org", password: "a brand new password" } })).status).toBe(200);
  });

  it("a reset link is not used up by a disabled account, and works once the account is enabled again", async () => {
    await seedUser("admin@lab.org", "admin");
    const member = await seedUser("m@lab.org");
    const admin = await signIn("admin@lab.org");
    const link = await call("POST", `/admin/users/${member.id}/reset-link`, { cookie: admin, body: {} });
    const token = link.body.resetUrl.split("#reset=")[1];

    updateUser(member.id, { status: "disabled" });
    expect((await call("POST", "/auth/reset", { body: { token, password: "a brand new password" } })).status).toBe(404);

    updateUser(member.id, { status: "active" });
    expect((await call("POST", "/auth/reset", { body: { token, password: "a brand new password" } })).status).toBe(200);
  });

  it("an expired reset link is refused", async () => {
    await seedUser("admin@lab.org", "admin");
    const member = await seedUser("m@lab.org");
    const admin = await signIn("admin@lab.org");
    const link = await call("POST", `/admin/users/${member.id}/reset-link`, { cookie: admin, body: {} });
    const token = link.body.resetUrl.split("#reset=")[1];
    vi.useFakeTimers({ now: Date.now() + 24 * 60 * 60 * 1000 + 1000, toFake: ["Date"] });
    try {
      expect((await call("POST", "/auth/reset", { body: { token, password: "a brand new password" } })).status).toBe(404);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the last active admin cannot be demoted or disabled", async () => {
    const owner = await seedUser("admin@lab.org", "admin");
    const admin = await signIn("admin@lab.org");
    const r = await call("PATCH", `/admin/users/${owner.id}`, { cookie: admin, body: { role: "member" } });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("LAST_ADMIN");
  });

  it("a member cannot use admin routes; a signed-out visitor is told to sign in", async () => {
    await seedUser("m@lab.org");
    const cookie = await signIn("m@lab.org");
    expect((await call("GET", "/admin/users", { cookie })).status).toBe(403);
    expect((await call("GET", "/admin/users")).status).toBe(401);
  });

  it("preferences round-trip and reject unknown fields", async () => {
    await seedUser("m@lab.org");
    const cookie = await signIn("m@lab.org");
    expect((await call("PUT", "/me/preferences", { cookie, body: { placementPref: "my_machine", shareResults: false } })).body).toEqual({
      placementPref: "my_machine",
      shareResults: false,
    });
    expect((await call("PUT", "/me/preferences", { cookie, body: { role: "admin" } })).status).toBe(400);
    expect(getUserCredentials("m@lab.org")?.user.role).toBe("member");

    // 2026-12-27 (#364): the read side was removed; nothing ever called it. Asserted here rather than
    // in public-endpoints.test.ts because `/me/*` needs a session: without the cookie the sign-in guard
    // answers 401 before the router reaches its catch-all, which is the only thing that writes this message.
    const removedRead = await call("GET", "/me/preferences", { cookie });
    expect(removedRead.status).toBe(404);
    expect(removedRead.body.error.message).toMatch(/^Endpoint GET .* not found$/);
  });
});

describe("AUTH_MODE gating", () => {
  // A cheap write behind the shared-token layer today: it answers 400 for an empty body once past auth.
  const WRITE = "/session/refresh";

  it("legacy (default): behaviour is unchanged", async () => {
    expect((await call("POST", WRITE, { body: {} })).status).toBe(400);
    expect((await call("GET", "/health")).status).not.toBe(401);
  });

  it("hybrid: a write needs a user or the legacy token", async () => {
    process.env.AUTH_MODE = "hybrid";
    expect((await call("POST", WRITE, { body: {} })).body.error.code).toBe("SIGN_IN_REQUIRED");
    expect((await call("POST", WRITE, { body: {}, headers: { authorization: `Bearer ${API_TOKEN}` } })).status).toBe(400);
  });

  it("accounts: anonymous and legacy-token writes are refused; reads and health still work", async () => {
    process.env.AUTH_MODE = "accounts";
    await seedUser("m@lab.org");
    expect((await call("POST", WRITE, { body: {} })).status).toBe(401);
    expect((await call("POST", "/generate-mutant", { body: {} })).body.error.code).toBe("SIGN_IN_REQUIRED");
    expect((await call("POST", "/thermompnn-submit", { body: {} })).body.error.code).toBe("SIGN_IN_REQUIRED");
    expect((await call("POST", "/pocket-finder", { body: {} })).body.error.code).toBe("SIGN_IN_REQUIRED");
    expect((await call("POST", "/analyze-variant", { body: {} })).body.error.code).toBe("SIGN_IN_REQUIRED");
    expect((await call("POST", WRITE, { body: {}, headers: { authorization: `Bearer ${API_TOKEN}` } })).status).toBe(401);
    expect((await call("GET", "/health")).status).not.toBe(401);
    const cookie = await signIn("m@lab.org");
    expect((await call("POST", WRITE, { body: {}, cookie })).status).toBe(400);
  });

  /**
   * Live telemetry reads, gated by `requireSignInWhenAccountsOn`. `/diagnostics`, `/capabilities` and
   * `/sidecar-health` report what this server is doing right now: per-cache entry counts, how long the
   * event loop was blocked, how many variant runs have happened, whether the audit log is failing, and
   * which optional engines and API keys the deployment holds.
   *
   * Only `accounts` closes them, because only there is a signed-out visitor shown the sign-in page
   * instead of the app. `legacy` and `hybrid` promise "reading: anyone" in doc/ACCOUNTS.md, and in both
   * a signed-out browser draws its service rail from these answers without sending any token.
   */
  const TELEMETRY = ["/diagnostics", "/capabilities", "/sidecar-health"];

  it("accounts: live telemetry reads need a signed-in reader or the service token", async () => {
    process.env.AUTH_MODE = "accounts";
    await seedUser("m@lab.org");
    for (const path of TELEMETRY) {
      const r = await call("GET", path);
      expect(r.status, `${path} read anonymously`).toBe(401);
      expect(r.body.error.code, path).toBe("SIGN_IN_REQUIRED");
    }
    // The owner's uptime monitor, `curl` and `npm run test:canary:live` all carry the legacy token.
    for (const path of TELEMETRY) {
      const r = await call("GET", path, { headers: { authorization: `Bearer ${API_TOKEN}` } });
      expect(r.status, `${path} with the service token`).not.toBe(401);
    }
    const cookie = await signIn("m@lab.org");
    expect((await call("GET", "/diagnostics", { cookie })).status, "a signed-in reader").not.toBe(401);
    for (const path of ["/health", "/version"]) {
      expect((await call("GET", path)).status, `${path} is never gated`).not.toBe(401);
    }
  });

  it("hybrid: a signed-out visitor still reads live telemetry, because hybrid promises reading to anyone", async () => {
    process.env.AUTH_MODE = "hybrid";
    for (const path of TELEMETRY) {
      expect((await call("GET", path)).status, `${path} in hybrid`).not.toBe(401);
    }
  });

  it("legacy: the same reads stay anonymous, because the browser holds no token there", async () => {
    process.env.AUTH_MODE = "legacy";
    for (const path of TELEMETRY) {
      expect((await call("GET", path)).status, `${path} in legacy`).not.toBe(401);
    }
  });

  /**
   * Expensive and external-egress GET routes guarded by `requireSignInWhenAccountsOn` (#358).
   * Closed in `accounts` mode (signed-in reader or APP_API_TOKEN service principal required);
   * open in `hybrid` and `legacy` modes where signed-out visitors read the app.
   */
  const DATA_READS = [
    "/evidence-context/PAH",
    "/evidence-context/PAH/hotspots",
    "/literature/PAH",
    "/pdb/P00439",
    "/pdb/entry/2PAH",
    "/alphafold-pdb/P00439",
    "/homologs/P00439",
    "/sequence/P00439",
    "/foldx-job/test-id",
    "/pocket-job/test-id",
    "/remote-submissions/00000000-0000-4000-8000-000000000000",
  ];

  it("accounts: expensive data GET routes require a signed-in reader or the service token (#358)", async () => {
    process.env.AUTH_MODE = "accounts";
    await seedUser("m@lab.org");
    for (const path of DATA_READS) {
      const r = await call("GET", path);
      expect(r.status, `${path} read anonymously`).toBe(401);
      expect(r.body.error.code, path).toBe("SIGN_IN_REQUIRED");
    }
    // Check one representative route with service token and signed-in cookie (non-401 proves guard passed).
    expect((await call("GET", "/foldx-job/test-id", { headers: { authorization: `Bearer ${API_TOKEN}` } })).status).not.toBe(401);
    const cookie = await signIn("m@lab.org");
    expect((await call("GET", "/pocket-job/test-id", { cookie })).status).not.toBe(401);
    // Reject before hotspotLimiter (max 20) runs; only the global apiLimiter (max 120) header is set.
    const hotspots = await call("GET", "/evidence-context/PAH/hotspots");
    expect(hotspots.status).toBe(401);
    expect(hotspots.headers.get("ratelimit-limit")).toBe("120");
    // Auth bootstrap, health, version and OpenAPI docs remain anonymous in accounts mode.
    for (const path of ["/health", "/version", "/auth/session", "/openapi.json", "/docs"]) {
      expect((await call("GET", path)).status, `${path} stays anonymous`).not.toBe(401);
    }
    // /auth/me still enforces its own user-only 401 contract (not the data-read guard).
    const me = await call("GET", "/auth/me");
    expect(me.status).toBe(401);
  });

  it("hybrid and legacy: data GET routes remain readable without sign-in (#358)", async () => {
    for (const mode of ["hybrid", "legacy"] as const) {
      process.env.AUTH_MODE = mode;
      expect((await call("GET", "/foldx-job/test-id")).status, `${mode} foldx-job`).not.toBe(401);
      expect((await call("GET", "/pocket-job/test-id")).status, `${mode} pocket-job`).not.toBe(401);
      expect((await call("GET", "/remote-submissions/00000000-0000-4000-8000-000000000000")).status, `${mode} remote-submissions`).not.toBe(401);
      expect((await call("GET", "/pdb")).status, `${mode} pdb`).not.toBe(401);
      expect((await call("GET", "/homologs")).status, `${mode} homologs`).not.toBe(401);
    }
  });

  it("a Gemini session id is a key carrier, not a login: it never authorises a write once sign-in is on", async () => {
    const sessionId = encryptSession({ apiKey: "AIza-test-key-0123456789", expiresAt: Date.now() + 60_000 }, process.env.APP_SESSION_SECRET!);
    const headers = { "x-gemini-session-id": sessionId };
    // A write route that is not public, so the APP_API_TOKEN check really applies to it.
    const PROTECTED_WRITE = "/ppi/binding-shift";
    for (const mode of ["hybrid", "accounts"]) {
      process.env.AUTH_MODE = mode;
      const r = await call("POST", PROTECTED_WRITE, { body: {}, headers });
      expect(r.status, `${mode} must refuse a session-only write`).toBe(401);
      expect(r.body.error.code).toBe("SIGN_IN_REQUIRED");
    }
    // legacy is the open mode by design: the browser has no APP_API_TOKEN, so the session is its pass.
    process.env.AUTH_MODE = "legacy";
    expect((await call("POST", PROTECTED_WRITE, { body: {} })).status).toBe(401);
    expect((await call("POST", PROTECTED_WRITE, { body: {}, headers })).status).not.toBe(401);
  });

  it("a cookie-authenticated write from another site is refused", async () => {
    await seedUser("m@lab.org");
    const cookie = await signIn("m@lab.org");
    const r = await call("POST", WRITE, { body: {}, cookie, headers: { origin: "https://evil.duckdns.org" } });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe("CROSS_SITE_REQUEST");
  });

  it("/agent/* accepts only an agent token: a user cookie is neither required nor sufficient", async () => {
    await seedUser("m@lab.org");
    const cookie = await signIn("m@lab.org");
    expect((await call("POST", "/agent/claim", { body: {}, cookie })).body.error.code).toBe("AGENT_TOKEN_REQUIRED");
    expect((await call("POST", "/agent/claim", { body: {}, headers: { authorization: `Bearer ${API_TOKEN}` } })).status).toBe(401);
  });
});

describe("what the browser reads at start-up, and pending invites", () => {
  it("/auth/session never 401s: it reports the mode, setup availability and who is signed in", async () => {
    process.env.ADMIN_SETUP_SECRET = SETUP_SECRET;
    process.env.AUTH_MODE = "accounts";
    expect((await call("GET", "/auth/session")).body).toEqual({ mode: "accounts", provider: "password", user: null, setupAvailable: true, accountsExist: false });
    await seedUser("m@lab.org");
    const cookie = await signIn("m@lab.org");
    const s = await call("GET", "/auth/session", { cookie });
    expect(s.status).toBe(200);
    expect(s.body).toMatchObject({ setupAvailable: false, accountsExist: true, user: { email: "m@lab.org" } });
  });

  it("accepting an invite counts as signing in", async () => {
    await seedUser("admin@lab.org", "admin");
    const admin = await signIn("admin@lab.org");
    const token = (await call("POST", "/admin/invites", { cookie: admin, body: { email: "n@lab.org" } })).body.inviteUrl.split("#invite=")[1];
    const accepted = await call("POST", "/auth/accept-invite", { body: { token, password: PASSWORD, displayName: "N" } });
    expect(accepted.body.user.lastLoginAt).toEqual(expect.any(Number));
  });

  it("lists pending invites, replaces an older one for the same address, and withdraws", async () => {
    await seedUser("admin@lab.org", "admin");
    const admin = await signIn("admin@lab.org");
    const first = (await call("POST", "/admin/invites", { cookie: admin, body: { email: "p@lab.org" } })).body.inviteUrl.split("#invite=")[1];
    await call("POST", "/admin/invites", { cookie: admin, body: { email: "p@lab.org", role: "admin" } });
    const list = await call("GET", "/admin/invites", { cookie: admin });
    expect(list.body.invites).toHaveLength(1);
    expect(list.body.invites[0]).toMatchObject({ email: "p@lab.org", role: "admin" });
    // Only the newest link works.
    expect((await call("POST", "/auth/invite-info", { body: { token: first } })).status).toBe(404);
    expect((await call("DELETE", `/admin/invites/${list.body.invites[0].id}`, { cookie: admin })).status).toBe(204);
    expect((await call("GET", "/admin/invites", { cookie: admin })).body.invites).toEqual([]);
    expect((await call("DELETE", `/admin/invites/${list.body.invites[0].id}`, { cookie: admin })).status).toBe(404);
  });
});

describe("sessions end when they should", () => {

  it("an idle session ends after SESSION_IDLE_HOURS, an active one does not", async () => {
    await seedUser("m@lab.org");
    const cookie = await signIn("m@lab.org");
    const start = Date.now();
    vi.useFakeTimers({ now: start + 23 * 3_600_000, toFake: ["Date"] });
    expect((await call("GET", "/auth/me", { cookie })).status).toBe(200); // also refreshes last_seen
    vi.useFakeTimers({ now: start + 23 * 3_600_000 + 25 * 3_600_000, toFake: ["Date"] });
    expect((await call("GET", "/auth/me", { cookie })).status).toBe(401);
  });

  it("a session ends after SESSION_TTL_DAYS even when used every day", async () => {
    await seedUser("m@lab.org");
    const cookie = await signIn("m@lab.org");
    const start = Date.now();
    // Used every 12 hours: never idle, so only the 14-day absolute limit can end it.
    for (let half = 1; half <= 27; half++) {
      vi.useFakeTimers({ now: start + half * 43_200_000, toFake: ["Date"] });
      expect((await call("GET", "/auth/me", { cookie })).status).toBe(200);
    }
    vi.useFakeTimers({ now: start + 14 * 86_400_000 + 60_000, toFake: ["Date"] });
    expect((await call("GET", "/auth/me", { cookie })).status).toBe(401);
  }, 20_000);

  it("a disabled account's session stops working even if its row was not deleted", async () => {
    const member = await seedUser("m@lab.org");
    const cookie = await signIn("m@lab.org");
    updateUser(member.id, { status: "disabled" }); // store-level: sessions left in place on purpose
    expect((await call("GET", "/auth/me", { cookie })).status).toBe(401);
  });

});

describe("change password", () => {
  it("keeps this browser signed in, signs out the others, and refuses a wrong or weak password", async () => {
    await seedUser("m@lab.org");
    const here = await signIn("m@lab.org");
    const elsewhere = await signIn("m@lab.org");
    expect((await call("POST", "/auth/change-password", { cookie: here, body: { current: "wrong password!!", next: "a new long password" } })).status).toBe(401);
    expect((await call("POST", "/auth/change-password", { cookie: here, body: { current: PASSWORD, next: "short" } })).status).toBe(400);
    expect((await call("POST", "/auth/change-password", { cookie: here, body: { current: PASSWORD, next: "a new long password" } })).status).toBe(204);
    expect((await call("GET", "/auth/me", { cookie: here })).status).toBe(200);
    expect((await call("GET", "/auth/me", { cookie: elsewhere })).status).toBe(401);
    expect((await call("POST", "/auth/login", { body: { email: "m@lab.org", password: "a new long password" } })).status).toBe(200);
  });

  it("throttles guesses at the current password, like sign-in", async () => {
    await seedUser("m@lab.org");
    const cookie = await signIn("m@lab.org");
    for (let i = 0; i < 5; i++) {
      await call("POST", "/auth/change-password", { cookie, body: { current: `guess-number-${i}`, next: "a new long password" } });
    }
    const locked = await call("POST", "/auth/change-password", { cookie, body: { current: PASSWORD, next: "a new long password" } });
    expect(locked.status).toBe(429);
  }, 20_000);
});

describe("fixes from review", () => {
  it("a stored hash that is damaged never verifies (fail closed)", async () => {
    for (const bad of ["scrypt$32768$8$1$c2FsdA==$", "scrypt$32768$8$1$c2FsdA==$!!!!", "scrypt$0$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAA", "", "bcrypt$x"]) {
      expect(await verifyPassword("literally anything", bad)).toBe(false);
    }
    expect(await verifyPassword(PASSWORD, await hashPassword(PASSWORD))).toBe(true);
  });

  it("a reset link lifts a sign-in lockout", async () => {
    await seedUser("admin@lab.org", "admin");
    const member = await seedUser("m@lab.org");
    const admin = await signIn("admin@lab.org");
    for (let i = 0; i < 5; i++) await call("POST", "/auth/login", { body: { email: "m@lab.org", password: `wrong-password-${i}` } });
    expect((await call("POST", "/auth/login", { body: { email: "m@lab.org", password: PASSWORD } })).status).toBe(429);
    const token = (await call("POST", `/admin/users/${member.id}/reset-link`, { cookie: admin, body: {} })).body.resetUrl.split("#reset=")[1];
    expect((await call("POST", "/auth/reset", { body: { token, password: "a brand new password" } })).status).toBe(200);
    expect((await call("POST", "/auth/login", { body: { email: "m@lab.org", password: "a brand new password" } })).status).toBe(200);
  }, 20_000);

  it("path case does not loosen the agent rule: /Agent/claim is agent-only too", async () => {
    process.env.AUTH_MODE = "accounts";
    await seedUser("m@lab.org");
    const cookie = await signIn("m@lab.org");
    expect((await call("POST", "/Agent/claim", { body: {}, cookie })).body.error.code).toBe("AGENT_TOKEN_REQUIRED");
    expect((await call("POST", "/AGENT/claim", { body: {}, headers: { authorization: `Bearer ${API_TOKEN}` } })).body.error.code).toBe("AGENT_TOKEN_REQUIRED");
  });

  it("pairing (/agent/pair) is a signed-in person's request, not an agent's", async () => {
    await seedUser("m@lab.org");
    const cookie = await signIn("m@lab.org");
    // The agent-only rule lets the signed-in person through, and the route hands them a pairing code.
    expect((await call("POST", "/agent/pair", { body: {}, cookie })).status).toBe(201);
  });
});

describe("startup validation", () => {
  it("refuses an unknown mode and the unbuilt Cloudflare provider", () => {
    process.env.AUTH_MODE = "open";
    process.env.AUTH_PROVIDER = "cloudflare-access";
    const problems = authEnvironmentProblems();
    expect(problems.some((p) => p.includes("AUTH_MODE"))).toBe(true);
    expect(problems.some((p) => p.includes("not implemented"))).toBe(true);
    process.env.AUTH_MODE = "legacy";
    process.env.AUTH_PROVIDER = "password";
    expect(authEnvironmentProblems()).toEqual([]);
  });

  it("defaults unset AUTH_MODE to accounts in production and refuses legacy without explicit break-glass", () => {
    expect(defaultAuthMode("development")).toBe("legacy");
    expect(defaultAuthMode("test")).toBe("legacy");
    expect(defaultAuthMode("production")).toBe("accounts");

    process.env.NODE_ENV = "production";
    delete process.env.AUTH_MODE;
    delete process.env.ALLOW_LEGACY_AUTH_IN_PRODUCTION;
    expect(authSettings().mode).toBe("accounts");
    expect(authEnvironmentProblems()).toEqual([]);

    process.env.AUTH_MODE = "hybrid";
    expect(authEnvironmentProblems()).toEqual([]);

    process.env.AUTH_MODE = "legacy";
    const legacyProblems = authEnvironmentProblems();
    expect(legacyProblems).toHaveLength(1);
    expect(legacyProblems[0]).toContain("AUTH_MODE=legacy");
    expect(legacyProblems[0]).toContain("ALLOW_LEGACY_AUTH_IN_PRODUCTION=true");

    process.env.ALLOW_LEGACY_AUTH_IN_PRODUCTION = "true";
    expect(authEnvironmentProblems()).toEqual([]);
  });
});

describe("admin sign-out and compute ceilings", () => {
  it("revokes active user sessions via POST /admin/users/:id/sign-out and 404s unknown ids", async () => {
    process.env.AUTH_MODE = "accounts";
    await seedUser("admin@lab.org", "admin");
    const member = await seedUser("member@lab.org", "member");
    const adminCookie = await signIn("admin@lab.org");
    const memberCookie = await signIn("member@lab.org");

    expect((await call("GET", "/auth/me", { cookie: memberCookie })).status).toBe(200);
    expect((await call("POST", `/admin/users/${member.id}/sign-out`, { cookie: memberCookie, body: {} })).status).toBe(403);
    expect((await call("POST", "/admin/users/nonexistent-user/sign-out", { cookie: adminCookie, body: {} })).status).toBe(404);
    expect((await call("POST", `/admin/users/${member.id}/sign-out`, { cookie: adminCookie, body: {} })).status).toBe(204);
    expect((await call("GET", "/auth/me", { cookie: memberCookie })).status).toBe(401);
  });

  it("exposes and resets compute OOM ceilings only for admins", async () => {
    process.env.AUTH_MODE = "accounts";
    await seedUser("admin@lab.org", "admin");
    await seedUser("member@lab.org", "member");
    const adminCookie = await signIn("admin@lab.org");
    const memberCookie = await signIn("member@lab.org");

    expect((await call("GET", "/admin/compute/ceilings", { cookie: memberCookie })).status).toBe(403);
    expect((await call("DELETE", "/admin/compute/ceilings", { cookie: memberCookie })).status).toBe(403);

    const getRes = await call("GET", "/admin/compute/ceilings", { cookie: adminCookie });
    expect(getRes.status).toBe(200);
    expect(getRes.body).toEqual({ enforced: false, ceilings: [] });

    const delRes = await call("DELETE", "/admin/compute/ceilings", { cookie: adminCookie });
    expect(delRes.status).toBe(200);
    expect(typeof delRes.body.removed).toBe("number");
  });
});

describe("post-scrypt CAS transactions and 1-SQL principal JOIN (S2-2A)", () => {
  function spyAccountsSql() {
    const db = accountsDb();
    const prepared: string[] = [];
    const executed: string[] = [];
    const origPrepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      prepared.push(sql);
      const stmt = origPrepare(sql);
      for (const method of ["get", "all", "run"] as const) {
        const orig = stmt[method].bind(stmt);
        (stmt as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
          executed.push(sql);
          return (orig as (...a: unknown[]) => unknown)(...args);
        };
      }
      return stmt;
    }) as typeof db.prepare);
    return {
      prepared,
      executed,
      reset() {
        prepared.length = 0;
        executed.length = 0;
      },
      restore() {
        spy.mockRestore();
      },
    };
  }

  it("R-01: /auth/change-password refuses to clobber a concurrent password reset or delete its new session", async () => {
    await seedUser("admin@lab.org", "admin");
    const alice = await seedUser("alice@lab.org");
    const adminCookie = await signIn("admin@lab.org");
    const hereCookie = await signIn("alice@lab.org");
    const resetLink = await call("POST", `/admin/users/${alice.id}/reset-link`, { cookie: adminCookie, body: {} });
    const resetToken = resetLink.body.resetUrl.split("#reset=")[1];
    const concurrentPassword = "concurrent reset password 123";
    let resetCookie: string | null = null;

    const realHash = passwordMod.hashPassword;
    let intercepted = false;
    const spy = vi.spyOn(passwordMod, "hashPassword").mockImplementation(async (pw: string) => {
      const hashed = await realHash(pw);
      if (!intercepted && pw === "stale change-password next") {
        intercepted = true;
        const resetRes = await call("POST", "/auth/reset", { body: { token: resetToken, password: concurrentPassword } });
        expect(resetRes.status).toBe(200);
        resetCookie = resetRes.cookie;
      }
      return hashed;
    });
    try {
      const cp = await call("POST", "/auth/change-password", {
        cookie: hereCookie,
        body: { current: PASSWORD, next: "stale change-password next" },
      });
      expect(cp.status).toBe(401);
      expect(cp.body.error.code).toBe("INVALID_CREDENTIALS");
      expect(resetCookie).toBeTruthy();
      expect((await call("GET", "/auth/me", { cookie: resetCookie })).status).toBe(200);
      expect((await call("POST", "/auth/login", { body: { email: "alice@lab.org", password: concurrentPassword } })).status).toBe(200);
      expect((await call("POST", "/auth/login", { body: { email: "alice@lab.org", password: "stale change-password next" } })).status).toBe(401);
    } finally {
      spy.mockRestore();
    }
  });

  it("R-01: /auth/change-password fails closed when the session is revoked, idle, or user disabled during hashing", async () => {
    const bob = await seedUser("bob@lab.org");
    const bobCookie = await signIn("bob@lab.org");
    const initialHash = getPasswordHash(bob.id);
    const bobSessionHash = hashToken(bobCookie.split("=")[1]);

    // Case 1: session revoked while hashPassword is in flight
    const realHash = passwordMod.hashPassword;
    const spy1 = vi.spyOn(passwordMod, "hashPassword").mockImplementationOnce(async (pw: string) => {
      const hashed = await realHash(pw);
      deleteSession(bobSessionHash);
      return hashed;
    });
    try {
      const r1 = await call("POST", "/auth/change-password", {
        cookie: bobCookie,
        body: { current: PASSWORD, next: "new password after revoke" },
      });
      expect(r1.status).toBe(401);
      expect(getPasswordHash(bob.id)).toBe(initialHash);
    } finally {
      spy1.mockRestore();
    }

    // Case 2: user disabled (with session row still present) while hashPassword is in flight
    const bobCookie2 = await signIn("bob@lab.org");
    const spy2 = vi.spyOn(passwordMod, "hashPassword").mockImplementationOnce(async (pw: string) => {
      const hashed = await realHash(pw);
      updateUser(bob.id, { status: "disabled" });
      return hashed;
    });
    try {
      const r2 = await call("POST", "/auth/change-password", {
        cookie: bobCookie2,
        body: { current: PASSWORD, next: "new password after disable" },
      });
      expect(r2.status).toBe(401);
      expect(getPasswordHash(bob.id)).toBe(initialHash);
    } finally {
      spy2.mockRestore();
    }

    // Case 3: session becomes idle while hashPassword is in flight
    updateUser(bob.id, { status: "active" });
    const bobCookie3 = await signIn("bob@lab.org");
    const startNow = Date.now();
    const spy3 = vi.spyOn(passwordMod, "hashPassword").mockImplementationOnce(async (pw: string) => {
      const hashed = await realHash(pw);
      vi.useFakeTimers({ now: startNow + authSettings().sessionIdleMs + 60_000, toFake: ["Date"] });
      return hashed;
    });
    try {
      const r3 = await call("POST", "/auth/change-password", {
        cookie: bobCookie3,
        body: { current: PASSWORD, next: "new password after idle" },
      });
      expect(r3.status).toBe(401);
      expect(getPasswordHash(bob.id)).toBe(initialHash);
    } finally {
      spy3.mockRestore();
      vi.useRealTimers();
    }
  });

  it("GAP-03: scripts/user-admin.ts reset updates password, sessions, and lockout in one atomic transaction", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mse-user-admin-"));
    const dbFile = path.join(tmpDir, "accounts.sqlite");
    const prevPath = process.env.ACCOUNTS_DB_PATH;
    try {
      process.env.ACCOUNTS_DB_PATH = dbFile;
      closeAccountsDb();
      const user = await seedUser("cli-reset@lab.org");
      const oldHash = getPasswordHash(user.id);
      insertSession({
        id_hash: hashToken("cli-session-token-1234567890"),
        user_id: user.id,
        created_at: Date.now(),
        expires_at: Date.now() + 3_600_000,
        last_seen: Date.now(),
        user_agent: null,
        ip: null,
      });
      putAttempt("email:cli-reset@lab.org", 5, Date.now(), Date.now() + 60_000);
      // Force the second write (deleteUserSessions) to fail so a non-transactional reset leaves a torn password_hash.
      accountsDb().exec("CREATE TRIGGER fail_session_delete BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'forced_delete_failure'); END;");
      closeAccountsDb();

      expect(() =>
        execFileSync(process.execPath, ["scripts/user-admin.ts", "reset", "--email", "cli-reset@lab.org"], {
          env: { ...process.env, ACCOUNTS_DB_PATH: dbFile, USER_PASSWORD: "brand new cli password" },
          stdio: "pipe",
        }),
      ).toThrow();

      // With an atomic transaction, the password_hash rollback must leave the original hash intact.
      const checkDb = new DatabaseSync(dbFile);
      try {
        const row = checkDb.prepare("SELECT password_hash FROM users WHERE id = ?").get(user.id) as { password_hash: string };
        expect(row.password_hash).toBe(oldHash);
        checkDb.exec("DROP TRIGGER fail_session_delete;");
      } finally {
        checkDb.close();
      }

      // Without the failure trigger, reset succeeds atomically and clears sessions + email lockout.
      execFileSync(process.execPath, ["scripts/user-admin.ts", "reset", "--email", "cli-reset@lab.org"], {
        env: { ...process.env, ACCOUNTS_DB_PATH: dbFile, USER_PASSWORD: "brand new cli password" },
        stdio: "pipe",
      });
      const afterDb = new DatabaseSync(dbFile);
      try {
        const row = afterDb.prepare("SELECT password_hash FROM users WHERE id = ?").get(user.id) as { password_hash: string };
        expect(row.password_hash).not.toBe(oldHash);
        expect(await verifyPassword("brand new cli password", row.password_hash)).toBe(true);
        const sessCount = (afterDb.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?").get(user.id) as { n: number }).n;
        expect(sessCount).toBe(0);
        const attempt = afterDb.prepare("SELECT count FROM login_attempts WHERE key = ?").get("email:cli-reset@lab.org");
        expect(attempt).toBeUndefined();
      } finally {
        afterDb.close();
      }
    } finally {
      if (prevPath === undefined) delete process.env.ACCOUNTS_DB_PATH;
      else process.env.ACCOUNTS_DB_PATH = prevPath;
      closeAccountsDb();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("R-02: /auth/login aborts with 401 and sets no session or throttle success if disabled or password changed during verifyPassword", async () => {
    const carol = await seedUser("carol@lab.org");
    const realVerify = passwordMod.verifyPassword;

    // Case 1: account disabled while verifyPassword is running
    const spyDisable = vi.spyOn(passwordMod, "verifyPassword").mockImplementationOnce(async (pw, hash) => {
      const ok = await realVerify(pw, hash);
      updateUser(carol.id, { status: "disabled" });
      return ok;
    });
    try {
      const res = await call("POST", "/auth/login", { body: { email: "carol@lab.org", password: PASSWORD } });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe("INVALID_CREDENTIALS");
      expect(res.cookie).toBeNull();
      const sessCount = (accountsDb().prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?").get(carol.id) as { n: number }).n;
      expect(sessCount).toBe(0);
      expect(getUserCredentials("carol@lab.org")?.user.lastLoginAt).toBeNull();
      // recordReservationSuccess must NOT have cleared the attempt counter.
      expect(getAttempt("email:carol@lab.org")?.count).toBe(1);
    } finally {
      spyDisable.mockRestore();
    }

    // Case 2: password changed while verifyPassword is running
    const dave = await seedUser("dave@lab.org");
    const rotatedHash = await hashPassword("rotated password while verifying");
    const spyRotate = vi.spyOn(passwordMod, "verifyPassword").mockImplementationOnce(async (pw, hash) => {
      const ok = await realVerify(pw, hash);
      setPasswordHash(dave.id, rotatedHash);
      return ok;
    });
    try {
      const res = await call("POST", "/auth/login", { body: { email: "dave@lab.org", password: PASSWORD } });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe("INVALID_CREDENTIALS");
      expect(res.cookie).toBeNull();
      const sessCount = (accountsDb().prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?").get(dave.id) as { n: number }).n;
      expect(sessCount).toBe(0);
      expect(getUserCredentials("dave@lab.org")?.user.lastLoginAt).toBeNull();
      expect(getAttempt("email:dave@lab.org")?.count).toBe(1);
    } finally {
      spyRotate.mockRestore();
    }
  });

  it("TRIM-11a: cookie session and agent-token resolution each run 1 cached JOIN query with 0 password_hash reads and preserve stale deletion", async () => {
    const eve = await seedUser("eve@lab.org");
    const eveCookie = await signIn("eve@lab.org");
    const agentToken = "agent-token-for-trim11a-test-0123456789";
    insertAgentToken({ id: "agent-trim11a", userId: eve.id, tokenHash: hashToken(agentToken), name: "Lab Workstation", now: Date.now() });

    const sqlSpy = spyAccountsSql();
    try {
      // First cookie request: prepares and executes exactly 1 JOIN query, no password_hash / SELECT * on users.
      const me1 = await call("GET", "/auth/me", { cookie: eveCookie });
      expect(me1.status).toBe(200);
      expect(me1.body.user.email).toBe("eve@lab.org");
      expect(sqlSpy.executed).toHaveLength(1);
      expect(sqlSpy.executed[0]).not.toMatch(/password_hash/i);
      expect(sqlSpy.executed[0]).not.toMatch(/SELECT\s+\*\s+FROM\s+users/i);

      // Second cookie request: uses cached prepared statement (0 new prepares), still 1 SQL execution.
      sqlSpy.reset();
      const me2 = await call("GET", "/auth/me", { cookie: eveCookie });
      expect(me2.status).toBe(200);
      expect(sqlSpy.prepared).toHaveLength(0);
      expect(sqlSpy.executed).toHaveLength(1);

      // First agent request: prepares and executes exactly 1 JOIN query, no password_hash / SELECT * on users.
      sqlSpy.reset();
      const ag1 = await call("POST", "/agent/register", { body: {}, headers: { authorization: `Bearer ${agentToken}` } });
      expect(ag1.status).not.toBe(401);
      expect(sqlSpy.executed).toHaveLength(1);
      expect(sqlSpy.executed[0]).not.toMatch(/password_hash/i);
      expect(sqlSpy.executed[0]).not.toMatch(/SELECT\s+\*\s+FROM\s+users/i);

      // Second agent request: uses cached prepared statement (0 new prepares), still 1 SQL execution.
      sqlSpy.reset();
      const ag2 = await call("POST", "/agent/register", { body: {}, headers: { authorization: `Bearer ${agentToken}` } });
      expect(ag2.status).not.toBe(401);
      expect(sqlSpy.prepared).toHaveLength(0);
      expect(sqlSpy.executed).toHaveLength(1);
    } finally {
      sqlSpy.restore();
    }

    // Stale/disabled/missing-user session deletion must still happen immediately.
    const eveSessionHash = hashToken(eveCookie.split("=")[1]);
    updateUser(eve.id, { status: "disabled" });
    expect((await call("GET", "/auth/me", { cookie: eveCookie })).status).toBe(401);
    expect((accountsDb().prepare("SELECT COUNT(*) AS n FROM sessions WHERE id_hash = ?").get(eveSessionHash) as { n: number }).n).toBe(0);
    // Disabled user's agent token must also be rejected immediately.
    expect((await call("POST", "/agent/register", { body: {}, headers: { authorization: `Bearer ${agentToken}` } })).status).toBe(401);

    // Orphan session (missing user row) must still be deleted immediately on resolveSession.
    const orphanToken = "orphan-session-token-for-trim11a-0123456";
    const orphanHash = hashToken(orphanToken);
    accountsDb().exec("PRAGMA foreign_keys = OFF;");
    try {
      insertSession({
        id_hash: orphanHash,
        user_id: "missing-user-id",
        created_at: Date.now(),
        expires_at: Date.now() + 3_600_000,
        last_seen: Date.now(),
        user_agent: null,
        ip: null,
      });
    } finally {
      accountsDb().exec("PRAGMA foreign_keys = ON;");
    }
    expect((await call("GET", "/auth/me", { cookie: `mse_session=${orphanToken}` })).status).toBe(401);
    expect((accountsDb().prepare("SELECT COUNT(*) AS n FROM sessions WHERE id_hash = ?").get(orphanHash) as { n: number }).n).toBe(0);
  });
});
