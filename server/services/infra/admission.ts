/**
 * admission.ts — asks the placement engine whether a job can run, before it is queued
 * (doc/COMPUTE_ROUTING_PLAN.md WP-D).
 *
 * `COMPUTE_ROUTING` decides what the answer does:
 *   off     the engine is not consulted.
 *   shadow  the engine runs and its Decision is logged as one `[routing:shadow]` JSON line,
 *           and nothing changes. This is how the probe and the learned ceilings are checked against
 *           reality before anyone is refused.
 *   on      (default outside tests) a `reject` becomes HTTP 422 with the engine's reason (or
 *           companion-only server fallback when FoldX is unavailable/expired), and a job whose size
 *           has since gone past a learned out-of-memory ceiling is failed at claim time instead of
 *           being run and killed.
 *
 * The hosts are the shared server and the submitter's own online computers (WP-G2). In `on` a job the
 * engine gives to a computer is PLACED there (`placement = 'agent:<id>'`) and waits for it; in `shadow`
 * the decision over the same hosts is only logged. The hard filters are the same everywhere: the tool is
 * installed, and the structure is not larger than that host class has shown it can hold.
 */
import crypto from "crypto";
import {
  DEFAULT_ROUTING_POLICY,
  costModelKey,
  decidePlacement,
  foldxRepairApplies,
  hostClassOf,
  type CostModels,
  type Decision,
  type HostFeatures,
  type JobFeatures,
  type JobType,
  type PlacementPref,
  type RoutingPolicy,
} from "../../../src/shared/computeRouting.ts";
import type { RoutingRecord } from "../../../src/shared/jobPlacement.ts";

export type RoutingMode = "off" | "shadow" | "on";

/**
 * Default `on` in every non-test deployment (with companion-only fallback when FoldX is unavailable).
 * Under test the default is `off`, so suites that enqueue jobs do not probe the host (the P2Rank
 * check starts Java); the admission and routing tests set the mode explicitly.
 */
export function routingMode(): RoutingMode {
  const fallback: RoutingMode = process.env.NODE_ENV === "test" ? "off" : "on";
  const raw = (process.env.COMPUTE_ROUTING ?? "").trim().toLowerCase();
  if (raw === "off" || raw === "shadow" || raw === "on") return raw;
  if (raw && raw !== warnedRoutingValue) {
    warnedRoutingValue = raw;
    console.warn(`[routing] COMPUTE_ROUTING=${JSON.stringify(raw)} is not "off", "shadow" or "on"; using "${fallback}".`);
  }
  return fallback;
}

/** The last unknown value warned about: the mode is read for every job, the warning is needed once. */
let warnedRoutingValue: string | null = null;

/** The engine refused the job. Answered with 422 and the engine's reader-facing reasons. */
export class AdmissionError extends Error {
  readonly status = 422;
  readonly code = "CANNOT_RUN_HERE";
  readonly toolUnavailable: boolean;
  constructor(readonly reasons: string[], opts?: { toolUnavailable?: boolean }) {
    super(reasons.join(" ") || "This job cannot run on the server.");
    this.name = "AdmissionError";
    this.toolUnavailable = Boolean(opts?.toolUnavailable);
  }
}

const CAPACITY_REJECT_RE = /out of memory|beyond the largest structure|beyond the safe size|needs about .* free/i;
const TOOL_REJECT_RE = /is not set up on it|has not passed its self-test|is older than the required version/i;

/**
 * True when a `reject` decision happened purely because the required tool is missing/unverified/expired
 * on the shared server (and no online eligible user agent could take it), with no host rejected for
 * an OOM ceiling or insufficient RAM.
 */
export function isToolUnavailableReject(decision: Decision, jobType: JobType): boolean {
  if (decision.placement.kind !== "reject") return false;
  if (decision.rejected.length === 0) return false;
  if (decision.rejected.some((r) => CAPACITY_REJECT_RE.test(r.because))) return false;
  const serverRejection = decision.rejected.find((r) => r.hostId === "server");
  if (!serverRejection) return false;
  const toolLabel = jobType === "foldx" ? "FoldX" : "P2Rank";
  return serverRejection.because.includes(toolLabel) && TOOL_REJECT_RE.test(serverRejection.because);
}

/**
 * May a FoldX job the engine refused still run the companion engines on the server? Yes when the server
 * only lacks a working FoldX. Also when a paired computer was too small and the server cannot run FoldX at
 * all, unless the person asked to use their own computer only.
 */
export function companionOnlyCanStandIn(decision: Decision, opts: { placementPref?: PlacementPref; serverFoldxReady: boolean }): boolean {
  if (isToolUnavailableReject(decision, "foldx")) return true;
  if (opts.serverFoldxReady || opts.placementPref === "my_machine") return false;
  return isToolUnavailableReject({ ...decision, rejected: decision.rejected.filter((r) => r.hostId === "server") }, "foldx");
}

/** What the queue knows about a job when it is submitted. */
export interface AdmissionInput {
  type: JobType;
  /** Of the structure actually used; 0 when unknown (the engine is then not consulted). */
  residues: number;
  /** @deprecated Accepted from older submitters; model origin no longer determines repair. */
  isAlphaFoldModel?: boolean;
  ownerId: string;
  placementPref?: PlacementPref;
}

export function jobFeaturesOf(input: AdmissionInput): JobFeatures {
  return {
    type: input.type,
    residues: input.residues,
    chains: 1,
    numberOfRuns: input.type === "foldx" ? 5 : 0,
    repair: input.type === "foldx" ? foldxRepairApplies(input.residues) : false,
    ownerId: input.ownerId,
    requires: [{ tool: input.type }],
  };
}

function envNumber(name: string, fallback: number, ok: (n: number) => boolean): number {
  const raw = process.env[name];
  if (raw == null || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (Number.isFinite(n) && ok(n)) return n;
  console.warn(`[routing] Ignoring ${name}=${JSON.stringify(raw)}: not a valid value; using ${fallback}.`);
  return fallback;
}

/**
 * How long a FoldX job waits for its computer to come back after an interruption, when the shared server
 * cannot run FoldX (`AGENT_FOLDX_RECOVERY_GRACE_MS`, 2 minutes by default; 0 turns the wait off).
 */
export function foldxRecoveryGraceMs(): number {
  return envNumber("AGENT_FOLDX_RECOVERY_GRACE_MS", 120_000, (n) => n >= 0 && n <= 3_600_000);
}

/**
 * The engine's tunables, from the environment (plan section 8), falling back to the shipped defaults.
 * Read per decision so a restart is all a change needs, and a bad value is logged and ignored rather
 * than allowed to make every job look tied, unmeasured or out of memory.
 */
export function routingPolicyFromEnv(placementPref: PlacementPref = "auto"): RoutingPolicy {
  return {
    placementPref,
    minSamples: Math.round(envNumber("COST_MODEL_MIN_SAMPLES", DEFAULT_ROUTING_POLICY.minSamples, (n) => n >= 1 && n <= 1000)),
    ramHeadroom: envNumber("ROUTING_RAM_HEADROOM", DEFAULT_ROUTING_POLICY.ramHeadroom, (n) => n >= 1 && n <= 4),
    nearTieFraction: envNumber("ROUTING_TIE_MARGIN", DEFAULT_ROUTING_POLICY.nearTieFraction, (n) => n >= 0 && n <= 1),
  };
}

/** `hosts`: the server first, then the submitter's computers (none for a person without one). */
export function decide(input: AdmissionInput, hosts: HostFeatures[], models: CostModels): Decision {
  return decidePlacement(jobFeaturesOf(input), hosts, routingPolicyFromEnv(input.placementPref ?? "auto"), models);
}

/**
 * The job's `placement` and the record shown to its owner, for a decision that did not reject.
 * A job the engine keeps on the server is left unplaced (NULL), so the owner's computer may still take
 * it from the backlog if the server is busy; only a computer's placement holds the job for it.
 */
export function placementOf(decision: Decision, hosts: HostFeatures[], now = Date.now()): { placement: string | null; routing: RoutingRecord } {
  const hostId: RoutingRecord["host"] = decision.placement.kind === "agent" ? `agent:${decision.placement.agentId}` : "server";
  const host = hosts.find((h) => h.id === hostId);
  const onAgent = decision.placement.kind === "agent";
  return {
    placement: onAgent ? hostId : null,
    routing: {
      host: hostId,
      computerName: onAgent ? (host?.label ?? null) : null,
      expectedMs: decision.prediction?.wallMs ?? null,
      basis: decision.prediction?.basis ?? null,
      samples: decision.prediction?.samples ?? null,
      reasons: decision.reasons,
      decidedAt: now,
      note: null,
    },
  };
}

/** Pre-warm submissions are skipped: they are speculative and would drown the lines that matter. */
export function logShadow(input: AdmissionInput, decision: Decision, actual: string, mode: "shadow" | "on" = "shadow", hosts: HostFeatures[] = []): void {
  if (input.ownerId === "system") return;
  // A computer's name is the person's own words (often their name or their laptop's): the log says
  // `agent:<id>` instead, like the `actual` field and the ranked host ids.
  const named = hosts.filter((h) => h.kind === "agent" && h.label);
  const scrub = (text: string) => named.reduce((t, h) => t.split(h.label).join(h.id), text);
  console.log(`[routing:${mode}] ${JSON.stringify({
    type: input.type,
    residues: input.residues,
    // A stable pseudonym, so one person's submissions can be followed without logging their account id.
    owner: input.ownerId === "legacy" ? "legacy" : crypto.createHash("sha256").update(input.ownerId).digest("hex").slice(0, 10),
    decision: decision.placement.kind,
    reasons: decision.reasons.map(scrub),
    rejected: decision.rejected,
    ranked: decision.ranked.map((r) => ({ host: r.hostId, wallMs: r.prediction.wallMs, basis: r.prediction.basis, samples: r.prediction.samples })),
    actual,
  })}`);
}

/**
 * At claim time: has a learned out-of-memory ceiling for this host class appeared since the job was
 * queued? Returns the reason to fail it with, or null to run it. Size only: it needs no probe, so the
 * scheduler can ask it synchronously for every claim.
 */
export function ceilingRefusal(
  type: JobType,
  residues: number,
  host: Pick<HostFeatures, "arch" | "emulated" | "cores" | "totalRamBytes">,
  models: CostModels,
): string | null {
  if (!(residues > 0)) return null;
  const ceiling = models[costModelKey(type, hostClassOf(host))]?.oomCeilingResidues;
  if (ceiling == null || residues < ceiling) return null;
  return `This structure (${residues} residues) is too large to run on the shared server: a structure of ${ceiling} residues ran out of memory there. It was not started.`;
}
