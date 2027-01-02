import { resolveFoldxConcurrency, resolveP2RankConcurrency, CONFIG } from "../../../config.ts";
import { freeRamBytes, serverHostFacts } from "../host-probe.ts";
import { MEMORY_HOLD_RETRY_MS, STRIP_INPUT_DATA_SQL } from "./constants.ts";
import { routingMode, ceilingRefusal } from "../admission.ts";
import { resolveFoldxReadiness } from "../../stability/foldx/readiness.ts";
import { ProcessTreeSampler } from "../process-sampler.ts";
import { QueueExecution } from "./execution.ts";

/** Choosing the next job and claiming it for this server. */
export abstract class QueueScheduler extends QueueExecution {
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
  protected pickNext(foldxFull: boolean, p2rankFull: boolean): { id: string } | undefined {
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

  protected clearMemoryHold(): void {
    if (this.hold === "memory") {
      console.info("[Queue] Memory pressure cleared. Resuming job scheduling.");
    }
    this.hold = null;
  }

  protected async processQueue() {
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
      // A job that runs no FoldX (marked companion-only, or the server cannot run FoldX now) meets no FoldX
      // size limit.
      if (routingMode() === "on" && data?.companionOnly !== true && (type !== "foldx" || resolveFoldxReadiness().ready)) {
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
      activeEntry.promise = this.runClaimedJob(row, data, abortController, meter);
    }
  }
}
