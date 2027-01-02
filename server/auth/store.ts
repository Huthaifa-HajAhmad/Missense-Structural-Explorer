/**
 * auth/store.ts — the account database (`data/accounts.sqlite`) and its plain data access.
 *
 * No policy lives here: who may do what is decided in the routes and `principal.ts`. Every token
 * (session, invite, reset, agent) is stored as a SHA-256 hash, never as the value a person holds.
 *
 * Schema: `doc/COMPUTE_ROUTING_PLAN.md` section 4.1, plus `password_resets` (the admin-issued
 * one-time reset links, which the plan describes but did not give a table). Migrations are additive
 * only (`CREATE TABLE IF NOT EXISTS`), as in `analysis-db-core.ts`.
 */
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { DatabaseSync } from "node:sqlite";
import { accountsDbPath } from "./config.ts";
import { initialDeploymentPaused } from "../deployment-role.ts";
import { inWriteTransaction } from "../utils/sqlite-transaction.ts";

export type Role = "admin" | "member";
export type UserStatus = "active" | "disabled";
export type PlacementPref = "auto" | "my_machine" | "server_only";

export interface User {
  id: string;
  email: string;
  displayName: string;
  role: Role;
  status: UserStatus;
  shareResults: boolean;
  placementPref: PlacementPref;
  quota: Record<string, number> | null;
  createdAt: number;
  lastLoginAt: number | null;
}

interface PublicUserRow {
  id: string;
  email: string;
  display_name: string;
  role: Role;
  status: UserStatus;
  share_results: number;
  placement_pref: PlacementPref;
  quota_json: string | null;
  created_at: number;
  last_login_at: number | null;
}

interface UserRow extends PublicUserRow {
  password_hash: string | null;
}

const PUBLIC_USER_COLUMNS =
  "u.id, u.email, u.display_name, u.role, u.status, u.share_results, u.placement_pref, u.quota_json, u.created_at, u.last_login_at";

const SESSION_WITH_USER_SQL = `SELECT
  s.id_hash AS session_id_hash,
  s.user_id AS session_user_id,
  s.created_at AS session_created_at,
  s.expires_at AS session_expires_at,
  s.last_seen AS session_last_seen,
  ${PUBLIC_USER_COLUMNS}
FROM sessions s
LEFT JOIN users u ON u.id = s.user_id
WHERE s.id_hash = ?`;

const AGENT_WITH_USER_SQL = `SELECT
  a.id AS agent_id,
  a.user_id AS agent_user_id,
  a.revoked_at AS agent_revoked_at,
  ${PUBLIC_USER_COLUMNS}
FROM agent_tokens a
LEFT JOIN users u ON u.id = a.user_id
WHERE a.token_hash = ?`;

const AGENT_REVOKED_SQL = "SELECT revoked_at FROM agent_tokens WHERE id = ?";

type PreparedStmt = ReturnType<DatabaseSync["prepare"]>;

interface SessionWithUserRow extends Partial<PublicUserRow> {
  session_id_hash: string;
  session_user_id: string;
  session_created_at: number;
  session_expires_at: number;
  session_last_seen: number;
}

interface AgentWithUserRow extends Partial<PublicUserRow> {
  agent_id: string;
  agent_user_id: string;
  agent_revoked_at: number | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name  TEXT NOT NULL,
  password_hash TEXT,
  role          TEXT NOT NULL CHECK (role IN ('admin','member')),
  status        TEXT NOT NULL CHECK (status IN ('active','disabled')) DEFAULT 'active',
  share_results INTEGER NOT NULL DEFAULT 1,
  placement_pref TEXT NOT NULL DEFAULT 'auto' CHECK (placement_pref IN ('auto','my_machine','server_only')),
  quota_json    TEXT,
  created_at    INTEGER NOT NULL,
  last_login_at INTEGER
);
CREATE TABLE IF NOT EXISTS invites (
  token_hash TEXT PRIMARY KEY,
  email      TEXT NOT NULL COLLATE NOCASE,
  role       TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER,
  created_by TEXT NOT NULL REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id),
  expires_at INTEGER NOT NULL,
  used_at    INTEGER,
  created_by TEXT NOT NULL REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS sessions (
  id_hash    TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL,
  user_agent TEXT,
  ip         TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS agent_tokens (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id),
  token_hash   TEXT NOT NULL UNIQUE,
  name         TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at   INTEGER
);
CREATE TABLE IF NOT EXISTS agent_pairing_codes (
  code_hash  TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id),
  expires_at INTEGER NOT NULL,
  used_at    INTEGER
);
-- A person's own provider tokens (WP-I4b), AES-256-GCM encrypted (auth/user-secrets.ts). hint is the
-- token's last four characters, shown so the person recognises which token is saved.
CREATE TABLE IF NOT EXISTS user_secrets (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  hint       TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, kind)
);
CREATE TABLE IF NOT EXISTS login_attempts (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  first_at INTEGER NOT NULL,
  locked_until INTEGER
);
CREATE INDEX IF NOT EXISTS idx_invites_pending_email ON invites(email) WHERE used_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_invites_pending_expiry ON invites(expires_at) WHERE used_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_password_resets_pending_user ON password_resets(user_id) WHERE used_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_pairing_pending_user ON agent_pairing_codes(user_id) WHERE used_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_pairing_expiry ON agent_pairing_codes(expires_at);
CREATE INDEX IF NOT EXISTS idx_pairing_used ON agent_pairing_codes(used_at);
CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_sessions_last_seen ON sessions(last_seen);
`;

let db: DatabaseSync | null = null;
let preparedDb: DatabaseSync | null = null;
let sessionWithUserStmt: PreparedStmt | null = null;
let agentWithUserStmt: PreparedStmt | null = null;
let agentRevokedStmt: PreparedStmt | null = null;
let txDepth = 0;

function resetStatementCache(): void {
  preparedDb = null;
  sessionWithUserStmt = null;
  agentWithUserStmt = null;
  agentRevokedStmt = null;
}

function ensureStatementCache(d: DatabaseSync): void {
  if (preparedDb !== d) {
    preparedDb = d;
    sessionWithUserStmt = null;
    agentWithUserStmt = null;
    agentRevokedStmt = null;
  }
}

export function accountsDb(): DatabaseSync {
  if (db) return db;
  const target = accountsDbPath();
  if (target !== ":memory:") fs.mkdirSync(path.dirname(target), { recursive: true });
  const opened = new DatabaseSync(target);
  try {
    try {
      // First the wait for a lock: switching the journal mode can itself meet another process's lock.
      opened.exec("PRAGMA busy_timeout = 5000;");
      opened.exec("PRAGMA journal_mode = WAL;");
    } catch (_) {}
    opened.exec("PRAGMA foreign_keys = ON;");
    opened.exec(SCHEMA);
    migrateAgentTokens(opened);
    // A paused standby shares this file with the version still serving, which may still use these tokens.
    if (!initialDeploymentPaused()) purgeRetiredSecrets(opened);
  } catch (err) {
    opened.close(); // `db` is still unset, so the next call opens the file again
    throw err;
  }
  db = opened;
  return db;
}

/**
 * Deletes saved tokens for providers the app no longer calls (Hugging Face, retired with GPN-MSA; Biohub,
 * retired with ESMFold; Tamarind, retired with Phase 6), so an unused encrypted secret does not stay in
 * the database. Runs when an active server opens the database, and in `runAgentHousekeeping` for a server
 * that opened it as a paused standby; it is a no-op once done.
 */
export function purgeRetiredSecrets(d: DatabaseSync): void {
  d.prepare("DELETE FROM user_secrets WHERE kind IN ('huggingface', 'biohub', 'tamarind')").run();
}

/**
 * Additive columns for paired computers (WP-F). `agent_tokens` shipped with WP-A's schema so the table
 * exists everywhere; what the machine reports about itself arrives with the agent protocol.
 */
function migrateAgentTokens(d: DatabaseSync): void {
  const have = new Set((d.prepare("PRAGMA table_info(agent_tokens)").all() as { name: string }[]).map((c) => c.name));
  const add = (name: string, ddl: string) => {
    if (!have.has(name)) d.exec(`ALTER TABLE agent_tokens ADD COLUMN ${name} ${ddl}`);
  };
  add("host_json", "TEXT");
  add("agent_version", "TEXT");
  add("paused", "INTEGER NOT NULL DEFAULT 0");
  add("status_json", "TEXT");
  d.exec("CREATE INDEX IF NOT EXISTS idx_agent_tokens_user ON agent_tokens(user_id)");
}

/** Close the database. Under test the next call opens a fresh, empty in-memory one. */
export function closeAccountsDb(): void {
  try {
    db?.close();
  } catch (_) {}
  db = null;
  txDepth = 0;
  resetStatementCache();
}

/**
 * Run `fn` in one write transaction (BEGIN IMMEDIATE, so a concurrent writer waits rather than races).
 * Nested calls on the same connection join the enclosing transaction via a SQLite SAVEPOINT.
 */
export function inTransaction<T>(fn: () => T): T {
  const d = accountsDb();
  if (txDepth > 0) {
    const sp = `sp_${txDepth}`;
    d.exec(`SAVEPOINT ${sp}`);
    txDepth++;
    try {
      const out = fn();
      d.exec(`RELEASE SAVEPOINT ${sp}`);
      return out;
    } catch (err) {
      try {
        d.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        d.exec(`RELEASE SAVEPOINT ${sp}`);
      } catch (_) {}
      throw err;
    } finally {
      txDepth--;
    }
  }
  return inWriteTransaction(d, () => {
    txDepth++;
    try {
      return fn();
    } finally {
      txDepth--;
    }
  });
}

export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

/** A new random token for a person to hold: 32 bytes, URL-safe. Only its hash is stored. */
export function newToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

function toUser(row: PublicUserRow): User {
  let quota: Record<string, number> | null = null;
  if (row.quota_json) {
    try {
      quota = JSON.parse(row.quota_json);
    } catch (_) {}
  }
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    status: row.status,
    shareResults: row.share_results === 1,
    placementPref: row.placement_pref,
    quota,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
  };
}

// ── Users ──────────────────────────────────────────────────────────────────────────────────────────

export function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function countUsers(): number {
  return (accountsDb().prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n;
}

export function countActiveAdmins(): number {
  return (accountsDb().prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'").get() as { n: number }).n;
}

export function createUser(input: { email: string; displayName: string; passwordHash: string | null; role: Role; now: number }): User {
  const id = crypto.randomUUID();
  accountsDb()
    .prepare("INSERT INTO users (id, email, display_name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(id, normaliseEmail(input.email), input.displayName.trim(), input.passwordHash, input.role, input.now);
  return getUserById(id) as User;
}

export function getUserById(id: string): User | null {
  const row = accountsDb().prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow | undefined;
  return row ? toUser(row) : null;
}

/** The user and their password hash, for sign-in only. */
export function getUserCredentials(email: string): { user: User; passwordHash: string | null } | null {
  const row = accountsDb().prepare("SELECT * FROM users WHERE email = ?").get(normaliseEmail(email)) as UserRow | undefined;
  return row ? { user: toUser(row), passwordHash: row.password_hash } : null;
}

export function getPasswordHash(userId: string): string | null {
  const row = accountsDb().prepare("SELECT password_hash FROM users WHERE id = ?").get(userId) as { password_hash: string | null } | undefined;
  return row?.password_hash ?? null;
}

export function listUsers(): User[] {
  return (accountsDb().prepare("SELECT * FROM users ORDER BY created_at ASC").all() as unknown as UserRow[]).map(toUser);
}

export function emailExists(email: string): boolean {
  return Boolean(accountsDb().prepare("SELECT 1 FROM users WHERE email = ?").get(normaliseEmail(email)));
}

export function updateUser(
  id: string,
  patch: Partial<{ role: Role; status: UserStatus; shareResults: boolean; placementPref: PlacementPref; quota: Record<string, number> | null; displayName: string }>,
): User | null {
  const sets: string[] = [];
  const values: (string | number | null)[] = [];
  if (patch.role !== undefined) { sets.push("role = ?"); values.push(patch.role); }
  if (patch.status !== undefined) { sets.push("status = ?"); values.push(patch.status); }
  if (patch.shareResults !== undefined) { sets.push("share_results = ?"); values.push(patch.shareResults ? 1 : 0); }
  if (patch.placementPref !== undefined) { sets.push("placement_pref = ?"); values.push(patch.placementPref); }
  if (patch.quota !== undefined) { sets.push("quota_json = ?"); values.push(patch.quota ? JSON.stringify(patch.quota) : null); }
  if (patch.displayName !== undefined) { sets.push("display_name = ?"); values.push(patch.displayName.trim()); }
  if (sets.length > 0) accountsDb().prepare(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
  return getUserById(id);
}

export function setPasswordHash(userId: string, passwordHash: string): void {
  accountsDb().prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(passwordHash, userId);
}

/**
 * Atomically verify the caller's session is still live and their password hash matches the one
 * checked before scrypt, then write the new hash and sign out every other session.
 */
export function rotatePasswordForSession(input: {
  userId: string;
  sessionIdHash: string;
  expectedOldHash: string | null;
  nextHash: string;
  now: number;
  sessionIdleMs: number;
}): boolean {
  return inTransaction(() => {
    const session = accountsDb()
      .prepare("SELECT expires_at, last_seen FROM sessions WHERE id_hash = ? AND user_id = ?")
      .get(input.sessionIdHash, input.userId) as { expires_at: number; last_seen: number } | undefined;
    if (!session || session.expires_at <= input.now || input.now - session.last_seen > input.sessionIdleMs) {
      return false;
    }
    const r = accountsDb()
      .prepare("UPDATE users SET password_hash = ? WHERE id = ? AND status = 'active' AND password_hash IS ?")
      .run(input.nextHash, input.userId, input.expectedOldHash);
    if (Number(r.changes) !== 1) return false;
    deleteUserSessions(input.userId, input.sessionIdHash);
    return true;
  });
}

/**
 * Atomically confirm the user is still active with the same password hash that passed scrypt,
 * update `last_login_at`, insert the new session, and run any post-CAS callback (such as clearing
 * the login throttle reservation) inside the same write transaction.
 */
export function completePasswordLogin(input: {
  userId: string;
  expectedPasswordHash: string;
  now: number;
  session: SessionRow & { user_agent: string | null; ip: string | null };
  onVerifiedInTx?: () => void;
}): boolean {
  return inTransaction(() => {
    const r = accountsDb()
      .prepare("UPDATE users SET last_login_at = ? WHERE id = ? AND status = 'active' AND password_hash IS ?")
      .run(input.now, input.userId, input.expectedPasswordHash);
    if (Number(r.changes) !== 1) return false;
    insertSession(input.session);
    input.onVerifiedInTx?.();
    return true;
  });
}

export function touchLastLogin(userId: string, now: number): void {
  accountsDb().prepare("UPDATE users SET last_login_at = ? WHERE id = ?").run(now, userId);
}

// ── Sessions ───────────────────────────────────────────────────────────────────────────────────────

export interface SessionRow {
  id_hash: string;
  user_id: string;
  created_at: number;
  expires_at: number;
  last_seen: number;
}

export function insertSession(row: SessionRow & { user_agent: string | null; ip: string | null }): void {
  accountsDb()
    .prepare("INSERT INTO sessions (id_hash, user_id, created_at, expires_at, last_seen, user_agent, ip) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(row.id_hash, row.user_id, row.created_at, row.expires_at, row.last_seen, row.user_agent, row.ip);
}

export function getSessionWithUser(idHash: string): { session: SessionRow; user: User | null } | null {
  const d = accountsDb();
  ensureStatementCache(d);
  sessionWithUserStmt ??= d.prepare(SESSION_WITH_USER_SQL);
  const row = sessionWithUserStmt.get(idHash) as SessionWithUserRow | undefined;
  if (!row) return null;
  return {
    session: {
      id_hash: row.session_id_hash,
      user_id: row.session_user_id,
      created_at: row.session_created_at,
      expires_at: row.session_expires_at,
      last_seen: row.session_last_seen,
    },
    user: row.id != null ? toUser(row as PublicUserRow) : null,
  };
}

export function touchSession(idHash: string, now: number): void {
  accountsDb().prepare("UPDATE sessions SET last_seen = ? WHERE id_hash = ?").run(now, idHash);
}

export function deleteSession(idHash: string): void {
  accountsDb().prepare("DELETE FROM sessions WHERE id_hash = ?").run(idHash);
}

/** Revoke every session of a user, optionally keeping one (the caller's own, on a password change). */
export function deleteUserSessions(userId: string, exceptIdHash?: string): void {
  if (exceptIdHash) accountsDb().prepare("DELETE FROM sessions WHERE user_id = ? AND id_hash != ?").run(userId, exceptIdHash);
  else accountsDb().prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
}

export function deleteExpiredSessions(now: number, idleMs: number): void {
  accountsDb().prepare("DELETE FROM sessions WHERE expires_at <= ? OR last_seen <= ?").run(now, now - idleMs);
}

// ── Invites and reset links ────────────────────────────────────────────────────────────────────────

export function insertInvite(input: { tokenHash: string; email: string; role: Role; expiresAt: number; createdBy: string }): void {
  accountsDb()
    .prepare("INSERT INTO invites (token_hash, email, role, expires_at, created_by) VALUES (?, ?, ?, ?, ?)")
    .run(input.tokenHash, normaliseEmail(input.email), input.role, input.expiresAt, input.createdBy);
}

export interface PendingInvite {
  id: string;
  email: string;
  role: Role;
  expiresAt: number;
}

/** Unused, unexpired invites. `id` is the token's hash: it identifies the invite, and cannot accept it. */
export function listPendingInvites(now: number): PendingInvite[] {
  return (accountsDb()
    .prepare("SELECT token_hash, email, role, expires_at FROM invites WHERE used_at IS NULL AND expires_at > ? ORDER BY expires_at DESC")
    .all(now) as { token_hash: string; email: string; role: Role; expires_at: number }[]).map((r) => ({
    id: r.token_hash,
    email: r.email,
    role: r.role,
    expiresAt: r.expires_at,
  }));
}

/** Withdraw one unused invite. True when one was withdrawn. */
export function deleteInvite(tokenHash: string): boolean {
  return Number(accountsDb().prepare("DELETE FROM invites WHERE token_hash = ? AND used_at IS NULL").run(tokenHash).changes) === 1;
}

/** A fresh invite replaces any older unused one for the same address, so only the newest link works. */
export function deletePendingInvitesFor(email: string): void {
  accountsDb().prepare("DELETE FROM invites WHERE email = ? AND used_at IS NULL").run(normaliseEmail(email));
}

export function getInvite(tokenHash: string): { email: string; role: Role; expires_at: number; used_at: number | null } | null {
  return (accountsDb().prepare("SELECT email, role, expires_at, used_at FROM invites WHERE token_hash = ?").get(tokenHash) as
    | { email: string; role: Role; expires_at: number; used_at: number | null }
    | undefined) ?? null;
}

/** Marks the invite used; true only for the one caller that won (single use under concurrency). */
export function consumeInvite(tokenHash: string, now: number): boolean {
  const r = accountsDb().prepare("UPDATE invites SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?").run(now, tokenHash, now);
  return Number(r.changes) === 1;
}

export function insertPasswordReset(input: { tokenHash: string; userId: string; expiresAt: number; createdBy: string }): void {
  // A new link replaces any older unused one for the same person — atomically, so two processes
  // sharing the file (blue/green) can never leave two live links.
  inTransaction(() => {
    accountsDb().prepare("DELETE FROM password_resets WHERE user_id = ? AND used_at IS NULL").run(input.userId);
    accountsDb()
      .prepare("INSERT INTO password_resets (token_hash, user_id, expires_at, created_by) VALUES (?, ?, ?, ?)")
      .run(input.tokenHash, input.userId, input.expiresAt, input.createdBy);
  });
}

/** Replace any unused invite for this address with a new one, atomically (only the newest link works). */
export function replaceInvite(input: { tokenHash: string; email: string; role: Role; expiresAt: number; createdBy: string }): void {
  inTransaction(() => {
    deletePendingInvitesFor(input.email);
    insertInvite(input);
  });
}

/** Read-only reset-link lookup so callers can reject bad tokens before spending a password hash. */
export function getPasswordReset(tokenHash: string): { user_id: string; expires_at: number; used_at: number | null; status: UserStatus } | null {
  return (accountsDb().prepare(
    `SELECT r.user_id, r.expires_at, r.used_at, u.status
     FROM password_resets r JOIN users u ON u.id = r.user_id
     WHERE r.token_hash = ?`,
  ).get(tokenHash) as { user_id: string; expires_at: number; used_at: number | null; status: UserStatus } | undefined) ?? null;
}

/**
 * Single-use: returns the user id only for the caller that consumed a live link.
 * A link for a disabled account is not live, and is left unused so it works again once the account is enabled.
 */
export function consumePasswordReset(tokenHash: string, now: number): string | null {
  const row = accountsDb().prepare(
    `SELECT r.user_id FROM password_resets r JOIN users u ON u.id = r.user_id
     WHERE r.token_hash = ? AND r.used_at IS NULL AND r.expires_at > ? AND u.status = 'active'`,
  ).get(tokenHash, now) as
    | { user_id: string }
    | undefined;
  if (!row) return null;
  const r = accountsDb().prepare("UPDATE password_resets SET used_at = ? WHERE token_hash = ? AND used_at IS NULL").run(now, tokenHash);
  return Number(r.changes) === 1 ? row.user_id : null;
}

// ── Agent tokens (paired machines, used from WP-F) ─────────────────────────────────────────────────

/** Disconnect every computer of a person. Returns the ids revoked now, so their work can be handed back. */
export function revokeUserAgentTokens(userId: string, now: number): string[] {
  const rows = accountsDb()
    .prepare("UPDATE agent_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL RETURNING id")
    .all(now, userId) as { id: string }[];
  return rows.map((r) => r.id);
}

/**
 * Whether this computer was disconnected. The claim long poll asks every second, so the prepared statement
 * is kept between calls; the answer itself is read each time and is never cached.
 */
export function isAgentTokenRevoked(id: string): boolean {
  const d = accountsDb();
  ensureStatementCache(d);
  agentRevokedStmt ??= d.prepare(AGENT_REVOKED_SQL);
  const row = agentRevokedStmt.get(id) as { revoked_at: number | null } | undefined;
  return row?.revoked_at != null;
}

export function getAgentWithUser(tokenHash: string): { agent: { id: string; user_id: string; revoked_at: number | null }; user: User | null } | null {
  const d = accountsDb();
  ensureStatementCache(d);
  agentWithUserStmt ??= d.prepare(AGENT_WITH_USER_SQL);
  const row = agentWithUserStmt.get(tokenHash) as AgentWithUserRow | undefined;
  if (!row) return null;
  return {
    agent: {
      id: row.agent_id,
      user_id: row.agent_user_id,
      revoked_at: row.agent_revoked_at,
    },
    user: row.id != null ? toUser(row as PublicUserRow) : null,
  };
}

/** A paired computer as stored. `host_json` is the machine's last self-report (`AgentHostReport`). */
export interface AgentRow {
  id: string;
  user_id: string;
  name: string;
  created_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
  host_json: string | null;
  agent_version: string | null;
  paused: number;
  status_json: string | null;
}

/** Store a new paired computer. Only the token's hash is kept; the caller hands the token over once. */
export function insertAgentToken(input: { id: string; userId: string; tokenHash: string; name: string; now: number }): void {
  accountsDb()
    .prepare("INSERT INTO agent_tokens (id, user_id, token_hash, name, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(input.id, input.userId, input.tokenHash, input.name.trim(), input.now, input.now);
}

export function getAgent(id: string): AgentRow | null {
  return (accountsDb().prepare("SELECT * FROM agent_tokens WHERE id = ?").get(id) as AgentRow | undefined) ?? null;
}

/** A person's paired computers that have not been disconnected, newest first. */
export function listAgentsFor(userId: string): AgentRow[] {
  return accountsDb()
    .prepare("SELECT * FROM agent_tokens WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC")
    .all(userId) as unknown as AgentRow[];
}

/** Every computer still connected, for the queue's housekeeping (placements on an agent that went away). */
export function listActiveAgents(): AgentRow[] {
  return accountsDb().prepare("SELECT * FROM agent_tokens WHERE revoked_at IS NULL").all() as unknown as AgentRow[];
}

/** Every computer that was disconnected, for the housekeeping that hands back work it still holds. */
export function listRevokedAgentIds(): string[] {
  const rows = accountsDb().prepare("SELECT id FROM agent_tokens WHERE revoked_at IS NOT NULL").all() as { id: string }[];
  return rows.map((r) => r.id);
}

/** Record what the machine said about itself, and that it was seen now. */
export function updateAgentReport(
  id: string,
  patch: { now: number; hostJson?: string; agentVersion?: string; paused?: boolean; statusJson?: string },
): void {
  const sets = ["last_seen_at = ?"];
  const values: (string | number)[] = [patch.now];
  if (patch.hostJson !== undefined) { sets.push("host_json = ?"); values.push(patch.hostJson); }
  if (patch.agentVersion !== undefined) { sets.push("agent_version = ?"); values.push(patch.agentVersion); }
  if (patch.paused !== undefined) { sets.push("paused = ?"); values.push(patch.paused ? 1 : 0); }
  if (patch.statusJson !== undefined) { sets.push("status_json = ?"); values.push(patch.statusJson); }
  accountsDb().prepare(`UPDATE agent_tokens SET ${sets.join(", ")} WHERE id = ? AND revoked_at IS NULL`).run(...values, id);
}

/**
 * Disconnect one computer. `userId` scopes it to its owner (a person may only disconnect their own);
 * omitted, the agent is revoking itself. True when a live token was revoked.
 */
export function revokeAgent(id: string, now: number, userId?: string): boolean {
  const r = userId
    ? accountsDb().prepare("UPDATE agent_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL").run(now, id, userId)
    : accountsDb().prepare("UPDATE agent_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now, id);
  return Number(r.changes) === 1;
}

// ── Pairing codes (the six characters a person types into their computer's setup page) ─────────────

/** A new code replaces any unused one of the same person, atomically: only the newest code works. */
export function replacePairingCode(input: { codeHash: string; userId: string; expiresAt: number }): void {
  inTransaction(() => {
    accountsDb().prepare("DELETE FROM agent_pairing_codes WHERE user_id = ? AND used_at IS NULL").run(input.userId);
    accountsDb()
      .prepare("INSERT INTO agent_pairing_codes (code_hash, user_id, expires_at) VALUES (?, ?, ?)")
      .run(input.codeHash, input.userId, input.expiresAt);
  });
}

/** Whose live, unused code this is, without using it up. Lets a caller check its conditions first. */
export function pairingCodeOwner(codeHash: string, now: number): string | null {
  const row = accountsDb()
    .prepare("SELECT user_id FROM agent_pairing_codes WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?")
    .get(codeHash, now) as { user_id: string } | undefined;
  return row?.user_id ?? null;
}

/** Single use: the owner's id only for the one caller that consumed a live code. */
export function consumePairingCode(codeHash: string, now: number): string | null {
  const userId = pairingCodeOwner(codeHash, now);
  if (!userId) return null;
  const r = accountsDb().prepare("UPDATE agent_pairing_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL").run(now, codeHash);
  return Number(r.changes) === 1 ? userId : null;
}

/** Codes are short-lived; drop the dead ones so the table cannot grow. */
export function deleteExpiredPairingCodes(now: number): void {
  inTransaction(() => {
    accountsDb().prepare("DELETE FROM agent_pairing_codes WHERE expires_at <= ?").run(now);
    accountsDb().prepare("DELETE FROM agent_pairing_codes WHERE used_at IS NOT NULL").run();
  });
}

// ── Login throttling ───────────────────────────────────────────────────────────────────────────────

export function getAttempt(key: string): { count: number; first_at: number; locked_until: number | null } | null {
  return (accountsDb().prepare("SELECT count, first_at, locked_until FROM login_attempts WHERE key = ?").get(key) as
    | { count: number; first_at: number; locked_until: number | null }
    | undefined) ?? null;
}

export function putAttempt(key: string, count: number, firstAt: number, lockedUntil: number | null): void {
  accountsDb()
    .prepare("INSERT INTO login_attempts (key, count, first_at, locked_until) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET count = excluded.count, first_at = excluded.first_at, locked_until = excluded.locked_until")
    .run(key, count, firstAt, lockedUntil);
}

export function clearAttempt(key: string): void {
  accountsDb().prepare("DELETE FROM login_attempts WHERE key = ?").run(key);
}
