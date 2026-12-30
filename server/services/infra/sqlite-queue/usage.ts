import { ON_SERVER, SERVER_CLAIMABLE } from "./constants.ts";
import { SYSTEM_OWNER } from "../queue-owners.ts";
import type { CostModels } from "../../../../src/shared/computeRouting.ts";
import { QueueRecords } from "./records.ts";

/** What the queue and each person are using: counts, server time, load and learned costs. */
export abstract class QueueUsage extends QueueRecords {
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
   * FoldX jobs on this server that still hold a FoldX slot, counted across both processes of a handover.
   *
   * A job publishes `foldxUpdate` once FoldX itself has finished and released its slot; the row then
   * stays `running` for up to `STABILITY_ORACLE_BACKGROUND_BUDGET_MS` (180 s) while companion engines
   * finish. Counting that tail would leave the slot idle while the next person waits.
   */
  protected serverFoldxCoresRunning(): number {
    const row = this.db.prepare(
      `SELECT count(*) AS n FROM biophysical_jobs WHERE status = 'running' AND type = 'foldx' AND ${ON_SERVER}
         AND json_extract(CASE WHEN json_valid(poll_meta) THEN poll_meta WHEN json_valid(data) THEN data END, '$.foldxUpdate') IS NULL`
    ).get() as { n: number };
    return row.n;
  }

  /** P2Rank jobs running on this server, counted across both processes of a handover. */
  protected serverP2RankCoresRunning(): number {
    const row = this.db.prepare(
      `SELECT count(*) AS n FROM biophysical_jobs WHERE status = 'running' AND type = 'p2rank' AND ${ON_SERVER}`
    ).get() as { n: number };
    return row.n;
  }

  /** Forget every learned out-of-memory ceiling (admin action). Returns how many OOM rows were removed. */
  forgetOomCeilings(): number {
    const r = this.db.prepare("DELETE FROM job_telemetry WHERE outcome = 'oom'").run();
    this.costModels.noteRecorded("oom"); // invalidates the cached models
    return Number(r.changes ?? 0);
  }
}
