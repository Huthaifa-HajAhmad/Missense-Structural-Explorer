import type { JobType } from "../../../src/shared/computeRouting.ts";
import { parseRoutingRecord } from "../../../src/shared/jobPlacement.ts";

interface WaitingJob {
  id: string;
  type: JobType;
  costEstimateMs: number | null;
}

export interface RunningJob {
  type: JobType;
  cost: number | null;
  started: number | null;
  claimedBy: string | null;
  routing: string | null;
  coreDone: number;
}

export interface AgentWaitingJob {
  id: string;
  placement: string;
  routing: string | null;
}

interface WaitTotal { ahead: number; total: number; known: boolean }
export interface QueueEstimate { queuedAhead: number; etaMs: number | null }

function addWait(wait: WaitTotal, cost: number | null): void {
  wait.ahead++;
  if (cost == null) wait.known = false;
  else wait.total += cost;
}

/** Compute every listed job's position from one set of database reads. */
export function queueReadSnapshot(
  queued: WaitingJob[], running: RunningJob[], agentQueued: AgentWaitingJob[],
  slots: number, foldxSlots: number, p2rankSlots: number, now: number,
): Map<string, QueueEstimate> {
  const estimates = serverEstimates(queued, running, slots, foldxSlots, p2rankSlots, now);
  // Group what each paired computer is running once, instead of rescanning `running` per computer.
  const runningByComputer = new Map<string, RunningJob[]>();
  for (const active of running) {
    if (active.claimedBy == null) continue;
    const list = runningByComputer.get(active.claimedBy);
    if (list) list.push(active);
    else runningByComputer.set(active.claimedBy, [active]);
  }
  const computers = new Map<string, WaitTotal>();
  for (const row of agentQueued) {
    let wait = computers.get(row.placement);
    if (!wait) {
      wait = { ahead: 0, total: 0, known: true };
      for (const active of runningByComputer.get(row.placement) ?? []) {
        const cost = parseRoutingRecord(active.routing)?.expectedMs?.p50 ?? null;
        addWait(wait, cost == null ? null : Math.max(0, cost - (now - (active.started ?? now))));
      }
      computers.set(row.placement, wait);
    }
    estimates.set(row.id, { queuedAhead: wait.ahead, etaMs: wait.known ? Math.round(wait.total) : null });
    addWait(wait, parseRoutingRecord(row.routing)?.expectedMs?.p50 ?? null);
  }
  return estimates;
}

function serverEstimates(
  queued: WaitingJob[], running: RunningJob[], slots: number, foldxSlots: number, p2rankSlots: number, now: number,
): Map<string, QueueEstimate> {
  const all: WaitTotal = { ahead: 0, total: 0, known: true };
  const foldx: WaitTotal = { ahead: 0, total: 0, known: true };
  const p2rank: WaitTotal = { ahead: 0, total: 0, known: true };
  for (const row of running) {
    if (row.claimedBy?.toLowerCase().startsWith("agent:")) continue;
    const remaining = row.cost == null ? null : Math.max(0, row.cost - (now - (row.started ?? now)));
    addWait(all, remaining);
    if (row.type === "foldx" && !row.coreDone) addWait(foldx, remaining);
    if (row.type === "p2rank") addWait(p2rank, remaining);
  }
  const estimates = new Map<string, QueueEstimate>();
  for (const row of queued) {
    const isFoldx = row.type === "foldx";
    const isP2rank = row.type === "p2rank";
    const wait = isFoldx ? foldx : isP2rank ? p2rank : all;
    const toolSlots = isFoldx ? foldxSlots : isP2rank ? p2rankSlots : slots;
    const divisor = Math.max(1, Math.min(slots, toolSlots));
    estimates.set(row.id, { queuedAhead: wait.ahead, etaMs: wait.known ? Math.round(wait.total / divisor) : null });
    addWait(all, row.costEstimateMs);
    if (isFoldx) addWait(foldx, row.costEstimateMs);
    if (isP2rank) addWait(p2rank, row.costEstimateMs);
  }
  return estimates;
}
