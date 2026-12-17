/**
 * The SQLite handle, the in-memory write buffers and retention of the observability telemetry store.
 * The database opens lazily on first read or flush; writes are batched off the request path into one
 * `BEGIN IMMEDIATE ... COMMIT` transaction.
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { resetFallbackHashKey } from "./sanitize.ts";
import type { BufferedCoreStageRow, BufferedShadowRow, TelemetryRetentionPolicy } from "./types.ts";

const DEFAULT_RETENTION: TelemetryRetentionPolicy = {
  maxShadowRows: 50_000,
  maxCoreStageRows: 100_000,
  maxAgeMs: 30 * 24 * 60 * 60 * 1000,
};

const FLUSH_DELAY_MS = 100;
const MAX_PENDING_BUFFER = 10_000;
const WARN_INTERVAL_MS = 60_000;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS resolver_shadow_telemetry (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at INTEGER NOT NULL,
    revision TEXT,
    comparison_hash TEXT NOT NULL,
    input_category TEXT NOT NULL,
    assembly TEXT NOT NULL,
    served_provider TEXT,
    rung TEXT NOT NULL,
    verdict TEXT NOT NULL,
    reason TEXT,
    duration_ms INTEGER,
    dataset_release TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_resolver_shadow_created
    ON resolver_shadow_telemetry(created_at);
  CREATE INDEX IF NOT EXISTS idx_resolver_shadow_rung_verdict
    ON resolver_shadow_telemetry(rung, verdict);

  CREATE TABLE IF NOT EXISTS core_stage_telemetry (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    revision TEXT,
    stage TEXT NOT NULL,
    start_offset_ms INTEGER NOT NULL,
    settle_offset_ms INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    status TEXT NOT NULL,
    cache_hit INTEGER,
    cache_source TEXT,
    locus_speculation TEXT NOT NULL,
    total_ms INTEGER NOT NULL,
    loop_blocked_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_core_stage_created
    ON core_stage_telemetry(created_at);
  CREATE INDEX IF NOT EXISTS idx_core_stage_stage_status
    ON core_stage_telemetry(stage, status);
  CREATE INDEX IF NOT EXISTS idx_core_stage_run_id
    ON core_stage_telemetry(run_id);
`;

/** Lets the summary cache follow the store without the store importing it. */
export interface StoreObserver {
  /** These rows were just committed. */
  flushed(shadow: readonly BufferedShadowRow[], stages: readonly BufferedCoreStageRow[]): void;
  /** The handle was closed: what was read from it may no longer describe the next one. */
  closed(): void;
}

let observer: StoreObserver | null = null;
let db: DatabaseSync | null = null;
let openedPath: string | null = null;
let testDbPathOverride: string | undefined = undefined;
let retentionPolicy: TelemetryRetentionPolicy = { ...DEFAULT_RETENTION };
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let lastFlushedAtMs: number | null = null;
let lastWarnAtMs = 0;

let shadowBuffer: BufferedShadowRow[] = [];
let stageBuffer: BufferedCoreStageRow[] = [];

const stmtCacheByDb = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

export function observeStore(next: StoreObserver): void {
  observer = next;
}

/** Rows recorded but not yet written, and when the last write happened. */
export function pendingTelemetry() {
  return { shadow: shadowBuffer, stages: stageBuffer, lastFlushedAtMs };
}

export function stmtFor(database: DatabaseSync, sql: string): StatementSync {
  let map = stmtCacheByDb.get(database);
  if (!map) {
    map = new Map();
    stmtCacheByDb.set(database, map);
  }
  let stmt = map.get(sql);
  if (!stmt) {
    stmt = database.prepare(sql);
    map.set(sql, stmt);
  }
  return stmt;
}

export function warnThrottled(context: string, err: unknown): void {
  const now = Date.now();
  if (now - lastWarnAtMs < WARN_INTERVAL_MS) return;
  lastWarnAtMs = now;
  const msg = err instanceof Error ? err.message : String(err);
  console.warn(`[ObservabilityTelemetry] ${context}: ${msg}`);
}

function resolveTelemetryDbPath(): string {
  if (testDbPathOverride !== undefined) return testDbPathOverride;
  const envPath = process.env.OBSERVABILITY_DB_PATH?.trim();
  if (envPath) return envPath;
  if (process.env.NODE_ENV === "test" || process.env.VITEST) return ":memory:";
  return path.join(process.cwd(), "data", "observability_telemetry.sqlite");
}

function closeHandle(): void {
  if (db) {
    try {
      db.close();
    } catch {
      // Nothing to recover: the handle is dropped either way.
    }
    db = null;
    openedPath = null;
  }
  observer?.closed();
}

export function ensureDb(): DatabaseSync | null {
  const targetPath = resolveTelemetryDbPath();
  if (db && openedPath === targetPath) return db;
  if (db) closeHandle();

  try {
    if (targetPath !== ":memory:") fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const instance = new DatabaseSync(targetPath);
    try {
      instance.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
    } catch {
      // `:memory:` does not support WAL; busy_timeout still applies where supported.
    }
    instance.exec(SCHEMA);
    db = instance;
    openedPath = targetPath;
    return db;
  } catch (err) {
    warnThrottled("Failed to open observability SQLite store", err);
    return null;
  }
}

function clearScheduledFlush(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
}

function scheduleFlush(): void {
  if (flushTimer !== null) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushStore();
  }, FLUSH_DELAY_MS);
  flushTimer.unref?.();
}

function pushBounded<T>(buffer: T[], row: T): void {
  if (buffer.length >= MAX_PENDING_BUFFER) buffer.shift();
  buffer.push(row);
}

export function enqueueShadowRow(row: BufferedShadowRow): void {
  pushBounded(shadowBuffer, row);
  scheduleFlush();
}

export function enqueueStageRows(rows: readonly BufferedCoreStageRow[]): void {
  for (const row of rows) pushBounded(stageBuffer, row);
  scheduleFlush();
}

function pruneTable(database: DatabaseSync, table: "resolver_shadow_telemetry" | "core_stage_telemetry", maxRows: number, cutoffMs: number): void {
  stmtFor(database, `DELETE FROM ${table} WHERE created_at < ?`).run(cutoffMs);

  const countRow = stmtFor(database, `SELECT COUNT(*) AS cnt FROM ${table}`).get() as { cnt?: number } | undefined;
  if (Number(countRow?.cnt ?? 0) <= maxRows) return;

  if (maxRows <= 0) {
    database.exec(`DELETE FROM ${table}`);
    return;
  }

  stmtFor(
    database,
    `DELETE FROM ${table} WHERE id <= (SELECT id FROM ${table} ORDER BY id DESC LIMIT 1 OFFSET ?)`
  ).run(maxRows);
}

function writeShadowRows(database: DatabaseSync, rows: readonly BufferedShadowRow[]): void {
  if (rows.length === 0) return;
  const insert = stmtFor(
    database,
    `INSERT INTO resolver_shadow_telemetry (
      created_at, revision, comparison_hash, input_category, assembly,
      served_provider, rung, verdict, reason, duration_ms, dataset_release
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const r of rows) {
    insert.run(
      r.createdAt, r.revision, r.comparisonHash, r.inputCategory, r.assembly,
      r.servedProvider, r.rung, r.verdict, r.reason, r.durationMs, r.datasetRelease
    );
  }
  pruneTable(database, "resolver_shadow_telemetry", retentionPolicy.maxShadowRows, Date.now() - retentionPolicy.maxAgeMs);
}

function writeStageRows(database: DatabaseSync, rows: readonly BufferedCoreStageRow[]): void {
  if (rows.length === 0) return;
  const insert = stmtFor(
    database,
    `INSERT INTO core_stage_telemetry (
      run_id, created_at, revision, stage, start_offset_ms, settle_offset_ms,
      duration_ms, status, cache_hit, cache_source, locus_speculation, total_ms, loop_blocked_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const s of rows) {
    insert.run(
      s.runId, s.createdAt, s.revision, s.stage, s.startOffsetMs, s.settleOffsetMs,
      s.durationMs, s.status, s.cacheHit, s.cacheSource, s.locusSpeculation, s.totalMs, s.loopBlockedMs
    );
  }
  pruneTable(database, "core_stage_telemetry", retentionPolicy.maxCoreStageRows, Date.now() - retentionPolicy.maxAgeMs);
}

/** Writes every buffered row and applies retention (max rows and max age) in one transaction. */
export function flushStore(): void {
  clearScheduledFlush();
  if (shadowBuffer.length === 0 && stageBuffer.length === 0) return;

  const database = ensureDb();
  if (!database) return;

  const pendingShadow = shadowBuffer;
  const pendingStages = stageBuffer;
  let inTx = false;
  try {
    database.exec("BEGIN IMMEDIATE");
    inTx = true;
    writeShadowRows(database, pendingShadow);
    writeStageRows(database, pendingStages);
    database.exec("COMMIT");
    inTx = false;

    shadowBuffer = [];
    stageBuffer = [];
    lastFlushedAtMs = Date.now();
    observer?.flushed(pendingShadow, pendingStages);
  } catch (err) {
    if (inTx) {
      try {
        database.exec("ROLLBACK");
      } catch {
        // Already rolled back by SQLite.
      }
    }
    warnThrottled("Failed to flush telemetry batch", err);
  }
}

export function closeStore(): void {
  flushStore();
  closeHandle();
}

export function resetStoreForTests(dbPath?: string, retention?: Partial<TelemetryRetentionPolicy>): void {
  clearScheduledFlush();
  shadowBuffer = [];
  stageBuffer = [];
  lastFlushedAtMs = null;
  lastWarnAtMs = 0;
  closeHandle();
  resetFallbackHashKey();
  testDbPathOverride = dbPath;
  retentionPolicy = { ...DEFAULT_RETENTION, ...retention };
}
