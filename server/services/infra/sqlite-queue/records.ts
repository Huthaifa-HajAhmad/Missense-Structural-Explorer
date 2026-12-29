import type { EnqueueOptions, QueueJob } from "./types.ts";
import { LEGACY_OWNER, SYSTEM_OWNER, SYSTEM_PRIORITY } from "../queue-owners.ts";
import { extractPollMetaJson } from "./constants.ts";
import { foldxRepairApplies } from "../../../../src/shared/computeRouting.ts";
import { parseRoutingRecord } from "../../../../src/shared/jobPlacement.ts";
import type { JobStatus } from "../../../../src/shared/jobStatus.ts";
import { QueueCore } from "./core.ts";

/** Writing and reading single job rows and their watchers. */
function resolveJobResultStatus(
  status: string,
  result: string | null | undefined,
  error: string | null | undefined,
): { parsedResult: any; effectiveStatus: JobStatus; effectiveError: string | undefined } {
  let parsedResult: any = undefined;
  let corruptResultError: string | undefined;
  if (typeof result === "string" && result.length > 0) {
    try {
      parsedResult = JSON.parse(result);
    } catch {
      parsedResult = undefined;
      corruptResultError = "Stored job result JSON was corrupt";
    }
  }
  // Enforce Queue Invariant R4 (`doc/STATE_MACHINES.md` §1): a `"completed"` job MUST carry a non-undefined result.
  const violatesCompletedResultInvariant = status === "completed" && parsedResult === undefined;
  return {
    parsedResult,
    effectiveStatus: violatesCompletedResultInvariant ? "failed" : (status as JobStatus),
    effectiveError:
      error ||
      (violatesCompletedResultInvariant
        ? corruptResultError ?? "Completed job row was missing its result payload"
        : undefined),
  };
}

export abstract class QueueRecords extends QueueCore {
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
    const { parsedResult, effectiveStatus, effectiveError } = resolveJobResultStatus(row.status, row.result, row.error);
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

  /** Lightweight status read for polling/prewarm without transferring or parsing multi-MB `data`. */
  getJobStatusRecord(id: string): {
    status: JobStatus;
    result?: any;
    error?: string;
    createdAt?: number | null;
    startedAt?: number | null;
  } | null {
    const row = this.db.prepare(
      "SELECT status, result, error, created_at, started_at FROM biophysical_jobs WHERE id = ?"
    ).get(id) as { status: string; result: string | null; error: string | null; created_at: number; started_at: number | null } | undefined;
    if (!row) return null;
    const { parsedResult, effectiveStatus, effectiveError } = resolveJobResultStatus(row.status, row.result, row.error);
    return {
      status: effectiveStatus,
      result: parsedResult,
      error: effectiveError,
      createdAt: row.created_at ?? null,
      startedAt: row.started_at ?? null,
    };
  }

  updateJobData(id: string, data: any): void {
    this.db.prepare(`
      UPDATE biophysical_jobs
      SET data = ?
      WHERE id = ?
    `).run(JSON.stringify(data), id);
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
}
