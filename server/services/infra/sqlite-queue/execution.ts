import { CONFIG } from "../../../config.ts";
import { STRIP_INPUT_DATA_SQL } from "./constants.ts";
import type { ProcessTreeSampler } from "../process-sampler.ts";
import { runWithEgressOwner } from "../egress-context.ts";
import { LEGACY_OWNER, SYSTEM_OWNER } from "../queue-owners.ts";
import { runInCacheScope, newCacheScope } from "../cache-scope.ts";
import { runInJobMeter } from "../job-meter.ts";
import { serverProvenance } from "../host-probe.ts";
import { classifyJobFailure, DID_NOT_FIT_IN_MEMORY } from "../failure-class.ts";
import { QueueLeases } from "./leases.ts";

/** Running one job the scheduler has claimed, and recording how it ended. */
export abstract class QueueExecution extends QueueLeases {
  protected async runClaimedJob(row: any, data: any, abortController: AbortController, meter: ProcessTreeSampler): Promise<void> {
    const jobId = row.id;
    const type = row.type;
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
  }
}
