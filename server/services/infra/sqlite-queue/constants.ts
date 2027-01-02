import { CONFIG } from "../../../config.ts";
import type { FoldxReadiness } from "../../stability/foldx/readiness.ts";

export function extractPollMetaJson(data: any): string {
  if (!data || typeof data !== "object") return "{}";
  const meta: Record<string, unknown> = {};
  if (typeof data.phase === "string") meta.phase = data.phase;
  if (typeof data.phaseAt === "number") meta.phaseAt = data.phaseAt;
  if (typeof data.mutation === "string") meta.mutation = data.mutation;
  if (data.remoteJobs !== undefined) meta.remoteJobs = data.remoteJobs;
  if (data.structureProvenance !== undefined) meta.structureProvenance = data.structureProvenance;
  if (data.foldxUpdate !== undefined) meta.foldxUpdate = data.foldxUpdate;
  return JSON.stringify(meta);
}

/**
 * Rows the SERVER is (or was) executing, as opposed to a paired computer (WP-F). An agent's job is not
 * server load: it holds no server slot, is not ahead of anyone in the server's queue, and its time is
 * never counted against a person's server time (plan 4.4: "Agent compute is never counted against the
 * server"). `claimed_by` stays set on a job an agent finished, so the history stays attributable.
 */
export const ON_SERVER = "(claimed_by IS NULL OR claimed_by NOT LIKE 'agent:%')";

/**
 * Queued rows the server may start. A job PLACED on a paired computer (`placement = 'agent:<id>'`, set by
 * live routing, WP-G) waits for that computer; the agent registry clears the placement if the computer
 * goes away, so such a job can never wait forever. A job HELD for an interrupted computer
 * (`agent_retry_until`) waits too, until `expireAgentGrace` gives it to the server.
 */
export const SERVER_CLAIMABLE = "(placement IS NULL OR placement NOT LIKE 'agent:%') AND agent_retry_until IS NULL";

/**
 * A lease longer than this is the server's own "finish" lease on a delivered result (agent-jobs.ts,
 * 15 min), never a heartbeat lease (`AGENT_LEASE_SEC` is capped at 600 s).
 */
export const FINISHING_LEASE_FLOOR_MS = 10 * 60 * 1000;

/** Wait time between memory checks while the queue is held for low available RAM. */
export const MEMORY_HOLD_RETRY_MS = 2_000;

/**
 * Removes large structure text inputs, and a computer's result stored while the server finished it
 * (`beginAgentFinish`), when a job reaches a final state. Invalid JSON is left untouched.
 */
export const STRIP_INPUT_DATA_SQL = "CASE WHEN json_valid(data) THEN json_remove(data, '$.wtPdb', '$.pdbText', '$.validatedAgentFinish') ELSE data END";

/**
 * How often a process checks whether a job it is running was ended by another process. During a
 * blue/green deploy both processes answer requests, so a cancel can reach the one that is not running
 * the job: it ends the row, and the running process must then stop the tool itself.
 */
export const ENDED_ELSEWHERE_CHECK_MS = 5_000;

/** Days a positive whole number from the environment, or the fallback. */
export function envDays(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * How long a finished job is kept, so its result can still be polled and listed (`JOB_RETENTION_DAYS`,
 * 14 by default). Both backends use it: a backend that dropped a job when it finished made the reader's
 * next poll answer "not found" instead of the result.
 */
export function jobRetentionMs(): number {
  return envDays("JOB_RETENTION_DAYS", 14) * 86_400_000;
}

/**
 * A job placed on an idle computer that has not claimed it after this long goes to the server. A computer
 * long-polls `/agent/claim` and re-checks every second, so an idle one claims a placed job within seconds;
 * one that does not is refusing it (for example a size its class has since learned it cannot hold).
 */
export const PLACEMENT_IDLE_PATIENCE_MS = 2 * 60 * 1000;

/** A computer's job is handed back after this long even if it keeps renewing its lease: the job cap plus slack. */
export function agentHardCapMs(type: string): number {
  return (type === "foldx" ? CONFIG.timeouts.foldxSec : CONFIG.timeouts.p2rankSec) * 1000 + 60_000;
}

/** Endings after which the same computer may well finish the job: it was paused, or lost the connection. */
export const RECOVERABLE_AGENT_ERRORS = new Set(["agent:aborted", "agent:disconnected"]);

/** Why the server cannot run FoldX, as stored on a job that will run the companion engines only. */
export function foldxUnavailableReasonOf(readiness: FoldxReadiness): "build_expired" | "not_runnable" | "binary_missing" {
  if (readiness.buildExpired) return "build_expired";
  return readiness.binaryFound ? "not_runnable" : "binary_missing";
}

/** The predicted run time of a companion-only job: no FoldX, only the other energetics engines. */
export const COMPANION_ONLY_COST_MS = 15_000;
