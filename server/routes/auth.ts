/**
 * auth.ts — sign-in, invites, password reset, first-admin setup, and "my preferences".
 *
 * Design: `doc/COMPUTE_ROUTING_PLAN.md` sections 4.0–4.6. Invite-only, no email service: an admin
 * hands over invite and reset links (`routes/admin.ts`). Links carry their token in the URL FRAGMENT
 * (`#invite=…`, `#reset=…`), which browsers never send to a server, so it cannot land in a proxy or
 * access log; the page posts it back in a JSON body.
 *
 *   POST /setup                 {secret,email,displayName,password}       -> 201 {user} + cookie
 *   POST /auth/login            {email,password}                          -> 200 {user} + cookie | 401 | 429
 *   POST /auth/logout                                                     -> 204
 *   GET  /auth/session                                                    -> 200 {mode,user|null,setupAvailable,accountsExist}
 *   GET  /auth/me                                                         -> 200 {user,mode,quota} | 401
 *   POST /auth/invite-info      {token}                                   -> 200 {email,role} | 404
 *   POST /auth/accept-invite    {token,password,displayName}              -> 201 {user} + cookie
 *   POST /auth/reset            {token,password}                          -> 200 {user} + cookie
 *   POST /auth/change-password  {current,next}                            -> 204
 *   PUT  /me/preferences        {shareResults?,placementPref?}
 */
import express, { type Router } from "express";
import { z } from "zod";
import { AuditLogger, safeCompare, sendError } from "../utils.ts";
import { authSettings } from "../auth/config.ts";
import { isValidEmail } from "../../src/shared/accountPolicy.ts";
import { hashPassword, passwordProblem, verifyPassword } from "../auth/password.ts";
import { endSession, startSession, startVerifiedPasswordSession } from "../auth/sessions.ts";
import { noStore, requireUser } from "../auth/middleware.ts";
import {
  UserSecretsUnavailableError,
  cleanToken,
  deleteUserSecret,
  isCredentialKind,
  listUserSecrets,
  saveUserSecret,
} from "../auth/user-secrets.ts";
import { signInWithPassword } from "../auth/providers/password.ts";
import { recordReservationSuccess, recordSuccess, releaseAttempt, reserveAttempt, throttleKeys } from "../auth/throttle.ts";
import { BiophysicalJobQueue } from "../services/infra/biophysical-queue.ts";
import { routingMode } from "../services/infra/admission.ts";
import {
  consumeInvite,
  consumePasswordReset,
  countUsers,
  createUser,
  deleteUserSessions,
  emailExists,
  getInvite,
  getPasswordHash,
  getPasswordReset,
  getUserById,
  hashToken,
  inTransaction,
  rotatePasswordForSession,
  setPasswordHash,
  touchLastLogin,
  updateUser,
  type User,
} from "../auth/store.ts";

/** What the browser may see of a user. Never the password hash. */
export function publicUser(u: User) {
  return {
    id: u.id,
    email: u.email,
    displayName: u.displayName,
    role: u.role,
    status: u.status,
    shareResults: u.shareResults,
    placementPref: u.placementPref,
    createdAt: u.createdAt,
    lastLoginAt: u.lastLoginAt,
  };
}

const email = z.string().trim().toLowerCase().refine(isValidEmail, "Enter a valid email address.");
const displayName = z.string().trim().min(1, "Enter your name.").max(80);
const token = z.string().min(16).max(128);

function badRequest(res: Parameters<typeof sendError>[0], err: z.ZodError): void {
  sendError(res, 400, "BAD_REQUEST", err.issues[0]?.message ?? "Invalid request.");
}

function retryAfter(res: Parameters<typeof sendError>[0], ms: number): void {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  res.setHeader("Retry-After", String(Math.ceil(ms / 1000)));
  sendError(res, 429, "TOO_MANY_ATTEMPTS", `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}, or ask your workspace admin for a reset link.`);
}

/** True while `/setup` may create the first admin: a secret is configured and no user exists. */
function setupOpen(): boolean {
  return Boolean(authSettings().adminSetupSecret) && countUsers() === 0;
}

/** Usage from the job queue, or null when the queue is not running (it is informational only). */
function queueUsage(userId: string): { todaySeconds: number; weekSeconds: number } | null {
  try {
    return BiophysicalJobQueue.getInstance().usageFor(userId);
  } catch {
    return null;
  }
}

export function registerAuthRoutes(apiRouter: Router, jsonParserRegular: any): void {
  apiRouter.use(["/auth", "/setup", "/me", "/admin"], noStore);
  apiRouter.use("/me", requireUser);
  const passwordProvider = () => authSettings().provider === "password";

  // ── First admin ─────────────────────────────────────────────────────────────────────────────────
  apiRouter.post("/setup", jsonParserRegular, async (req, res) => {
    // 404, not 403, once used: the endpoint stops existing rather than advertising that it did.
    if (!passwordProvider() || !setupOpen()) return sendError(res, 404, "NOT_FOUND", "Not found.");
    const now = Date.now();
    const keys = [`setup:${req.ip ?? "unknown"}`];
    const parsed = z.object({ secret: z.string().max(256), email, displayName, password: z.string() }).safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed.error);
    const reserved = reserveAttempt(keys, now);
    if (!reserved.ok) return retryAfter(res, reserved.waitMs);
    if (!safeCompare(parsed.data.secret, authSettings().adminSetupSecret ?? "")) {
      return sendError(res, 401, "SETUP_SECRET_INVALID", "That setup secret is not correct. It is the ADMIN_SETUP_SECRET value in the server's .env file.");
    }
    const problem = passwordProblem(parsed.data.password);
    if (problem) {
      releaseAttempt(keys, reserved.reservation);
      return sendError(res, 400, "WEAK_PASSWORD", problem);
    }

    const passwordHash = await hashPassword(parsed.data.password);
    // Re-check inside one write transaction: two concurrent submissions create one admin, not two.
    const user = inTransaction(() =>
      countUsers() === 0 ? createUser({ email: parsed.data.email, displayName: parsed.data.displayName, passwordHash, role: "admin", now }) : null,
    );
    if (!user) {
      releaseAttempt(keys, reserved.reservation);
      return sendError(res, 404, "NOT_FOUND", "Not found.");
    }
    recordReservationSuccess(keys, reserved.reservation);
    startSession(req, res, user.id, now);
    touchLastLogin(user.id, now); // creating the account signs them in; record it like any sign-in
    void AuditLogger.log("auth.setup_first_admin", { userId: user.id, ip: req.ip });
    res.status(201).json({ user: publicUser({ ...user, lastLoginAt: now }) });
  });

  // ── Sign in / out ───────────────────────────────────────────────────────────────────────────────
  apiRouter.post("/auth/login", jsonParserRegular, async (req, res) => {
    if (!passwordProvider()) return sendError(res, 404, "NOT_FOUND", "Not found.");
    const now = Date.now();
    const result = await signInWithPassword(req.body?.email, req.body?.password, req.ip, now);
    if (result.kind === "locked") return retryAfter(res, result.retryAfterMs);
    if (
      result.kind === "invalid" ||
      !startVerifiedPasswordSession(req, res, {
        userId: result.user.id,
        expectedPasswordHash: result.verifiedPasswordHash,
        now,
        onVerifiedInTx: result.recordSuccessInTx,
      })
    ) {
      void AuditLogger.log("auth.login_failed", { ip: req.ip });
      return sendError(res, 401, "INVALID_CREDENTIALS", "That email and password do not match an active account.");
    }
    void AuditLogger.log("auth.login", { userId: result.user.id, ip: req.ip });
    res.json({ user: publicUser(result.user) });
  });

  apiRouter.post("/auth/logout", jsonParserRegular, (req, res) => {
    const userId = req.principal?.kind === "user" ? req.principal.userId : null;
    endSession(req, res);
    if (userId) void AuditLogger.log("auth.logout", { userId });
    res.status(204).end();
  });

  /**
   * What the browser needs at start-up to decide what to show, and never a 401: the sign-in screen,
   * the app, or the "Sign in" button. Signed out, it reveals only the mode and whether any account
   * exists — both visible anyway from how the app behaves.
   */
  apiRouter.get("/auth/session", (req, res) => {
    const s = authSettings();
    const p = req.principal;
    let accountsExist = false;
    try {
      accountsExist = countUsers() > 0;
    } catch (err) {
      console.error("[auth] Could not read the account database:", (err as Error).message);
    }
    res.json({
      mode: s.mode,
      provider: s.provider,
      user: p?.kind === "user" ? publicUser(p.user) : null,
      setupAvailable: s.provider === "password" && Boolean(s.adminSetupSecret) && !accountsExist,
      accountsExist,
    });
  });

  apiRouter.get("/auth/me", (req, res) => {
    const p = req.principal;
    if (p?.kind !== "user") return sendError(res, 401, "SIGN_IN_REQUIRED", "Not signed in.");
    const s = authSettings();
    res.json({
      user: publicUser(p.user),
      mode: s.mode,
      quota: {
        queuedPerUser: p.user.quota?.queuedPerUser ?? s.queuedPerUser,
        serverSecondsPerDay: p.user.quota?.serverSecondsPerDay ?? s.serverSecondsPerDay,
        /**
         * Whether an administrator set this person's own number. The queue applies an explicit quota
         * even while nobody else is waiting (work-conserving only for the shared default), so the
         * client cannot describe the limit honestly without knowing which rule is in force.
         */
        queuedPerUserExplicit: p.user.quota?.queuedPerUser != null,
      },
      // Informational (plan 4.4): server seconds today (UTC) and over the last 7 days.
      usage: queueUsage(p.userId),
      // Whether jobs are placed where they should finish first (WP-G2), so the preference is described truly.
      liveRouting: routingMode() === "on",
    });
  });

  // ── Invites ─────────────────────────────────────────────────────────────────────────────────────
  apiRouter.post("/auth/invite-info", jsonParserRegular, (req, res) => {
    const parsed = z.object({ token }).safeParse(req.body);
    const invite = parsed.success ? getInvite(hashToken(parsed.data.token)) : null;
    if (!invite || invite.used_at || invite.expires_at <= Date.now()) {
      return sendError(res, 404, "INVITE_INVALID", "This invite link has expired or was already used. Ask your workspace admin for a new one.");
    }
    res.json({ email: invite.email, role: invite.role });
  });

  apiRouter.post("/auth/accept-invite", jsonParserRegular, async (req, res) => {
    if (!passwordProvider()) return sendError(res, 404, "NOT_FOUND", "Not found.");
    const parsed = z.object({ token, password: z.string(), displayName }).safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed.error);
    const problem = passwordProblem(parsed.data.password);
    if (problem) return sendError(res, 400, "WEAK_PASSWORD", problem);

    const now = Date.now();
    const tokenHash = hashToken(parsed.data.token);
    const pending = getInvite(tokenHash);
    if (!pending || pending.used_at || pending.expires_at <= now) {
      return sendError(res, 404, "INVITE_INVALID", "This invite link has expired or was already used. Ask your workspace admin for a new one.");
    }
    if (emailExists(pending.email)) {
      return sendError(res, 409, "ACCOUNT_EXISTS", "An account with this email already exists. Sign in instead.");
    }
    const passwordHash = await hashPassword(parsed.data.password);
    const outcome = inTransaction(() => {
      const invite = getInvite(tokenHash);
      if (!invite || invite.used_at || invite.expires_at <= now) return { error: "invalid" as const };
      // Checked before consuming, so a mistaken invite for an existing account is not burnt.
      if (emailExists(invite.email)) return { error: "exists" as const };
      if (!consumeInvite(tokenHash, now)) return { error: "invalid" as const };
      return { user: createUser({ email: invite.email, displayName: parsed.data.displayName, passwordHash, role: invite.role, now }) };
    });
    if ("error" in outcome) {
      return outcome.error === "exists"
        ? sendError(res, 409, "ACCOUNT_EXISTS", "An account with this email already exists. Sign in instead.")
        : sendError(res, 404, "INVITE_INVALID", "This invite link has expired or was already used. Ask your workspace admin for a new one.");
    }
    startSession(req, res, outcome.user.id, now);
    touchLastLogin(outcome.user.id, now);
    void AuditLogger.log("auth.invite_accepted", { userId: outcome.user.id, ip: req.ip });
    res.status(201).json({ user: publicUser({ ...outcome.user, lastLoginAt: now }) });
  });

  // ── Passwords ───────────────────────────────────────────────────────────────────────────────────
  apiRouter.post("/auth/reset", jsonParserRegular, async (req, res) => {
    if (!passwordProvider()) return sendError(res, 404, "NOT_FOUND", "Not found.");
    const parsed = z.object({ token, password: z.string() }).safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed.error);
    const problem = passwordProblem(parsed.data.password);
    if (problem) return sendError(res, 400, "WEAK_PASSWORD", problem);

    const now = Date.now();
    const tokenHash = hashToken(parsed.data.token);
    const pending = getPasswordReset(tokenHash);
    if (!pending || pending.used_at || pending.expires_at <= now || pending.status !== "active") {
      return sendError(res, 404, "RESET_INVALID", "This reset link has expired or was already used. Ask your workspace admin for a new one.");
    }
    const passwordHash = await hashPassword(parsed.data.password);
    // Consume the link, set the new password hash, and revoke existing sessions atomically.
    const user = inTransaction(() => {
      const userId = consumePasswordReset(tokenHash, now);
      if (!userId) return null;
      const target = getUserById(userId);
      if (!target) return null;
      setPasswordHash(target.id, passwordHash);
      deleteUserSessions(target.id);
      return target;
    });
    if (!user) {
      return sendError(res, 404, "RESET_INVALID", "This reset link has expired or was already used. Ask your workspace admin for a new one.");
    }
    // The usual reason for a reset is a locked account: a new password must not stay locked out.
    recordSuccess(throttleKeys(req.ip, user.email));
    startSession(req, res, user.id, now);
    touchLastLogin(user.id, now);
    void AuditLogger.log("auth.password_reset", { userId: user.id, ip: req.ip });
    res.json({ user: publicUser({ ...user, lastLoginAt: now }) });
  });

  apiRouter.post("/auth/change-password", jsonParserRegular, requireUser, async (req, res) => {
    if (!passwordProvider() || req.principal?.kind !== "user") return sendError(res, 404, "NOT_FOUND", "Not found.");
    const parsed = z.object({ current: z.string(), next: z.string() }).safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed.error);
    const p = req.principal;
    // Guessing the current password from a stolen session is throttled exactly like signing in.
    const keys = throttleKeys(req.ip, p.user.email);
    const now = Date.now();
    const reserved = reserveAttempt(keys, now);
    if (!reserved.ok) return retryAfter(res, reserved.waitMs);
    const oldHash = getPasswordHash(p.userId);
    if (!(await verifyPassword(parsed.data.current, oldHash))) {
      return sendError(res, 401, "INVALID_CREDENTIALS", "Your current password is not correct.");
    }
    recordReservationSuccess(keys, reserved.reservation);
    const problem = passwordProblem(parsed.data.next);
    if (problem) return sendError(res, 400, "WEAK_PASSWORD", problem);
    const nextHash = await hashPassword(parsed.data.next);
    if (
      !rotatePasswordForSession({
        userId: p.userId,
        sessionIdHash: p.sessionIdHash,
        expectedOldHash: oldHash,
        nextHash,
        now: Date.now(),
        sessionIdleMs: authSettings().sessionIdleMs,
      })
    ) {
      return sendError(res, 401, "INVALID_CREDENTIALS", "Your session or credentials changed while updating your password. Sign in again and retry.");
    }
    void AuditLogger.log("auth.password_changed", { userId: p.userId });
    res.status(204).end();
  });

  // ── My preferences ──────────────────────────────────────────────────────────────────────────────
  apiRouter.put("/me/preferences", jsonParserRegular, (req, res) => {
    if (req.principal?.kind !== "user") return;
    const parsed = z
      .object({ shareResults: z.boolean().optional(), placementPref: z.enum(["auto", "my_machine", "server_only"]).optional() })
      .strict()
      .safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed.error);
    const user = updateUser(req.principal.userId, parsed.data);
    res.json({ shareResults: user?.shareResults, placementPref: user?.placementPref });
  });

  // ── My saved provider tokens (WP-I4b) ───────────────────────────────────────────────────────────
  // Saved encrypted so they follow the person across browsers. A token is never returned: only its kind,
  // last four characters and when it was saved. Nothing about a token is logged.
  apiRouter.get("/me/secrets", (req, res) => {
    if (req.principal?.kind !== "user") return;
    res.json({ available: Boolean(process.env.APP_SESSION_SECRET?.trim()), secrets: listUserSecrets(req.principal.userId) });
  });

  // A token is at most 512 characters: this route does not need the 5 MB parser.
  apiRouter.put("/me/secrets/:kind", express.json({ limit: "4kb" }), (req, res) => {
    if (req.principal?.kind !== "user") return;
    const kind = req.params.kind;
    if (!isCredentialKind(kind)) return sendError(res, 400, "BAD_REQUEST", "Unknown token kind.");
    const token = cleanToken(req.body?.token);
    if (!token) return sendError(res, 400, "BAD_REQUEST", "Enter the whole token (8 to 512 characters, no spaces).");
    try {
      const saved = saveUserSecret(req.principal.userId, kind, token);
      void AuditLogger.log("account.secret_saved", { userId: req.principal.userId, kind });
      res.json(saved);
    } catch (err) {
      if (err instanceof UserSecretsUnavailableError) return sendError(res, 503, err.code, err.message);
      throw err;
    }
  });

  apiRouter.delete("/me/secrets/:kind", (req, res) => {
    if (req.principal?.kind !== "user") return;
    const kind = req.params.kind;
    if (!isCredentialKind(kind)) return sendError(res, 400, "BAD_REQUEST", "Unknown token kind.");
    if (!deleteUserSecret(req.principal.userId, kind)) return sendError(res, 404, "NOT_FOUND", "No token of that kind is saved.");
    void AuditLogger.log("account.secret_removed", { userId: req.principal.userId, kind });
    res.status(204).end();
  });
}
