/**
 * prewarm-claims.ts — Shared background task list and distributed/local in-flight prewarm claims.
 *
 * Lives in `server/services/infra/` (not `server/routes/`) so `prewarm-manager.ts` and infrastructure
 * services never invert layers upward into `routes/`.
 *
 * LAZY INITIALIZATION INVARIANT:
 * Neither SQLite (`DatabaseSync`) nor `ioredis` connects at module import time. Importing `routes.ts`,
 * `middleware.ts`, or `state.ts` in tests or CLI scripts never touches `<cwd>/data/shared_state.sqlite`
 * or opens a Redis socket until a prewarm claim method (`has`, `add`, `delete`) actually runs.
 */
import { DatabaseSync } from "node:sqlite";
import path from "path";
import fs from "fs";
import Redis from "ioredis";
import { CONFIG } from "../../config.ts";

export interface BackgroundTask {
  id: string;
  controller: AbortController;
  promise: Promise<unknown>;
}

export const activeBackgroundTasks: BackgroundTask[] = [];

// Lazily initialized optional Redis Client (pre-warm coordination only)
let redisClient: Redis | null = null;
let redisInitAttempted = false;

/**
 * Formats a Redis connection URL for safe diagnostic logging without leaking credentials or query tokens.
 */
export function redactRedisUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const hasCredentials = parsed.username.length > 0 || parsed.password.length > 0;
    const authSegment = hasCredentials ? "***@" : "";
    const pathname = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.protocol}//${authSegment}${parsed.host}${pathname}`;
  } catch {
    return "[unparseable REDIS_URL]";
  }
}

function getRedisClient(): Redis | null {
  if (redisInitAttempted) return redisClient;
  redisInitAttempted = true;
  if (!process.env.REDIS_URL) return null;

  try {
    console.log(`[Redis] Connecting to Redis URL: ${redactRedisUrl(process.env.REDIS_URL)}`);
    const client = new Redis(process.env.REDIS_URL, {
      maxRetriesPerRequest: 1,
      retryStrategy: () => null, // Fail fast on connection errors
    });

    client.on("error", (err: Error) => {
      console.warn("[Redis] Client error, falling back to local storage:", err.message);
      if (redisClient === client) {
        redisClient = null;
      }
    });
    redisClient = client;
  } catch (err: unknown) {
    console.error("[Redis] Failed to initialize Redis:", err instanceof Error ? err.message : String(err));
    redisClient = null;
  }
  return redisClient;
}

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * IN-FLIGHT PREWARM CLAIMS — one key, one owner, one TTL derived from the queue
 * ─────────────────────────────────────────────────────────────────────────────
 * `add()` is the atomic claim (Redis `SET … NX`, SQLite `INSERT OR IGNORE`); `has()` exists for
 * inspection, not as a gate before `add()`. A caller that wants mutual exclusion must use `add()`'s
 * return value — `has()` followed by `add()` is two round trips and admits two owners.
 *
 * RELEASE BY OWNER: a claim may carry a token, and `delete(key, token)` releases it only while that
 * token still holds it. Without this, a claim whose TTL had expired could be re-claimed by a second
 * caller and then deleted by the FIRST caller's cleanup, silently admitting a third.
 */
export const PREWARM_CLAIM_TTL_MARGIN_MS = 60_000;

/**
 * How long a claim lives.
 *
 * DERIVED, not a literal: a claim must outlive the longest wait its holder is allowed to perform,
 * which is the queue's own stale-queued lease plus its stale-running lease (`prewarm-manager.ts`
 * gives up at exactly those). The margin covers the gap between the holder's deadline check and its
 * own release.
 */
export const PREWARM_CLAIM_TTL_MS =
  CONFIG.timeouts.foldxQueuedLeaseMs + CONFIG.timeouts.foldxReaperLeaseMs + PREWARM_CLAIM_TTL_MARGIN_MS;

class SqliteInFlightPrewarms {
  private db: DatabaseSync | null = null;
  private dbInitAttempted = false;
  private initializedPath: string | null = null;

  private get dbPath(): string {
    return process.env.SHARED_STATE_DB_PATH ?? path.join(process.cwd(), "data", "shared_state.sqlite");
  }

  private getDb(): DatabaseSync | null {
    const targetPath = this.dbPath;
    if (this.dbInitAttempted && this.initializedPath === targetPath) {
      return this.db;
    }
    if (this.db && this.initializedPath !== targetPath) {
      this.close();
    }
    this.dbInitAttempted = true;
    this.initializedPath = targetPath;

    try {
      if (targetPath !== ":memory:") {
        const dir = path.dirname(targetPath);
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true });
        }
      }
      this.db = new DatabaseSync(targetPath);
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA busy_timeout = 5000;");
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS inflight_prewarms (
          key TEXT PRIMARY KEY,
          expires_at INTEGER NOT NULL,
          token TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_prewarms_expiry ON inflight_prewarms(expires_at);
      `);
      try {
        this.db.exec("ALTER TABLE inflight_prewarms ADD COLUMN token TEXT;");
      } catch (alterErr: unknown) {
        const msg = alterErr instanceof Error ? alterErr.message : String(alterErr);
        if (!/duplicate column/i.test(msg)) {
          console.error("[SharedState] Could not add the prewarm claim token column:", msg);
        }
      }
    } catch (err: unknown) {
      console.error(
        "[SharedState] Failed to initialize SQLite database for state, using in-memory fallback:",
        err instanceof Error ? err.message : String(err),
      );
      this.db = null;
    }
    return this.db;
  }

  private inMemoryClaims = new Map<string, { expiresAt: number; token: string | null }>();

  /** One check-and-set. Synchronous by construction: nothing can interleave between the read and the write. */
  private claimInMemory(key: string, token: string | null, expiresAt: number, now: number): boolean {
    const existing = this.inMemoryClaims.get(key);
    if (existing && existing.expiresAt > now) {
      return false;
    }
    this.inMemoryClaims.set(key, { expiresAt, token });
    return true;
  }

  private releaseInMemory(key: string, token: string | undefined, now: number): boolean {
    const claim = this.inMemoryClaims.get(key);
    if (!claim) return false;
    if (claim.expiresAt <= now) {
      this.inMemoryClaims.delete(key);
      return false;
    }
    if (token !== undefined && claim.token !== token) {
      return false;
    }
    return this.inMemoryClaims.delete(key);
  }

  private hasInMemory(key: string, now: number): boolean {
    const claim = this.inMemoryClaims.get(key);
    if (!claim) return false;
    if (claim.expiresAt <= now) {
      this.inMemoryClaims.delete(key);
      return false;
    }
    return true;
  }

  has(key: string): boolean {
    const now = Date.now();
    const db = this.getDb();
    if (!db) {
      return this.hasInMemory(key, now);
    }

    try {
      db.prepare("DELETE FROM inflight_prewarms WHERE expires_at < ?").run(now);
      const row = db.prepare("SELECT 1 FROM inflight_prewarms WHERE key = ?").get(key);
      return Boolean(row);
    } catch (err: unknown) {
      console.error("[SharedState] Error querying SQLite state:", err instanceof Error ? err.message : String(err));
      return this.hasInMemory(key, now);
    }
  }

  add(key: string, token?: string): boolean {
    const now = Date.now();
    const expiresAt = now + PREWARM_CLAIM_TTL_MS;
    const db = this.getDb();

    if (!db) {
      return this.claimInMemory(key, token ?? null, expiresAt, now);
    }

    try {
      db.prepare("DELETE FROM inflight_prewarms WHERE expires_at < ?").run(now);
      const result = db
        .prepare("INSERT OR IGNORE INTO inflight_prewarms (key, expires_at, token) VALUES (?, ?, ?)")
        .run(key, expiresAt, token ?? null);
      return (result.changes ?? 0) > 0;
    } catch (err: unknown) {
      console.error("[SharedState] Error inserting into SQLite state:", err instanceof Error ? err.message : String(err));
      return this.claimInMemory(key, token ?? null, expiresAt, now);
    }
  }

  delete(key: string, token?: string): boolean {
    const now = Date.now();
    const db = this.getDb();
    if (!db) {
      return this.releaseInMemory(key, token, now);
    }

    try {
      const result =
        token === undefined
          ? db.prepare("DELETE FROM inflight_prewarms WHERE key = ?").run(key)
          : db.prepare("DELETE FROM inflight_prewarms WHERE key = ? AND token = ?").run(key, token);
      return (result.changes ?? 0) > 0;
    } catch (err: unknown) {
      console.error("[SharedState] Error deleting from SQLite state:", err instanceof Error ? err.message : String(err));
      return this.releaseInMemory(key, token, now);
    }
  }

  close(): void {
    try {
      this.db?.close();
    } catch {
      // Ignore double-close during teardown
    }
    this.db = null;
    this.dbInitAttempted = false;
    this.initializedPath = null;
  }
}

const sqlitePrewarms = new SqliteInFlightPrewarms();

class RedisInFlightPrewarms {
  /** Seconds, because Redis `EX` takes seconds; derived from the same millisecond constant. */
  private TTL = Math.ceil(PREWARM_CLAIM_TTL_MS / 1000);

  private static readonly RELEASE_IF_OWNER_SCRIPT = `
    if redis.call('get', KEYS[1]) == ARGV[1] then
      return redis.call('del', KEYS[1])
    end
    return 0
  `;

  async has(key: string): Promise<boolean> {
    const client = getRedisClient();
    if (client) {
      try {
        const val = await client.get(`prewarm:${key}`);
        if (val !== null) return true;
      } catch (err: unknown) {
        console.error("[Redis] Error checking prewarm lock:", err instanceof Error ? err.message : String(err));
      }
    }
    return sqlitePrewarms.has(key);
  }

  async add(key: string, token?: string): Promise<boolean> {
    const client = getRedisClient();
    if (client) {
      if (sqlitePrewarms.has(key)) return false;
      try {
        const res = await client.set(`prewarm:${key}`, token ?? "1", "EX", this.TTL, "NX");
        return res === "OK";
      } catch (err: unknown) {
        console.error("[Redis] Error adding prewarm lock:", err instanceof Error ? err.message : String(err));
      }
    }
    return sqlitePrewarms.add(key, token);
  }

  async delete(key: string, token?: string): Promise<boolean> {
    const client = getRedisClient();
    if (client) {
      try {
        if (token === undefined) {
          const res = await client.del(`prewarm:${key}`);
          const releasedFallback = sqlitePrewarms.delete(key);
          return res > 0 || releasedFallback;
        }
        const res = await client.eval(
          RedisInFlightPrewarms.RELEASE_IF_OWNER_SCRIPT,
          1,
          `prewarm:${key}`,
          token,
        );
        const releasedFallback = sqlitePrewarms.delete(key, token);
        return Number(res) > 0 || releasedFallback;
      } catch (err: unknown) {
        console.error("[Redis] Error deleting prewarm lock:", err instanceof Error ? err.message : String(err));
      }
    }
    return sqlitePrewarms.delete(key, token);
  }
}

export const inFlightPrewarms = new RedisInFlightPrewarms();

/** Closes shared-state SQLite and optional Redis client on server shutdown. */
export async function closeStateStores(): Promise<void> {
  sqlitePrewarms.close();
  const client = redisClient;
  redisClient = null;
  redisInitAttempted = false;
  if (!client) return;
  try {
    await client.quit();
  } catch {
    try {
      client.disconnect();
    } catch {
      // Ignore disconnect errors during teardown
    }
  }
}
