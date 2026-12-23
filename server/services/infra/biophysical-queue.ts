import fs from "fs";
import { migrateJobLabels } from "./queue-label-migration.ts";
import path from "path";
import crypto from "crypto";
import { DatabaseSync } from "node:sqlite";
import { CONFIG, resolveFoldxConcurrency, resolveP2RankConcurrency } from "../../config.ts";
import { initialDeploymentPaused } from "../../deployment-role.ts";
import { LEGACY_OWNER, NEWCOMER_RESERVE, SYSTEM_OWNER, SYSTEM_PRIORITY, QueueLimitError, type SubmitterLimits } from "./queue-owners.ts";
import { CostModelCache, ensureTelemetryTable, recordTelemetry } from "./compute-telemetry.ts";
import { runInJobMeter } from "./job-meter.ts";
import { runWithEgressOwner } from "./egress-context.ts";
import { newCacheScope, runInCacheScope } from "./cache-scope.ts";
import { ProcessTreeSampler } from "./process-sampler.ts";
import { queueReadSnapshot, type RunningJob, type AgentWaitingJob } from "./queue-read-snapshot.ts";
import { toJobSummary, type JobListRow } from "./queue-job-summary.ts";
import { classifyJobFailure, DID_NOT_FIT_IN_MEMORY } from "./failure-class.ts";
import { AdmissionError, ceilingRefusal, companionOnlyCanStandIn, decide, foldxRecoveryGraceMs, isToolUnavailableReject, logShadow, placementOf, routingMode, type AdmissionInput } from "./admission.ts";
import { freeRamBytes, probeServerHost, serverHostFacts, serverProvenance, serverToolVersion, SERVER_HOST_ID } from "./host-probe.ts";
import { resolveFoldxReadiness, type FoldxReadiness } from "../stability/foldx/readiness.ts";
import { hasOnlineFoldxAgent } from "./agent-registry.ts";
import { getUserById } from "../../auth/store.ts";
import { foldxRepairApplies, hostClassOf, type CostModels, type Decision, type HostFeatures, type JobType, type PlacementPref } from "../../../src/shared/computeRouting.ts";
import {
  parseRoutingRecord,
  runsOnFor,
  serverRecordAfter,
  type JobRunsOn,
  type JobSummary,
  type QueueHold,
  type RoutingRecord,
} from "../../../src/shared/jobPlacement.ts";
import type { AgentRecentWork } from "../../../src/shared/agentProtocol.ts";
import type { JobStatus } from "../../../src/shared/jobStatus.ts";
import { inWriteTransaction } from "../../utils/sqlite-transaction.ts";

function extractPollMetaJson(data: any): string {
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

export interface QueueJobUpdateEvent {
  jobId: string;
  type: "foldx" | "p2rank";
  status: "running" | "completed" | "failed";
  phase?: string;
  error?: string;
}

export interface QueueJob {
  id: string;
  type: "foldx" | "p2rank";
  data: any;
  status: JobStatus;
  result?: any;
  error?: string;
  createdAt: number;
  /** When the queue started EXECUTING this job; null while it is still queued. */
  startedAt?: number | null;
  /** Who submitted it: a user id, `system` (pre-warm) or `legacy` (rows from before accounts). */
  ownerId?: string;
  priority?: number;
  costEstimateMs?: number | null;
  /** `agent:<id>` while (or after) a paired computer ran it; null when the server did. */
  claimedBy?: string | null;
  residues?: number | null;
  /** `agent:<id>` while a job waits for that computer (live routing); `server` after a hand-back; else null. */
  placement?: string | null;
  /** Where the placement engine put it and why (WP-G2); null when routing did not decide it. */
  routing?: RoutingRecord | null;
}

/**
 * Rows the SERVER is (or was) executing, as opposed to a paired computer (WP-F). An agent's job is not
 * server load: it holds no server slot, is not ahead of anyone in the server's queue, and its time is
 * never counted against a person's server time (plan 4.4: "Agent compute is never counted against the
 * server"). `claimed_by` stays set on a job an agent finished, so the history stays attributable.
 */
const ON_SERVER = "(claimed_by IS NULL OR claimed_by NOT LIKE 'agent:%')";

/**
 * Queued rows the server may start. A job PLACED on a paired computer (`placement = 'agent:<id>'`, set by
 * live routing, WP-G) waits for that computer; the agent registry clears the placement if the computer
 * goes away, so such a job can never wait forever. A job HELD for an interrupted computer
 * (`agent_retry_until`) waits too, until `expireAgentGrace` gives it to the server.
 */
const SERVER_CLAIMABLE = "(placement IS NULL OR placement NOT LIKE 'agent:%') AND agent_retry_until IS NULL";

/**
 * A lease longer than this is the server's own "finish" lease on a delivered result (agent-jobs.ts,
 * 15 min), never a heartbeat lease (`AGENT_LEASE_SEC` is capped at 600 s).
 */
const FINISHING_LEASE_FLOOR_MS = 10 * 60 * 1000;

/** Wait time between memory checks while the queue is held for low available RAM. */
const MEMORY_HOLD_RETRY_MS = 2_000;

/** Removes large structure text inputs when a job reaches a final state, leaving invalid JSON untouched. */
const STRIP_INPUT_DATA_SQL = "CASE WHEN json_valid(data) THEN json_remove(data, '$.wtPdb', '$.pdbText') ELSE data END";

/**
 * How often a process checks whether a job it is running was ended by another process. During a
 * blue/green deploy both processes answer requests, so a cancel can reach the one that is not running
 * the job: it ends the row, and the running process must then stop the tool itself.
 */
export const ENDED_ELSEWHERE_CHECK_MS = 5_000;

/** Days a positive whole number from the environment, or the fallback. */
function envDays(name: string, fallback: number): number {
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
function agentHardCapMs(type: string): number {
  return (type === "foldx" ? CONFIG.timeouts.foldxSec : CONFIG.timeouts.p2rankSec) * 1000 + 60_000;
}

/** Endings after which the same computer may well finish the job: it was paused, or lost the connection. */
const RECOVERABLE_AGENT_ERRORS = new Set(["agent:aborted", "agent:disconnected"]);

/** Why the server cannot run FoldX, as stored on a job that will run the companion engines only. */
function foldxUnavailableReasonOf(readiness: FoldxReadiness): "build_expired" | "not_runnable" | "binary_missing" {
  if (readiness.buildExpired) return "build_expired";
  return readiness.binaryFound ? "not_runnable" : "binary_missing";
}

/** The predicted run time of a companion-only job: no FoldX, only the other energetics engines. */
const COMPANION_ONLY_COST_MS = 15_000;

/** What an agent is handed when it claims a job (`SQLiteQueue.claimForAgent`). */
export interface AgentClaimedJob {
  id: string;
  type: "foldx" | "p2rank";
  data: any;
  ownerId: string;
  residues: number | null;
  repaired: boolean | null;
  leaseExpiresAt: number;
}

/** How an agent's claim ended, for its lease-loss rate (the engine's reliability penalty). */
export type AgentClaimOutcome = "completed" | "failed" | "requeued" | "lease_lost" | "over_cap" | "disconnected" | "invalid_result" | "cancelled";

/** The host an agent ran on, for its telemetry row. */
export interface AgentHostStamp {
  hostId: string;
  hostClass: string;
  wallMs: number | null;
  peakRssBytes: number | null;
  toolVersion: string | null;
}

export { LEGACY_OWNER, SYSTEM_OWNER, SYSTEM_PRIORITY, QueueLimitError, AdmissionError };

export interface EnqueueOptions {
  ownerId?: string;
  priority?: number;
  costEstimateMs?: number | null;
  placement?: string | null;
  /** The submitter's own limits; omitted for unowned work, which only meets the host backstop. */
  limits?: SubmitterLimits;
  /** Residues of the structure the job will run on; 0/absent = unknown (admission is then skipped). */
  residues?: number;
  /** @deprecated Accepted from older submitters; repair eligibility is independent of model origin. */
  isAlphaFoldModel?: boolean;
  /** The submitter's placement preference (accounts); the engine weighs it against the owner's computers. */
  placementPref?: PlacementPref;
  /** Set by live routing (WP-G2): the decision behind `placement`, shown to the owner. */
  routing?: RoutingRecord | null;
  /** When true for FoldX jobs, a tool-only admission reject enqueues a server-side companion-only run. */
  allowCompanionFallback?: boolean;
}

export type { QueueHold, JobSummary };

export type CancelOutcome =
  | { ok: true; aborted: boolean; remainingWatchers: number }
  | { ok: false; reason: "not_found" | "forbidden" | "finished" };

export class SQLiteQueue {
  private db: DatabaseSync;
  private concurrency: number;
  private runningCount = 0;
  private activeJobs = new Map<string, { abortController?: AbortController; meter?: ProcessTreeSampler; promise?: Promise<void> }>();
  private processCallback: (type: string, data: any, signal?: AbortSignal, jobId?: string) => Promise<any>;

  private timer: NodeJS.Timeout | null = null;
  private reaperInterval: NodeJS.Timeout | null = null;
  private endedElsewhereInterval: NodeJS.Timeout | null = null;
  private isShutdown = false;
  private processingPaused: boolean;
  /** Set while the scheduler holds every job back (too little available memory); cleared once it can start one. */
  private hold: QueueHold | null = null;
  private costModels!: CostModelCache;
  private lastStartedAt = 0;
  private lastPrunedAt = 0;
  private onJobUpdate?: (event: QueueJobUpdateEvent) => void;
  private pollSnapshotStmt: ReturnType<DatabaseSync["prepare"]> | null = null;
  private updatePhaseStmt: ReturnType<DatabaseSync["prepare"]> | null = null;

  constructor(
    dbPath: string,
    concurrency: number,
    processCallback: (type: string, data: any, signal?: AbortSignal, jobId?: string) => Promise<any>,
    paused = false,
    onJobUpdate?: (event: QueueJobUpdateEvent) => void
  ) {
    this.processingPaused = paused;
    this.concurrency = concurrency;
    this.processCallback = processCallback;
    this.onJobUpdate = onJobUpdate;

    if (dbPath !== ":memory:") {
      const dir = path.dirname(dbPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }

    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS biophysical_jobs (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        data TEXT NOT NULL,
        status TEXT NOT NULL,
        result TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        completed_at INTEGER
      );
    `);
    this.migrateOwnership();
    migrateJobLabels(this.db);
    ensureTelemetryTable(this.db);
    this.costModels = new CostModelCache(this.db);

    // A standby shares the database with the serving process. Its running jobs are still alive.
    if (!paused) this.recoverInterruptedJobs();
    this.scheduleNext();
    if (!paused) this.startReaper();
    // Runs while paused too: a draining process must still stop work another process cancelled.
    this.endedElsewhereInterval = setInterval(() => this.abortJobsEndedElsewhere(), ENDED_ELSEWHERE_CHECK_MS);
    this.endedElsewhereInterval.unref();
  }

  /**
   * Additive migration. `CREATE TABLE IF NOT EXISTS` never adds a column to a table that already
   * exists, so a database written by an earlier version gets each column here, once. Existing rows
   * take the column default, which is what makes them `legacy` rather than ownerless.
   */
  private migrateOwnership() {
    const have = new Set((this.db.prepare("PRAGMA table_info(biophysical_jobs)").all() as any[]).map(c => c.name));
    const add = (name: string, ddl: string) => {
      if (!have.has(name)) this.db.exec(`ALTER TABLE biophysical_jobs ADD COLUMN ${name} ${ddl}`);
    };
    add("owner_id", `TEXT NOT NULL DEFAULT '${LEGACY_OWNER}'`);
    add("priority", "INTEGER NOT NULL DEFAULT 0");
    add("cost_estimate_ms", "INTEGER");
    add("placement", "TEXT");
    add("lease_expires_at", "INTEGER");
    add("claimed_by", "TEXT");
    add("residues", "INTEGER");
    // When a job last went back to waiting after a paired computer gave it up (WP-F). The stale-queued
    // reaper measures the wait from here, not from submission: a computer takes a job only while the
    // server is busy, so on hand-back the server usually still is, and the original clock may be spent.
    add("requeued_at", "INTEGER");
    // A FoldX job held for an interrupted computer: until when, and for which computer.
    add("agent_retry_until", "INTEGER");
    add("agent_retry_for", "TEXT");
    // The submitter's placement preference: a "server only" job is never held for a computer.
    add("placement_pref", "TEXT");
    add("repaired", "INTEGER");
    // Live routing (WP-G2): the placement decision, as a `RoutingRecord` JSON, shown to the job's owner.
    add("routing", "TEXT");
    // Compact JSON projection of small poll/progress metadata (~200 bytes) kept in sync via
    // triggers on `biophysical_jobs.data` so `/foldx-job/:jobId` never scans multi-MB `wtPdb` blobs.
    add("poll_meta", "TEXT");
    const pollMetaExpr = `CASE WHEN json_valid(NEW.data) THEN json_object(
      'phase', json_extract(NEW.data, '$.phase'),
      'phaseAt', json_extract(NEW.data, '$.phaseAt'),
      'mutation', json_extract(NEW.data, '$.mutation'),
      'remoteJobs', json_extract(NEW.data, '$.remoteJobs'),
      'structureProvenance', json_extract(NEW.data, '$.structureProvenance'),
      'foldxUpdate', json_extract(NEW.data, '$.foldxUpdate')
    ) ELSE '{}' END`;
    this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS job_poll_meta_insert
        AFTER INSERT ON biophysical_jobs WHEN NEW.poll_meta IS NULL BEGIN
          UPDATE biophysical_jobs SET poll_meta = ${pollMetaExpr} WHERE id = NEW.id;
        END;
      CREATE TRIGGER IF NOT EXISTS job_poll_meta_update
        AFTER UPDATE OF data ON biophysical_jobs BEGIN
          UPDATE biophysical_jobs SET poll_meta = ${pollMetaExpr} WHERE id = NEW.id;
        END;
    `);
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_jobs_owner_status ON biophysical_jobs(owner_id, status, created_at);
      CREATE INDEX IF NOT EXISTS idx_jobs_owner_started ON biophysical_jobs(owner_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_jobs_status_created ON biophysical_jobs(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_jobs_status_claimed ON biophysical_jobs(status, claimed_by);
      CREATE INDEX IF NOT EXISTS idx_jobs_status_placement_order ON biophysical_jobs(status, placement, priority DESC, created_at);
      CREATE INDEX IF NOT EXISTS idx_jobs_status_finished ON biophysical_jobs(status, coalesce(completed_at, created_at));
      CREATE TABLE IF NOT EXISTS job_watchers (
        job_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        PRIMARY KEY (job_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_job_watchers_user ON job_watchers(user_id);
      CREATE TABLE IF NOT EXISTS agent_claims (
        job_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        claimed_at INTEGER NOT NULL,
        ended_at INTEGER,
        outcome TEXT,
        PRIMARY KEY (job_id, claimed_at)
      );
      CREATE INDEX IF NOT EXISTS idx_agent_claims_agent ON agent_claims(agent_id, claimed_at);
      CREATE INDEX IF NOT EXISTS idx_agent_claims_time ON agent_claims(claimed_at);
    `);
  }

  private recoverInterruptedJobs() {
    // Reset any running jobs from a previous crash/restart back to queued status.
    //
    // The phase is cleared with it. A job re-queued by a restart has NOT been repaired or modelled,
    // and leaving the old phase in the record made the poll route report "Structure repair —
    // repacking side chains" for work that was waiting for a worker slot.
    //
    // A job a paired computer holds under a LIVE lease is not interrupted: the computer is still working
    // on it and will heartbeat this (new) process. It is left running; if its lease runs out, the lease
    // reaper hands it back to the server.
    const interrupted = `status = 'running' AND (${ON_SERVER} OR lease_expires_at IS NULL OR lease_expires_at < ${Date.now()})`;
    try {
      const requeued = this.db.prepare(`SELECT id, data FROM biophysical_jobs WHERE ${interrupted}`).all() as any[];
      for (const row of requeued) {
        try {
          const data = JSON.parse(row.data);
          delete data.phase;
          delete data.phaseAt;
          // The next attempt runs FoldX again, so the previous attempt's "FoldX finished" mark must go (R9).
          delete data.foldxUpdate;
          this.db.prepare("UPDATE biophysical_jobs SET data = ? WHERE id = ?").run(JSON.stringify(data), row.id);
        } catch (_) {
          // A record that cannot be parsed must still be re-queued, not left running forever.
        }
      }
    } catch (err: any) {
      console.warn("[Queue] Failed to clear stale phases on startup:", err.message);
    }
    // A paired computer whose lease ran out while the server was down lost that job: it goes to the server
    // like any other hand-back (placement 'server', a fresh wait clock), and the loss is recorded.
    const now = Date.now();
    try {
      for (const row of this.db.prepare(`SELECT id, type, claimed_by FROM biophysical_jobs WHERE ${interrupted} AND claimed_by LIKE 'agent:%'`).all() as any[]) {
        const agentId = String(row.claimed_by).slice("agent:".length);
        this.endClaim(row.id, agentId, "lease_lost", now);
        if (this.holdForComputer(row.id, agentId, now)) continue;
        this.db.prepare("UPDATE biophysical_jobs SET placement = 'server', requeued_at = ? WHERE id = ?").run(now, row.id);
        this.recordServerHandback(row.id, row.type, "handed_back", now);
      }
    } catch (err: any) {
      console.warn("[Queue] Failed to hand expired agent jobs to the server on startup:", err.message);
    }
    // Lease and placement go too: a re-queued job is decided again, never left "leased" to an agent. A job
    // marked for the server just above keeps that placement.
    this.db.exec(`
      UPDATE biophysical_jobs
      SET status = 'queued', started_at = NULL, lease_expires_at = NULL, claimed_by = NULL,
          placement = CASE WHEN placement = 'server' THEN 'server' ELSE NULL END
      WHERE ${interrupted};
    `);

  }

  get activeCount(): number { return this.activeJobs.size; }
  get paused(): boolean { return this.processingPaused; }

  pauseProcessing(): void {
    this.processingPaused = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.reaperInterval) clearInterval(this.reaperInterval);
    this.timer = null;
    this.reaperInterval = null;
  }

  resumeProcessing(): void {
    if (this.isShutdown) throw new Error("Cannot resume a closed queue");
    if (!this.processingPaused) return;
    // Ownership transfers only after the old process drains. Never reset another process's jobs.
    this.processingPaused = false;
    this.startReaper();
    this.scheduleNext();
  }

  async addJob(id: string, type: "foldx" | "p2rank", data: any, opts: EnqueueOptions = {}): Promise<void> {
    const now = Date.now();
    const owner = opts.ownerId || LEGACY_OWNER;
    this.db.prepare(`
      INSERT INTO biophysical_jobs (id, type, data, poll_meta, status, created_at, owner_id, priority, cost_estimate_ms, placement, residues, repaired, routing, placement_pref)
      VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, type, JSON.stringify(data), extractPollMetaJson(data), now, owner,
      opts.priority ?? (owner === SYSTEM_OWNER ? SYSTEM_PRIORITY : 0),
      opts.costEstimateMs ?? null, opts.placement ?? null,
      opts.residues && opts.residues > 0 ? opts.residues : null,
      type === "foldx" && opts.residues && opts.residues > 0 ? (foldxRepairApplies(opts.residues) ? 1 : 0) : null,
      opts.routing ? JSON.stringify(opts.routing) : null,
      opts.placementPref ?? null,
    );
    // The submitter is the first watcher: cancelling "my watch" then means the same thing for the
    // person who started a job and for someone who later joins it.
    if (owner !== LEGACY_OWNER && owner !== SYSTEM_OWNER) this.addWatcher(id, owner);

    this.scheduleNext();
  }

  /**
   * `userId` now waits on this job. Background (pre-warm) work that a person is waiting on stops
   * being background: it is lifted to the default priority so it is not stuck behind other
   * people's newer jobs, while still rotating under its own owner.
   */
  addWatcher(jobId: string, userId: string): void {
    this.db.prepare("INSERT OR IGNORE INTO job_watchers (job_id, user_id) VALUES (?, ?)").run(jobId, userId);
    this.db.prepare("UPDATE biophysical_jobs SET priority = 0 WHERE id = ? AND status = 'queued' AND priority = ?").run(jobId, SYSTEM_PRIORITY);
  }

  watchersOf(jobId: string): string[] {
    return (this.db.prepare("SELECT user_id FROM job_watchers WHERE job_id = ? ORDER BY user_id").all(jobId) as any[]).map(r => r.user_id);
  }

  /**
   * Server time this owner's jobs have used since `since` (ms), counting the running part of jobs
   * still running. Failed and cancelled jobs count too: the host spent the time either way.
   */
  serverMsSince(ownerId: string, since: number, now = Date.now()): number {
    const row = this.db.prepare(`
      SELECT coalesce(sum(max(0, coalesce(completed_at, ?) - max(started_at, ?))), 0) AS ms
      FROM biophysical_jobs
      WHERE owner_id = ? AND started_at IS NOT NULL AND coalesce(completed_at, ?) > ? AND ${ON_SERVER}
    `).get(now, since, ownerId, now, since) as any;
    return row?.ms ?? 0;
  }

  /**
   * How many OTHER parties have jobs waiting: people, plus unowned (`legacy`) work. Background
   * pre-warm does not count; it always yields to people anyway.
   */
  othersWaiting(ownerId: string): number {
    const row = this.db.prepare(`
      SELECT count(DISTINCT owner_id) AS c FROM biophysical_jobs
      WHERE status = 'queued' AND owner_id != ? AND owner_id != ? AND ${SERVER_CLAIMABLE}
    `).get(ownerId, SYSTEM_OWNER) as any;
    return row?.c ?? 0;
  }

  /**
   * Predicted server time of this owner's jobs that have not finished yet, beyond what they have
   * already used: the estimate of every waiting job plus the remaining estimate of every running one.
   * Charged against the daily cap at submit, so a burst queued before anything starts cannot overrun it.
   */
  pendingEstimateMsFor(ownerId: string, now = Date.now()): number {
    let ms = 0;
    for (const r of this.db.prepare(`
      SELECT status, cost_estimate_ms AS c, started_at AS s FROM biophysical_jobs
      WHERE owner_id = ? AND status IN ('queued', 'running') AND cost_estimate_ms IS NOT NULL AND ${ON_SERVER} AND ${SERVER_CLAIMABLE}
    `).all(ownerId) as any[]) {
      ms += r.status === "queued" ? r.c : Math.max(0, r.c - (now - (r.s ?? now)));
    }
    return ms;
  }

  /** Queued jobs this owner has waiting (running ones are not counted against the queue limit). */
  countQueuedFor(ownerId: string): number {
    const row = this.db.prepare("SELECT count(*) AS c FROM biophysical_jobs WHERE owner_id = ? AND status = 'queued'").get(ownerId) as any;
    return row?.c ?? 0;
  }

  /**
   * A cached result, stored as a job that is already finished. `id` must be new (the pocket route passes
   * a fresh UUID): writing over an existing row could turn a failed or running job into a completed one,
   * so an id that exists makes the insert throw instead.
   */
  addCompletedJob(id: string, type: "foldx" | "p2rank", data: any, result: any): void {
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO biophysical_jobs (id, type, data, poll_meta, status, result, created_at, completed_at)
      VALUES (?, ?, ?, ?, 'completed', ?, ?, ?)
    `).run(id, type, JSON.stringify(data), extractPollMetaJson(data), JSON.stringify(result), now, now);
  }

  getJobCount(status?: string): number {
    if (status) {
      const row = this.db.prepare("SELECT count(*) as count FROM biophysical_jobs WHERE status = ?").get(status) as any;
      return row ? row.count : 0;
    }
    // The host backstop: jobs running on, or placed on and waiting for, a paired computer hold no server
    // slot and do not count (a person alone may place many jobs on their own computer).
    const row = this.db.prepare(`SELECT count(*) as count FROM biophysical_jobs WHERE status IN ('queued', 'running') AND ${ON_SERVER} AND ${SERVER_CLAIMABLE}`).get() as any;
    return row ? row.count : 0;
  }

  async getJob(id: string): Promise<QueueJob | null> {
    const row = this.db.prepare("SELECT * FROM biophysical_jobs WHERE id = ?").get(id) as any;
    if (!row) return null;
    let parsedData: any = {};
    if (typeof row.data === "string" && row.data.length > 0) {
      try {
        parsedData = JSON.parse(row.data);
      } catch {
        parsedData = {};
      }
    }
    let parsedResult: any = undefined;
    let corruptResultError: string | undefined;
    if (typeof row.result === "string" && row.result.length > 0) {
      try {
        parsedResult = JSON.parse(row.result);
      } catch {
        parsedResult = undefined;
        corruptResultError = "Stored job result JSON was corrupt";
      }
    }
    // Enforce Queue Invariant R4 (`doc/STATE_MACHINES.md` §1): a `"completed"` job MUST carry a non-undefined result.
    const violatesCompletedResultInvariant = row.status === "completed" && parsedResult === undefined;
    const effectiveStatus = violatesCompletedResultInvariant ? "failed" : (row.status as QueueJob["status"]);
    const effectiveError =
      row.error ||
      (violatesCompletedResultInvariant
        ? corruptResultError ?? "Completed job row was missing its result payload"
        : undefined);
    return {
      id: row.id,
      type: row.type as any,
      data: parsedData,
      status: effectiveStatus,
      result: parsedResult,
      error: effectiveError,
      createdAt: row.created_at,
      startedAt: row.started_at ?? null,
      ownerId: row.owner_id ?? LEGACY_OWNER,
      priority: row.priority ?? 0,
      costEstimateMs: row.cost_estimate_ms ?? null,
      claimedBy: row.claimed_by ?? null,
      residues: row.residues ?? null,
      placement: row.placement ?? null,
      routing: parseRoutingRecord(row.routing),
    };
  }

  updateJobData(id: string, data: any): void {
    this.db.prepare(`
      UPDATE biophysical_jobs
      SET data = ?
      WHERE id = ?
    `).run(JSON.stringify(data), id);
  }

  private emitJobUpdate(event: QueueJobUpdateEvent): void {
    if (!this.onJobUpdate) return;
    try {
      this.onJobUpdate(event);
    } catch (err: any) {
      console.warn(`[Queue] Job update listener failed for ${event.jobId}:`, err?.message ?? err);
    }
  }

  /**
   * Lightweight poll view for `/foldx-job/:jobId`: fetches status, timestamps, result (when finished),
   * and small progress/companion JSON1 extracts in one query without reading or parsing multi-MB `wtPdb`.
   */
  getJobPollSnapshot(id: string): {
    status: JobStatus;
    result?: any;
    error?: string;
    createdAt: number | null;
    startedAt: number | null;
    data: {
      phase: string | null;
      mutation: string | null;
      remoteJobs: any;
      structureProvenance: any;
      foldxUpdate: any;
    };
  } | null {
    this.pollSnapshotStmt ??= this.db.prepare(`
      SELECT
        status,
        error,
        created_at,
        started_at,
        CASE WHEN status IN ('completed', 'failed') THEN result ELSE NULL END AS result_json,
        poll_meta,
        CASE WHEN poll_meta IS NULL AND json_valid(data) THEN
          json_object(
            'phase', json_extract(data, '$.phase'),
            'mutation', json_extract(data, '$.mutation'),
            'remoteJobs', json_extract(data, '$.remoteJobs'),
            'structureProvenance', json_extract(data, '$.structureProvenance'),
            'foldxUpdate', json_extract(data, '$.foldxUpdate')
          )
        ELSE NULL END AS fallback_meta_json
      FROM biophysical_jobs
      WHERE id = ?
    `);
    const row = this.pollSnapshotStmt.get(id) as any;
    if (!row) return null;
    const parseJson = (raw: unknown): any => {
      if (typeof raw !== "string" || raw.length === 0) return undefined;
      try {
        return JSON.parse(raw);
      } catch {
        return undefined;
      }
    };
    const meta = parseJson(row.poll_meta) ?? parseJson(row.fallback_meta_json) ?? {};
    return {
      status: row.status as JobStatus,
      result: parseJson(row.result_json),
      error: row.error || undefined,
      createdAt: row.created_at ?? null,
      startedAt: row.started_at ?? null,
      data: {
        phase: typeof meta.phase === "string" ? meta.phase : null,
        mutation: typeof meta.mutation === "string" ? meta.mutation : null,
        remoteJobs: meta.remoteJobs ?? null,
        structureProvenance: meta.structureProvenance ?? null,
        foldxUpdate: meta.foldxUpdate ?? null
      }
    };
  }

  /**
   * Records which stage the running job is in, and when it entered it, using SQLite JSON1
   * so concurrent writers to sibling keys in `data` cannot lose each other's fields.
   */
  updateJobPhase(id: string, phase: string): void {
    try {
      const now = Date.now();
      this.updatePhaseStmt ??= this.db.prepare(`
        UPDATE biophysical_jobs
        SET data = json_set(data, '$.phase', ?, '$.phaseAt', ?)
        WHERE id = ? AND status IN ('queued', 'running') AND json_valid(data)
        RETURNING type, status
      `);
      const row = this.updatePhaseStmt.get(phase, now, id) as { type?: string; status?: string } | undefined;
      if (row && row.status === "running" && (row.type === "foldx" || row.type === "p2rank")) {
        this.emitJobUpdate({ jobId: id, type: row.type, status: "running", phase });
      }
    } catch (err: any) {
      // A job row that cannot be annotated must not fail the job it describes.
      console.warn(`[Queue] Failed to record phase "${phase}" for ${id}:`, err.message);
    }
  }

  /**
   * Queued jobs in the order the scheduler will start them, given nothing finishes in between.
   *
   * This is the same rule `pickNext` applies in SQL, applied repeatedly in memory: highest priority,
   * then the owner with the fewest running jobs, then the owner served least recently, then the owner
   * whose oldest queued job is oldest, then that owner's oldest job. Picking a job makes its owner
   * "running" and "just served", exactly as claiming it would. A test drains the real scheduler and
   * compares, so the two cannot drift apart.
   */
  private queuedInStartOrder(): { id: string; ownerId: string; type: JobType; costEstimateMs: number | null }[] {
    const rows = this.db.prepare(`
      SELECT id, owner_id, type, priority, cost_estimate_ms, created_at, rowid AS rid
      FROM biophysical_jobs WHERE status = 'queued' AND ${SERVER_CLAIMABLE} LIMIT 1000
    `).all() as any[];
    if (rows.length === 0) return [];
    const running = new Map<string, number>();
    for (const r of this.db.prepare(`SELECT owner_id, count(*) AS c FROM biophysical_jobs WHERE status = 'running' AND ${ON_SERVER} GROUP BY owner_id`).all() as any[]) {
      running.set(r.owner_id, r.c);
    }
    const served = new Map<string, number>();
    for (const r of this.db.prepare(`SELECT owner_id, max(started_at) AS s FROM biophysical_jobs WHERE started_at IS NOT NULL AND ${ON_SERVER} GROUP BY owner_id`).all() as any[]) {
      served.set(r.owner_id, r.s ?? 0);
    }
    let tick = Number.MAX_SAFE_INTEGER - rows.length - 1; // after every real timestamp, increasing
    const remaining = rows.slice();
    const order: { id: string; ownerId: string; type: JobType; costEstimateMs: number | null }[] = [];
    while (remaining.length) {
      const oldestOf = new Map<string, number>();
      for (const r of remaining) {
        const cur = oldestOf.get(r.owner_id);
        if (cur === undefined || r.created_at < cur) oldestOf.set(r.owner_id, r.created_at);
      }
      let best = 0;
      for (let i = 1; i < remaining.length; i++) {
        const a = remaining[i], b = remaining[best];
        const cmp =
          (b.priority - a.priority) ||
          ((running.get(a.owner_id) ?? 0) - (running.get(b.owner_id) ?? 0)) ||
          ((served.get(a.owner_id) ?? 0) - (served.get(b.owner_id) ?? 0)) ||
          (oldestOf.get(a.owner_id)! - oldestOf.get(b.owner_id)!) ||
          (a.created_at - b.created_at) ||
          (a.rid - b.rid);
        if (cmp < 0) best = i;
      }
      const [pick] = remaining.splice(best, 1);
      running.set(pick.owner_id, (running.get(pick.owner_id) ?? 0) + 1);
      served.set(pick.owner_id, ++tick);
      order.push({ id: pick.id, ownerId: pick.owner_id, type: pick.type, costEstimateMs: pick.cost_estimate_ms ?? null });
    }
    return order;
  }

  /**
   * Jobs ahead of this one in the queue, or `null` when the store cannot answer.
   *
   * A queued job's place follows the scheduler's real order (`queuedInStartOrder`), not arrival
   * time: with several people waiting, a later job can start first, and a number computed from
   * `created_at` would then be a claim about the queue that was false. Running jobs count as ahead,
   * as they always have. A job that is no longer queued keeps the arrival-order answer.
   */
  getQueuePosition(id: string): number | null {
    try {
      const row = this.db.prepare("SELECT created_at, rowid, status, placement FROM biophysical_jobs WHERE id = ?").get(id) as any;
      if (!row) return null;
      if (row.status === "queued" && typeof row.placement === "string" && row.placement.startsWith("agent:")) {
        return this.agentQueueAhead(row.placement, id).ahead;
      }
      if (row.status === "queued") {
        const order = this.queuedInStartOrder();
        const idx = order.findIndex(j => j.id === id);
        if (idx < 0) return null;
        if (order[idx].type === "foldx") {
          // A FoldX job waits for the FoldX slot (R9), so only FoldX work is ahead of it.
          return this.serverFoldxCoresRunning() + order.slice(0, idx).filter(j => j.type === "foldx").length;
        }
        if (order[idx].type === "p2rank") {
          // A P2Rank job waits for a P2Rank slot (R9), so only P2Rank work is ahead of it.
          return this.serverP2RankCoresRunning() + order.slice(0, idx).filter(j => j.type === "p2rank").length;
        }
        const running = (this.db.prepare(`SELECT count(*) AS c FROM biophysical_jobs WHERE status = 'running' AND ${ON_SERVER}`).get() as any).c as number;
        return running + idx;
      }
      const ahead = this.db.prepare(`
        SELECT count(*) AS count FROM biophysical_jobs
        WHERE status IN ('queued', 'running')
          AND (created_at < ? OR (created_at = ? AND rowid <= ?)) AND ${ON_SERVER} AND ${SERVER_CLAIMABLE}
      `).get(row.created_at, row.created_at, row.rowid) as any;
      return ahead ? Math.max(0, ahead.count - 1) : 0;
    } catch {
      return null;
    }
  }

  /**
   * Estimated wait before a queued job starts, from the cost estimates of what is ahead of it.
   * `waitMs` is `null` when any job ahead has no estimate: a partial sum would read as a promise.
   *
   * The divisor is the number of slots the job's OWN tool can use, not the queue's bound. FoldX takes
   * a semaphore of its own (`resolveFoldxConcurrency`: 1 on the 2-core server, because FoldX is
   * CPU-bound and two Box64 processes only slow each other), and P2Rank takes its own slot bound
   * (`resolveP2RankConcurrency`: `P2RANK_CONCURRENCY`, 1 by default on a 2-core host so ~520 MiB JVMs
   * cannot thrash RAM). The queue still claims up to `concurrency` jobs, so multiple jobs of one tool
   * cannot be divided by `concurrency` without under-reporting the real wait ("starts in about 4 min").
   *
   * Work of the other tool is not counted as ahead for this reason: it never holds the slot this job
   * is waiting for. (It does share the CPU, which this model deliberately does not attempt to price.)
   */
  /** Why no job can start right now, or null when the scheduler can start one. A held queue has no honest start time. */
  getHold(): QueueHold | null {
    return this.hold;
  }

  /**
   * The hold as it applies to one job: a job placed on a paired computer does not wait for this
   * server's memory. The hold is this process's own; during a deploy handover the standby (which
   * schedules nothing) reports none.
   */
  holdFor(id: string): QueueHold | null {
    if (!this.hold) return null;
    const row = this.db.prepare("SELECT placement, agent_retry_until AS held FROM biophysical_jobs WHERE id = ?").get(id) as { placement?: string | null; held?: number | null } | undefined;
    if (row?.held != null) return null;
    return typeof row?.placement === "string" && row.placement.startsWith("agent:") ? null : this.hold;
  }

  getEta(id: string): { waitMs: number | null; runMs: number | null } | null {
    try {
      const row = this.db.prepare("SELECT status, type, cost_estimate_ms, placement, routing, agent_retry_until FROM biophysical_jobs WHERE id = ?").get(id) as any;
      if (!row) return null;
      if (typeof row.placement === "string" && row.placement.startsWith("agent:")) {
        // Waiting for the owner's computer: what is ahead of it THERE, priced by the engine's own predictions.
        const runMs = parseRoutingRecord(row.routing)?.expectedMs?.p50 ?? null;
        return { waitMs: row.status === "queued" ? this.agentQueueAhead(row.placement, id).waitMs : 0, runMs };
      }
      const runMs = row.cost_estimate_ms ?? null;
      if (row.status !== "queued") return { waitMs: 0, runMs };
      if (row.agent_retry_until != null) return { waitMs: null, runMs }; // nobody knows when the computer returns
      const isFoldx = row.type === "foldx";
      const isP2rank = row.type === "p2rank";
      // Each tool can only use as many processes as BOTH the queue bound and its own semaphore allow.
      const toolSlots = isFoldx ? resolveFoldxConcurrency() : isP2rank ? resolveP2RankConcurrency() : this.concurrency;
      const slots = Math.max(1, Math.min(this.concurrency, toolSlots));
      const now = Date.now();
      let total = 0;
      let known = true;
      for (const r of this.db.prepare(`SELECT type, cost_estimate_ms AS c, started_at AS s,
          json_extract(COALESCE(poll_meta, CASE WHEN json_valid(data) THEN data END), '$.foldxUpdate') IS NOT NULL AS coreDone
          FROM biophysical_jobs WHERE status = 'running' AND ${ON_SERVER}`).all() as any[]) {
        // A FoldX job only finishing its companion engines no longer holds the FoldX slot (R9).
        if (isFoldx && (r.type !== "foldx" || r.coreDone)) continue;
        if (isP2rank && r.type !== "p2rank") continue;
        if (r.c == null) known = false;
        else total += Math.max(0, r.c - (now - (r.s ?? now)));
      }
      let found = false;
      for (const j of this.queuedInStartOrder()) {
        if (j.id === id) { found = true; break; }
        if (isFoldx && j.type !== "foldx") continue;
        if (isP2rank && j.type !== "p2rank") continue;
        if (j.costEstimateMs == null) known = false;
        else total += j.costEstimateMs;
      }
      if (!found) return { waitMs: 0, runMs }; // claimed between the two reads
      return { waitMs: known ? Math.round(total / slots) : null, runMs };
    } catch {
      return null;
    }
  }

  /**
   * Removes `userId`'s interest in a job, and stops the job when nobody else is waiting for it.
   *
   * The owner and anyone who joined are all watchers, so "cancel" never destroys work another
   * person is waiting on. An administrator who is not a watcher stops the job outright.
   */
  cancelFor(id: string, userId: string, isAdmin: boolean): CancelOutcome {
    const row = this.db.prepare("SELECT status, owner_id FROM biophysical_jobs WHERE id = ?").get(id) as any;
    if (!row) return { ok: false, reason: "not_found" };
    const watchers = this.watchersOf(id);
    const mine = row.owner_id === userId || watchers.includes(userId);
    if (!mine && !isAdmin) return { ok: false, reason: "forbidden" };
    if (row.status !== "queued" && row.status !== "running") return { ok: false, reason: "finished" };
    if (mine && !isAdmin) {
      this.db.prepare("DELETE FROM job_watchers WHERE job_id = ? AND user_id = ?").run(id, userId);
      const left = this.watchersOf(id).length;
      if (left > 0) return { ok: true, aborted: false, remainingWatchers: left };
    }
    this.stopJob(id, "Cancelled.");
    this.db.prepare("DELETE FROM job_watchers WHERE job_id = ?").run(id);
    return { ok: true, aborted: true, remainingWatchers: 0 };
  }

  /**
   * Withdraws `userId` from every job they own or joined that has not finished, stopping those
   * nobody else is waiting for. Used when an account is disabled. Returns how many jobs stopped.
   */
  cancelAllFor(userId: string): number {
    const ids = (this.db.prepare(`
      SELECT id FROM biophysical_jobs
      WHERE status IN ('queued', 'running')
        AND (owner_id = ? OR id IN (SELECT job_id FROM job_watchers WHERE user_id = ?))
    `).all(userId, userId) as any[]).map(r => r.id as string);
    let stopped = 0;
    for (const id of ids) {
      const outcome = this.cancelFor(id, userId, false);
      if (outcome.ok && outcome.aborted) stopped++;
    }
    return stopped;
  }

  /** Ends a queued or running job as failed with `reason`; a running one is also aborted. */
  private stopJob(id: string, reason: string) {
    // One statement reads the holder and ends the job, so a computer's claim made by the other process
    // during a deploy cannot fall between a read and a write and stay open on a failed job (rule R7).
    // A queued row has no holder (rule R1). The computer learns of the stop at its next heartbeat (410).
    const stopped = this.db.prepare(`
      UPDATE biophysical_jobs SET status = 'failed', error = ?, completed_at = ?, lease_expires_at = NULL, data = ${STRIP_INPUT_DATA_SQL}
      WHERE id = ? AND status IN ('queued', 'running')
      RETURNING claimed_by
    `).get(reason, Date.now(), id) as { claimed_by: string | null } | undefined;
    const holder = stopped?.claimed_by;
    if (typeof holder === "string" && holder.startsWith("agent:")) this.endClaim(id, holder.slice("agent:".length), "cancelled", Date.now());
    if (stopped !== undefined) {
      const meta = this.db.prepare("SELECT type FROM biophysical_jobs WHERE id = ?").get(id) as { type?: string } | undefined;
      if (meta?.type === "foldx" || meta?.type === "p2rank") {
        this.emitJobUpdate({ jobId: id, type: meta.type, status: "failed", error: reason });
      }
    }
    this.abortJob(id);
    this.scheduleNext();
  }

  /** Jobs this user submitted or joined, newest first. */
  listFor(userId: string, limit = 50): JobSummary[] {
    const rows = this.db.prepare(`
      SELECT id, type, status, label, owner_id, created_at, started_at, completed_at, error, claimed_by, placement, routing, agent_retry_until AS held
      FROM biophysical_jobs
      WHERE owner_id = ? OR id IN (SELECT job_id FROM job_watchers WHERE user_id = ?)
      ORDER BY created_at DESC, rowid DESC LIMIT ?
    `).all(userId, userId, limit) as unknown as (JobListRow & { held: number | null })[];
    const anyQueued = rows.some(r => r.status === "queued");
    const queued = anyQueued ? this.queuedInStartOrder() : [];
    const running = anyQueued
      ? this.db.prepare(`SELECT type, cost_estimate_ms AS cost, started_at AS started, claimed_by AS claimedBy, routing,
          json_extract(CASE WHEN json_valid(data) THEN data END, '$.foldxUpdate') IS NOT NULL AS coreDone
          FROM biophysical_jobs WHERE status = 'running'`).all() as unknown as RunningJob[]
      : [];
    const agentQueued = anyQueued
      ? this.db.prepare(`SELECT id, placement, routing FROM biophysical_jobs
          WHERE status = 'queued' AND placement GLOB 'agent:*'
          ORDER BY priority DESC, created_at ASC, rowid ASC`).all() as unknown as AgentWaitingJob[]
      : [];
    const now = Date.now();
    const estimates = queueReadSnapshot(
      queued, running, agentQueued,
      this.concurrency, resolveFoldxConcurrency(), resolveP2RankConcurrency(), now,
    );
    // One grouped query for every row's watcher count, so a row can say whether stopping it here would
    // stop the work for anyone else (the owner is a watcher too: see `addJob`).
    const watcherCounts = new Map<string, number>();
    if (rows.length > 0) {
      const ids = rows.map(r => r.id);
      const holders = ids.map(() => "?").join(",");
      for (const w of this.db.prepare(`SELECT job_id, count(*) AS c FROM job_watchers WHERE job_id IN (${holders}) GROUP BY job_id`).all(...ids) as any[]) {
        watcherCounts.set(w.job_id as string, w.c as number);
      }
    }
    return rows.map(row => toJobSummary(row, userId, estimates.get(row.id), row.held == null ? this.hold : null, watcherCounts.get(row.id) ?? 0, now));
  }

  /** Where this job runs, for `viewerId` (null = no account: never the owner). */
  runsOn(jobId: string, viewerId: string | null): JobRunsOn | null {
    const r = this.db.prepare("SELECT status, owner_id, claimed_by, placement, routing FROM biophysical_jobs WHERE id = ?").get(jobId) as any;
    if (!r) return null;
    return runsOnFor({
      status: r.status,
      claimedBy: r.claimed_by ?? null,
      placement: r.placement ?? null,
      record: parseRoutingRecord(r.routing),
      viewerIsOwner: viewerId != null && r.owner_id === viewerId,
    });
  }

  private setRouting(jobId: string, record: RoutingRecord): void {
    this.db.prepare("UPDATE biophysical_jobs SET routing = ? WHERE id = ?").run(JSON.stringify(record), jobId);
  }

  private serverHandbackRecord(
    type: "foldx" | "p2rank" | string,
    note: "released" | "handed_back",
    now: number,
  ): RoutingRecord {
    if (type === "foldx") {
      const readiness = resolveFoldxReadiness({ now });
      if (!readiness.ready) {
        const reason = readiness.buildExpired
          ? "FoldX on the shared server has expired, so the shared server will run the companion energetics engines only."
          : "FoldX is not available on the shared server right now, so the shared server will run the companion energetics engines only.";
        return serverRecordAfter(note, now, [reason]);
      }
    }
    return serverRecordAfter(note, now);
  }

  /**
   * Jobs ahead of `jobId` on the computer it is placed on (`placement` = "agent:<id>"), and the predicted
   * wait: what the computer is running now plus the jobs placed on it before this one. `waitMs` is null
   * when any of them has no prediction, as `getEta` does for the server.
   */
  private agentQueueAhead(placement: string, jobId: string, now = Date.now()): { ahead: number; waitMs: number | null } {
    let ahead = 0;
    let total = 0;
    let known = true;
    for (const r of this.db.prepare("SELECT started_at AS s, routing FROM biophysical_jobs WHERE status = 'running' AND claimed_by = ?").all(placement) as any[]) {
      ahead++;
      const p50 = parseRoutingRecord(r.routing)?.expectedMs?.p50;
      if (p50 == null) known = false;
      else total += Math.max(0, p50 - (now - (r.s ?? now)));
    }
    // The computer claims its placed jobs first, in this order (`claimForAgent`), then its owner's backlog.
    for (const r of this.db.prepare(`
      SELECT id, routing FROM biophysical_jobs WHERE status = 'queued' AND placement = ?
      ORDER BY priority DESC, created_at ASC, rowid ASC
    `).all(placement) as any[]) {
      if (r.id === jobId) break;
      ahead++;
      const p50 = parseRoutingRecord(r.routing)?.expectedMs?.p50;
      if (p50 == null) known = false;
      else total += p50;
    }
    return { ahead, waitMs: known ? Math.round(total) : null };
  }

  /**
   * What a paired computer already has to do, for the engine (`HostFeatures` running/queued cost): its
   * running job's remaining predicted time and the predictions of the jobs placed on it. Predictions are
   * the engine's own for that computer, stored with each placement; a job without one adds nothing.
   */
  agentLoad(agentId: string, now = Date.now()): { runningJobs: number; runningCostMs: number; queuedCostMs: number } {
    const claimant = `agent:${agentId}`;
    let runningJobs = 0;
    let runningCostMs = 0;
    for (const r of this.db.prepare("SELECT started_at AS s, routing FROM biophysical_jobs WHERE status = 'running' AND claimed_by = ?").all(claimant) as any[]) {
      runningJobs++;
      const p50 = parseRoutingRecord(r.routing)?.expectedMs?.p50;
      if (p50 != null) runningCostMs += Math.max(0, p50 - (now - (r.s ?? now)));
    }
    let queuedCostMs = 0;
    for (const r of this.db.prepare("SELECT routing FROM biophysical_jobs WHERE status = 'queued' AND placement = ?").all(claimant) as any[]) {
      queuedCostMs += parseRoutingRecord(r.routing)?.expectedMs?.p50 ?? 0;
    }
    return { runningJobs, runningCostMs, queuedCostMs };
  }

  abortJob(id: string) {
    const active = this.activeJobs.get(id);
    if (active && active.abortController) {
      console.log(`[Queue] Aborting SQLite job: ${id}`);
      active.abortController.abort();
    }
  }

  private scheduleNext(delayMs = 50) {
    if (this.isShutdown || this.processingPaused) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.processQueue(), delayMs);
    this.timer.unref();
  }

  /** What the server is doing now, for the engine: running jobs and the predicted cost of running and waiting work. */
  loadSnapshot(now = Date.now()): { runningJobs: number; runningCostMs: number; queuedCostMs: number } {
    let runningCostMs = 0;
    for (const r of this.db.prepare(`SELECT cost_estimate_ms AS c, started_at AS s FROM biophysical_jobs WHERE status = 'running' AND ${ON_SERVER}`).all() as any[]) {
      if (r.c != null) runningCostMs += Math.max(0, r.c - (now - (r.s ?? now)));
    }
    const queued = this.db.prepare(`SELECT coalesce(sum(cost_estimate_ms), 0) AS c FROM biophysical_jobs WHERE status = 'queued' AND ${SERVER_CLAIMABLE}`).get() as any;
    return { runningJobs: this.activeJobs.size, runningCostMs, queuedCostMs: queued?.c ?? 0 };
  }

  /** The learned cost models (wall-time curves, size ceilings) for this database's telemetry. */
  getCostModels(): CostModels {
    return this.costModels.get();
  }

  /**
   * One telemetry row for a job that has just ended. Never throws: bookkeeping must not be able to
   * change how the job itself ended.
   */
  private recordEnding(
    jobId: string,
    outcome: "completed" | ReturnType<typeof classifyJobFailure>,
    errorClass: string | null,
    peakRssBytes: number | null = null,
    /** The tool version that actually ran the job; `undefined` means "ask the probe by job type". */
    toolVersion?: string | null,
    /** A paired computer ran it (WP-F): its host, and the wall time it measured for the tool itself. */
    agent?: Pick<AgentHostStamp, "hostId" | "hostClass" | "wallMs">,
  ) {
    try {
      const row = this.db.prepare("SELECT type, residues, repaired, started_at, completed_at FROM biophysical_jobs WHERE id = ?").get(jobId) as any;
      if (!row) return;
      const measuredWall = row.started_at ? Math.max(0, (row.completed_at ?? Date.now()) - row.started_at) : null;
      recordTelemetry(this.db, {
        // An agent's attempt gets its own row: a job handed back to the server is recorded again under its
        // plain id, and that row must not erase what the computer's attempt taught (an out-of-memory death
        // sets a ceiling for the computer's class).
        jobId: agent ? `${jobId}@${agent.hostId}` : jobId,
        type: row.type,
        hostId: agent?.hostId ?? SERVER_HOST_ID,
        hostClass: agent?.hostClass ?? hostClassOf(serverHostFacts()),
        residues: row.residues ?? 0,
        repaired: row.repaired == null ? null : row.repaired === 1,
        runs: row.type === "foldx" ? 5 : null,
        // An agent's own measurement excludes the network; the server's clock bounds it, so a computer
        // cannot report a time longer than the job was actually out.
        wallMs: agent?.wallMs != null && measuredWall != null ? Math.min(agent.wallMs, measuredWall) : measuredWall,
        peakRssBytes,
        outcome,
        errorClass,
        toolVersion: toolVersion === undefined ? serverToolVersion(row.type) : toolVersion,
        createdAt: Date.now(),
      });
      this.costModels.noteRecorded(outcome);
    } catch (err: any) {
      console.warn(`[Queue] Could not record telemetry for ${jobId}:`, err?.message ?? err);
    }
  }

  // ── Paired computers (WP-F) ─────────────────────────────────────────────────────────────────────────
  //
  // An agent claims only its OWNER's queued jobs that are not placed elsewhere, under a lease it renews by
  // heartbeat. Every write below is guarded by `claimed_by`, so a computer whose lease was lost (reaped,
  // cancelled, handed back) can never write over what happened since: its late result is a 409.

  /**
   * Hand `agentId` the first of its owner's queued jobs that `accept` (the engine's hard filters for
   * this computer) allows, or null. Atomic: two computers racing for one job get it once.
   */
  claimForAgent(
    agent: { agentId: string; userId: string; name?: string | null },
    types: readonly ("foldx" | "p2rank")[],
    accept: (row: { id: string; type: "foldx" | "p2rank"; residues: number | null; repaired: boolean | null; othersWatching: boolean }) => boolean,
    leaseMs: number,
    now = Date.now(),
  ): AgentClaimedJob | null {
    if (this.isShutdown || this.processingPaused || types.length === 0) return null;
    const claimant: RoutingRecord["host"] = `agent:${agent.agentId}`;
    this.expireAgentGrace(now);
    const candidates = this.db.prepare(`
      SELECT id, type, data, owner_id, residues, repaired, placement, routing, agent_retry_until FROM biophysical_jobs
      WHERE status = 'queued' AND owner_id = ? AND type IN (${types.map(() => "?").join(", ")})
        AND (placement IS NULL OR placement = ?)
      ORDER BY (placement IS ?) DESC, priority DESC, created_at ASC, rowid ASC
      LIMIT 25
    `).all(agent.userId, ...types, claimant, claimant) as any[];
    for (const row of candidates) {
      let data: any;
      try {
        data = JSON.parse(row.data);
      } catch (parseErr: any) {
        console.error(`[Queue] Corrupt JSON payload for queued job ${row.id}:`, parseErr?.message ?? parseErr);
        const failed = this.db.prepare(`
          UPDATE biophysical_jobs SET status = 'failed', error = ?, completed_at = ?, data = ${STRIP_INPUT_DATA_SQL}
          WHERE id = ? AND status = 'queued'
        `).run("Corrupt job payload JSON", now, row.id);
        if (Number(failed.changes ?? 0) > 0) {
          this.recordEnding(row.id, "failed", "corrupt-payload");
        }
        continue;
      }
      const repaired = row.repaired == null ? null : row.repaired === 1;
      const othersWatching = Boolean(this.db.prepare("SELECT 1 FROM job_watchers WHERE job_id = ? AND user_id != ? LIMIT 1").get(row.id, agent.userId));
      if (!accept({ id: row.id, type: row.type, residues: row.residues ?? null, repaired, othersWatching })) continue;
      const leaseExpiresAt = now + leaseMs;
      // The row and its open claim are written together, so a cancel from the other process during a
      // deploy cannot fail the row between the two and leave the claim open (rule R7).
      const won = inWriteTransaction(this.db, () => {
        const taken = this.db.prepare(`
          UPDATE biophysical_jobs SET status = 'running', started_at = ?, claimed_by = ?, lease_expires_at = ?,
            agent_retry_until = NULL, agent_retry_for = NULL
          WHERE id = ? AND status = 'queued'
        `).run(now, claimant, leaseExpiresAt, row.id);
        if (Number(taken.changes ?? 0) === 0) return false; // the server or another computer took it first
        this.db.prepare("INSERT OR REPLACE INTO agent_claims (job_id, agent_id, claimed_at) VALUES (?, ?, ?)").run(row.id, agent.agentId, now);
        return true;
      });
      if (!won) continue;
      // A job placed here keeps the engine's decision; one taken from the backlog says so. Read again after
      // the claim, so a placement released meanwhile (another process sharing the database) is not trusted.
      const current = this.db.prepare("SELECT placement, routing FROM biophysical_jobs WHERE id = ?").get(row.id) as any;
      const placedHere = current?.placement === claimant && parseRoutingRecord(current?.routing)?.host === claimant;
      if (!placedHere) {
        this.setRouting(row.id, {
          host: claimant, computerName: agent.name ?? null, expectedMs: null, basis: null, samples: null,
          reasons: [], decidedAt: now, note: row.agent_retry_until == null ? "taken_from_backlog" : null,
        });
      }
      return { id: row.id, type: row.type, data, ownerId: row.owner_id, residues: row.residues ?? null, repaired, leaseExpiresAt };
    }
    return null;
  }

  /** Renew the lease. False when the job is no longer this computer's (cancelled, reaped, finished). */
  renewAgentLease(jobId: string, agentId: string, leaseMs: number, now = Date.now()): number | null {
    const leaseExpiresAt = now + leaseMs;
    const r = this.db.prepare(`
      UPDATE biophysical_jobs SET lease_expires_at = max(coalesce(lease_expires_at, 0), ?)
      WHERE id = ? AND status = 'running' AND claimed_by = ?
    `).run(leaseExpiresAt, jobId, `agent:${agentId}`);
    if (Number(r.changes ?? 0) !== 1) return null;
    // Never shortened: a heartbeat still in flight when the server took a long "finish" lease must not cut it.
    return (this.db.prepare("SELECT lease_expires_at AS l FROM biophysical_jobs WHERE id = ?").get(jobId) as any)?.l ?? leaseExpiresAt;
  }

  /**
   * May `requesterId` (null = no account) JOIN this in-flight job and so receive its result? Always for a
   * job the server runs. For a job a paired computer is running, only its owner, or anyone when that
   * owner's agent results may be shared (`ownerShares`). Review 3's finding S2: the de-duplication join
   * was owner-blind, so joining would have handed a private agent result to someone else.
   */
  mayJoin(jobId: string, requesterId: string | null, ownerShares: (ownerId: string) => boolean): boolean {
    const row = this.db.prepare(`SELECT owner_id, claimed_by, placement, status, agent_retry_until,
        json_extract(CASE WHEN json_valid(data) THEN data END, '$.companionOnly') AS companionOnly
        FROM biophysical_jobs WHERE id = ?`).get(jobId) as any;
    // A companion-only run has no FoldX value: a person whose own computer can run FoldX starts their own job.
    if (row?.companionOnly && requesterId && hasOnlineFoldxAgent(requesterId) && getUserById(requesterId)?.placementPref !== "server_only") return false;
    // Running on a computer, or waiting for one (live routing): the result will be that computer's.
    const onAgent = (v: unknown) => typeof v === "string" && v.startsWith("agent:");
    const waitsForAgent = row?.status === "queued" && (onAgent(row.placement) || row.agent_retry_until != null);
    if (!row || !(onAgent(row.claimed_by) || waitsForAgent)) return true;
    if (requesterId && requesterId === row.owner_id) return true;
    return ownerShares(row.owner_id);
  }

  jobExists(jobId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM biophysical_jobs WHERE id = ?").get(jobId));
  }

  /** Did this computer's result complete this job? (`claimed_by` stays set on a finished job.) */
  completedBy(jobId: string, agentId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM biophysical_jobs WHERE id = ? AND status = 'completed' AND claimed_by = ?").get(jobId, `agent:${agentId}`));
  }

  /** Is this job running on this computer right now? */
  isClaimedBy(jobId: string, agentId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM biophysical_jobs WHERE id = ? AND status = 'running' AND claimed_by = ?").get(jobId, `agent:${agentId}`));
  }

  /**
   * The computer's validated result ends the job. False (409 to the agent) when the job is no longer
   * its own: the result is then discarded, whatever it says.
   */
  completeAgentJob(jobId: string, agentId: string, result: unknown, host: AgentHostStamp, now = Date.now()): boolean {
    const r = this.db.prepare(`
      UPDATE biophysical_jobs SET status = 'completed', result = ?, completed_at = ?, lease_expires_at = NULL, data = ${STRIP_INPUT_DATA_SQL}
      WHERE id = ? AND status = 'running' AND claimed_by = ?
    `).run(JSON.stringify(result), now, jobId, `agent:${agentId}`);
    if (Number(r.changes ?? 0) === 0) return false;
    this.endClaim(jobId, agentId, "completed", now);
    this.recordEnding(jobId, "completed", null, host.peakRssBytes, host.toolVersion, host);
    const meta = this.db.prepare("SELECT type FROM biophysical_jobs WHERE id = ?").get(jobId) as { type?: string } | undefined;
    if (meta?.type === "foldx" || meta?.type === "p2rank") {
      this.emitJobUpdate({ jobId, type: meta.type, status: "completed" });
    }
    return true;
  }

  /**
   * The computer could not finish (or its result failed validation): give the job back to the SERVER.
   * `placement = 'server'` keeps any computer from claiming it again, so the hand-back happens once. The
   * computer's attempt is recorded under its own host. False when the job was no longer its own.
   */
  requeueAgentJobToServer(
    jobId: string,
    agentId: string,
    ending: { outcome: AgentClaimOutcome; telemetry: ReturnType<typeof classifyJobFailure>; errorClass: string; host: AgentHostStamp },
    now = Date.now(),
  ): boolean {
    // Telemetry first, while the row still carries this attempt's start time.
    if (!this.isClaimedBy(jobId, agentId)) return false;
    const jobRow = this.db.prepare("SELECT type FROM biophysical_jobs WHERE id = ?").get(jobId) as { type?: string } | undefined;
    this.recordEnding(jobId, ending.telemetry, ending.errorClass, ending.host.peakRssBytes, ending.host.toolVersion, ending.host);
    if (RECOVERABLE_AGENT_ERRORS.has(ending.errorClass) && this.holdForComputer(jobId, agentId, now, ending.outcome)) {
      this.scheduleNext();
      return true;
    }
    const r = this.db.prepare(`
      UPDATE biophysical_jobs
      SET status = 'queued', started_at = NULL, claimed_by = NULL, lease_expires_at = NULL, placement = 'server', requeued_at = ?
      WHERE id = ? AND status = 'running' AND claimed_by = ?
    `).run(now, jobId, `agent:${agentId}`);
    if (Number(r.changes ?? 0) === 0) return false;
    this.clearAttemptMarks(jobId);
    this.recordServerHandback(jobId, jobRow?.type ?? "p2rank", "handed_back", now);
    this.endClaim(jobId, agentId, ending.outcome, now);
    this.scheduleNext();
    return true;
  }

  /** Share of this computer's last 20 claims whose lease ran out (0 with no history). */
  leaseLossRate(agentId: string): number {
    const rows = this.db.prepare("SELECT outcome FROM agent_claims WHERE agent_id = ? AND outcome IS NOT NULL ORDER BY claimed_at DESC LIMIT 20").all(agentId) as any[];
    if (rows.length === 0) return 0;
    return rows.filter(r => r.outcome === "lease_lost").length / rows.length;
  }

  /**
   * What this computer did in the last `days` days, from its own telemetry and claims (WP-G2): jobs
   * finished, jobs it gave back, and the median run per tool. Null when it has done nothing yet.
   */
  agentRecentWork(agentId: string, days = 30, now = Date.now()): AgentRecentWork | null {
    const since = now - days * 86_400_000;
    const host = `agent:${agentId}`;
    const rows = this.db.prepare(`
      SELECT type, wall_ms AS w, residues AS r FROM job_telemetry
      WHERE host_id = ? AND outcome = 'completed' AND created_at >= ? AND wall_ms IS NOT NULL
    `).all(host, since) as any[];
    const handedBack = (this.db.prepare(`
      SELECT count(*) AS c FROM agent_claims
      WHERE agent_id = ? AND claimed_at >= ? AND outcome IN ('failed', 'requeued', 'lease_lost', 'over_cap', 'invalid_result')
    `).get(agentId, since) as any).c as number;
    if (rows.length === 0 && handedBack === 0) return null;
    const median = (xs: number[]) => {
      const s = xs.filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
      if (s.length === 0) return null;
      const m = Math.floor(s.length / 2);
      return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
    };
    const speed = (type: string) => {
      const of = rows.filter((r) => r.type === type);
      const medianMs = median(of.map((r) => r.w));
      return medianMs == null ? null : { jobs: of.length, medianMs, medianResidues: median(of.map((r) => r.r)) };
    };
    return { days, completed: rows.length, handedBack, foldx: speed("foldx"), p2rank: speed("p2rank") };
  }

  /** Jobs this computer is running now (normally 0 or 1: an agent runs one heavy job at a time). */
  runningOnAgent(agentId: string): number {
    return (this.db.prepare("SELECT count(*) AS c FROM biophysical_jobs WHERE status = 'running' AND claimed_by = ?").get(`agent:${agentId}`) as any).c as number;
  }

  /**
   * Jobs placed on a computer that cannot take them go to the server: the computer is gone (disconnected,
   * or silent past the online window), paused, or no longer offers that tool (`canTake` is the registry's
   * view), or it has sat idle with the job placed on it for longer than `idlePatienceMs` (a computer
   * long-polls every few seconds, so an idle one that has not claimed its job is not going to). The server
   * then runs it. Returns how many were released.
   */
  releasePlacementsOf(
    canTake: (agentId: string, type: "foldx" | "p2rank") => boolean,
    idlePatienceMs = PLACEMENT_IDLE_PATIENCE_MS,
    now = Date.now(),
    /** True when a computer that cannot take the job now may soon take it again (offline, paused). */
    canRecover: (agentId: string, type: "foldx" | "p2rank") => boolean = () => false,
  ): number {
    const rows = this.db.prepare("SELECT id, type, placement, routing, created_at FROM biophysical_jobs WHERE status = 'queued' AND placement LIKE 'agent:%'").all() as any[];
    let released = 0;
    const idle = new Map<string, boolean>();
    const lastClaim = this.db.prepare("SELECT max(claimed_at, coalesce(ended_at, 0)) AS t FROM agent_claims WHERE agent_id = ? ORDER BY claimed_at DESC LIMIT 1");
    for (const row of rows) {
      const agentId = String(row.placement).slice("agent:".length);
      let release = !canTake(agentId, row.type);
      if (release && canRecover(agentId, row.type) && this.holdForComputer(row.id, agentId, now)) {
        released++;
        continue;
      }
      if (!release) {
        // Idle = running nothing, and nothing started or ended there for the whole patience: a computer that
        // has just finished a long job is about to claim the next one, not refusing it.
        if (!idle.has(agentId)) {
          const last = lastClaim.get(agentId) as any;
          idle.set(agentId, this.runningOnAgent(agentId) === 0 && now - (last?.t ?? 0) > idlePatienceMs);
        }
        const placedAt = parseRoutingRecord(row.routing)?.decidedAt || row.created_at;
        release = idle.get(agentId)! && now - placedAt > idlePatienceMs;
      }
      if (!release) continue;
      const r = this.db.prepare("UPDATE biophysical_jobs SET placement = NULL, routing = ? WHERE id = ? AND status = 'queued' AND placement = ?")
        .run(JSON.stringify(this.serverHandbackRecord(row.type, "released", now)), row.id, row.placement);
      released += Number(r.changes ?? 0);
    }
    if (released > 0) {
      console.log(`[Queue] Released ${released} job${released === 1 ? "" : "s"} placed on a computer that cannot take ${released === 1 ? "it" : "them"}.`);
      this.scheduleNext();
    }
    return released;
  }

  /**
   * Lease reaper for paired computers: a job whose lease ran out (the computer died, lost its network or
   * was closed), or that has been out longer than the job cap, goes back to the server. Run with the
   * other reapers, never on a paused standby.
   */
  reapAgentLeases(now = Date.now(), disconnectedAgentId?: string): number {
    // `disconnectedAgentId`: that computer has disconnected itself; everything it holds goes back now.
    const rows = (disconnectedAgentId
      ? this.db.prepare("SELECT id, type, claimed_by, started_at, lease_expires_at FROM biophysical_jobs WHERE status = 'running' AND claimed_by = ?").all(`agent:${disconnectedAgentId}`)
      : this.db.prepare("SELECT id, type, claimed_by, started_at, lease_expires_at FROM biophysical_jobs WHERE status = 'running' AND claimed_by LIKE 'agent:%'").all()) as any[];
    let handedBack = 0;
    for (const row of rows) {
      // The server itself is finishing a delivered result (agent-jobs.ts holds a long "finish" lease):
      // neither disconnect nor the job cap may hand the job back while the server is finishing it.
      const finishing = row.lease_expires_at != null && row.lease_expires_at - now > FINISHING_LEASE_FLOOR_MS;
      if (finishing) continue;
      const leaseLost = disconnectedAgentId != null || row.lease_expires_at == null || row.lease_expires_at < now;
      const overCap = row.started_at != null && now - row.started_at > agentHardCapMs(row.type);
      if (!leaseLost && !overCap) continue;
      const agentId = String(row.claimed_by).slice("agent:".length);
      // Only a lease that ran out counts against the computer's reliability; a deliberate disconnect or a
      // job held past its cap is recorded as what it was.
      const outcome: AgentClaimOutcome = disconnectedAgentId != null ? "disconnected" : leaseLost ? "lease_lost" : "over_cap";
      if (outcome === "lease_lost" && this.holdForComputer(row.id, agentId, now, outcome)) {
        console.warn(`[Queue Reaper] ${row.claimed_by} lost its lease on ${row.id}; waiting for the computer to come back.`);
        handedBack++;
        continue;
      }
      const r = this.db.prepare(`
        UPDATE biophysical_jobs
        SET status = 'queued', started_at = NULL, claimed_by = NULL, lease_expires_at = NULL, placement = 'server', requeued_at = ?
        WHERE id = ? AND status = 'running' AND claimed_by = ?
      `).run(now, row.id, row.claimed_by);
      if (Number(r.changes ?? 0) === 0) continue;
      console.warn(`[Queue Reaper] ${row.claimed_by} ${leaseLost ? "lost its lease on" : "held past the job cap"} ${row.id}; handing it to the server.`);
      this.clearAttemptMarks(row.id);
      this.recordServerHandback(row.id, row.type, "handed_back", now);
      this.endClaim(row.id, agentId, outcome, now);
      handedBack++;
    }
    if (handedBack > 0) this.scheduleNext();
    return handedBack;
  }

  /**
   * Holds a FoldX job that a computer lost, or cannot take just now, for a computer to claim again instead
   * of giving it to the server, which cannot run FoldX (doc/STATE_MACHINES.md §3). False, changing
   * nothing, when the server can run FoldX, the wait is turned off or the job must run on the server.
   *
   * `outcome` ends the computer's open claim on a job it was running. Both are written together: the held
   * job can be claimed again at once, and ending the claim later could close that new one (rule R7).
   */
  private holdForComputer(jobId: string, agentId: string, now: number, outcome?: AgentClaimOutcome): boolean {
    const graceMs = foldxRecoveryGraceMs();
    const row = this.db.prepare(`SELECT type, placement_pref, routing,
        json_extract(CASE WHEN json_valid(data) THEN data END, '$.companionOnly') AS companionOnly
        FROM biophysical_jobs WHERE id = ?`).get(jobId) as any;
    if (!row || row.type !== "foldx" || graceMs === 0 || row.placement_pref === "server_only" || row.companionOnly) return false;
    if (resolveFoldxReadiness({ now }).ready) return false;
    const claimant: RoutingRecord["host"] = `agent:${agentId}`;
    const before = parseRoutingRecord(row.routing);
    const record: RoutingRecord = {
      host: claimant, computerName: before?.host === claimant ? before.computerName : null,
      expectedMs: null, basis: null, samples: null, reasons: [], decidedAt: now, note: "awaiting_computer",
    };
    const hold = [now, now + graceMs, agentId, JSON.stringify(record), jobId, claimant] as const;
    return inWriteTransaction(this.db, () => {
      // Placed on the computer and waiting: only the hold is written. Running on it: the job also goes back to `queued`.
      const waiting = this.db.prepare(`
        UPDATE biophysical_jobs SET placement = NULL, requeued_at = ?, agent_retry_until = ?, agent_retry_for = ?, routing = ?
        WHERE id = ? AND status = 'queued' AND placement = ?
      `).run(...hold);
      if (Number(waiting.changes ?? 0) === 1) return true;
      const running = this.db.prepare(`
        UPDATE biophysical_jobs
        SET status = 'queued', started_at = NULL, claimed_by = NULL, lease_expires_at = NULL, placement = NULL,
            requeued_at = ?, agent_retry_until = ?, agent_retry_for = ?, routing = ?
        WHERE id = ? AND status = 'running' AND claimed_by = ?
      `).run(...hold);
      if (Number(running.changes ?? 0) === 0) return false;
      if (outcome) {
        this.clearAttemptMarks(jobId);
        this.endClaim(jobId, agentId, outcome, now);
      }
      return true;
    });
  }

  /** Gives held jobs whose wait is over (or whose computer has disconnected, `agentId`) to the server. */
  private expireAgentGrace(now = Date.now(), agentId: string | null = null): number {
    const rows = this.db.prepare(`
      SELECT id, type, agent_retry_for AS agentId FROM biophysical_jobs
      WHERE status = 'queued' AND agent_retry_until IS NOT NULL AND (agent_retry_until <= ? OR agent_retry_for = ?)
    `).all(now, agentId) as any[];
    for (const row of rows) {
      const r = this.db.prepare(`
        UPDATE biophysical_jobs SET placement = 'server', requeued_at = ?, agent_retry_until = NULL, agent_retry_for = NULL
        WHERE id = ? AND status = 'queued' AND agent_retry_until IS NOT NULL
      `).run(now, row.id);
      if (Number(r.changes ?? 0) === 0) continue;
      // A job the computer never started was released; one it had started was handed back.
      const started = this.db.prepare("SELECT 1 FROM agent_claims WHERE job_id = ? AND agent_id = ?").get(row.id, row.agentId);
      this.recordServerHandback(row.id, row.type, started ? "handed_back" : "released", now);
    }
    return rows.length;
  }

  /** A computer that disconnected on purpose will not come back: its held jobs go to the server now. */
  endAgentGrace(agentId: string, now = Date.now()): void {
    if (this.expireAgentGrace(now, agentId) > 0) this.scheduleNext();
  }

  /**
   * Records why a job is now the server's. When the server cannot run FoldX, the job is also marked to run
   * the companion engines only, so no FoldX size limit applies to it and its short run time is shown.
   */
  private recordServerHandback(jobId: string, type: string, note: "released" | "handed_back", now: number): void {
    this.setRouting(jobId, this.serverHandbackRecord(type, note, now));
    if (type !== "foldx") return;
    const readiness = resolveFoldxReadiness({ now });
    if (readiness.ready) return;
    this.db.prepare(`
      UPDATE biophysical_jobs
      SET data = json_set(data, '$.companionOnly', json('true'), '$.foldxUnavailableReason', ?), cost_estimate_ms = ?
      WHERE id = ? AND json_valid(data)
    `).run(foldxUnavailableReasonOf(readiness), COMPANION_ONLY_COST_MS, jobId);
  }

  private endClaim(jobId: string, agentId: string, outcome: AgentClaimOutcome, now: number): void {
    try {
      this.db.prepare(`
        UPDATE agent_claims SET ended_at = ?, outcome = ?
        WHERE job_id = ? AND agent_id = ? AND outcome IS NULL
      `).run(now, outcome, jobId, agentId);
    } catch (err: any) {
      console.warn(`[Queue] Could not record the end of ${agentId}'s claim on ${jobId}:`, err?.message ?? err);
    }
  }

  /**
   * A job handed back has not been repaired or modelled on its new host yet, and its FoldX will run
   * again, so the previous attempt's "FoldX finished" mark (`foldxUpdate`, R9) goes with its phase.
   */
  private clearAttemptMarks(jobId: string): void {
    try {
      this.db.prepare(`
        UPDATE biophysical_jobs
        SET data = json_remove(data, '$.phase', '$.phaseAt', '$.foldxUpdate')
        WHERE id = ? AND json_valid(data)
      `).run(jobId);
    } catch { /* an unparseable record keeps its data; the job is still handed back */ }
  }

  /**
   * The next job to start: one query, fair and work-conserving.
   *
   * Order: `priority` first (pre-warm sorts last), then the owner with the fewest running jobs,
   * then the owner served least recently (so a single slot still rotates between people instead of
   * degrading to arrival order), then the owner whose oldest queued job is oldest, then that
   * owner's oldest job. There is deliberately no per-owner cap: if only one person has queued work
   * they take every free slot, and the rotation only matters once somebody else is waiting.
   * `queuedInStartOrder` applies the same rule in memory to report queue positions.
   *
   * `foldxFull` leaves FoldX jobs queued while every FoldX slot on this server is taken. FoldX runs
   * behind its own semaphore (`resolveFoldxConcurrency`, 1 on the 2-core server); a job started past
   * it only waited on that semaphore, reported "running", and failed after `foldxSemaphoreWaitMs`.
   *
   * `p2rankFull` does the same for P2Rank (`resolveP2RankConcurrency`): a job waiting for a P2Rank slot
   * stays queued, so the wait is not counted against its run limit.
   */
  private pickNext(foldxFull: boolean, p2rankFull: boolean): { id: string } | undefined {
    return this.db.prepare(`
      SELECT j.id FROM biophysical_jobs j
      WHERE j.status = 'queued' AND (j.placement IS NULL OR j.placement NOT LIKE 'agent:%') AND j.agent_retry_until IS NULL
        AND (? = 0 OR j.type <> 'foldx')
        AND (? = 0 OR j.type <> 'p2rank')
      ORDER BY
        j.priority DESC,
        (SELECT count(*) FROM biophysical_jobs r WHERE r.owner_id = j.owner_id AND r.status = 'running'
           AND (r.claimed_by IS NULL OR r.claimed_by NOT LIKE 'agent:%')) ASC,
        (SELECT coalesce(max(s.started_at), 0) FROM biophysical_jobs s WHERE s.owner_id = j.owner_id
           AND (s.claimed_by IS NULL OR s.claimed_by NOT LIKE 'agent:%')) ASC,
        (SELECT min(q.created_at) FROM biophysical_jobs q WHERE q.owner_id = j.owner_id AND q.status = 'queued'
           AND (q.placement IS NULL OR q.placement NOT LIKE 'agent:%')) ASC,
        j.created_at ASC,
        j.rowid ASC
      LIMIT 1
    `).get(foldxFull ? 1 : 0, p2rankFull ? 1 : 0) as { id: string } | undefined;
  }

  private clearMemoryHold(): void {
    if (this.hold === "memory") {
      console.info("[Queue] Memory pressure cleared. Resuming job scheduling.");
    }
    this.hold = null;
  }

  /**
   * FoldX jobs on this server that still hold a FoldX slot, counted across both processes of a handover.
   *
   * A job publishes `foldxUpdate` once FoldX itself has finished and released its slot; the row then
   * stays `running` for up to `STABILITY_ORACLE_BACKGROUND_BUDGET_MS` (180 s) while companion engines
   * finish. Counting that tail would leave the slot idle while the next person waits.
   */
  private serverFoldxCoresRunning(): number {
    const row = this.db.prepare(
      `SELECT count(*) AS n FROM biophysical_jobs WHERE status = 'running' AND type = 'foldx' AND ${ON_SERVER}
         AND json_extract(CASE WHEN json_valid(data) THEN data END, '$.foldxUpdate') IS NULL`
    ).get() as { n: number };
    return row.n;
  }

  /** P2Rank jobs running on this server, counted across both processes of a handover. */
  private serverP2RankCoresRunning(): number {
    const row = this.db.prepare(
      `SELECT count(*) AS n FROM biophysical_jobs WHERE status = 'running' AND type = 'p2rank' AND ${ON_SERVER}`
    ).get() as { n: number };
    return row.n;
  }

  private async processQueue() {
    if (!this.isShutdown && !this.processingPaused) this.expireAgentGrace();
    while (this.runningCount < this.concurrency) {
      if (this.isShutdown || this.processingPaused) return;

      const next = this.pickNext(
        this.serverFoldxCoresRunning() >= resolveFoldxConcurrency(),
        this.serverP2RankCoresRunning() >= resolveP2RankConcurrency(),
      );

      if (!next) {
        // Nothing is waiting, so nothing is held back. A standby may enqueue into the shared database
        // without waking this process.
        this.clearMemoryHold();
        this.scheduleNext(1000);
        return;
      }

      // Check container-aware memory pressure (backpressure protection) before loading the row's data.
      const freeMem = freeRamBytes();
      const memoryLimit = CONFIG.memory.minFreeBytes;
      if (freeMem < memoryLimit) {
        if (this.hold !== "memory") {
          console.warn(`[Queue] High memory pressure (${(freeMem / 1024 / 1024).toFixed(0)} MB free). Stalling job scheduling.`);
          this.hold = "memory";
        }
        this.scheduleNext(MEMORY_HOLD_RETRY_MS);
        return;
      }
      this.clearMemoryHold();

      const row = this.db.prepare("SELECT * FROM biophysical_jobs WHERE id = ? AND status = 'queued'").get(next.id) as any;
      if (!row) {
        continue;
      }

      const jobId = row.id;
      const type = row.type;

      let data: any;
      try {
        data = JSON.parse(row.data);
      } catch (parseErr: any) {
        console.error(`[Queue] Corrupt JSON payload for queued job ${jobId}:`, parseErr?.message ?? parseErr);
        this.db.prepare(`
          UPDATE biophysical_jobs SET status = 'failed', error = ?, completed_at = ?, data = ${STRIP_INPUT_DATA_SQL}
          WHERE id = ? AND status = 'queued'
        `).run("Corrupt job payload JSON", Date.now(), jobId);
        this.recordEnding(jobId, "failed", "corrupt-payload");
        if (type === "foldx" || type === "p2rank") {
          this.emitJobUpdate({ jobId, type, status: "failed", error: "Corrupt job payload JSON" });
        }
        continue;
      }

      // A ceiling learned after this job was queued (another job of this size or smaller ran out of
      // memory) stops it here, with the reason, instead of running it into the same death.
      let refusal: string | null = null;
      // A companion-only job runs no FoldX, so no FoldX size limit applies to it.
      if (routingMode() === "on" && data?.companionOnly !== true) {
        try {
          refusal = ceilingRefusal(type, row.residues ?? 0, serverHostFacts(), this.costModels.get());
        } catch (err: any) {
          // The size check must never stop the queue: run the job as if no ceiling were known.
          console.warn("[routing] Claim-time ceiling check failed; running the job:", err?.message ?? err);
        }
        if (refusal) {
          this.db.prepare(`
            UPDATE biophysical_jobs SET status = 'failed', error = ?, completed_at = ?, data = ${STRIP_INPUT_DATA_SQL}
            WHERE id = ? AND status = 'queued'
          `).run(refusal, Date.now(), jobId);
          // Every other ending writes a telemetry row; this one used to be the exception, so a refusal
          // was invisible in the data that decides future ceilings.
          this.recordEnding(jobId, "failed", "ceiling-refused");
          if (type === "foldx" || type === "p2rank") {
            this.emitJobUpdate({ jobId, type, status: "failed", error: refusal });
          }
          continue;
        }
      }

      // Atomically set status to running. Start times strictly increase within this process, so the
      // scheduler's "served least recently" term never ties for jobs claimed in the same millisecond,
      // and the in-memory model behind queue positions (`queuedInStartOrder`) orders them the same way.
      const now = Math.max(Date.now(), this.lastStartedAt + 1);
      this.lastStartedAt = now;
      const result = this.db.prepare(`
        UPDATE biophysical_jobs
        SET status = 'running', started_at = ?
        WHERE id = ? AND status = 'queued'
      `).run(now, jobId);

      if ((result.changes ?? 0) === 0) {
        // Competed/aborted concurrently
        continue;
      }

      this.runningCount++;
      const abortController = new AbortController();
      // Peak memory of the tool processes this job starts (FoldX, Java). Stored with the controller so
      // the reaper can record a lease-expiry timeout's peak as well.
      const meter = new ProcessTreeSampler();
      const activeEntry: { abortController?: AbortController; meter?: ProcessTreeSampler; promise?: Promise<void> } = {
        abortController,
        meter,
      };
      this.activeJobs.set(jobId, activeEntry);

      // Run job asynchronously in the background
      activeEntry.promise = (async () => {
        let isAccounted = true;
        let timeoutId: NodeJS.Timeout | null = null;
        let jobSettled = false;
        let jobPromise: Promise<any> | null = null;
        try {
          const timeoutMs = type === "foldx" ? CONFIG.timeouts.foldxSec * 1000 : CONFIG.timeouts.p2rankSec * 1000;

          const timeoutPromise = new Promise((_, reject) => {
            timeoutId = setTimeout(() => {
              reject(new Error("Job execution timed out"));
            }, timeoutMs);
          });

          // Outbound calls the job makes are attributed to its owner, so the egress governor shares
          // providers fairly between people and serves `system` (prewarm) jobs last (WP-I1). The job
          // gets a cache scope of its own: it may start inside the submitting request, and what its
          // fetches see (rate limits, stale entries) is not that request's (WP-I2).
          jobPromise = runWithEgressOwner(row.owner_id || LEGACY_OWNER, () =>
            runInCacheScope(newCacheScope(), () =>
              runInJobMeter(meter, () => this.processCallback(type, data, abortController.signal, jobId))
            )
          );
          jobPromise.then(
            () => { jobSettled = true; },
            () => { jobSettled = true; }
          );
          const resData = await Promise.race([jobPromise, timeoutPromise]);

          if (timeoutId) clearTimeout(timeoutId);
          if (this.isShutdown) return;

          // Double-decrement guard: make sure job wasn't reaped/aborted early
          if (!this.activeJobs.has(jobId)) {
            isAccounted = false;
            return;
          }

          // Where it ran and for whom (WP-E). An agent's own stamp is left alone; a server stamp written
          // earlier without an owner (the FoldX cache writes before the queue knows) gets the owner.
          const owner = row.owner_id && row.owner_id !== LEGACY_OWNER && row.owner_id !== SYSTEM_OWNER ? row.owner_id : null;
          if (resData && typeof resData === "object") {
            const p = resData.computeProvenance;
            if (!p) resData.computeProvenance = serverProvenance(owner, type);
            else if (p.computedOn === "server" && p.ownerId == null && owner) resData.computeProvenance = { ...p, ownerId: owner };
          }
          const written = this.db.prepare(`
            UPDATE biophysical_jobs
            SET status = 'completed', result = ?, completed_at = ?, data = ${STRIP_INPUT_DATA_SQL}
            WHERE id = ? AND status = 'running'
          `).run(JSON.stringify(resData), Date.now(), jobId);
          // Settle the sampler and read its peak BEFORE writing telemetry, so the last in-flight sample
          // (the one that can catch an out-of-memory spike) is counted. stop() only awaits one listing.
          const peak = await meter.stop();
          // The tool that RAN is not always the job's tool (a P2Rank job can fall back to fpocket), so
          // prefer the result's own provenance version; `undefined` falls back to the probe by job type.
          const resultTool = resData && typeof resData === "object" && resData.computeProvenance
            ? (resData.computeProvenance.toolVersion ?? null)
            : undefined;
          if ((written.changes ?? 0) === 0) {
            const ended = this.db.prepare("SELECT status, error FROM biophysical_jobs WHERE id = ?").get(jobId) as any;
            const expired = ended?.status === "failed" && typeof ended.error === "string" && ended.error.includes("lease expired");
            // Cancelled or lease-expired while finishing: the prior ending stands, and it was not a completed run.
            this.recordEnding(jobId, expired ? "timeout" : "cancelled", expired ? "lease-expired" : "cancelled", peak, resultTool);
          } else {
            // A worker can resolve with a failure instead of throwing (FoldX soft failure, P2Rank
            // "unavailable", or an fpocket "fallback" that ran a DIFFERENT tool): that is not a
            // completed run of this job's tool, and must not teach its time or memory curves.
            const soft = resData && typeof resData === "object" && (resData.status === "failed" || resData.status === "unavailable" || resData.status === "fallback");
            this.recordEnding(jobId, soft ? "failed" : "completed", soft ? `result:${resData.status}` : null, peak, resultTool);
            if (type === "foldx" || type === "p2rank") {
              this.emitJobUpdate({ jobId, type, status: "completed" });
            }
          }
        } catch (err: any) {
          // Read BEFORE abortJob below, which aborts the controller itself: did WE stop it?
          const abortedByUs = abortController.signal.aborted;
          if (timeoutId) clearTimeout(timeoutId);
          if (this.isShutdown) return;

          this.abortJob(jobId);

          if (!jobSettled && jobPromise) {
            await Promise.race([
              jobPromise.catch(() => {}),
              new Promise<void>((resolve) => {
                const grace = setTimeout(resolve, 2000);
                grace.unref();
              }),
            ]);
          }

          if (!this.activeJobs.has(jobId)) {
            isAccounted = false;
            return;
          }

          console.error(`[Queue] SQLite job ${jobId} failed:`, err.message);
          // A cancel already wrote its own ending; the error this callback unwinds with is the abort.
          const ended = this.db.prepare("SELECT status, error, residues FROM biophysical_jobs WHERE id = ?").get(jobId) as any;
          let outcome = ended?.status === "failed" && ended.error === "Cancelled." ? "cancelled" : classifyJobFailure(err);
          // We killed it (cancel, our timeout, reaper, shutdown): a SIGKILL from us must never be read as
          // the kernel's OOM killer, or it would teach a size ceiling that refuses healthy jobs.
          if (outcome === "oom" && abortedByUs) outcome = "cancelled";
          let message = err.message || "Unknown error";
          if (outcome === "oom" && !message.includes(DID_NOT_FIT_IN_MEMORY)) {
            const size = ended?.residues ? ` (${ended.residues} residues)` : "";
            message = `This structure${size} ${DID_NOT_FIT_IN_MEMORY}. ${message}`;
          }
          let failedChanges = 0;
          try {
            const failRes = this.db.prepare(`
              UPDATE biophysical_jobs
              SET status = 'failed', error = ?, completed_at = ?, data = ${STRIP_INPUT_DATA_SQL}
              WHERE id = ? AND status = 'running'
            `).run(message, Date.now(), jobId);
            failedChanges = Number(failRes.changes ?? 0);
          } catch (_) {}
          this.recordEnding(jobId, outcome, outcome === "failed" ? (err?.name ?? null) : outcome, await meter.stop());
          if (failedChanges > 0 && (type === "foldx" || type === "p2rank")) {
            this.emitJobUpdate({ jobId, type, status: "failed", error: message });
          }
        } finally {
          void meter.stop();
          if (!this.isShutdown && isAccounted) {
            if (this.activeJobs.has(jobId)) {
              this.activeJobs.delete(jobId);
              this.runningCount--;
            }
            this.scheduleNext();
          }
        }
      })();
    }
  }

  /** Stops each job this process runs whose row is no longer `running` (cancelled or reaped elsewhere). */
  private abortJobsEndedElsewhere(): void {
    if (this.isShutdown || this.activeJobs.size === 0) return;
    const ids = [...this.activeJobs.keys()];
    const stillRunning = new Set((this.db.prepare(
      `SELECT id FROM biophysical_jobs WHERE status = 'running' AND id IN (${ids.map(() => "?").join(", ")})`
    ).all(...ids) as any[]).map(r => r.id as string));
    for (const id of ids) if (!stillRunning.has(id)) this.abortJob(id);
  }

  private startReaper() {
    this.reaperInterval = setInterval(() => {
      this.reapStaleJobs();
    }, 30000);
    this.reaperInterval.unref();
  }

  private reapStaleJobs() {
    if (this.isShutdown || this.processingPaused) return;
    // The reaper must outlive the job cap, or it would kill jobs that are still legitimately
    // running. Both are now configurable and their ordering is asserted by
    // server/tests/foldx-timeout-budget.test.ts.
    const maxExecutionTime = CONFIG.timeouts.foldxReaperLeaseMs;
    const cutoff = Date.now() - maxExecutionTime;

    try {
      // A paired computer's job is judged by its lease instead (`reapAgentLeases`, below).
      const staleJobs = this.db.prepare(`
        SELECT id FROM biophysical_jobs
        WHERE status = 'running' AND started_at < ? AND ${ON_SERVER}
      `).all(cutoff) as { id: string }[];

      for (const job of staleJobs) {
        console.warn(`[Queue Reaper] Found stale running job: ${job.id}. Reaping and resetting.`);

        // Abort the job first if it's active
        this.abortJob(job.id);

        // Transition the job to failed in the database
        try {
          this.db.prepare(`
            UPDATE biophysical_jobs
            SET status = 'failed', error = 'Job execution timed out (lease expired)', completed_at = ?, data = ${STRIP_INPUT_DATA_SQL}
            WHERE id = ? AND status = 'running'
          `).run(Date.now(), job.id);
        } catch (dbErr: any) {
          console.error(`[Queue Reaper] Failed to update database status for ${job.id}:`, dbErr.message);
        }

        // Remove it and decrement runningCount. Capture the meter BEFORE the delete: a lease-expiry reap
        // is the one ending the job's own path cannot write (it bails once it is no longer active), so
        // without this its peak would always be null.
        const active = this.activeJobs.get(job.id);
        if (active) {
          this.activeJobs.delete(job.id);
          this.runningCount = Math.max(0, this.runningCount - 1);
        }
        this.recordEnding(job.id, "timeout", "lease-expired", active?.meter?.peakBytes ?? null);
      }

      // Also reap stuck queued jobs. The wait is longer than the running lease because a queued
      // job is legitimately waiting behind others rather than executing.
      const maxQueueWait = CONFIG.timeouts.foldxQueuedLeaseMs;
      const queueCutoff = Date.now() - maxQueueWait;
      const staleQueuedJobs = this.db.prepare(`
        SELECT id FROM biophysical_jobs
        WHERE status = 'queued' AND coalesce(requeued_at, created_at) < ?
      `).all(queueCutoff) as { id: string }[];

      for (const job of staleQueuedJobs) {
        console.warn(`[Queue Reaper] Found stale queued job: ${job.id}. Reaping and failing.`);
        try {
          this.db.prepare(`
            UPDATE biophysical_jobs
            SET status = 'failed', error = 'Job execution timed out (waiting in queue too long)', completed_at = ?, data = ${STRIP_INPUT_DATA_SQL}
            WHERE id = ? AND status = 'queued'
          `).run(Date.now(), job.id);
        } catch (dbErr: any) {
          console.error(`[Queue Reaper] Failed to update queued job status for ${job.id}:`, dbErr.message);
        }
      }

      const handedBack = this.reapAgentLeases();

      if (staleJobs.length > 0 || staleQueuedJobs.length > 0 || handedBack > 0) {
        this.scheduleNext();
      }
      this.pruneHistory();
    } catch (err: any) {
      console.error(`[Queue Reaper] Error during reaping:`, err.message);
    }
  }

  /**
   * Finished jobs are kept `JOB_RETENTION_DAYS` (14) so a result can still be polled and listed, then
   * deleted with their watchers; telemetry is kept `TELEMETRY_RETENTION_DAYS` (180). Without this the
   * shared database grew by one row per request forever (a cached pocket answer is a row too).
   * At most once an hour.
   */
  pruneHistory(now = Date.now()): void {
    if (now - this.lastPrunedAt < 60 * 60 * 1000) return;
    const jobCutoff = now - jobRetentionMs();
    const telemetryCutoff = now - envDays("TELEMETRY_RETENTION_DAYS", 180) * 86_400_000;
    try {
      this.db.prepare(`
        DELETE FROM job_watchers WHERE job_id IN (
          SELECT id FROM biophysical_jobs WHERE status IN ('completed', 'failed') AND coalesce(completed_at, created_at) < ?
        )
      `).run(jobCutoff);
      this.db.prepare("DELETE FROM biophysical_jobs WHERE status IN ('completed', 'failed') AND coalesce(completed_at, created_at) < ?").run(jobCutoff);
      this.db.prepare("DELETE FROM job_telemetry WHERE created_at < ?").run(telemetryCutoff);
      this.db.prepare("DELETE FROM agent_claims WHERE claimed_at < ?").run(telemetryCutoff);
      // Only now: the stamp throttles the next run, and setting it before the deletes meant one
      // transient SQLite error suppressed pruning for a further hour.
      this.lastPrunedAt = now;
    } catch (err: any) {
      console.warn("[Queue] History prune failed:", err?.message ?? err);
    }
  }

  /** Forget every learned out-of-memory ceiling (admin action). Returns how many OOM rows were removed. */
  forgetOomCeilings(): number {
    const r = this.db.prepare("DELETE FROM job_telemetry WHERE outcome = 'oom'").run();
    this.costModels.noteRecorded("oom"); // invalidates the cached models
    return Number(r.changes ?? 0);
  }

  /**
   * Aborts active workers, awaits a bounded drain so child-process cleanup can finish before SQLite
   * closes, and then synchronously shuts down the database handle.
   */
  async drainAndShutdown(drainMs = 5000): Promise<void> {
    if (this.isShutdown) return;
    this.isShutdown = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.reaperInterval) {
      clearInterval(this.reaperInterval);
      this.reaperInterval = null;
    }
    if (this.endedElsewhereInterval) {
      clearInterval(this.endedElsewhereInterval);
      this.endedElsewhereInterval = null;
    }
    console.log("[Queue] Draining and aborting all active SQLite jobs...");
    const pending: Promise<void>[] = [];
    for (const [, active] of this.activeJobs.entries()) {
      if (active.abortController) {
        active.abortController.abort();
      }
      if (active.promise) {
        pending.push(active.promise.catch(() => {}));
      }
    }
    if (pending.length > 0 && drainMs > 0) {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, drainMs);
          t.unref();
        }),
      ]);
    }
    try {
      this.db.close();
    } catch (_) {}
  }

  shutdown() {
    this.isShutdown = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.reaperInterval) {
      clearInterval(this.reaperInterval);
      this.reaperInterval = null;
    }
    if (this.endedElsewhereInterval) {
      clearInterval(this.endedElsewhereInterval);
      this.endedElsewhereInterval = null;
    }
    console.log("[Queue] Aborting all active SQLite jobs...");
    for (const [, active] of this.activeJobs.entries()) {
      if (active.abortController) {
        active.abortController.abort();
      }
    }
    try {
      this.db.close();
    } catch (_) {}
  }
}

function startOfUtcDay(t: number): number {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function formatMinutes(seconds: number): string {
  const m = Math.round(seconds / 60);
  return m < 120 ? `${m} min` : `${(m / 60).toFixed(1).replace(/\.0$/, "")} h`;
}

export class BiophysicalJobQueue {
  private static instance: BiophysicalJobQueue | null = null;
  private static jobUpdateListeners = new Set<(event: QueueJobUpdateEvent) => void>();
  private sqliteQueue: SQLiteQueue;

  private concurrency: number;
  /** Global backstop on queued + running jobs; a person meets their own limits (`opts.limits`) first. */
  private maxQueueLength = CONFIG.queue.maxTotal;
  /**
   * Per-job write chains, so two read-modify-write writers cannot interleave on one record.
   * Entries are dropped once nothing is queued behind them, so the map stays bounded by in-flight
   * jobs rather than by jobs ever seen.
   */
  private jobWriteChains = new Map<string, Promise<void>>();

  private constructor(
    concurrency = 2,
    processCallback: (type: string, data: any, signal?: AbortSignal, jobId?: string) => Promise<any>
  ) {
    this.concurrency = concurrency;
    if (process.env.REDIS_URL) {
      console.info("[Queue] BullMQ job queue backend is retired; using SQLiteQueue (REDIS_URL applies to state pub/sub only).");
    }

    /**
     * Under test the queue stays IN-MEMORY, and that ordering is deliberate.
     *
     * `SHARED_STATE_DB_PATH` is honoured first in production, but if it took precedence under
     * test the queue would become file-backed: the resulting disk write per enqueue is slower
     * and asynchronous in a way some of these tests are sensitive to (a job observed as
     * "queued" that the old in-memory queue had already flipped to "running"). The path is
     * still redirected by the test setup, so production state is untouched either way — this
     * keeps the tests measuring queue behaviour rather than SQLite latency.
     */
    const dbPath = process.env.NODE_ENV === "test"
      ? ":memory:"
      : (process.env.SHARED_STATE_DB_PATH ?? path.join(process.cwd(), "data", "shared_state.sqlite"));
    this.sqliteQueue = new SQLiteQueue(
      dbPath,
      this.concurrency,
      processCallback,
      initialDeploymentPaused(),
      (event) => BiophysicalJobQueue.notifyJobUpdate(event)
    );
  }

  static onJobUpdate(listener: (event: QueueJobUpdateEvent) => void): () => void {
    BiophysicalJobQueue.jobUpdateListeners.add(listener);
    return () => {
      BiophysicalJobQueue.jobUpdateListeners.delete(listener);
    };
  }

  private static notifyJobUpdate(event: QueueJobUpdateEvent): void {
    for (const listener of BiophysicalJobQueue.jobUpdateListeners) {
      try {
        listener(event);
      } catch (err: any) {
        console.warn(`[Queue] Job update listener error for ${event.jobId}:`, err?.message ?? err);
      }
    }
  }

  static initialize(
    concurrency = 2,
    processCallback: (type: string, data: any, signal?: AbortSignal, jobId?: string) => Promise<any>
  ): BiophysicalJobQueue {
    if (!BiophysicalJobQueue.instance) {
      BiophysicalJobQueue.instance = new BiophysicalJobQueue(concurrency, processCallback);
    }
    return BiophysicalJobQueue.instance;
  }

  static resetForTesting() {
    if (BiophysicalJobQueue.instance) {
      void BiophysicalJobQueue.instance.shutdown();
      BiophysicalJobQueue.instance = null;
    }
  }

  static getInstance(): BiophysicalJobQueue {
    if (!BiophysicalJobQueue.instance) {
      throw new Error("BiophysicalJobQueue not initialized. Call initialize() first.");
    }
    return BiophysicalJobQueue.instance;
  }

  /**
   * `opts.ownerId` is the submitter (`req.principal.userId`); without it the job is `legacy` and
   * shares one rotation slot with every other unowned job.
   */
  /**
   * Submissions are serialised: every limit below is check-then-insert with `await`s in between (the
   * host probe, the queue length), so two concurrent submissions from one person could both pass a
   * limit they jointly exceed. Submitting is rare and cheap next to the jobs, so one chain is enough.
   */
  private submitChain: Promise<unknown> = Promise.resolve();

  pushJob(type: "foldx" | "p2rank", data: any, opts: EnqueueOptions = {}): Promise<string> {
    const run = this.submitChain.then(() => this.pushJobNow(type, data, opts), () => this.pushJobNow(type, data, opts));
    this.submitChain = run.then(() => undefined, () => undefined);
    return run;
  }

  private async pushJobNow(type: "foldx" | "p2rank", data: any, opts: EnqueueOptions = {}): Promise<string> {
    const jobId = crypto.randomUUID();
    const owner = opts.ownerId || LEGACY_OWNER;

    // A runaway script must not be able to fill the queue for everyone else.
    if (this.sqliteQueue && opts.limits && owner !== SYSTEM_OWNER && owner !== LEGACY_OWNER) {
      const { queuedPerUser, queuedPerUserExplicit, serverSecondsPerDay } = opts.limits;
      const queued = this.sqliteQueue.countQueuedFor(owner);
      /**
       * Work-conserving, like the scheduler: the per-person limit is a SHARE, so it only binds while
       * somebody else is waiting. Alone, a person may fill the queue up to the host backstop, less a
       * small reserve so a colleague who arrives can still submit. When someone else starts waiting,
       * the share applies again: jobs already queued stay queued, new ones wait until the person is
       * back under it, and the scheduler's rotation lets the newcomer's work start first.
       * An admin's explicit limit is a restriction, not a share, and always applies.
       */
      const othersWaiting = this.sqliteQueue.othersWaiting(owner);
      const alone = othersWaiting === 0 && !queuedPerUserExplicit;
      const limit = alone ? Math.max(queuedPerUser, this.maxQueueLength - NEWCOMER_RESERVE) : queuedPerUser;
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
        const usedS = Math.floor(this.sqliteQueue.serverMsSince(owner, startOfUtcDay(nowMs), nowMs) / 1000);
        const pendingS = Math.floor(this.sqliteQueue.pendingEstimateMsFor(owner, nowMs) / 1000);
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
    // The placement engine: off, logged only (shadow), or allowed to refuse and to place (on). Skipped when
    // the structure's size is unknown, because every rule it applies is about size or tools.
    let placement = opts.placement ?? null;
    let routing = opts.routing ?? null;
    let effectiveData = data;
    let effectiveCostEstimateMs = opts.costEstimateMs;
    if (this.sqliteQueue && opts.residues && opts.residues > 0) {
      const mode = routingMode();
      if (mode !== "off") {
        const input: AdmissionInput = {
          type,
          residues: opts.residues,
          isAlphaFoldModel: opts.isAlphaFoldModel,
          ownerId: owner,
          placementPref: opts.placementPref,
        };
        let decision: Decision | undefined;
        let hosts: HostFeatures[] = [];
        try {
          hosts = [await probeServerHost(this.sqliteQueue.loadSnapshot()), ...this.agentHostsFor(owner)];
          decision = decide(input, hosts, this.sqliteQueue.getCostModels());
        } catch (err: any) {
          // The engine must never be the reason a job cannot be submitted.
          console.warn("[routing] Admission check failed; submitting without it:", err?.message ?? err);
        }
        if (decision) {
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
                  ...(data && typeof data === "object" ? data : {}),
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
      }
    }

    // Backstop for the whole host.
    const totalJobs = await this.getQueueLength();
    if (totalJobs >= this.maxQueueLength) {
      throw new Error("BUSY: Concurrency and queue limits reached (503)");
    }

    await this.sqliteQueue.addJob(jobId, type, effectiveData, {
      ...opts,
      costEstimateMs: effectiveCostEstimateMs,
      placement,
      routing,
    });

    return jobId;
  }

  /**
   * The SQLite queue, for the paired-computer protocol (WP-F).
   */
  agentQueue(): SQLiteQueue {
    return this.sqliteQueue;
  }

  /**
   * The owner's paired computers as placement-engine hosts. Registered by the agent routes, which own the
   * registry (accounts database); a server without them, or a person without a computer, gets none.
   */
  private static agentHostsProvider: ((ownerId: string, queue: SQLiteQueue) => HostFeatures[]) | null = null;

  static setAgentHostsProvider(provider: ((ownerId: string, queue: SQLiteQueue) => HostFeatures[]) | null): void {
    BiophysicalJobQueue.agentHostsProvider = provider;
  }

  private agentHostsFor(ownerId: string): HostFeatures[] {
    const provider = BiophysicalJobQueue.agentHostsProvider;
    if (!provider || !this.sqliteQueue || ownerId === LEGACY_OWNER || ownerId === SYSTEM_OWNER) return [];
    try {
      return provider(ownerId, this.sqliteQueue);
    } catch (err: any) {
      console.warn("[routing] Could not list the submitter's computers; deciding without them:", err?.message ?? err);
      return [];
    }
  }

  /** Where a job runs, for one viewer (WP-G2); null when nothing beyond the server is known. */
  runsOn(jobId: string, viewerId: string | null): JobRunsOn | null {
    return this.sqliteQueue.runsOn(jobId, viewerId);
  }

  /** The person (or `legacy`/`system`) a job belongs to; `null` when unknown. */
  async getJobOwner(id: string): Promise<string | null> {
    return (await this.sqliteQueue.getJob(id))?.ownerId ?? null;
  }

  /** Someone else asked for the same work: they now wait on this job and may cancel their own interest. */
  addWatcher(jobId: string, userId: string): void {
    this.sqliteQueue.addWatcher(jobId, userId);
  }

  /** Cancel on behalf of a person. See `SQLiteQueue.cancelFor` for the watcher rule. */
  async cancelFor(jobId: string, userId: string, isAdmin: boolean): Promise<CancelOutcome> {
    return this.sqliteQueue.cancelFor(jobId, userId, isAdmin);
  }

  /** Server seconds this person's jobs used today (UTC) and in the last 7 days. Informational. */
  usageFor(userId: string, now = Date.now()): { todaySeconds: number; weekSeconds: number } | null {
    return {
      todaySeconds: Math.round(this.sqliteQueue.serverMsSince(userId, startOfUtcDay(now), now) / 1000),
      weekSeconds: Math.round(this.sqliteQueue.serverMsSince(userId, now - 7 * 86_400_000, now) / 1000),
    };
  }

  /** Admin action: forget learned out-of-memory ceilings (e.g. after a misclassified failure or more RAM). */
  forgetOomCeilings(): number {
    return this.sqliteQueue.forgetOomCeilings();
  }

  /**
   * The out-of-memory size limits learned so far, for the admin page: per job type and host class, the
   * smallest structure size that ran out of memory there. `onServer` marks this server's own class.
   */
  learnedCeilings(): { type: JobType; hostClass: string; residues: number; onServer: boolean }[] {
    const serverClass = hostClassOf(serverHostFacts());
    return Object.entries(this.sqliteQueue.getCostModels())
      .filter(([, m]) => m.oomCeilingResidues != null)
      .map(([key, m]) => {
        const [type, hostClass] = key.split("|") as [JobType, string];
        return { type, hostClass, residues: m.oomCeilingResidues as number, onServer: hostClass === serverClass };
      })
      .sort((a, b) => Number(b.onServer) - Number(a.onServer) || a.type.localeCompare(b.type) || a.hostClass.localeCompare(b.hostClass));
  }

  /** A disabled account stops costing the host anything: its waiting and running work is cancelled. */
  cancelAllFor(userId: string): number {
    return this.sqliteQueue.cancelAllFor(userId);
  }

  async listFor(userId: string, limit?: number): Promise<JobSummary[]> {
    return this.sqliteQueue.listFor(userId, limit);
  }

  async getEta(id: string): Promise<{ waitMs: number | null; runMs: number | null } | null> {
    return this.sqliteQueue.getEta(id);
  }

  getHold(): QueueHold | null {
    return this.sqliteQueue.getHold();
  }

  getHoldFor(id: string): QueueHold | null {
    return this.sqliteQueue.holdFor(id);
  }

  async addCompletedJob(id: string, type: "foldx" | "p2rank", data: any, result: any): Promise<void> {
    this.sqliteQueue.addCompletedJob(id, type, data, result);
  }

  async getQueueLength(): Promise<number> {
    return this.sqliteQueue.getJobCount();
  }

  async getJobStatus(id: string): Promise<{
    status: JobStatus;
    result?: any;
    error?: string;
    /**
     * Timestamps, so a caller can report the job's AGE.
     *
     * The client used to derive elapsed time from when its own spinner mounted, which is why a
     * queued job and a repairing job looked identical for minutes. `createdAt`/`startedAt` make the
     * number the job's, not the component's.
     */
    createdAt?: number | null;
    startedAt?: number | null;
  } | null> {
    const job = await this.sqliteQueue.getJob(id);
    if (!job) return null;
    return {
      status: job.status,
      result: job.result,
      error: job.error,
      createdAt: job.createdAt ?? null,
      startedAt: job.startedAt ?? null
    };
  }

  async getJobData(id: string): Promise<any | null> {
    const job = await this.sqliteQueue.getJob(id);
    return job ? job.data : null;
  }

  /** Lightweight projection for polling/SSE enrichment without deserializing large input PDBs. */
  async getJobPollSnapshot(id: string) {
    return this.sqliteQueue.getJobPollSnapshot(id);
  }

  /**
   * Records the stage a running job is in using SQLite JSON1 serialized on `jobWriteChains`
   * so progress tracking never reads/rewrites `wtPdb` and cannot interleave with `mutateJobData`.
   */
  async updateJobPhase(id: string, phase: string): Promise<void> {
    await this.serializeJobWrite(id, () => {
      this.sqliteQueue.updateJobPhase(id, phase);
    });
  }

  private serializeJobWrite<T>(id: string, fn: () => Promise<T> | T): Promise<T> {
    const previous = this.jobWriteChains.get(id) ?? Promise.resolve();
    const run = previous.then(
      () => fn(),
      () => fn()
    );
    const settled = run.then(() => undefined, () => undefined);
    this.jobWriteChains.set(id, settled);
    void settled.then(() => {
      // Bounded: the chain entry is dropped once no further write is queued behind it.
      if (this.jobWriteChains.get(id) === settled) this.jobWriteChains.delete(id);
    });
    return run;
  }

  /**
   * Read-modify-write of one job's `data` blob, serialised per job.
   *
   * WHY THIS EXISTS
   * ---------------
   * Two writers touch the same JSON blob while a job runs: the FoldX worker records its phase, and
   * `updateQueueJobRemoteData` records newly-resolved remote job ids. Both are read-modify-write, and
   * the remote-data writer's read and write straddle `await`s, so a phase written in that window was
   * silently dropped by the later write. The visible symptom was a run that stopped reporting its stage mid-flight.
   *
   * Serialising per job id removes the class rather than the instance: every write for a given job
   * is queued behind the previous one, so a read always sees the previous write's result.
   */
  async mutateJobData(id: string, mutate: (data: any) => any): Promise<any | null> {
    return this.serializeJobWrite(id, () => this.applyJobDataMutation(id, mutate));
  }

  private async applyJobDataMutation(id: string, mutate: (data: any) => any): Promise<any | null> {
    try {
      const current = await this.getJobData(id);
      if (!current) return null;
      /**
       * AWAITED, and that is not defensive style.
       *
       * A mutator may be async (the test that pins this race uses one), and `mutate(current) ?? current`
       * treats a returned Promise as truthy — so the row was written as `JSON.stringify(Promise)`, i.e.
       * `{}`, silently discarding the job's entire data blob. Verified by driving it: the mutator's
       * resolved value was correct and the stored value was empty.
       */
      const next = (await mutate(current)) ?? current;
      await this.updateJobData(id, next);
      return next;
    } catch (err: any) {
      // Progress bookkeeping must never be able to fail the calculation it describes.
      console.warn(`[Queue] Job data mutation failed for ${id}:`, err.message);
      return null;
    }
  }

  async getQueuePosition(id: string): Promise<number | null> {
    return this.sqliteQueue.getQueuePosition(id);
  }

  async updateJobData(id: string, data: any): Promise<void> {
    this.sqliteQueue.updateJobData(id, data);
  }

  async abortJob(id: string) {
    this.sqliteQueue.abortJob(id);
  }

  async shutdown() {
    await this.sqliteQueue.drainAndShutdown();
  }

  getDeploymentState(): { backend: "sqlite"; paused: boolean; activeJobs: number } {
    return {
      backend: "sqlite",
      paused: this.sqliteQueue.paused,
      activeJobs: this.sqliteQueue.activeCount,
    };
  }

  pauseProcessing(): void {
    this.sqliteQueue.pauseProcessing();
  }

  resumeProcessing(): void {
    this.sqliteQueue.resumeProcessing();
  }
}
