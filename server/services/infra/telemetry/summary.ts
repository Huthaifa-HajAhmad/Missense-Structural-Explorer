/**
 * The telemetry summaries of `/api/v1/diagnostics`.
 *
 * Reading the persisted totals scans the tables synchronously, so each summary reads SQLite at most
 * once per {@link SUMMARY_CACHE_TTL_MS}. Rows this process writes or still buffers are added on top,
 * so the counts stay current between reads. Rows removed by retention leave the totals at the next
 * read.
 */
import type { DatabaseSync } from "node:sqlite";
import { ensureDb, observeStore, pendingTelemetry, warnThrottled } from "./store.ts";
import { stmtFor } from "../sqlite-statements.ts";
import type {
  BufferedCoreStageRow,
  BufferedShadowRow,
  CoreStageTelemetryStageSummary,
  CoreTelemetrySummary,
  EvaluatedVerdict,
  PercentileSummary,
  ResolverShadowTelemetrySummary,
} from "./types.ts";

const SUMMARY_CACHE_TTL_MS = 60_000;
/** Percentiles describe the newest rows only; counts cover every row. */
const MAX_PERCENTILE_SAMPLES = 10_000;

interface ShadowTally {
  dbRows: number;
  skippedBusy: number;
  outOfScope: number;
  local: Record<EvaluatedVerdict, number>;
  protvar: Record<EvaluatedVerdict, number>;
  localMs: number[];
  protvarMs: number[];
}

interface StageTally {
  count: number;
  cacheHits: number;
  cacheTracked: number;
  statuses: Record<string, number>;
  durations: number[];
  startOffsets: number[];
}

interface CoreTally {
  persistedRows: number;
  totalRuns: number;
  locusSpeculation: Record<string, number>;
  maxLoopBlockedMs: number | null;
  totalMs: number[];
  loopBlockedMs: number[];
  stages: Record<string, StageTally>;
}

const noVerdicts = (): Record<EvaluatedVerdict, number> => ({ agree: 0, disagree: 0, miss: 0, "no-reference": 0, error: 0 });

const emptyShadow = (): ShadowTally =>
  ({ dbRows: 0, skippedBusy: 0, outOfScope: 0, local: noVerdicts(), protvar: noVerdicts(), localMs: [], protvarMs: [] });

const emptyCore = (): CoreTally =>
  ({ persistedRows: 0, totalRuns: 0, locusSpeculation: {}, maxLoopBlockedMs: null, totalMs: [], loopBlockedMs: [], stages: {} });

function stageTally(tally: CoreTally, stage: string): StageTally {
  return (tally.stages[stage] ??= { count: 0, cacheHits: 0, cacheTracked: 0, statuses: {}, durations: [], startOffsets: [] });
}

function keepNewest(samples: number[]): void {
  if (samples.length > MAX_PERCENTILE_SAMPLES) samples.splice(0, samples.length - MAX_PERCENTILE_SAMPLES);
}

function addVerdicts(tally: ShadowTally, rung: string, verdict: string, count: number): void {
  if (rung === "gate") {
    if (verdict === "skipped-busy") tally.skippedBusy += count;
    else if (verdict === "out-of-scope") tally.outOfScope += count;
    return;
  }
  const counts = rung === "local" ? tally.local : rung === "protvar" ? tally.protvar : null;
  if (counts && Object.hasOwn(counts, verdict)) counts[verdict as EvaluatedVerdict] += count;
}

function addShadowRows(tally: ShadowTally, rows: readonly BufferedShadowRow[]): void {
  for (const row of rows) {
    addVerdicts(tally, row.rung, row.verdict, 1);
    if (row.durationMs === null) continue;
    if (row.rung === "local") tally.localMs.push(row.durationMs);
    else if (row.rung === "protvar") tally.protvarMs.push(row.durationMs);
  }
  keepNewest(tally.localMs);
  keepNewest(tally.protvarMs);
}

/** `rows` holds whole runs: a run is recorded and written in one piece. */
function addStageRows(tally: CoreTally, rows: readonly BufferedCoreStageRow[]): void {
  const runs = new Set<string>();
  for (const row of rows) {
    if (!runs.has(row.runId)) {
      runs.add(row.runId);
      tally.totalRuns++;
      tally.locusSpeculation[row.locusSpeculation] = (tally.locusSpeculation[row.locusSpeculation] ?? 0) + 1;
      tally.totalMs.push(row.totalMs);
      tally.loopBlockedMs.push(row.loopBlockedMs);
      tally.maxLoopBlockedMs = Math.max(tally.maxLoopBlockedMs ?? 0, row.loopBlockedMs);
    }
    const stage = stageTally(tally, row.stage);
    stage.count++;
    if (row.cacheHit !== null) stage.cacheTracked++;
    if (row.cacheHit === 1) stage.cacheHits++;
    stage.statuses[row.status] = (stage.statuses[row.status] ?? 0) + 1;
    stage.durations.push(row.durationMs);
    stage.startOffsets.push(row.startOffsetMs);
  }
  for (const samples of [tally.totalMs, tally.loopBlockedMs]) keepNewest(samples);
  for (const stage of Object.values(tally.stages)) {
    keepNewest(stage.durations);
    keepNewest(stage.startOffsets);
  }
}

function loadShadow(database: DatabaseSync, tally: ShadowTally): void {
  const total = stmtFor(database, "SELECT COUNT(*) AS cnt FROM resolver_shadow_telemetry").get();
  tally.dbRows = Number(total?.cnt ?? 0);

  const grouped = stmtFor(
    database,
    "SELECT rung, verdict, COUNT(*) AS cnt FROM resolver_shadow_telemetry GROUP BY rung, verdict"
  ).all();
  for (const row of grouped) addVerdicts(tally, String(row.rung), String(row.verdict), Number(row.cnt));

  const durations = stmtFor(
    database,
    `SELECT rung, duration_ms FROM resolver_shadow_telemetry
     WHERE duration_ms IS NOT NULL AND rung IN ('local', 'protvar')
     ORDER BY id DESC LIMIT ?`
  ).all(MAX_PERCENTILE_SAMPLES);
  for (const row of durations.reverse()) {
    (row.rung === "local" ? tally.localMs : tally.protvarMs).push(Number(row.duration_ms));
  }
}

function loadRuns(database: DatabaseSync, tally: CoreTally): void {
  const bySpeculation = stmtFor(
    database,
    `SELECT locus_speculation, COUNT(DISTINCT run_id) AS runs, MAX(loop_blocked_ms) AS max_blocked
     FROM core_stage_telemetry GROUP BY locus_speculation`
  ).all();
  for (const row of bySpeculation) {
    tally.locusSpeculation[String(row.locus_speculation)] = Number(row.runs);
    tally.totalRuns += Number(row.runs);
    tally.maxLoopBlockedMs = Math.max(tally.maxLoopBlockedMs ?? 0, Number(row.max_blocked));
  }

  const recent = stmtFor(
    database,
    `SELECT MAX(total_ms) AS total_ms, MAX(loop_blocked_ms) AS loop_blocked_ms
     FROM (SELECT id, run_id, total_ms, loop_blocked_ms FROM core_stage_telemetry ORDER BY id DESC LIMIT ?)
     GROUP BY run_id ORDER BY MAX(id)`
  ).all(MAX_PERCENTILE_SAMPLES);
  for (const row of recent) {
    tally.totalMs.push(Number(row.total_ms));
    tally.loopBlockedMs.push(Number(row.loop_blocked_ms));
  }
}

function loadCore(database: DatabaseSync, tally: CoreTally): void {
  const total = stmtFor(database, "SELECT COUNT(*) AS cnt FROM core_stage_telemetry").get();
  tally.persistedRows = Number(total?.cnt ?? 0);
  loadRuns(database, tally);

  const grouped = stmtFor(
    database,
    `SELECT stage, status, COUNT(*) AS cnt,
            SUM(CASE WHEN cache_hit = 1 THEN 1 ELSE 0 END) AS cache_hits,
            SUM(CASE WHEN cache_hit IS NOT NULL THEN 1 ELSE 0 END) AS cache_tracked
     FROM core_stage_telemetry
     GROUP BY stage, status`
  ).all();
  for (const row of grouped) {
    const stage = stageTally(tally, String(row.stage));
    stage.count += Number(row.cnt);
    stage.cacheHits += Number(row.cache_hits);
    stage.cacheTracked += Number(row.cache_tracked);
    stage.statuses[String(row.status)] = Number(row.cnt);
  }

  const timings = stmtFor(
    database,
    "SELECT stage, duration_ms, start_offset_ms FROM core_stage_telemetry ORDER BY id DESC LIMIT ?"
  ).all(MAX_PERCENTILE_SAMPLES);
  for (const row of timings.reverse()) {
    const stage = stageTally(tally, String(row.stage));
    stage.durations.push(Number(row.duration_ms));
    stage.startOffsets.push(Number(row.start_offset_ms));
  }
}

function cachedTotals<T>(empty: () => T, load: (database: DatabaseSync, tally: T) => void, context: string) {
  let held: { readAt: number; tally: T } | null = null;
  let version = 0;
  return {
    /** Prepares access to persisted totals without eagerly cloning on memo hits. A failed read is not cached. */
    prepare(): { cacheable: boolean; version: number; cloneTally: () => T } {
      if (held && Date.now() - held.readAt < SUMMARY_CACHE_TTL_MS) {
        const currentHeld = held;
        return { cacheable: true, version, cloneTally: () => structuredClone(currentHeld.tally) };
      }
      const database = ensureDb();
      const tally = empty();
      if (!database) {
        held = null;
        version++;
        return { cacheable: false, version, cloneTally: () => tally };
      }
      try {
        load(database, tally);
      } catch (err) {
        warnThrottled(context, err);
        held = null;
        version++;
        return { cacheable: false, version, cloneTally: () => tally };
      }
      const currentHeld = { readAt: Date.now(), tally };
      held = currentHeld;
      version++;
      return { cacheable: true, version, cloneTally: () => structuredClone(currentHeld.tally) };
    },
    update(change: (tally: T) => void): void {
      if (held) {
        change(held.tally);
        version++;
      }
    },
    drop(): void {
      held = null;
      version++;
    },
  };
}

const shadowTotals = cachedTotals(emptyShadow, loadShadow, "Failed reading resolver shadow telemetry summary");
const coreTotals = cachedTotals(emptyCore, loadCore, "Failed reading core stage telemetry summary");

let shadowSummaryMemo: {
  totalsVersion: number;
  writeSeq: number;
  lastFlushedAtMs: number | null;
  summary: ResolverShadowTelemetrySummary;
} | null = null;

let coreSummaryMemo: {
  totalsVersion: number;
  writeSeq: number;
  summary: CoreTelemetrySummary;
} | null = null;

observeStore({
  flushed(shadow, stages, pruned) {
    if (pruned?.shadow) {
      shadowTotals.drop();
    } else if (shadow.length > 0) {
      shadowTotals.update(tally => {
        tally.dbRows += shadow.length;
        addShadowRows(tally, shadow);
      });
    }
    if (pruned?.stages) {
      coreTotals.drop();
    } else if (stages.length > 0) {
      coreTotals.update(tally => {
        tally.persistedRows += stages.length;
        addStageRows(tally, stages);
      });
    }
  },
  closed() {
    shadowTotals.drop();
    coreTotals.drop();
    shadowSummaryMemo = null;
    coreSummaryMemo = null;
  },
});

function percentiles(values: number[]): PercentileSummary {
  if (values.length === 0) return { p50: null, p95: null };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number): number => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
  return { p50: at(50), p95: at(95) };
}

const sum = (counts: Record<EvaluatedVerdict, number>) => Object.values(counts).reduce((a, b) => a + b, 0);

/** Persisted plus buffered resolver shadow verdicts (`resolverShadow`), kept across restarts. */
export function getResolverShadowTelemetrySummary(): ResolverShadowTelemetrySummary {
  const prepared = shadowTotals.prepare();
  const { shadow, lastFlushedAtMs, shadowWriteSeq } = pendingTelemetry();
  if (
    prepared.cacheable &&
    shadowSummaryMemo &&
    shadowSummaryMemo.totalsVersion === prepared.version &&
    shadowSummaryMemo.writeSeq === shadowWriteSeq &&
    shadowSummaryMemo.lastFlushedAtMs === lastFlushedAtMs
  ) {
    return structuredClone(shadowSummaryMemo.summary);
  }
  const tally = prepared.cloneTally();
  addShadowRows(tally, shadow);
  const summary: ResolverShadowTelemetrySummary = {
    evaluated: Math.max(sum(tally.local), sum(tally.protvar)),
    skippedBusy: tally.skippedBusy,
    outOfScope: tally.outOfScope,
    local: tally.local,
    protvar: tally.protvar,
    persisted: {
      dbRows: tally.dbRows,
      bufferedRows: shadow.length,
      lastFlushedAt: lastFlushedAtMs !== null ? new Date(lastFlushedAtMs).toISOString() : null,
    },
    localLatencyMs: percentiles(tally.localMs),
    protvarLatencyMs: percentiles(tally.protvarMs),
  };
  if (prepared.cacheable) {
    shadowSummaryMemo = { totalsVersion: prepared.version, writeSeq: shadowWriteSeq, lastFlushedAtMs, summary };
  }
  return structuredClone(summary);
}

function toStageSummary(stage: StageTally): CoreStageTelemetryStageSummary {
  return {
    count: stage.count,
    cacheHits: stage.cacheHits,
    cacheHitRate: stage.cacheTracked > 0 ? Number((stage.cacheHits / stage.cacheTracked).toFixed(4)) : null,
    statuses: stage.statuses,
    durationMs: percentiles(stage.durations),
    startOffsetMs: percentiles(stage.startOffsets),
  };
}

/** Persisted plus buffered core-stage telemetry (`coreTelemetry`). */
export function getCoreTelemetrySummary(): CoreTelemetrySummary {
  const prepared = coreTotals.prepare();
  const { stages, stageWriteSeq } = pendingTelemetry();
  if (
    prepared.cacheable &&
    coreSummaryMemo &&
    coreSummaryMemo.totalsVersion === prepared.version &&
    coreSummaryMemo.writeSeq === stageWriteSeq
  ) {
    return structuredClone(coreSummaryMemo.summary);
  }
  const tally = prepared.cloneTally();
  addStageRows(tally, stages);
  const names = Object.keys(tally.stages).sort((a, b) => a.localeCompare(b));
  const summary: CoreTelemetrySummary = {
    totalRuns: tally.totalRuns,
    persistedRows: tally.persistedRows,
    bufferedRows: stages.length,
    locusSpeculation: tally.locusSpeculation,
    loopBlockedMs: { ...percentiles(tally.loopBlockedMs), max: tally.maxLoopBlockedMs },
    totalMs: percentiles(tally.totalMs),
    stages: Object.fromEntries(names.map(name => [name, toStageSummary(tally.stages[name])])),
  };
  if (prepared.cacheable) {
    coreSummaryMemo = { totalsVersion: prepared.version, writeSeq: stageWriteSeq, summary };
  }
  return structuredClone(summary);
}
