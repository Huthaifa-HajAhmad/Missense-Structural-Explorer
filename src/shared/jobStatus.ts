/**
 * jobStatus.ts — the states of one row in the compute queue (`biophysical_jobs.status`) and the moves
 * between them. The one place these four words are defined; the server, the browser and the proofs
 * all read them from here.
 *
 * Only the job queue (`server/services/infra/sqlite-queue/`) changes a row's status. Two checks keep this
 * table and the queue in step:
 *   - `server/tests/job-status-writes.test.ts` reads every SQL statement in the queue that writes a
 *     status, and fails when a statement makes a move this table does not list, or writes a status
 *     without naming the status it expects to replace ("compare-and-swap": the write changes nothing
 *     when another writer got there first). It also fails when a move listed here has no statement.
 *   - `formal/lean/JobStatus/Generated.lean` is written from this file by `npm run formal:export`, and
 *     the Lean proofs next to it prove properties of the table, such as "a final row never moves".
 *
 * The table is written by hand here; the first check above is what ties it to the SQL. Pure (no imports);
 * enforced by `scripts/check-boundaries.ts`.
 */

export const JOB_STATUSES = ["queued", "running", "completed", "failed"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** A row in one of these states never changes state again (rule R5 in `doc/STATE_MACHINES.md`). */
export const FINAL_JOB_STATUSES = ["completed", "failed"] as const;
export type FinalJobStatus = (typeof FINAL_JOB_STATUSES)[number];

/** A job that has not finished: waiting for a worker, or being worked on. */
export type ActiveJobStatus = Exclude<JobStatus, FinalJobStatus>;

/**
 * The statuses a new row may start in. `completed` is a cached result served as an already-finished
 * job (`addCompletedJob`), so the browser can poll it like any other job.
 */
export const INITIAL_JOB_STATUSES = ["queued", "completed"] as const satisfies readonly JobStatus[];

/** Every status change a row may make. Section 1 of `doc/STATE_MACHINES.md` names the function for each. */
export const JOB_STATUS_MOVES = [
  { from: "queued", to: "running" },   // the server or a paired computer starts it
  { from: "queued", to: "failed" },    // cancelled, corrupt payload, memory ceiling, waited too long
  { from: "running", to: "completed" }, // the worker or the computer returned a result
  { from: "running", to: "failed" },   // cancelled, the worker failed, or it ran past its lease
  { from: "running", to: "queued" },   // restart recovery, or a computer gave it back or lost it
] as const satisfies readonly { from: JobStatus; to: JobStatus }[];

export function isFinalJobStatus(status: JobStatus): status is FinalJobStatus {
  return (FINAL_JOB_STATUSES as readonly JobStatus[]).includes(status);
}
