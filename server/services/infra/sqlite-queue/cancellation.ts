import type { CancelOutcome } from "./types.ts";
import { STRIP_INPUT_DATA_SQL } from "./constants.ts";
import { QueueHandback } from "./handback.ts";

/** Cancelling jobs, and the watcher rule that decides whether a job really stops. */
export abstract class QueueCancellation extends QueueHandback {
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
  protected stopJob(id: string, reason: string) {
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
}
