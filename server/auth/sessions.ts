/**
 * auth/sessions.ts — server-side sign-in sessions behind the `mse_session` cookie.
 *
 * The cookie holds 32 random bytes; the database holds only their SHA-256. A session ends 14 days
 * after sign-in or after 24 hours unused, whichever comes first (`SESSION_TTL_DAYS`,
 * `SESSION_IDLE_HOURS`), so people are not asked for their password every day but an abandoned
 * browser does not stay signed in for two weeks.
 *
 * The cookie is `HttpOnly` (scripts cannot read it), `SameSite=Lax` (not sent on cross-site POSTs)
 * and `Secure` in production. It never appears in a URL.
 */
import type express from "express";
import { CONFIG } from "../config.ts";
import { authSettings } from "./config.ts";
import {
  completePasswordLogin,
  deleteSession,
  getSessionWithUser,
  hashToken,
  insertSession,
  newToken,
  touchSession,
  type SessionRow,
  type User,
} from "./store.ts";

export const SESSION_COOKIE = "mse_session";

/** `last_seen` is written at most once a minute per session, not on every request. */
const TOUCH_INTERVAL_MS = 60_000;

export function readCookie(req: express.Request, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      const value = part.slice(eq + 1).trim();
      try {
        return decodeURIComponent(value);
      } catch {
        return null;
      }
    }
  }
  return null;
}

function cookieAttributes(maxAgeSec: number): string {
  const attrs = [`Path=/`, `HttpOnly`, `SameSite=Lax`, `Max-Age=${maxAgeSec}`];
  if (CONFIG.server.isProduction) attrs.push("Secure");
  return attrs.join("; ");
}

export function setSessionCookie(res: express.Response, token: string): void {
  res.append("Set-Cookie", `${SESSION_COOKIE}=${token}; ${cookieAttributes(Math.floor(authSettings().sessionTtlMs / 1000))}`);
}

export function clearSessionCookie(res: express.Response): void {
  res.append("Set-Cookie", `${SESSION_COOKIE}=; ${cookieAttributes(0)}`);
}

function buildSessionRecord(
  req: express.Request,
  userId: string,
  now: number,
): { token: string; row: SessionRow & { user_agent: string | null; ip: string | null } } {
  const token = newToken();
  const idHash = hashToken(token);
  const ua = req.headers["user-agent"];
  return {
    token,
    row: {
      id_hash: idHash,
      user_id: userId,
      created_at: now,
      expires_at: now + authSettings().sessionTtlMs,
      last_seen: now,
      user_agent: typeof ua === "string" ? ua.slice(0, 256) : null,
      ip: req.ip ?? null,
    },
  };
}

/** Start a session and set its cookie. Returns the session's id hash. */
export function startSession(req: express.Request, res: express.Response, userId: string, now: number): string {
  const { token, row } = buildSessionRecord(req, userId, now);
  insertSession(row);
  setSessionCookie(res, token);
  return row.id_hash;
}

/**
 * Start a password sign-in session only if the account is still active with the exact hash verified
 * before scrypt, committing `last_login_at`, session creation, and throttle clearance atomically.
 * Returns the session's id hash, or null without setting a cookie when the CAS fails.
 */
export function startVerifiedPasswordSession(
  req: express.Request,
  res: express.Response,
  input: { userId: string; expectedPasswordHash: string; now: number; onVerifiedInTx: () => void },
): string | null {
  const { token, row } = buildSessionRecord(req, input.userId, input.now);
  const committed = completePasswordLogin({
    userId: input.userId,
    expectedPasswordHash: input.expectedPasswordHash,
    now: input.now,
    session: row,
    onVerifiedInTx: input.onVerifiedInTx,
  });
  if (!committed) return null;
  setSessionCookie(res, token);
  return row.id_hash;
}

/**
 * The signed-in user behind this request's cookie, or null. Expired, idle and disabled sessions
 * resolve to null (and the stale row is removed), so disabling a user takes effect on their next request.
 */
export function resolveSession(req: express.Request, now: number): { user: User; sessionIdHash: string } | null {
  const token = readCookie(req, SESSION_COOKIE);
  if (!token || token.length > 128) return null;
  const idHash = hashToken(token);
  const found = getSessionWithUser(idHash);
  if (!found) return null;
  const { session, user } = found;
  const settings = authSettings();
  if (session.expires_at <= now || now - session.last_seen > settings.sessionIdleMs || !user || user.status !== "active") {
    deleteSession(idHash);
    return null;
  }
  if (now - session.last_seen >= TOUCH_INTERVAL_MS) touchSession(idHash, now);
  return { user, sessionIdHash: idHash };
}

export function endSession(req: express.Request, res: express.Response): void {
  const token = readCookie(req, SESSION_COOKIE);
  if (token) deleteSession(hashToken(token));
  clearSessionCookie(res);
}
