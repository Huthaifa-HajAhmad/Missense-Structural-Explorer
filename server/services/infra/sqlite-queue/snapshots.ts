import { type JobSummary, type JobRunsOn, runsOnFor, parseRoutingRecord } from "../../../../src/shared/jobPlacement.ts";
import { type JobListRow, toJobSummary } from "../queue-job-summary.ts";
import { type RunningJob, type AgentWaitingJob, queueReadSnapshot } from "../queue-read-snapshot.ts";
import { resolveFoldxConcurrency, resolveP2RankConcurrency } from "../../../config.ts";
import type { AgentRecentWork } from "../../../../src/shared/agentProtocol.ts";
import { QueueEstimates } from "./estimates.ts";
import { effectiveJobStatus, type ResultFault } from "./records.ts";
import { stmtFor } from "../sqlite-statements.ts";

/** Claim endings that count as work a computer gave back. */
const HANDED_BACK_OUTCOMES = "('failed', 'requeued', 'lease_lost', 'over_cap', 'invalid_result')";

/** Median of the positive finite values, rounded for an even count; null when there are none. */
function median(xs: number[]): number | null {
  const s = xs.filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  if (s.length === 0) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

/** A computer's recent work from its completed runs (type, wall time `w`, residues `r`) and its hand-back count. */
function recentWorkFrom(rows: { type: string; w: number; r: number }[], handedBack: number, days: number): AgentRecentWork | null {
  if (rows.length === 0 && handedBack === 0) return null;
  const speed = (type: string) => {
    const of = rows.filter((r) => r.type === type);
    const medianMs = median(of.map((r) => r.w));
    return medianMs == null ? null : { jobs: of.length, medianMs, medianResidues: median(of.map((r) => r.r)) };
  };
  return { days, completed: rows.length, handedBack, foldx: speed("foldx"), p2rank: speed("p2rank") };
}

/** What is shown about jobs and paired computers. */
export abstract class QueueSnapshots extends QueueEstimates {
  /** Jobs this user submitted or joined, newest first. */
  listFor(userId: string, limit = 50): JobSummary[] {
    const cols = "id, type, status, label, owner_id, created_at, started_at, completed_at, error, claimed_by, placement, routing, agent_retry_until AS held";
    const rows = this.db.prepare(`
      WITH
        s0 AS (SELECT ${cols}, rowid AS rid FROM biophysical_jobs WHERE owner_id = ?1 AND status = 'queued' ORDER BY created_at DESC, rowid DESC LIMIT ?3),
        s1 AS (SELECT ${cols}, rowid AS rid FROM biophysical_jobs WHERE owner_id = ?1 AND status = 'running' ORDER BY created_at DESC, rowid DESC LIMIT ?3),
        s2 AS (SELECT ${cols}, rowid AS rid FROM biophysical_jobs WHERE owner_id = ?1 AND status = 'completed' ORDER BY created_at DESC, rowid DESC LIMIT ?3),
        s3 AS (SELECT ${cols}, rowid AS rid FROM biophysical_jobs WHERE owner_id = ?1 AND status = 'failed' ORDER BY created_at DESC, rowid DESC LIMIT ?3),
        ext_w AS (
          SELECT b.rowid AS rid FROM job_watchers jw JOIN biophysical_jobs b ON b.id = jw.job_id WHERE jw.user_id = ?2
          EXCEPT
          SELECT rowid AS rid FROM biophysical_jobs WHERE owner_id = ?1
        ),
        w AS (
          SELECT b.id, b.type, b.status, b.label, b.owner_id, b.created_at, b.started_at, b.completed_at, b.error, b.claimed_by, b.placement, b.routing, b.agent_retry_until AS held, b.rowid AS rid
          FROM ext_w JOIN biophysical_jobs b ON b.rowid = ext_w.rid
          ORDER BY b.created_at DESC, b.rowid DESC LIMIT ?3
        ),
        u AS (SELECT * FROM s0 UNION SELECT * FROM s1 UNION SELECT * FROM s2 UNION SELECT * FROM s3 UNION SELECT * FROM w)
      SELECT id, type, status, label, owner_id, created_at, started_at, completed_at, error, claimed_by, placement, routing, held,
        -- Only for the rows that are listed, and without sending the result itself (rule R4).
        CASE WHEN status = 'completed' THEN (
          SELECT CASE WHEN coalesce(r.result, '') = '' THEN 'missing' WHEN NOT json_valid(r.result) THEN 'corrupt' END
          FROM biophysical_jobs r WHERE r.rowid = listed.rid
        ) END AS result_fault
      FROM (SELECT * FROM u ORDER BY created_at DESC, rid DESC LIMIT ?3) AS listed
      ORDER BY created_at DESC, rid DESC
    `).all(userId, userId, limit) as unknown as (JobListRow & { held: number | null; result_fault: ResultFault })[];
    const anyQueued = rows.some(r => r.status === "queued");
    const queued = anyQueued ? this.queuedInStartOrder() : [];
    const running = anyQueued
      ? this.db.prepare(`SELECT type, cost_estimate_ms AS cost, started_at AS started, claimed_by AS claimedBy, routing,
          json_extract(CASE WHEN json_valid(poll_meta) THEN poll_meta WHEN json_valid(data) THEN data END, '$.foldxUpdate') IS NOT NULL AS coreDone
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
    return rows.map(row => {
      const reported = effectiveJobStatus(row.status, row.error, row.result_fault);
      const shown = { ...row, status: reported.status, error: reported.error ?? null };
      return toJobSummary(shown, userId, estimates.get(row.id), row.held == null ? this.hold : null, watcherCounts.get(row.id) ?? 0, now);
    });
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
      WHERE agent_id = ? AND claimed_at >= ? AND outcome IN ${HANDED_BACK_OUTCOMES}
    `).get(agentId, since) as any).c as number;
    return recentWorkFrom(rows, handedBack, days);
  }

  /**
   * `runningOnAgent` and the last 30 days of `agentRecentWork` for many computers, in three queries
   * whatever their number (the owner's list of computers would otherwise ask three per computer).
   */
  agentWorkSummaries(agentIds: readonly string[], now = Date.now()): Map<string, { runningJobs: number; recent: AgentRecentWork | null }> {
    const summaries = new Map<string, { runningJobs: number; recent: AgentRecentWork | null }>();
    if (agentIds.length === 0) return summaries;
    const days = 30;
    const since = now - days * 86_400_000;
    const hosts = agentIds.map((id) => `agent:${id}`);
    const holders = agentIds.map(() => "?").join(",");
    const running = new Map<string, number>();
    for (const r of this.db.prepare(`SELECT claimed_by AS host, count(*) AS c FROM biophysical_jobs
        WHERE status = 'running' AND claimed_by IN (${holders}) GROUP BY claimed_by`).all(...hosts) as any[]) {
      running.set(r.host as string, r.c as number);
    }
    const runs = new Map<string, { type: string; w: number; r: number }[]>();
    for (const r of this.db.prepare(`SELECT host_id AS host, type, wall_ms AS w, residues AS r FROM job_telemetry
        WHERE host_id IN (${holders}) AND outcome = 'completed' AND created_at >= ? AND wall_ms IS NOT NULL`).all(...hosts, since) as any[]) {
      const of = runs.get(r.host as string) ?? [];
      of.push({ type: r.type, w: r.w, r: r.r });
      runs.set(r.host as string, of);
    }
    const handedBack = new Map<string, number>();
    for (const r of this.db.prepare(`SELECT agent_id AS id, count(*) AS c FROM agent_claims
        WHERE agent_id IN (${holders}) AND claimed_at >= ? AND outcome IN ${HANDED_BACK_OUTCOMES} GROUP BY agent_id`).all(...agentIds, since) as any[]) {
      handedBack.set(r.id as string, r.c as number);
    }
    for (const id of agentIds) {
      const host = `agent:${id}`;
      summaries.set(id, { runningJobs: running.get(host) ?? 0, recent: recentWorkFrom(runs.get(host) ?? [], handedBack.get(id) ?? 0, days) });
    }
    return summaries;
  }

  /**
   * Publishes FoldX's value to a job that has not finished, for the poll view (`poll_meta` follows by
   * trigger). A JSON1 write of that one key: the job's structure (`wtPdb`, often megabytes) is neither
   * read nor written. Nothing happens to a finished job or to data that is not valid JSON.
   */
  setFoldxUpdate(jobId: string, foldxUpdate: Record<string, unknown>): void {
    stmtFor(this.db, `UPDATE biophysical_jobs SET data = json_set(data, '$.foldxUpdate', json(?))
      WHERE id = ? AND status IN ('queued', 'running') AND json_valid(data)`).run(JSON.stringify(foldxUpdate), jobId);
  }

  /** Jobs this computer is running now (normally 0 or 1: an agent runs one heavy job at a time). */
  runningOnAgent(agentId: string): number {
    return (this.db.prepare("SELECT count(*) AS c FROM biophysical_jobs WHERE status = 'running' AND claimed_by = ?").get(`agent:${agentId}`) as any).c as number;
  }
}
