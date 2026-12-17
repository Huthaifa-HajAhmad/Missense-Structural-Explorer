/**
 * shadow-tiers.ts — Candidate ladder rungs (local dbNSFP, ProtVar) evaluated beside the live ladder.
 *
 * WHY SHADOW
 * ----------
 * The concordance study (doc/RESOLVER_CONCORDANCE.md) supports the order cache -> local -> ProtVar ->
 * VEP -> VariantValidator, but on 248 variants. Before either rung may answer a clinician, it is run
 * against real traffic WITHOUT serving: after the live ladder has answered, each candidate rung reads the
 * same coordinate, and the two answers are compared on the same numbering basis.
 *
 *   local   vs the served MANE consequence (both MANE-numbered); only MANE-basis local rows count
 *   ProtVar vs the served canonical numbering (both UniProt canonical); only `canonical`/`remapped`
 *
 * Nothing here can change a response: it runs after the outcome is built, fire-and-forget, bounded
 * in flight, and every error is swallowed into a counter. Only fresh resolutions are shadowed (a cache
 * hit has no new evidence and would spend egress), and only GRCh38 SNVs, the rungs' whole scope.
 *
 * Once the rungs serve live (`fast-rungs.ts`), their own answers are not compared with themselves, so
 * the counts cover only the variants both rungs missed. `evaluationScope` says which case applies and
 * `skippedFastRungHits` how many answers were left out.
 *
 * `RESOLVER_SHADOW_TIERS=off` disables it; unset means on, except under tests. Coordinates appear in the
 * disagreement log only outside production or with `RESOLVER_SHADOW_LOG_VARIANTS=true`, matching the
 * route's rule of not logging notations in production.
 */
import type { ResolutionOutcome, ResolvedTranscriptConsequence } from "./types.ts";
import { queryLocalDbnsfpCoordinateReading, readLocalDbnsfpVersion } from "../prediction/dbnsfp_local.ts";
import { fetchProtVarCoordinateMapping, type ProtVarCoordinateMapping } from "../external-api/protvar.ts";
import {
  getResolverShadowTelemetrySummary,
  recordResolverShadowTelemetry,
  resetObservabilityTelemetryForTests,
} from "../infra/observability-telemetry.ts";
import { coordinateLocalLadderEnabled, isFastRungProvider } from "./fast-rungs.ts";

export type ShadowRung = "local" | "protvar";
/** `no-reference`: the live ladder served nothing on this rung's numbering basis to compare with. */
export type ShadowVerdict = "agree" | "disagree" | "miss" | "no-reference" | "error";

interface Reading {
  gene: string;
  pos: number;
  wt: string;
  mut: string;
}

export interface ShadowRungReport {
  verdict: ShadowVerdict;
  reading?: Reading | null;
  detail?: string;
  durationMs?: number;
  datasetRelease?: string | null;
}

export interface ShadowReport {
  coordinate: string;
  assembly?: string;
  inputCategory?: string;
  served: { provider: string; mane: Reading | null; canonical: Reading | null };
  local: ShadowRungReport;
  protvar: ShadowRungReport;
}

export interface ShadowDeps {
  local: typeof queryLocalDbnsfpCoordinateReading;
  protvar: (chrom: string, pos: number, ref: string, alt: string, signal?: AbortSignal) => Promise<ProtVarCoordinateMapping>;
}

const DEFAULT_DEPS: ShadowDeps = { local: queryLocalDbnsfpCoordinateReading, protvar: fetchProtVarCoordinateMapping };

const MAX_IN_FLIGHT = 4;
const PROTVAR_TIMEOUT_MS = 12_000;

const THREE_TO_ONE: Record<string, string> = {
  Ala: "A", Arg: "R", Asn: "N", Asp: "D", Cys: "C", Gln: "Q", Glu: "E", Gly: "G", His: "H", Ile: "I",
  Leu: "L", Lys: "K", Met: "M", Phe: "F", Pro: "P", Ser: "S", Thr: "T", Trp: "W", Tyr: "Y", Val: "V",
};

let inFlight = 0;
let skippedFastRungHits = 0;

/** A fast rung's live answer is not compared with that rung again; counted so the gap is visible. */
function skippedAsFastRungHit(outcome: ResolutionOutcome): boolean {
  if (!isFastRungProvider(outcome.consequence.provider)) return false;
  skippedFastRungHits++;
  return true;
}

function safeLocalDbnsfpVersion(): string | null {
  try {
    return readLocalDbnsfpVersion();
  } catch {
    return null;
  }
}

export function shadowTiersEnabled(): boolean {
  const flag = process.env.RESOLVER_SHADOW_TIERS?.trim().toLowerCase();
  if (flag === "off" || flag === "false" || flag === "0") return false;
  if (flag === "on" || flag === "true" || flag === "1") return true;
  return process.env.NODE_ENV !== "test" && !process.env.VITEST;
}

function logVariants(): boolean {
  return process.env.RESOLVER_SHADOW_LOG_VARIANTS === "true" || process.env.NODE_ENV !== "production";
}

/** Counters and latency summaries for `/api/v1/diagnostics`. Contains no variant data. */
export function getShadowTierStats() {
  const summary = getResolverShadowTelemetrySummary();
  return {
    enabled: shadowTiersEnabled(),
    evaluationScope: coordinateLocalLadderEnabled()
      ? ("remote-fallthroughs-only" as const)
      : ("all-eligible-grch38-snvs" as const),
    skippedFastRungHits,
    inFlight,
    evaluated: summary.evaluated,
    skippedBusy: summary.skippedBusy,
    outOfScope: summary.outOfScope,
    local: summary.local,
    protvar: summary.protvar,
    persisted: summary.persisted,
    localLatencyMs: summary.localLatencyMs,
    protvarLatencyMs: summary.protvarLatencyMs,
  };
}

export function resetShadowTierStats(): void {
  inFlight = 0;
  skippedFastRungHits = 0;
  resetObservabilityTelemetryForTests();
}

/** `ENSP…:p.Arg175His` / `p.(Arg175His)` -> R,175,H; null for anything that is not a missense change. */
function parseHgvsp(hgvsp: string | undefined): { pos: number; wt: string; mut: string } | null {
  const m = /p\.\(?([A-Z][a-z]{2})(\d+)([A-Z][a-z]{2})\)?$/.exec(hgvsp ?? "");
  const wt = m && THREE_TO_ONE[m[1]];
  const mut = m && THREE_TO_ONE[m[3]];
  return m && wt && mut && wt !== mut ? { pos: Number(m[2]), wt, mut } : null;
}

function toReading(tc: ResolvedTranscriptConsequence | undefined): Reading | null {
  const parsed = parseHgvsp(tc?.hgvsp);
  return parsed && tc?.gene_symbol ? { gene: tc.gene_symbol.toUpperCase(), ...parsed } : null;
}

const same = (a: Reading, b: Reading) => a.gene === b.gene && a.pos === b.pos && a.wt === b.wt && a.mut === b.mut;

/** The GRCh38 SNV an outcome resolved, or null when it is out of the shadow rungs' scope. */
function snvOf(outcome: ResolutionOutcome): { chrom: string; pos: number; ref: string; alt: string } | null {
  const c = outcome.consequence;
  const alleles = typeof c.allele_string === "string" ? c.allele_string.split("/") : [];
  if (outcome.assembly !== "GRCh38" || !outcome.proteinChangeFound || !c.seq_region_name || !c.start) return null;
  if (alleles.length !== 2 || !/^[ACGT]$/i.test(alleles[0]) || !/^[ACGT]$/i.test(alleles[1])) return null;
  return { chrom: String(c.seq_region_name).replace(/^chr/i, ""), pos: c.start, ref: alleles[0].toUpperCase(), alt: alleles[1].toUpperCase() };
}

function outOfScopeCategory(outcome: ResolutionOutcome): "non_grch38" | "non_protein_change" | "indel" {
  if (outcome.assembly !== "GRCh38") return "non_grch38";
  if (!outcome.proteinChangeFound) return "non_protein_change";
  return "indel";
}

async function timed<T>(
  fn: () => Promise<T>
): Promise<{ status: "fulfilled"; value: T; durationMs: number } | { status: "rejected"; reason: unknown; durationMs: number }> {
  const startedAt = performance.now();
  try {
    const value = await fn();
    return { status: "fulfilled", value, durationMs: Math.max(0, Math.round(performance.now() - startedAt)) };
  } catch (reason) {
    return { status: "rejected", reason, durationMs: Math.max(0, Math.round(performance.now() - startedAt)) };
  }
}

/** Evaluates both candidate rungs for one outcome. Pure apart from `deps`; never throws. */
export async function evaluateShadowTiers(outcome: ResolutionOutcome, deps: ShadowDeps = DEFAULT_DEPS): Promise<ShadowReport | null> {
  // Also saves the extra outbound ProtVar call.
  if (skippedAsFastRungHit(outcome)) return null;
  const snv = snvOf(outcome);
  if (!snv) return null;

  const mane = toReading(outcome.consequence.transcript_consequences.find(tc => tc.mane_select && tc.hgvsp));
  const canonicalNumbered = outcome.numbering && (outcome.numbering.status === "canonical" || outcome.numbering.status === "remapped");
  const canonical = canonicalNumbered ? toReading(outcome.numbering!.consequence) : null;
  const localRelease = safeLocalDbnsfpVersion();
  const protvarRelease = "protvar-api";

  const report: ShadowReport = {
    coordinate: `${snv.chrom}-${snv.pos}-${snv.ref}-${snv.alt}`,
    assembly: outcome.assembly,
    inputCategory: "snv",
    served: { provider: outcome.consequence.provider, mane, canonical },
    local: { verdict: "miss", datasetRelease: localRelease },
    protvar: { verdict: "miss", datasetRelease: protvarRelease },
  };

  const [local, protvar] = await Promise.all([
    timed(() => deps.local(snv.chrom, snv.pos, snv.ref, snv.alt)),
    timed(() => deps.protvar(snv.chrom, snv.pos, snv.ref, snv.alt, AbortSignal.timeout(PROTVAR_TIMEOUT_MS))),
  ]);

  if (local.status === "rejected") {
    const errMsg = local.reason instanceof Error ? local.reason.message : String(local.reason);
    report.local = { verdict: "error", detail: errMsg, durationMs: local.durationMs, datasetRelease: localRelease };
  } else if (!local.value || local.value.basis !== "mane") {
    report.local = {
      verdict: "miss",
      detail: local.value ? `basis ${local.value.basis}` : undefined,
      durationMs: local.durationMs,
      datasetRelease: localRelease,
    };
  } else {
    const r = local.value.record;
    const wt = (r as { aaref?: string | null }).aaref?.toUpperCase();
    const mut = (r as { aaalt?: string | null }).aaalt?.toUpperCase();
    const reading = wt && mut ? { gene: r.gene.toUpperCase(), pos: r.pos, wt, mut } : null;
    report.local = !reading
      ? { verdict: "miss", detail: "no_reading", durationMs: local.durationMs, datasetRelease: localRelease }
      : !mane
        ? { verdict: "no-reference", reading, detail: "no_reference", durationMs: local.durationMs, datasetRelease: localRelease }
        : { verdict: same(reading, mane) ? "agree" : "disagree", reading, durationMs: local.durationMs, datasetRelease: localRelease };
  }

  if (protvar.status === "rejected") {
    const errMsg = protvar.reason instanceof Error ? protvar.reason.message : String(protvar.reason);
    report.protvar = { verdict: "error", detail: errMsg, durationMs: protvar.durationMs, datasetRelease: protvarRelease };
  } else if (protvar.value.status !== "found") {
    report.protvar = {
      verdict: "miss",
      detail: protvar.value.reason,
      durationMs: protvar.durationMs,
      datasetRelease: protvarRelease,
    };
  } else {
    const p = protvar.value;
    const reading = { gene: p.gene.toUpperCase(), pos: p.position, wt: p.wt, mut: p.mut };
    report.protvar = !canonical
      ? { verdict: "no-reference", reading, detail: "no_reference", durationMs: protvar.durationMs, datasetRelease: protvarRelease }
      : { verdict: same(reading, canonical) ? "agree" : "disagree", reading, durationMs: protvar.durationMs, datasetRelease: protvarRelease };
  }
  return report;
}

function record(report: ShadowReport): void {
  for (const rung of ["local", "protvar"] as const) {
    const r = report[rung];
    recordResolverShadowTelemetry({
      coordinate: report.coordinate,
      inputCategory: report.inputCategory ?? "snv",
      assembly: report.assembly ?? "GRCh38",
      servedProvider: report.served.provider,
      rung,
      verdict: r.verdict,
      reason: r.detail ?? null,
      durationMs: r.durationMs ?? null,
      datasetRelease: r.datasetRelease ?? (rung === "protvar" ? "protvar-api" : safeLocalDbnsfpVersion()),
    });
    if (r.verdict !== "disagree") continue;
    const reference = rung === "local" ? report.served.mane : report.served.canonical;
    console.warn(
      `[Resolver shadow] ${rung} disagrees with ${report.served.provider}`,
      logVariants()
        ? { coordinate: report.coordinate, shadow: r.reading, served: reference }
        : { gene: reference?.gene ?? null }
    );
  }
}

/** Fire-and-forget hook for `resolveCoordinate`. Never affects, delays or fails the caller. */
export function runShadowTiers(outcome: ResolutionOutcome, deps: ShadowDeps = DEFAULT_DEPS): void {
  if (!shadowTiersEnabled()) return;
  if (skippedAsFastRungHit(outcome)) return;
  if (!snvOf(outcome)) {
    const category = outOfScopeCategory(outcome);
    recordResolverShadowTelemetry({
      coordinate: null,
      inputCategory: category,
      assembly: outcome.assembly,
      servedProvider: outcome.consequence.provider,
      rung: "gate",
      verdict: "out-of-scope",
      reason: category,
      durationMs: null,
      datasetRelease: null,
    });
    return;
  }
  if (inFlight >= MAX_IN_FLIGHT) {
    recordResolverShadowTelemetry({
      coordinate: null,
      inputCategory: "snv",
      assembly: outcome.assembly,
      servedProvider: outcome.consequence.provider,
      rung: "gate",
      verdict: "skipped-busy",
      reason: "max_in_flight",
      durationMs: null,
      datasetRelease: null,
    });
    return;
  }
  inFlight++;
  void evaluateShadowTiers(outcome, deps)
    .then(report => {
      if (report) record(report);
    })
    .catch(() => {})
    .finally(() => {
      inFlight = Math.max(0, inFlight - 1);
    });
}
