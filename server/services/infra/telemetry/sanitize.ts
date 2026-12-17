/**
 * Turns caller input into the only rows the telemetry store accepts. Every textual column is mapped
 * onto a bounded set of categorical tags here, and coordinates are reduced to a keyed hash, so no
 * coordinate, gene, accession or HGVS text can reach SQLite.
 */
import crypto from "node:crypto";
import type {
  BufferedCoreStageRow,
  BufferedShadowRow,
  CoreCacheSource,
  CoreStageTelemetryRunInput,
  ResolverShadowTelemetryInput,
  ShadowTelemetryRung,
  ShadowTelemetryVerdict,
} from "./types.ts";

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

/** Used when no secret is configured: random, so a stored hash cannot be matched to a known variant. */
let fallbackHashKey: Buffer | null = null;

export function resetFallbackHashKey(): void {
  fallbackHashKey = null;
}

function computeComparisonHash(normalizedCoordinate?: string | null): string {
  if (!normalizedCoordinate || !normalizedCoordinate.trim()) return "gate";
  const secret = process.env.APP_SESSION_SECRET || (fallbackHashKey ??= crypto.randomBytes(32));
  return crypto
    .createHmac("sha256", secret)
    .update(normalizedCoordinate.trim())
    .digest("hex")
    .slice(0, 16);
}

function safeRelease(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  return SAFE_RELEASE_PATTERN.test(trimmed) ? trimmed : null;
}

function currentRevision(): string | null {
  return safeRelease(process.env.BUILD_COMMIT || process.env.GIT_COMMIT || process.env.SOURCE_COMMIT);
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

/** First match wins, so the more specific "basis" tags come before the shorter ones. */
const BASIS_HINTS = ["ensembl-canonical", "canonical", "mane", "single", "first-listed"] as const;

const REASON_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/no missense change|not found|not_found|\b404\b/, "not_found"],
  [/more than one gene|canonical readings|ambiguous/, "ambiguous"],
  [/timeout|timed out|aborterror|aborted/, "timeout"],
  [/rate limit|rate_limit|\b429\b/, "rate_limited"],
  [/\bhttp\s*\d{3}\b|\b50[0234]\b|http_error/, "http_error"],
  [/network|fetch failed|econn|enotfound/, "network_error"],
];

/**
 * Maps arbitrary provider error or miss strings onto a fixed, bounded allowlist of categorical tags.
 * Raw strings are NEVER passed through.
 */
function sanitizeShadowReason(raw?: string | null): string | null {
  const norm = raw?.trim().toLowerCase();
  if (!norm) return null;
  if (ALLOWED_STATIC_REASONS.has(norm)) return norm;

  const basisMatch = /^basis[:\s]+([a-z0-9_-]+)$/.exec(norm);
  if (basisMatch) {
    const candidate = `basis:${basisMatch[1]}`;
    return ALLOWED_STATIC_REASONS.has(candidate) ? candidate : "basis:unknown";
  }
  if (norm.includes("basis")) return `basis:${BASIS_HINTS.find(hint => norm.includes(hint)) ?? "unknown"}`;

  return REASON_PATTERNS.find(([pattern]) => pattern.test(norm))?.[1] ?? "exception";
}

function nonNegativeInt(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.round(value));
}

export function toShadowRow(input: ResolverShadowTelemetryInput): BufferedShadowRow {
  const rung = ALLOWED_RUNGS.has(input.rung) ? input.rung : "gate";
  const verdict = ALLOWED_VERDICTS.has(input.verdict) ? input.verdict : "error";
  const isGate = rung === "gate" || verdict === "out-of-scope" || verdict === "skipped-busy";
  const duration = input.durationMs;
  return {
    createdAt: input.createdAt ?? Date.now(),
    revision: currentRevision(),
    comparisonHash: isGate ? "gate" : computeComparisonHash(input.coordinate),
    inputCategory: sanitizeInputCategory(input.inputCategory),
    assembly: sanitizeAssembly(input.assembly),
    servedProvider: sanitizeServedProvider(input.servedProvider),
    rung,
    verdict,
    reason: sanitizeShadowReason(input.reason),
    durationMs: duration === null || duration === undefined || !Number.isFinite(duration) ? null : nonNegativeInt(duration),
    datasetRelease: safeRelease(input.datasetRelease),
  };
}

export function toStageRows(input: CoreStageTelemetryRunInput): BufferedCoreStageRow[] {
  const run = {
    runId: input.runId || crypto.randomUUID(),
    createdAt: input.createdAt ?? Date.now(),
    revision: currentRevision(),
    locusSpeculation: ALLOWED_SPECULATIONS.has(input.locusSpeculation) ? input.locusSpeculation : "none",
    totalMs: nonNegativeInt(input.totalMs),
    loopBlockedMs: nonNegativeInt(input.loopBlockedMs),
  };
  return input.stages.map(s => ({
    ...run,
    stage: ALLOWED_STAGES.has(s.stage) ? s.stage : "unknown",
    startOffsetMs: nonNegativeInt(s.startOffsetMs),
    settleOffsetMs: nonNegativeInt(s.settleOffsetMs),
    durationMs: nonNegativeInt(s.durationMs),
    status: ALLOWED_STAGE_STATUSES.has(s.status) ? s.status : "unknown",
    cacheHit: s.cacheHit === null ? null : s.cacheHit ? 1 : 0,
    cacheSource: ALLOWED_CACHE_SOURCES.has(s.cacheSource) ? s.cacheSource : "untracked",
  }));
}
