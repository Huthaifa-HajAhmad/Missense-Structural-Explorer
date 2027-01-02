import {
  ON_SERVER,
  PLACEMENT_IDLE_PATIENCE_MS,
  FINISHING_LEASE_FLOOR_MS,
  agentHardCapMs,
  STRIP_INPUT_DATA_SQL,
  jobRetentionMs,
  envDays,
} from "./constants.ts";
import { parseRoutingRecord } from "../../../../src/shared/jobPlacement.ts";
import { resolveFoldxReadiness } from "../../stability/foldx/readiness.ts";
import { enrichBiophysicalResult } from "../../stability/energy-models.ts";
import type { AgentClaimOutcome, AgentHostStamp } from "./types.ts";
import { CONFIG } from "../../../config.ts";
import { QueueAgentClaims } from "./agent-claims.ts";

/** Recovery after a restart, leases, reapers and history pruning. */
export abstract class QueueLeases extends QueueAgentClaims {
  protected recoverInterruptedJobs() {
    this.settleFinishingAgentJobs();
    this.inTransaction(() => this.requeueInterruptedJobs());
  }

  /**
   * The server starts to finish a computer's validated FoldX result: a long lease, and the result itself, in
   * one write. A server that stops before the job ends then has all it needs to complete it
   * (`settleFinishingAgentJobs`). False, changing nothing, when the job is no longer this computer's.
   */
  beginAgentFinish(jobId: string, agentId: string, leaseMs: number, finish: { foldxResult: unknown; host: AgentHostStamp; cacheKey: string }): boolean {
    return this.inTransaction(() => {
      // Like a heartbeat, this never shortens the lease.
      const r = this.db.prepare(`
        UPDATE biophysical_jobs
        SET lease_expires_at = max(coalesce(lease_expires_at, 0), ?),
            data = CASE WHEN json_valid(data) THEN json_set(data, '$.validatedAgentFinish', json(?)) ELSE data END
        WHERE id = ? AND status = 'running' AND claimed_by = 'agent:' || ?
      `).run(Date.now() + leaseMs, JSON.stringify(finish), jobId, agentId);
      return Number(r.changes ?? 0) === 1;
    });
  }

  /**
   * After a restart, ends each job the previous process was finishing for a computer (its "finish" lease is
   * still running). The stored result completes it at once, with the companion engines' values saved so far.
   * Without a usable stored result the server runs the job again.
   *
   * Never on a paused standby: the serving process may be finishing that very job. Each job is its own
   * transaction, so listeners are told after it is saved.
   */
  private settleFinishingAgentJobs(): void {
    if (this.processingPaused) return;
    const now = Date.now();
    const rows = this.db.prepare(`
      SELECT id, type, claimed_by, d -> '$.validatedAgentFinish' AS finish, d -> '$.remoteJobs' AS remoteJobs,
             d -> '$.structureProvenance' AS structureProvenance
      FROM (SELECT *, CASE WHEN json_valid(data) THEN data END AS d FROM biophysical_jobs)
      WHERE status = 'running' AND claimed_by LIKE 'agent:%' AND lease_expires_at - ? > ?
    `).all(now, FINISHING_LEASE_FLOOR_MS) as any[];
    for (const row of rows) {
      const agentId = String(row.claimed_by).slice("agent:".length);
      const finish = JSON.parse(row.finish ?? "null");
      if (finish?.foldxResult?.status === "success" && finish.host?.hostId) {
        const { foldxResult, host } = finish;
        const provenance = JSON.parse(row.structureProvenance ?? "null") ?? {};
        const enriched = enrichBiophysicalResult(foldxResult, JSON.parse(row.remoteJobs ?? "null"), provenance, foldxResult.foldedResidueIndex);
        this.completeAgentJob(row.id, agentId, enriched, host);
        console.log(`[Queue] Completed ${row.id} from the result ${row.claimed_by} delivered before the restart.`);
      } else {
        this.handRunningJobToServer(row.id, row.type, agentId, "requeued", now);
        console.warn(`[Queue] ${row.id} was being finished at the restart and has no usable stored result; handing it to the server.`);
      }
    }
  }

  private requeueInterruptedJobs() {
    // Reset any running jobs from a previous crash/restart back to queued status.
    //
    // The phase is cleared with it. A job re-queued by a restart has NOT been repaired or modelled,
    // and leaving the old phase in the record made the poll route report "Structure repair —
    // repacking side chains" for work that was waiting for a worker slot.
    //
    // A job a paired computer holds under a LIVE lease is not interrupted: the computer is still working
    // on it and will heartbeat this (new) process. It is left running; if its lease runs out, the lease
    // reaper hands it back to the server. (A "finish" lease is the server's own: `settleFinishingAgentJobs`.)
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
          delete data.validatedAgentFinish;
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
    const toRelease: Array<{ id: string; type: string; placement: string }> = [];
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
      toRelease.push(row);
    }
    if (toRelease.length > 0) {
      // Hold checks above run their own write transaction (`holdForComputer`), so batch only the
      // plain placement releases here and compute server readiness once per job type per sweep.
      const routingByType = new Map<string, string>();
      const releaseStmt = this.db.prepare(
        "UPDATE biophysical_jobs SET placement = NULL, routing = ? WHERE id = ? AND status = 'queued' AND placement = ?"
      );
      const readiness = resolveFoldxReadiness({ now });
      this.inTransaction(() => {
        for (const row of toRelease) {
          let routingJson = routingByType.get(row.type);
          if (routingJson === undefined) {
            routingJson = JSON.stringify(this.serverHandbackRecord(row.type, "released", now));
            routingByType.set(row.type, routingJson);
          }
          const r = releaseStmt.run(routingJson, row.id, row.placement);
          if (Number(r.changes ?? 0) === 0) continue;
          released++;
          // Marked like a hand-back, but left unplaced, so another computer of the owner may still claim it.
          if (row.type === "foldx" && !readiness.ready) this.markCompanionOnly(row.id, readiness);
        }
      });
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
      if (!this.handRunningJobToServer(row.id, row.type, agentId, outcome, now)) continue;
      console.warn(`[Queue Reaper] ${row.claimed_by} ${leaseLost ? "lost its lease on" : "held past the job cap"} ${row.id}; handing it to the server.`);
      handedBack++;
    }
    if (handedBack > 0) this.scheduleNext();
    return handedBack;
  }

  /** Stops each job this process runs whose row is no longer `running` (cancelled or reaped elsewhere). */
  protected abortJobsEndedElsewhere(): void {
    if (this.isShutdown || this.activeJobs.size === 0) return;
    const ids = [...this.activeJobs.keys()];
    const stillRunning = new Set((this.db.prepare(
      `SELECT id FROM biophysical_jobs WHERE status = 'running' AND id IN (${ids.map(() => "?").join(", ")})`
    ).all(...ids) as any[]).map(r => r.id as string));
    for (const id of ids) if (!stillRunning.has(id)) this.abortJob(id);
  }

  protected startReaper() {
    this.reaperInterval = setInterval(() => {
      this.reapStaleJobs();
    }, 30000);
    this.reaperInterval.unref();
  }

  protected reapStaleJobs() {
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
      this.inTransaction(() => {
        this.db.prepare(`
          DELETE FROM job_watchers WHERE job_id IN (
            SELECT id FROM biophysical_jobs WHERE status IN ('completed', 'failed') AND coalesce(completed_at, created_at) < ?
          )
        `).run(jobCutoff);
        this.db.prepare("DELETE FROM biophysical_jobs WHERE status IN ('completed', 'failed') AND coalesce(completed_at, created_at) < ?").run(jobCutoff);
        this.db.prepare("DELETE FROM job_telemetry WHERE created_at < ?").run(telemetryCutoff);
        this.db.prepare("DELETE FROM agent_claims WHERE claimed_at < ?").run(telemetryCutoff);
      });
      // Only now: the stamp throttles the next run, and setting it before the deletes meant one
      // transient SQLite error suppressed pruning for a further hour.
      this.lastPrunedAt = now;
    } catch (err: any) {
      console.warn("[Queue] History prune failed:", err?.message ?? err);
    }
  }
}
