/**
 * observability-telemetry.ts — Dedicated, non-blocking SQLite store for resolver shadow verdicts
 * and core analysis stage timings (MN-05). The parts live in `./telemetry/`.
 *
 * Kept separate from `shared_state.sqlite` so analytics writes never contend with
 * `BiophysicalJobQueue`. Nothing is opened at module import.
 *
 * PRIVACY INVARIANT
 * -----------------
 * Neither table ever stores raw coordinates, alleles, HGVS notations, gene symbols, UniProt
 * accessions, or amino-acid substitutions. Coordinates are one-way HMAC-SHA256 truncated to 16 hex
 * characters (`comparison_hash`), and every textual column is restricted to bounded categorical
 * tags.
 */
import { toShadowRow, toStageRows } from "./telemetry/sanitize.ts";
import { closeStore, enqueueShadowRow, enqueueStageRows, flushStore, resetStoreForTests } from "./telemetry/store.ts";
import type {
  CoreStageTelemetryRunInput,
  ResolverShadowTelemetryInput,
  TelemetryRetentionPolicy,
} from "./telemetry/types.ts";

export type {
  CoreCacheSource,
  CoreStageTelemetryEntry,
  CoreStageTelemetryRunInput,
  CoreStageTelemetryStageSummary,
  CoreTelemetrySummary,
  PercentileSummary,
  ResolverShadowTelemetryInput,
  ResolverShadowTelemetrySummary,
  ShadowTelemetryRung,
  ShadowTelemetryVerdict,
  TelemetryRetentionPolicy,
} from "./telemetry/types.ts";
export { getCoreTelemetrySummary, getResolverShadowTelemetrySummary } from "./telemetry/summary.ts";

/**
 * Enqueues one resolver shadow telemetry record in memory (no disk I/O on the request path) and
 * schedules a batched flush.
 */
export function recordResolverShadowTelemetry(input: ResolverShadowTelemetryInput): void {
  enqueueShadowRow(toShadowRow(input));
}

/**
 * Enqueues one core analysis run's per-stage timing and cache-provenance records in memory (no disk
 * I/O on the request path) and schedules a batched flush.
 */
export function recordCoreStageTelemetry(input: CoreStageTelemetryRunInput): void {
  if (!input.stages.length) return;
  enqueueStageRows(toStageRows(input));
}

/** Writes all buffered rows now and applies bounded retention. */
export function flushObservabilityTelemetry(): void {
  flushStore();
}

/** Flushes any pending telemetry and closes the SQLite handle cleanly. */
export function closeObservabilityTelemetry(): void {
  closeStore();
}

/**
 * Resets module state for unit tests: closes the handle, discards pending rows, the cached totals
 * and the random hash key, and optionally binds the store to a path and retention limits.
 */
export function resetObservabilityTelemetryForTests(
  dbPath?: string,
  retention?: Partial<TelemetryRetentionPolicy>
): void {
  resetStoreForTests(dbPath, retention);
}
