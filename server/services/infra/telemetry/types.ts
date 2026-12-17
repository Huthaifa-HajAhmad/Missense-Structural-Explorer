/** Types of the observability telemetry store: what callers record, what is buffered, what is reported. */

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
  /** Unique per run; generated when absent. */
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

export type EvaluatedVerdict = "agree" | "disagree" | "miss" | "no-reference" | "error";

export interface ResolverShadowTelemetrySummary {
  evaluated: number;
  skippedBusy: number;
  outOfScope: number;
  local: Record<EvaluatedVerdict, number>;
  protvar: Record<EvaluatedVerdict, number>;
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

export interface BufferedShadowRow {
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

export interface BufferedCoreStageRow {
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
