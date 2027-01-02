/** The checks a new job passes before it is queued: the submitter's own limits, then placement. */
import { NEWCOMER_RESERVE, QueueLimitError, type SubmitterLimits } from "../queue-owners.ts";
import { AdmissionError, companionOnlyCanStandIn, decide, isToolUnavailableReject, logShadow, placementOf, type routingMode, type AdmissionInput } from "../admission.ts";
import { probeServerHost, SERVER_HOST_ID } from "../host-probe.ts";
import { resolveFoldxReadiness } from "../../stability/foldx/readiness.ts";
import type { Decision, HostFeatures } from "../../../../src/shared/computeRouting.ts";
import type { RoutingRecord } from "../../../../src/shared/jobPlacement.ts";
import { COMPANION_ONLY_COST_MS, foldxUnavailableReasonOf } from "./constants.ts";
import { type SQLiteQueue } from "./sqlite-queue.ts";
import { type EnqueueOptions } from "./types.ts";

export function startOfUtcDay(t: number): number {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function formatMinutes(seconds: number): string {
  const m = Math.round(seconds / 60);
  return m < 120 ? `${m} min` : `${(m / 60).toFixed(1).replace(/\.0$/, "")} h`;
}

/** Throws when this person's queued jobs or server time today are already at their limit. */
export function enforceSubmitterLimits(sqliteQueue: SQLiteQueue, maxQueueLength: number, owner: string, limits: SubmitterLimits): void {
  const { queuedPerUser, queuedPerUserExplicit, serverSecondsPerDay } = limits;
  const queued = sqliteQueue.countQueuedFor(owner);
  /**
   * Work-conserving, like the scheduler: the per-person limit is a SHARE, so it only binds while
   * somebody else is waiting. Alone, a person may fill the queue up to the host backstop, less a
   * small reserve so a colleague who arrives can still submit. When someone else starts waiting,
   * the share applies again: jobs already queued stay queued, new ones wait until the person is
   * back under it, and the scheduler's rotation lets the newcomer's work start first.
   * An admin's explicit limit is a restriction, not a share, and always applies.
   */
  const othersWaiting = sqliteQueue.othersWaiting(owner);
  const alone = othersWaiting === 0 && !queuedPerUserExplicit;
  const limit = alone ? Math.max(queuedPerUser, maxQueueLength - NEWCOMER_RESERVE) : queuedPerUser;
  if (queued >= limit) {
    const waiting = `You already have ${queued} job${queued === 1 ? "" : "s"} waiting`;
    throw new QueueLimitError(
      "QUEUED_PER_USER",
      alone
        ? `${waiting}, which is as many as the server holds for one person. Cancel one, or wait for one to start.`
        : queuedPerUserExplicit
          ? `${waiting} (your limit is ${queuedPerUser}). Cancel one, or wait for one to start.`
          : `${waiting}, and ${othersWaiting === 1 ? "someone else is" : `${othersWaiting} others are`} waiting too, so the limit is ${queuedPerUser} each for now. Your queued jobs are kept; you can add more as they start.`,
    );
  }
  if (serverSecondsPerDay != null) {
    const nowMs = Date.now();
    const usedS = Math.floor(sqliteQueue.serverMsSince(owner, startOfUtcDay(nowMs), nowMs) / 1000);
    const pendingS = Math.floor(sqliteQueue.pendingEstimateMsFor(owner, nowMs) / 1000);
    if (usedS + pendingS >= serverSecondsPerDay) {
      throw new QueueLimitError(
        "DAILY_SERVER_TIME",
        pendingS > 0
          ? `You have used ${formatMinutes(usedS)} of your ${formatMinutes(serverSecondsPerDay)} of server time today, and the jobs you already have waiting need about ${formatMinutes(pendingS)} more. It resets at 00:00 UTC.`
          : `You have used ${formatMinutes(usedS)} of your ${formatMinutes(serverSecondsPerDay)} of server time today. It resets at 00:00 UTC.`,
      );
    }
  }
}

/** Where a new job goes, and the data and cost estimate it is queued with. */
export interface Placement {
  placement: string | null;
  routing: RoutingRecord | null;
  data: any;
  costEstimateMs: number | null | undefined;
}

/**
 * Asks the placement engine about a job whose size is known: in `on` mode it may refuse it, place it,
 * or turn it into a companion-only run; in `shadow` mode the answer is only logged.
 */
export async function placeSubmission(
  sqliteQueue: SQLiteQueue,
  agentHosts: () => HostFeatures[],
  { type, opts, owner, mode }: { type: "foldx" | "p2rank"; opts: EnqueueOptions; owner: string; mode: Exclude<ReturnType<typeof routingMode>, "off"> },
  start: Placement,
): Promise<Placement> {
  let { placement, routing, data: effectiveData, costEstimateMs: effectiveCostEstimateMs } = start;
  const input: AdmissionInput = {
    type,
    residues: opts.residues!,
    isAlphaFoldModel: opts.isAlphaFoldModel,
    ownerId: owner,
    placementPref: opts.placementPref,
  };
  let decision: Decision | undefined;
  let hosts: HostFeatures[] = [];
  try {
    hosts = [await probeServerHost(sqliteQueue.loadSnapshot()), ...agentHosts()];
    decision = decide(input, hosts, sqliteQueue.getCostModels());
  } catch (err: any) {
    // The engine must never be the reason a job cannot be submitted.
    console.warn("[routing] Admission check failed; submitting without it:", err?.message ?? err);
  }
  if (decision) {
    // The median (p50) the engine ranked this server by, so the queue's waiting times and the time shown for the
    // placement agree. The submitter's own estimate stays when the engine has none (P2Rank before enough runs
    // were measured) or cannot run the job here.
    const server = decision.ranked.find((r) => r.hostId === SERVER_HOST_ID);
    effectiveCostEstimateMs = server?.prediction.wallMs?.p50 ?? effectiveCostEstimateMs;
    const toolUnavailable = isToolUnavailableReject(decision, type);
    const companionFallback =
      mode === "on" &&
      type === "foldx" &&
      opts.allowCompanionFallback === true &&
      companionOnlyCanStandIn(decision, { placementPref: opts.placementPref, serverFoldxReady: resolveFoldxReadiness().ready });
    const placed = decision.placement.kind === "reject" ? null : placementOf(decision, hosts);
    logShadow(input, decision, mode === "on" && placed?.placement ? placed.placement : "server", mode, hosts);
    if (mode === "on") {
      if (decision.placement.kind === "reject") {
        if (companionFallback) {
          const readiness = resolveFoldxReadiness();
          const foldxUnavailableReason = foldxUnavailableReasonOf(readiness);
          placement = "server";
          effectiveData = {
            ...(start.data && typeof start.data === "object" ? start.data : {}),
            companionOnly: true,
            foldxUnavailableReason,
          };
          effectiveCostEstimateMs = COMPANION_ONLY_COST_MS;
        } else {
          throw new AdmissionError(decision.reasons, { toolUnavailable });
        }
      } else if (placed && hosts.some((h) => h.kind === "agent")) {
        // A person without a computer sees nothing new: the record is kept only when there was a choice.
        ({ placement, routing } = placed);
      }
    }
  }
  return { placement, routing, data: effectiveData, costEstimateMs: effectiveCostEstimateMs };
}
