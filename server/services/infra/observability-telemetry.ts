/**
 * observability-telemetry.ts — Dedicated, non-blocking SQLite store for resolver shadow verdicts
 * and core analysis stage timings (MN-05).
 *
 * Kept separate from `shared_state.sqlite` so analytics writes never contend with
 * `BiophysicalJobQueue`. Opens lazily on first read or flush (never at module import), batches
 * writes off the request critical path in a single `BEGIN IMMEDIATE ... COMMIT` transaction, and
 * enforces bounded row/age retention on flush.
 *
 * PRIVACY INVARIANT
 * -----------------
 * Neither table ever stores raw coordinates, alleles, HGVS notations, gene symbols, UniProt
 * accessions, or amino-acid substitutions. Coordinates are one-way HMAC-SHA256 truncated to 16 hex
 * characters (`comparison_hash`), and every textual column is restricted to bounded categorical
 * tags.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

export type CoreCacheSource = "l1" | "l2" | "stale" | "miss" | "mixed" | "untracked";

export type ShadowTelemetryRung = "local" | "protvar" | "gate";

export type ShadowTelemetryVerdict =
  | "agree"
  | "disagree"
  | "miss"
  | "no-reference"
  | "error"
  | "out-of-scope"
  | "skipped-busy";

export interface ResolverShadowTelemetryInput {
  /** Normalized coordinate (e.g. "17-7675088-C-T") hashed via HMAC, or null for gate events. */
  coordinate?: string | null;
  inputCategory: string;
  assembly: string;
  servedProvider?: string | null;
  rung: ShadowTelemetryRung;
  verdict: ShadowTelemetryVerdict;
  reason?: string | null;
  durationMs?: number | null;
  datasetRelease?: string | null;
  createdAt?: number;
}

export interface CoreStageTelemetryEntry {
  stage: string;
  startOffsetMs: number;
  settleOffsetMs: number;
  durationMs: number;
  status: string;
  cacheHit: boolean | null;
  cacheSource: CoreCacheSource;
}

export interface CoreStageTelemetryRunInput {
  runId?: string;
  createdAt?: number;
  locusSpeculation: string;
  totalMs: number;
  loopBlockedMs: number;
  stages: readonly CoreStageTelemetryEntry[];
}

export interface PercentileSummary {
  p50: number | null;
  p95: number | null;
}

export interface ResolverShadowTelemetrySummary {
  evaluated: number;
  skippedBusy: number;
  outOfScope: number;
  local: Record<"agree" | "disagree" | "miss" | "no-reference" | "error", number>;
  protvar: Record<"agree" | "disagree" | "miss" | "no-reference" | "error", number>;
  persisted: {
    dbRows: number;
    bufferedRows: number;
    lastFlushedAt: string | null;
  };
  localLatencyMs: PercentileSummary;
  protvarLatencyMs: PercentileSummary;
}

export interface CoreStageTelemetryStageSummary {
  count: number;
  cacheHits: number;
  cacheHitRate: number | null;
  statuses: Record<string, number>;
  durationMs: PercentileSummary;
  startOffsetMs: PercentileSummary;
}

export interface CoreTelemetrySummary {
  totalRuns: number;
  persistedRows: number;
  bufferedRows: number;
  locusSpeculation: Record<string, number>;
  loopBlockedMs: { p50: number | null; p95: number | null; max: number | null };
  totalMs: PercentileSummary;
  stages: Record<string, CoreStageTelemetryStageSummary>;
}

export interface TelemetryRetentionPolicy {
  maxShadowRows: number;
  maxCoreStageRows: number;
  maxAgeMs: number;
}

interface BufferedShadowRow {
  createdAt: number;
  revision: string | null;
  comparisonHash: string;
  inputCategory: string;
  assembly: string;
  servedProvider: string | null;
  rung: ShadowTelemetryRung;
  verdict: ShadowTelemetryVerdict;
  reason: string | null;
  durationMs: number | null;
  datasetRelease: string | null;
}

interface BufferedCoreStageRow {
  runId: string;
  createdAt: number;
  revision: string | null;
  stage: string;
  startOffsetMs: number;
  settleOffsetMs: number;
  durationMs: number;
  status: string;
  cacheHit: number | null;
  cacheSource: CoreCacheSource;
  locusSpeculation: string;
  totalMs: number;
  loopBlockedMs: number;
}

const DEFAULT_RETENTION: TelemetryRetentionPolicy = {
  maxShadowRows: 50_000,
  maxCoreStageRows: 100_000,
  maxAgeMs: 30 * 24 * 60 * 60 * 1000,
};

const FLUSH_DELAY_MS = 100;
const MAX_PENDING_BUFFER = 10_000;
const MAX_PERCENTILE_SAMPLES = 20_000;
const MAX_SHADOW_LATENCY_SAMPLES = 10_000;
const WARN_INTERVAL_MS = 60_000;

const ALLOWED_INPUT_CATEGORIES = new Set([
  "snv",
  "indel",
  "non_protein_change",
  "non_grch38",
  "out_of_scope",
  "unknown",
]);

const ALLOWED_ASSEMBLIES = new Set(["GRCh38", "GRCh37", "unknown"]);

const ALLOWED_PROVIDERS = new Set(["ensembl-vep", "variant-validator", "protvar", "local-dbnsfp"]);

const ALLOWED_RUNGS = new Set<ShadowTelemetryRung>(["local", "protvar", "gate"]);

const ALLOWED_VERDICTS = new Set<ShadowTelemetryVerdict>([
  "agree",
  "disagree",
  "miss",
  "no-reference",
  "error",
  "out-of-scope",
  "skipped-busy",
]);

const ALLOWED_STATIC_REASONS = new Set([
  "basis:mane",
  "basis:canonical",
  "basis:ensembl-canonical",
  "basis:single",
  "basis:first-listed",
  "basis:unknown",
  "not_found",
  "ambiguous",
  "timeout",
  "rate_limited",
  "http_error",
  "network_error",
  "non_grch38",
  "indel",
  "non_protein_change",
  "max_in_flight",
  "no_reading",
  "no_reference",
  "exception",
]);

const ALLOWED_STAGES = new Set([
  "clinvar",
  "predictorData",
  "conservationData",
  "stringInteractions",
  "disruptionPredictor",
  "gnomadConstraint",
  "gnomadFrequency",
  "uniprotFeatures",
  "pdbMapping",
  "localFreqs",
]);

const ALLOWED_STAGE_STATUSES = new Set([
  "ok",
  "not_found",
  "error",
  "timeout",
  "unsupported-build",
  "stand-in",
  "pending",
  "unknown",
]);

const ALLOWED_CACHE_SOURCES = new Set<CoreCacheSource>(["l1", "l2", "stale", "miss", "mixed", "untracked"]);

const ALLOWED_SPECULATIONS = new Set(["none", "kept", "discarded", "would-keep", "would-discard"]);

const SAFE_RELEASE_PATTERN = /^[a-zA-Z0-9 ._()/-]{1,64}$/;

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

function stmtFor(database: DatabaseSync, sql: string): StatementSync {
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

function currentRevision(): string | null {
  const rev =
    process.env.BUILD_COMMIT ||
    process.env.GIT_COMMIT ||
    process.env.SOURCE_COMMIT ||
    null;
  if (!rev) return null;
  const trimmed = rev.trim();
  return SAFE_RELEASE_PATTERN.test(trimmed) ? trimmed : null;
}

function resolveTelemetryDbPath(): string {
  if (testDbPathOverride !== undefined) return testDbPathOverride;
  const envPath = process.env.OBSERVABILITY_DB_PATH?.trim();
  if (envPath) return envPath;
  if (process.env.NODE_ENV === "test" || process.env.VITEST) return ":memory:";
  return path.join(process.cwd(), "data", "observability_telemetry.sqlite");
}

function warnThrottled(context: string, err: unknown): void {
  const now = Date.now();
  if (now - lastWarnAtMs < WARN_INTERVAL_MS) return;
  lastWarnAtMs = now;
  const msg = err instanceof Error ? err.message : String(err);
  console.warn(`[ObservabilityTelemetry] ${context}: ${msg}`);
}

function initSchema(database: DatabaseSync): void {
  database.exec(`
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
  `);
}

function ensureDb(): DatabaseSync | null {
  const targetPath = resolveTelemetryDbPath();
  if (db && openedPath === targetPath) return db;

  if (db) {
    try {
      db.close();
    } catch {
      // Ignore close failures when switching paths.
    }
    db = null;
    openedPath = null;
  }

  try {
    if (targetPath !== ":memory:") {
      const dir = path.dirname(targetPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }
    const instance = new DatabaseSync(targetPath);
    try {
      instance.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
    } catch {
      // `:memory:` does not support WAL; busy_timeout still applies where supported.
    }
    initSchema(instance);
    db = instance;
    openedPath = targetPath;
    return db;
  } catch (err) {
    warnThrottled("Failed to open observability SQLite store", err);
    return null;
  }
}

function computeComparisonHash(normalizedCoordinate?: string | null): string {
  if (!normalizedCoordinate || !normalizedCoordinate.trim()) return "gate";
  const secret = process.env.APP_SESSION_SECRET || "mse-telemetry-local";
  return crypto
    .createHmac("sha256", secret)
    .update(normalizedCoordinate.trim())
    .digest("hex")
    .slice(0, 16);
}

function sanitizeInputCategory(raw?: string | null): string {
  if (!raw) return "unknown";
  const norm = raw.trim().toLowerCase();
  return ALLOWED_INPUT_CATEGORIES.has(norm) ? norm : "unknown";
}

function sanitizeAssembly(raw?: string | null): string {
  if (!raw) return "unknown";
  const trimmed = raw.trim();
  return ALLOWED_ASSEMBLIES.has(trimmed) ? trimmed : "unknown";
}

function sanitizeServedProvider(raw?: string | null): string | null {
  if (!raw) return null;
  const norm = raw.trim().toLowerCase();
  return ALLOWED_PROVIDERS.has(norm) ? norm : "other";
}

function sanitizeRung(raw: ShadowTelemetryRung): ShadowTelemetryRung {
  return ALLOWED_RUNGS.has(raw) ? raw : "gate";
}

function sanitizeVerdict(raw: ShadowTelemetryVerdict): ShadowTelemetryVerdict {
  return ALLOWED_VERDICTS.has(raw) ? raw : "error";
}

/**
 * Maps arbitrary provider error or miss strings onto a fixed, bounded allowlist of categorical tags.
 * Raw strings are NEVER passed through, preventing coordinate, gene, or HGVS leakage into SQLite.
 */
function sanitizeShadowReason(raw?: string | null): string | null {
  if (!raw) return null;
  const norm = raw.trim().toLowerCase();
  if (!norm) return null;
  if (ALLOWED_STATIC_REASONS.has(norm)) return norm;

  const basisMatch = /^basis[:\s]+([a-z0-9_-]+)$/.exec(norm);
  if (basisMatch) {
    const candidate = `basis:${basisMatch[1]}`;
    return ALLOWED_STATIC_REASONS.has(candidate) ? candidate : "basis:unknown";
  }
  if (norm.includes("basis")) {
    if (norm.includes("ensembl-canonical")) return "basis:ensembl-canonical";
    if (norm.includes("canonical")) return "basis:canonical";
    if (norm.includes("mane")) return "basis:mane";
    if (norm.includes("single")) return "basis:single";
    if (norm.includes("first-listed")) return "basis:first-listed";
    return "basis:unknown";
  }
  if (norm.includes("no missense change") || norm.includes("not found") || norm.includes("not_found") || /\b404\b/.test(norm)) {
    return "not_found";
  }
  if (norm.includes("more than one gene") || norm.includes("canonical readings") || norm.includes("ambiguous")) {
    return "ambiguous";
  }
  if (norm.includes("timeout") || norm.includes("timed out") || norm.includes("aborterror") || norm.includes("aborted")) {
    return "timeout";
  }
  if (norm.includes("rate limit") || norm.includes("rate_limit") || /\b429\b/.test(norm)) {
    return "rate_limited";
  }
  if (/\bhttp\s*\d{3}\b/.test(norm) || /\b50[0234]\b/.test(norm) || norm.includes("http_error")) {
    return "http_error";
  }
  if (norm.includes("network") || norm.includes("fetch failed") || norm.includes("econn") || norm.includes("enotfound")) {
    return "network_error";
  }
  return "exception";
}

function sanitizeDatasetRelease(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  return SAFE_RELEASE_PATTERN.test(trimmed) ? trimmed : null;
}

function sanitizeStage(raw: string): string {
  return ALLOWED_STAGES.has(raw) ? raw : "unknown";
}

function sanitizeStageStatus(raw: string): string {
  return ALLOWED_STAGE_STATUSES.has(raw) ? raw : "unknown";
}

function sanitizeCacheSource(raw: CoreCacheSource): CoreCacheSource {
  return ALLOWED_CACHE_SOURCES.has(raw) ? raw : "untracked";
}

function sanitizeLocusSpeculation(raw: string): string {
  return ALLOWED_SPECULATIONS.has(raw) ? raw : "none";
}

function nonNegativeInt(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.round(value));
}

function nullableNonNegativeInt(value?: number | null): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  return Math.max(0, Math.round(value));
}

function scheduleFlush(): void {
  if (flushTimer !== null) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushObservabilityTelemetry();
  }, FLUSH_DELAY_MS);
  flushTimer.unref?.();
}

function clearScheduledFlush(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
}

/**
 * Enqueues one resolver shadow telemetry record in O(1) synchronous memory (zero disk I/O on the
 * request path) and schedules a micro-batched flush.
 */
export function recordResolverShadowTelemetry(input: ResolverShadowTelemetryInput): void {
  const rung = sanitizeRung(input.rung);
  const verdict = sanitizeVerdict(input.verdict);
  const isGate = rung === "gate" || verdict === "out-of-scope" || verdict === "skipped-busy";
  const row: BufferedShadowRow = {
    createdAt: input.createdAt ?? Date.now(),
    revision: currentRevision(),
    comparisonHash: isGate ? "gate" : computeComparisonHash(input.coordinate),
    inputCategory: sanitizeInputCategory(input.inputCategory),
    assembly: sanitizeAssembly(input.assembly),
    servedProvider: sanitizeServedProvider(input.servedProvider),
    rung,
    verdict,
    reason: sanitizeShadowReason(input.reason),
    durationMs: nullableNonNegativeInt(input.durationMs),
    datasetRelease: sanitizeDatasetRelease(input.datasetRelease),
  };

  if (shadowBuffer.length >= MAX_PENDING_BUFFER) {
    shadowBuffer.shift();
  }
  shadowBuffer.push(row);
  scheduleFlush();
}

/**
 * Enqueues one core analysis run's per-stage timing and cache-provenance records in O(1)
 * synchronous memory (zero disk I/O on the request path) and schedules a micro-batched flush.
 */
export function recordCoreStageTelemetry(input: CoreStageTelemetryRunInput): void {
  if (!input.stages.length) return;
  const runId = input.runId || crypto.randomUUID();
  const createdAt = input.createdAt ?? Date.now();
  const revision = currentRevision();
  const locusSpeculation = sanitizeLocusSpeculation(input.locusSpeculation);
  const totalMs = nonNegativeInt(input.totalMs);
  const loopBlockedMs = nonNegativeInt(input.loopBlockedMs);

  for (const s of input.stages) {
    const row: BufferedCoreStageRow = {
      runId,
      createdAt,
      revision,
      stage: sanitizeStage(s.stage),
      startOffsetMs: nonNegativeInt(s.startOffsetMs),
      settleOffsetMs: nonNegativeInt(s.settleOffsetMs),
      durationMs: nonNegativeInt(s.durationMs),
      status: sanitizeStageStatus(s.status),
      cacheHit: s.cacheHit === null ? null : s.cacheHit ? 1 : 0,
      cacheSource: sanitizeCacheSource(s.cacheSource),
      locusSpeculation,
      totalMs,
      loopBlockedMs,
    };
    if (stageBuffer.length >= MAX_PENDING_BUFFER) {
      stageBuffer.shift();
    }
    stageBuffer.push(row);
  }

  scheduleFlush();
}

function pruneTable(database: DatabaseSync, table: "resolver_shadow_telemetry" | "core_stage_telemetry", maxRows: number, cutoffMs: number): void {
  stmtFor(database, `DELETE FROM ${table} WHERE created_at < ?`).run(cutoffMs);

  const countRow = stmtFor(database, `SELECT COUNT(*) AS cnt FROM ${table}`).get() as { cnt?: number } | undefined;
  const count = Number(countRow?.cnt ?? 0);
  if (count <= maxRows) return;

  if (maxRows <= 0) {
    database.exec(`DELETE FROM ${table}`);
    return;
  }

  stmtFor(
    database,
    `DELETE FROM ${table} WHERE id <= (SELECT id FROM ${table} ORDER BY id DESC LIMIT 1 OFFSET ?)`
  ).run(maxRows);
}

/**
 * Flushes all buffered telemetry rows to SQLite in a single `BEGIN IMMEDIATE ... COMMIT`
 * transaction and applies bounded retention (max rows and max age).
 */
export function flushObservabilityTelemetry(): void {
  clearScheduledFlush();
  if (shadowBuffer.length === 0 && stageBuffer.length === 0) return;

  const database = ensureDb();
  if (!database) return;

  const pendingShadow = shadowBuffer;
  const pendingStages = stageBuffer;
  const now = Date.now();
  const cutoffMs = now - retentionPolicy.maxAgeMs;

  const insertShadow = stmtFor(
    database,
    `INSERT INTO resolver_shadow_telemetry (
      created_at, revision, comparison_hash, input_category, assembly,
      served_provider, rung, verdict, reason, duration_ms, dataset_release
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  const insertStage = stmtFor(
    database,
    `INSERT INTO core_stage_telemetry (
      run_id, created_at, revision, stage, start_offset_ms, settle_offset_ms,
      duration_ms, status, cache_hit, cache_source, locus_speculation, total_ms, loop_blocked_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  let inTx = false;
  try {
    database.exec("BEGIN IMMEDIATE");
    inTx = true;

    for (const r of pendingShadow) {
      insertShadow.run(
        r.createdAt,
        r.revision,
        r.comparisonHash,
        r.inputCategory,
        r.assembly,
        r.servedProvider,
        r.rung,
        r.verdict,
        r.reason,
        r.durationMs,
        r.datasetRelease
      );
    }

    for (const s of pendingStages) {
      insertStage.run(
        s.runId,
        s.createdAt,
        s.revision,
        s.stage,
        s.startOffsetMs,
        s.settleOffsetMs,
        s.durationMs,
        s.status,
        s.cacheHit,
        s.cacheSource,
        s.locusSpeculation,
        s.totalMs,
        s.loopBlockedMs
      );
    }

    if (pendingShadow.length > 0) {
      pruneTable(database, "resolver_shadow_telemetry", retentionPolicy.maxShadowRows, cutoffMs);
    }
    if (pendingStages.length > 0) {
      pruneTable(database, "core_stage_telemetry", retentionPolicy.maxCoreStageRows, cutoffMs);
    }

    database.exec("COMMIT");
    inTx = false;

    // Drain only what we flushed (preserving any entries pushed re-entrantly).
    shadowBuffer = shadowBuffer.slice(pendingShadow.length);
    stageBuffer = stageBuffer.slice(pendingStages.length);
    lastFlushedAtMs = now;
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

/** Flushes any pending telemetry and closes the SQLite handle cleanly. */
export function closeObservabilityTelemetry(): void {
  clearScheduledFlush();
  if (shadowBuffer.length > 0 || stageBuffer.length > 0) {
    flushObservabilityTelemetry();
  }
  if (db) {
    try {
      db.close();
    } catch {
      // Ignore close errors during shutdown.
    }
    db = null;
    openedPath = null;
  }
}

/**
 * Resets module state for unit tests. Closes any open handle, discards pending buffers, and
 * optionally binds the store to a specific path (e.g. a temp `.sqlite` file to test persistence
 * across close + reopen) and/or retention limits.
 */
export function resetObservabilityTelemetryForTests(
  dbPath?: string,
  retention?: Partial<TelemetryRetentionPolicy>
): void {
  clearScheduledFlush();
  shadowBuffer = [];
  stageBuffer = [];
  lastFlushedAtMs = null;
  lastWarnAtMs = 0;

  if (db) {
    try {
      db.close();
    } catch {
      // Ignore close errors in test teardown.
    }
    db = null;
    openedPath = null;
  }

  testDbPathOverride = dbPath;
  retentionPolicy = {
    maxShadowRows: retention?.maxShadowRows ?? DEFAULT_RETENTION.maxShadowRows,
    maxCoreStageRows: retention?.maxCoreStageRows ?? DEFAULT_RETENTION.maxCoreStageRows,
    maxAgeMs: retention?.maxAgeMs ?? DEFAULT_RETENTION.maxAgeMs,
  };
}

function emptyRungCounts(): Record<"agree" | "disagree" | "miss" | "no-reference" | "error", number> {
  return { agree: 0, disagree: 0, miss: 0, "no-reference": 0, error: 0 };
}

function computePercentiles(values: number[]): PercentileSummary {
  if (values.length === 0) return { p50: null, p95: null };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number): number => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[idx];
  };
  return { p50: at(50), p95: at(95) };
}

function isEvalVerdict(verdict: string): verdict is "agree" | "disagree" | "miss" | "no-reference" | "error" {
  return (
    verdict === "agree" ||
    verdict === "disagree" ||
    verdict === "miss" ||
    verdict === "no-reference" ||
    verdict === "error"
  );
}

/**
 * Aggregates persisted SQLite totals plus unflushed buffered rows for `/api/v1/diagnostics`
 * (`resolverShadow`), retaining counts across restarts without blocking request paths.
 */
export function getResolverShadowTelemetrySummary(): ResolverShadowTelemetrySummary {
  const local = emptyRungCounts();
  const protvar = emptyRungCounts();
  let skippedBusy = 0;
  let outOfScope = 0;
  let dbRows = 0;
  const localDurations: number[] = [];
  const protvarDurations: number[] = [];

  const database = ensureDb();
  if (database) {
    try {
      const totalRow = stmtFor(database, "SELECT COUNT(*) AS cnt FROM resolver_shadow_telemetry").get() as
        | { cnt?: number }
        | undefined;
      dbRows = Number(totalRow?.cnt ?? 0);

      const grouped = stmtFor(
        database,
        "SELECT rung, verdict, COUNT(*) AS cnt FROM resolver_shadow_telemetry GROUP BY rung, verdict"
      ).all() as Array<{ rung: string; verdict: string; cnt: number }>;

      for (const row of grouped) {
        const cnt = Number(row.cnt ?? 0);
        if (row.rung === "local" && isEvalVerdict(row.verdict)) {
          local[row.verdict] += cnt;
        } else if (row.rung === "protvar" && isEvalVerdict(row.verdict)) {
          protvar[row.verdict] += cnt;
        } else if (row.rung === "gate") {
          if (row.verdict === "skipped-busy") skippedBusy += cnt;
          else if (row.verdict === "out-of-scope") outOfScope += cnt;
        }
      }

      const durations = stmtFor(
        database,
        `SELECT rung, duration_ms FROM resolver_shadow_telemetry
         WHERE duration_ms IS NOT NULL AND rung IN ('local', 'protvar')
         ORDER BY id DESC LIMIT ?`
      ).all(MAX_SHADOW_LATENCY_SAMPLES) as Array<{ rung: string; duration_ms: number }>;

      for (const d of durations) {
        if (d.rung === "local") localDurations.push(Number(d.duration_ms));
        else if (d.rung === "protvar") protvarDurations.push(Number(d.duration_ms));
      }
    } catch (err) {
      warnThrottled("Failed reading resolver shadow telemetry summary", err);
    }
  }

  for (const row of shadowBuffer) {
    if (row.rung === "local" && isEvalVerdict(row.verdict)) {
      local[row.verdict]++;
      if (row.durationMs !== null) localDurations.push(row.durationMs);
    } else if (row.rung === "protvar" && isEvalVerdict(row.verdict)) {
      protvar[row.verdict]++;
      if (row.durationMs !== null) protvarDurations.push(row.durationMs);
    } else if (row.rung === "gate") {
      if (row.verdict === "skipped-busy") skippedBusy++;
      else if (row.verdict === "out-of-scope") outOfScope++;
    }
  }

  const localTotal = local.agree + local.disagree + local.miss + local["no-reference"] + local.error;
  const protvarTotal = protvar.agree + protvar.disagree + protvar.miss + protvar["no-reference"] + protvar.error;

  return {
    evaluated: Math.max(localTotal, protvarTotal),
    skippedBusy,
    outOfScope,
    local,
    protvar,
    persisted: {
      dbRows,
      bufferedRows: shadowBuffer.length,
      lastFlushedAt: lastFlushedAtMs !== null ? new Date(lastFlushedAtMs).toISOString() : null,
    },
    localLatencyMs: computePercentiles(localDurations),
    protvarLatencyMs: computePercentiles(protvarDurations),
  };
}

/**
 * Aggregates persisted core-stage telemetry plus unflushed buffered rows for `/api/v1/diagnostics`
 * (`coreTelemetry`).
 */
export function getCoreTelemetrySummary(): CoreTelemetrySummary {
  let persistedRows = 0;
  const seenRunIds = new Set<string>();
  const locusSpeculation: Record<string, number> = {};
  const totalMsSamples: number[] = [];
  const loopBlockedSamples: number[] = [];
  let maxLoopBlockedMs: number | null = null;

  interface StageAccumulator {
    count: number;
    cacheHits: number;
    cacheTracked: number;
    statuses: Record<string, number>;
    durations: number[];
    startOffsets: number[];
  }
  const stageMap = new Map<string, StageAccumulator>();
  const stageAcc = (stage: string): StageAccumulator => {
    let acc = stageMap.get(stage);
    if (!acc) {
      acc = { count: 0, cacheHits: 0, cacheTracked: 0, statuses: {}, durations: [], startOffsets: [] };
      stageMap.set(stage, acc);
    }
    return acc;
  };

  const database = ensureDb();
  if (database) {
    try {
      const totalRow = stmtFor(database, "SELECT COUNT(*) AS cnt FROM core_stage_telemetry").get() as
        | { cnt?: number }
        | undefined;
      persistedRows = Number(totalRow?.cnt ?? 0);

      const runs = stmtFor(
        database,
        `SELECT run_id, MAX(locus_speculation) AS locus_speculation, MAX(total_ms) AS total_ms, MAX(loop_blocked_ms) AS loop_blocked_ms
         FROM core_stage_telemetry
         GROUP BY run_id
         ORDER BY MAX(created_at) DESC, MAX(id) DESC`
      ).all() as Array<{
        run_id: string;
        locus_speculation: string;
        total_ms: number;
        loop_blocked_ms: number;
      }>;

      for (const r of runs) {
        seenRunIds.add(r.run_id);
        locusSpeculation[r.locus_speculation] = (locusSpeculation[r.locus_speculation] ?? 0) + 1;
        const tMs = Number(r.total_ms);
        const lbMs = Number(r.loop_blocked_ms);
        if (totalMsSamples.length < MAX_PERCENTILE_SAMPLES) totalMsSamples.push(tMs);
        if (loopBlockedSamples.length < MAX_PERCENTILE_SAMPLES) loopBlockedSamples.push(lbMs);
        if (maxLoopBlockedMs === null || lbMs > maxLoopBlockedMs) maxLoopBlockedMs = lbMs;
      }

      const stageGrouped = stmtFor(
        database,
        `SELECT stage, status, COUNT(*) AS cnt,
                SUM(CASE WHEN cache_hit = 1 THEN 1 ELSE 0 END) AS cache_hits,
                SUM(CASE WHEN cache_hit IS NOT NULL THEN 1 ELSE 0 END) AS cache_tracked
         FROM core_stage_telemetry
         GROUP BY stage, status`
      ).all() as Array<{
        stage: string;
        status: string;
        cnt: number;
        cache_hits: number;
        cache_tracked: number;
      }>;

      for (const row of stageGrouped) {
        const acc = stageAcc(row.stage);
        const cnt = Number(row.cnt ?? 0);
        acc.count += cnt;
        acc.cacheHits += Number(row.cache_hits ?? 0);
        acc.cacheTracked += Number(row.cache_tracked ?? 0);
        acc.statuses[row.status] = (acc.statuses[row.status] ?? 0) + cnt;
      }

      const timingSamples = stmtFor(
        database,
        `SELECT stage, duration_ms, start_offset_ms
         FROM core_stage_telemetry
         ORDER BY id DESC
         LIMIT ?`
      ).all(MAX_PERCENTILE_SAMPLES) as Array<{
        stage: string;
        duration_ms: number;
        start_offset_ms: number;
      }>;

      for (const row of timingSamples) {
        const acc = stageAcc(row.stage);
        acc.durations.push(Number(row.duration_ms));
        acc.startOffsets.push(Number(row.start_offset_ms));
      }
    } catch (err) {
      warnThrottled("Failed reading core stage telemetry summary", err);
    }
  }

  // Merge unflushed buffered stage rows without double-counting already-persisted runs.
  for (const row of stageBuffer) {
    if (!seenRunIds.has(row.runId)) {
      seenRunIds.add(row.runId);
      locusSpeculation[row.locusSpeculation] = (locusSpeculation[row.locusSpeculation] ?? 0) + 1;
      totalMsSamples.push(row.totalMs);
      loopBlockedSamples.push(row.loopBlockedMs);
      if (maxLoopBlockedMs === null || row.loopBlockedMs > maxLoopBlockedMs) {
        maxLoopBlockedMs = row.loopBlockedMs;
      }
    }

    const acc = stageAcc(row.stage);
    acc.count += 1;
    if (row.cacheHit !== null) {
      acc.cacheTracked += 1;
      if (row.cacheHit === 1) acc.cacheHits += 1;
    }
    acc.statuses[row.status] = (acc.statuses[row.status] ?? 0) + 1;
    acc.durations.push(row.durationMs);
    acc.startOffsets.push(row.startOffsetMs);
  }

  const stages: Record<string, CoreStageTelemetryStageSummary> = {};
  for (const [stage, acc] of [...stageMap.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    stages[stage] = {
      count: acc.count,
      cacheHits: acc.cacheHits,
      cacheHitRate: acc.cacheTracked > 0 ? Number((acc.cacheHits / acc.cacheTracked).toFixed(4)) : null,
      statuses: acc.statuses,
      durationMs: computePercentiles(acc.durations),
      startOffsetMs: computePercentiles(acc.startOffsets),
    };
  }

  const loopPct = computePercentiles(loopBlockedSamples);
  return {
    totalRuns: seenRunIds.size,
    persistedRows,
    bufferedRows: stageBuffer.length,
    locusSpeculation,
    loopBlockedMs: { p50: loopPct.p50, p95: loopPct.p95, max: maxLoopBlockedMs },
    totalMs: computePercentiles(totalMsSamples),
    stages,
  };
}
