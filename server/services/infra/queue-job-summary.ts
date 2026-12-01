import { parseRoutingRecord, runsOnFor } from "../../../src/shared/jobPlacement.ts";
import type { JobSummary, QueueHold, QueueJob } from "./biophysical-queue.ts";
import type { QueueEstimate } from "./queue-read-snapshot.ts";

export interface JobListRow {
  id: string;
  type: QueueJob["type"];
  status: QueueJob["status"];
  data: string;
  owner_id: string;
  created_at: number;
  started_at: number | null;
  completed_at: number | null;
  error: string | null;
  claimed_by: string | null;
  placement: string | null;
  routing: string | null;
}

/** Build one person's job-list row using the queue state already read for this response. */
export function toJobSummary(
  row: JobListRow, userId: string, estimate: QueueEstimate | undefined,
  hold: QueueHold | null, watchers: number, now: number,
): JobSummary {
  let label: string | null = null;
  try {
    const data = JSON.parse(row.data);
    label = typeof data.mutation === "string" ? data.mutation : typeof data.uniprotId === "string" ? data.uniprotId : null;
  } catch { /* Unreadable input only loses its label. */ }
  const queued = row.status === "queued";
  return {
    id: row.id, type: row.type, status: row.status,
    createdAt: row.created_at, startedAt: row.started_at, completedAt: row.completed_at,
    error: row.error || undefined,
    ownerId: row.owner_id === userId ? userId : null,
    mine: row.owner_id === userId,
    queuedAhead: queued ? estimate?.queuedAhead ?? null : null,
    etaMs: queued ? (estimate?.etaMs ?? null) : null,
    hold: queued && !row.placement?.startsWith("agent:") ? hold : null,
    elapsedMs: row.status === "running" && row.started_at ? Math.max(0, now - row.started_at) : null,
    label, watchers,
    runsOn: runsOnFor({
      status: row.status, claimedBy: row.claimed_by, placement: row.placement,
      record: parseRoutingRecord(row.routing), viewerIsOwner: row.owner_id === userId,
    }),
  };
}
