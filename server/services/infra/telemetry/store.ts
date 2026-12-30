/**
 * The SQLite handle, the in-memory write buffers and retention of the observability telemetry store.
 * The database opens lazily on first read or flush; writes are batched off the request path into one
 * `BEGIN IMMEDIATE ... COMMIT` transaction.
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { stmtFor } from "../sqlite-statements.ts";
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
const PRUNE_INTERVAL_MS = 5 * 60_000;
const PRUNE_ROW_BUDGET = 1_000;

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
  flushed(
    shadow: readonly BufferedShadowRow[],
    stages: readonly BufferedCoreStageRow[],
    pruned?: { shadow: boolean; stages: boolean }
  ): void;
  /** The handle was closed: what was read from it may no longer describe the next one. */
  closed(): void;
}

interface TablePruneState {
  knownRows: number | null;
  oldestCreatedAtLb: number | null;
  lastPrunedAtMs: number;
  rowsSincePrune: number;
}

const emptyPruneState = (): TablePruneState => ({
  knownRows: null,
  oldestCreatedAtLb: null,
  lastPrunedAtMs: 0,
  rowsSincePrune: 0,
});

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
let shadowPruneState = emptyPruneState();
let stagePruneState = emptyPruneState();
let lastKnownDataVersion: number | null = null;
let shadowWriteSeq = 0;
let stageWriteSeq = 0;

export function observeStore(next: StoreObserver): void {
  observer = next;
}

/** Rows recorded but not yet written, and when the last write happened. */
export function pendingTelemetry() {
  return { shadow: shadowBuffer, stages: stageBuffer, lastFlushedAtMs, shadowWriteSeq, stageWriteSeq };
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
  shadowPruneState = emptyPruneState();
  stagePruneState = emptyPruneState();
  lastKnownDataVersion = null;
  shadowWriteSeq++;
  stageWriteSeq++;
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
  shadowWriteSeq++;
  scheduleFlush();
}

export function enqueueStageRows(rows: readonly BufferedCoreStageRow[]): void {
  if (rows.length === 0) return;
  for (const row of rows) pushBounded(stageBuffer, row);
  stageWriteSeq++;
  scheduleFlush();
}

function pruneTable(
  database: DatabaseSync,
  table: "resolver_shadow_telemetry" | "core_stage_telemetry",
  maxRows: number,
  cutoffMs: number
): { deleted: boolean; rowCount: number; oldestCreatedAtLb: number | null } {
  const ageRes = stmtFor(database, `DELETE FROM ${table} WHERE created_at < ?`).run(cutoffMs);
  const stats = stmtFor(database, `SELECT COUNT(*) AS cnt, MIN(created_at) AS oldest FROM ${table}`).get() as
    | { cnt?: number; oldest?: number | null }
    | undefined;
  const cnt = Number(stats?.cnt ?? 0);
  if (cnt <= maxRows) {
    return {
      deleted: Number(ageRes.changes) > 0,
      rowCount: cnt,
      oldestCreatedAtLb: cnt > 0 && stats?.oldest != null ? Number(stats.oldest) : null,
    };
  }

  if (maxRows <= 0) {
    database.exec(`DELETE FROM ${table}`);
    return { deleted: Number(ageRes.changes) > 0 || cnt > 0, rowCount: 0, oldestCreatedAtLb: null };
  }

  const overflowOffset = cnt - maxRows - 1;
  if (overflowOffset < 0) {
    return {
      deleted: Number(ageRes.changes) > 0,
      rowCount: cnt,
      oldestCreatedAtLb: cnt > 0 && stats?.oldest != null ? Number(stats.oldest) : null,
    };
  }
  const capRes = stmtFor(
    database,
    `DELETE FROM ${table} WHERE id <= (SELECT id FROM ${table} ORDER BY id ASC LIMIT 1 OFFSET ?)`
  ).run(overflowOffset);
  const remaining = Math.max(0, cnt - Number(capRes.changes));
  const oldestRow = remaining > 0
    ? (stmtFor(database, `SELECT MIN(created_at) AS oldest FROM ${table}`).get() as { oldest?: number | null } | undefined)
    : undefined;
  return {
    deleted: Number(ageRes.changes) > 0 || Number(capRes.changes) > 0,
    rowCount: remaining,
    oldestCreatedAtLb: remaining > 0 && oldestRow?.oldest != null ? Number(oldestRow.oldest) : null,
  };
}

function maybePruneTable(
  database: DatabaseSync,
  table: "resolver_shadow_telemetry" | "core_stage_telemetry",
  maxRows: number,
  state: TablePruneState,
  batchSize: number,
  batchMinCreatedAt: number
): { nextState: TablePruneState; pruned: boolean } {
  const now = Date.now();
  const cutoffMs = now - retentionPolicy.maxAgeMs;
  if (
    state.knownRows === null ||
    state.lastPrunedAtMs === 0 ||
    state.knownRows + batchSize > maxRows ||
    batchMinCreatedAt < cutoffMs ||
    (state.oldestCreatedAtLb !== null && state.oldestCreatedAtLb < cutoffMs) ||
    now - state.lastPrunedAtMs >= PRUNE_INTERVAL_MS ||
    state.rowsSincePrune + batchSize >= PRUNE_ROW_BUDGET
  ) {
    const res = pruneTable(database, table, maxRows, cutoffMs);
    return {
      nextState: {
        knownRows: res.rowCount,
        oldestCreatedAtLb: res.oldestCreatedAtLb,
        lastPrunedAtMs: now,
        rowsSincePrune: 0,
      },
      pruned: res.deleted,
    };
  }
  return {
    nextState: {
      knownRows: state.knownRows + batchSize,
      oldestCreatedAtLb: state.oldestCreatedAtLb === null ? batchMinCreatedAt : Math.min(state.oldestCreatedAtLb, batchMinCreatedAt),
      lastPrunedAtMs: state.lastPrunedAtMs,
      rowsSincePrune: state.rowsSincePrune + batchSize,
    },
    pruned: false,
  };
}

function writeShadowRows(
  database: DatabaseSync,
  rows: readonly BufferedShadowRow[],
  state: TablePruneState
): { nextState: TablePruneState; pruned: boolean } {
  if (rows.length === 0) return { nextState: state, pruned: false };
  const insert = stmtFor(
    database,
    `INSERT INTO resolver_shadow_telemetry (
      created_at, revision, comparison_hash, input_category, assembly,
      served_provider, rung, verdict, reason, duration_ms, dataset_release
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  let batchMinCreatedAt = rows[0].createdAt;
  for (const r of rows) {
    if (r.createdAt < batchMinCreatedAt) batchMinCreatedAt = r.createdAt;
    insert.run(
      r.createdAt, r.revision, r.comparisonHash, r.inputCategory, r.assembly,
      r.servedProvider, r.rung, r.verdict, r.reason, r.durationMs, r.datasetRelease
    );
  }
  return maybePruneTable(database, "resolver_shadow_telemetry", retentionPolicy.maxShadowRows, state, rows.length, batchMinCreatedAt);
}

function writeStageRows(
  database: DatabaseSync,
  rows: readonly BufferedCoreStageRow[],
  state: TablePruneState
): { nextState: TablePruneState; pruned: boolean } {
  if (rows.length === 0) return { nextState: state, pruned: false };
  const insert = stmtFor(
    database,
    `INSERT INTO core_stage_telemetry (
      run_id, created_at, revision, stage, start_offset_ms, settle_offset_ms,
      duration_ms, status, cache_hit, cache_source, locus_speculation, total_ms, loop_blocked_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  let batchMinCreatedAt = rows[0].createdAt;
  for (const s of rows) {
    if (s.createdAt < batchMinCreatedAt) batchMinCreatedAt = s.createdAt;
    insert.run(
      s.runId, s.createdAt, s.revision, s.stage, s.startOffsetMs, s.settleOffsetMs,
      s.durationMs, s.status, s.cacheHit, s.cacheSource, s.locusSpeculation, s.totalMs, s.loopBlockedMs
    );
  }
  return maybePruneTable(database, "core_stage_telemetry", retentionPolicy.maxCoreStageRows, state, rows.length, batchMinCreatedAt);
}

function readDataVersion(database: DatabaseSync): number | null {
  const row = stmtFor(database, "PRAGMA data_version").get() as { data_version?: number } | undefined;
  return row?.data_version != null ? Number(row.data_version) : null;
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
    const version = readDataVersion(database);
    const externalChange = lastKnownDataVersion !== null && version !== null && version !== lastKnownDataVersion;
    const baseShadowState = externalChange ? emptyPruneState() : shadowPruneState;
    const baseStageState = externalChange ? emptyPruneState() : stagePruneState;
    const shadowResult = writeShadowRows(database, pendingShadow, baseShadowState);
    const stageResult = writeStageRows(database, pendingStages, baseStageState);
    database.exec("COMMIT");
    inTx = false;

    lastKnownDataVersion = version;
    shadowPruneState = shadowResult.nextState;
    stagePruneState = stageResult.nextState;
    shadowBuffer = [];
    stageBuffer = [];
    if (pendingShadow.length > 0) shadowWriteSeq++;
    if (pendingStages.length > 0) stageWriteSeq++;
    lastFlushedAtMs = Date.now();
    observer?.flushed(pendingShadow, pendingStages, { shadow: shadowResult.pruned, stages: stageResult.pruned });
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
  shadowPruneState = emptyPruneState();
  stagePruneState = emptyPruneState();
  lastKnownDataVersion = null;
  shadowWriteSeq++;
  stageWriteSeq++;
  lastFlushedAtMs = null;
  lastWarnAtMs = 0;
  closeHandle();
  resetFallbackHashKey();
  testDbPathOverride = dbPath;
  retentionPolicy = { ...DEFAULT_RETENTION, ...retention };
}
