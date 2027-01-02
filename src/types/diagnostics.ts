/** The shapes of the server's health and capability responses. */
export interface CacheDiagnostic {
  size: number;
  max: number;
  ttl: string;
}

/** How a fallback tier is doing. Three states, because "could not tell" is not an outage. */
export type FallbackVerdictKind = "ready" | "unavailable" | "unknown";

/**
 * Health of the tier that takes over when a primary service fails.
 *
 * Present only for services on a provider ladder (coordinate translation), and only when
 * the server found the primary unhealthy — its absence means "not applicable", not
 * "fallback is down".
 */
export interface FallbackHealthItem {
  id: string;
  name: string;
  healthy: boolean;
  /** Absent on a payload from an older server; callers fall back to `healthy`. */
  verdict?: FallbackVerdictKind;
  latencyMs: number;
  message: string;
  timestamp: string;
  /** Age of the verdict when it was served, and whether it is past its refresh window. */
  ageMs?: number;
  stale?: boolean;
}

export interface ServiceHealthItem {
  healthy: boolean;
  latencyMs: number;
  message: string;
  timestamp: string;
  /**
   * Up-but-not-yet-serving. Present only for a producer that draws the distinction; absent means
   * "unknown", which a consumer must never render as an outage — or as readiness. `slow` means the
   * check ran out of time without an answer, which is not the same as a refused connection.
   */
  state?: "ready" | "warming_up" | "slow";
  fallback?: FallbackHealthItem;
  /** AlphaGenome only: where its key comes from. `none` + a browser key still counts as ready. */
  keySource?: "server" | "none";
}

export interface DiagnosticsData {
  status: string;
  timestamp: string;
  foldxReady: boolean;
  /** What a not-ready FoldX is missing or its build expiry/agent state. Absent from servers that predate it. */
  foldxDetail?: {
    state?: "installed" | "expiring" | "expired" | "available-via-agent" | "unavailable";
    binaryFound: boolean;
    rotabasePresent: boolean;
    box64Required: boolean;
    box64Present: boolean;
    buildExpiry?: string | null;
    buildExpired?: boolean;
    expiring?: boolean;
    daysUntilExpiry?: number | null;
    availableViaAgent?: boolean;
  };
  /** The local dbNSFP store (optional; MyVariant.info serves the same scores without it). */
  dbnsfp?: {
    path: string;
    present: boolean;
    sizeBytes: number;
    enabled: boolean;
    usable: boolean;
    reason?: string;
    version?: string | null;
    rowCount?: number | null;
  };
  /** The RaSP precomputed stability table. Absent from servers that predate it. */
  rasp?: {
    status: "ready" | "unverified" | "unavailable";
    usable: boolean;
    verified: boolean;
    rows: number;
    proteins: number;
    reason?: string | null;
  };
  /** Candidate resolver rungs evaluated beside the live ladder; counters and latency percentiles only. */
  resolverShadow?: {
    enabled: boolean;
    /** Which answers are compared: once the fast rungs serve live, only the ones both of them missed. */
    evaluationScope?: "remote-fallthroughs-only" | "all-eligible-grch38-snvs";
    /** Live fast-rung answers left out of the comparison. */
    skippedFastRungHits?: number;
    inFlight: number;
    evaluated: number;
    skippedBusy: number;
    outOfScope: number;
    local: Record<"agree" | "disagree" | "miss" | "no-reference" | "error", number>;
    protvar: Record<"agree" | "disagree" | "miss" | "no-reference" | "error", number>;
    persisted?: {
      dbRows: number;
      bufferedRows: number;
      lastFlushedAt: string | null;
    };
    localLatencyMs?: { p50: number | null; p95: number | null };
    protvarLatencyMs?: { p50: number | null; p95: number | null };
  };
  /** Persisted core analysis stage timing, cache provenance, and speculation summaries. */
  coreTelemetry?: {
    totalRuns: number;
    persistedRows: number;
    bufferedRows: number;
    locusSpeculation: Record<string, number>;
    loopBlockedMs: { p50: number | null; p95: number | null; max: number | null };
    totalMs: { p50: number | null; p95: number | null };
    stages: Record<
      string,
      {
        count: number;
        cacheHits: number;
        cacheHitRate: number | null;
        statuses: Record<string, number>;
        durationMs: { p50: number | null; p95: number | null };
        startOffsetMs: { p50: number | null; p95: number | null };
      }
    >;
  };
  /** The server's own Gemini key is usable. Same value as `serverGeminiConfigured`. */
  geminiReady: boolean;
  /** Absent from servers that predate it, like `geminiSessionState`. */
  serverGeminiConfigured?: boolean;
  /** The browser session this request sent in `X-Gemini-Session-ID`; `none` when it sent none. */
  geminiSessionState?: "active" | "expired" | "none";
  geminiModel?: string;
  modelServerReady: boolean;
  /**
   * Whether the ML sidecar can actually serve, as opposed to merely running.
   *
   * The sidecar answers `/health` with `status: "healthy"` the instant uvicorn binds — up to ~180 s
   * before the weights it was spawned to load are usable. `modelServerReady` alone could not tell
   * "warming" from "up" or "down", so the rail reported a green light over engines that would
   * refuse the next request. `offline` is the default, so a payload from a server that predates
   * this field reads as "no information" rather than "warming".
   */
  modelServerState?: "ready" | "warming_up" | "offline";
  p2rankReady?: boolean;
  p2rankStatus?: "ready" | "standby" | "unavailable";
  p2rankJavaVersion?: string | null;
  cacheDiagnostics?: Record<string, CacheDiagnostic>;
  serviceHealth?: Record<string, ServiceHealthItem>;
}

export interface CapabilitiesData {
  status: string;
  timestamp: string;
  system?: {
    platform: string;
    arch?: string;
    nodeVersion?: string;
    sidecarLatencyMs: number;
  };
  engines?: Array<{
    id: string;
    name: string;
    category: string;
    status: "ready" | "warming_up" | "standby" | "unverified" | "unavailable";
    details: Record<string, any>;
  }>;
}

export interface VersionData {
  version: string;
  env: string;
}
