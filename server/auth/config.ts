/**
 * auth/config.ts — the account settings, read from the environment on every call.
 *
 * Read per call (not frozen into CONFIG at import) so tests and the admin script can switch modes
 * without re-importing the server. See `doc/COMPUTE_ROUTING_PLAN.md`, sections 4 and 8.
 *
 * AUTH_MODE is the cut-over dial:
 *   legacy   — local-development behaviour. Accounts exist and can sign in, but nothing requires them.
 *              Refused at startup when `NODE_ENV=production` unless `ALLOW_LEGACY_AUTH_IN_PRODUCTION=true`.
 *   hybrid   — heavy compute needs a signed-in user OR the legacy shared token.
 *   accounts — heavy compute needs a signed-in user; the legacy token is read-only (default when `NODE_ENV=production`).
 */
import path from "path";

export type AuthMode = "legacy" | "hybrid" | "accounts";
export type AuthProvider = "password" | "cloudflare-access";

const MODES: readonly AuthMode[] = ["legacy", "hybrid", "accounts"];
const PROVIDERS: readonly AuthProvider[] = ["password", "cloudflare-access"];

// The address users open (the Cloudflare Worker in front of the origin server), used in invite and reset links.
export const DEFAULT_PUBLIC_BASE_URL = "https://missense-resolve-edge.pedigreepro.workers.dev";

export interface AuthSettings {
  mode: AuthMode;
  provider: AuthProvider;
  sessionTtlMs: number;
  sessionIdleMs: number;
  publicBaseUrl: string;
  /** Enables `/setup` only while no user exists. Never logged. */
  adminSetupSecret: string | null;
  /** Shared secret authenticating `X-Edge-Client-IP` from the Cloudflare Worker. Never logged. */
  edgeSharedSecret: string | null;
  queuedPerUser: number;
  /** null = no daily cap (the default, decision 8). */
  serverSecondsPerDay: number | null;
}

function positiveNumber(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Fail-closed default when `AUTH_MODE` is unset:
 *   - `NODE_ENV=production` defaults to `"accounts"` so omitting `AUTH_MODE` never exposes anonymous compute.
 *   - `development` and `test` default to `"legacy"` so keyless local workflows and unit suites need no login.
 */
export function defaultAuthMode(nodeEnv = process.env.NODE_ENV): AuthMode {
  return nodeEnv === "production" ? "accounts" : "legacy";
}

function allowLegacyAuthInProduction(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ALLOW_LEGACY_AUTH_IN_PRODUCTION?.trim().toLowerCase() === "true";
}

export function authSettings(): AuthSettings {
  const rawMode = process.env.AUTH_MODE?.trim().toLowerCase();
  const mode = (rawMode || defaultAuthMode()) as AuthMode;
  const provider = (process.env.AUTH_PROVIDER || "password").trim().toLowerCase() as AuthProvider;
  const cap = process.env.QUOTA_SERVER_SECONDS_PER_DAY;
  return {
    mode,
    provider,
    sessionTtlMs: positiveNumber(process.env.SESSION_TTL_DAYS, 14) * 24 * 60 * 60 * 1000,
    sessionIdleMs: positiveNumber(process.env.SESSION_IDLE_HOURS, 24) * 60 * 60 * 1000,
    publicBaseUrl: (process.env.PUBLIC_BASE_URL || DEFAULT_PUBLIC_BASE_URL).replace(/\/+$/, ""),
    adminSetupSecret: process.env.ADMIN_SETUP_SECRET?.trim() || null,
    edgeSharedSecret: process.env.EDGE_SHARED_SECRET?.trim() || null,
    queuedPerUser: positiveNumber(process.env.QUOTA_QUEUED_PER_USER, 25),
    serverSecondsPerDay: cap && Number(cap) > 0 ? Number(cap) : null,
  };
}

/** Where the account database lives. In-memory under test unless a test redirects it. */
export function accountsDbPath(): string {
  if (process.env.ACCOUNTS_DB_PATH) return process.env.ACCOUNTS_DB_PATH;
  if (process.env.NODE_ENV === "test") return ":memory:";
  return path.join(process.cwd(), "data", "accounts.sqlite");
}

/**
 * Startup check, called from `validateStartupEnvironment`. Returns the problems instead of exiting
 * so it can be tested; the caller decides to refuse to start.
 */
export function authEnvironmentProblems(): string[] {
  const s = authSettings();
  const problems: string[] = [];
  if (!MODES.includes(s.mode)) problems.push(`AUTH_MODE must be one of ${MODES.join(", ")} (got "${process.env.AUTH_MODE}").`);
  if (process.env.NODE_ENV === "production" && s.mode === "legacy" && !allowLegacyAuthInProduction()) {
    problems.push(
      'AUTH_MODE=legacy leaves compute endpoints open to anonymous callers and is refused when NODE_ENV=production. Set AUTH_MODE=accounts (or AUTH_MODE=hybrid), or set ALLOW_LEGACY_AUTH_IN_PRODUCTION=true for an intentional temporary rollback.',
    );
  }
  if (!PROVIDERS.includes(s.provider)) problems.push(`AUTH_PROVIDER must be one of ${PROVIDERS.join(", ")} (got "${process.env.AUTH_PROVIDER}").`);
  // The optional Cloudflare Access provider (WP-A2) is not built. Selecting it must fail closed,
  // never silently fall back to no login.
  if (s.provider === "cloudflare-access") problems.push("AUTH_PROVIDER=cloudflare-access is not implemented yet (WP-A2). Use AUTH_PROVIDER=password.");
  if (s.adminSetupSecret && s.adminSetupSecret.length < 16) problems.push("ADMIN_SETUP_SECRET must be at least 16 characters.");
  if (s.edgeSharedSecret && s.edgeSharedSecret.length < 32) problems.push("EDGE_SHARED_SECRET must be at least 32 characters.");
  try {
    new URL(s.publicBaseUrl);
  } catch {
    problems.push(`PUBLIC_BASE_URL is not a valid URL (got "${process.env.PUBLIC_BASE_URL}").`);
  }
  return problems;
}
