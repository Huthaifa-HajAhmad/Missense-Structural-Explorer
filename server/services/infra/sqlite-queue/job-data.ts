import type { JobStatus } from "../../../../src/shared/jobStatus.ts";
import { type SQLiteQueue } from "./sqlite-queue.ts";

/** The facade's reads of one job, and its serialised writes to that job's `data`. */
export abstract class QueueJobData {
  protected sqliteQueue!: SQLiteQueue;

  /**
   * Per-job write chains, so two read-modify-write writers cannot interleave on one record.
   * Entries are dropped once nothing is queued behind them, so the map stays bounded by in-flight
   * jobs rather than by jobs ever seen.
   */
  private jobWriteChains = new Map<string, Promise<void>>();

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
    return this.sqliteQueue.getJobStatusRecord(id);
  }

  async getJobData(id: string): Promise<any | null> {
    const job = await this.sqliteQueue.getJob(id);
    return job ? job.data : null;
  }

  /** Lightweight projection for polling without deserializing large input PDBs. */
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

  /**
   * Publishes FoldX's value (`data.foldxUpdate`) with one JSON1 write, serialised on `jobWriteChains` like
   * every other write to this job, without reading or rewriting the job's structure.
   */
  async updateJobFoldxUpdate(id: string, foldxUpdate: Record<string, unknown>): Promise<void> {
    await this.serializeJobWrite(id, () => {
      this.sqliteQueue.setFoldxUpdate(id, foldxUpdate);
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
      // Copied now: the mutator may change `current` itself.
      const readAs = { phase: current.phase, phaseAt: current.phaseAt };
      /**
       * AWAITED, and that is not defensive style.
       *
       * A mutator may be async (the test that pins this race uses one), and `mutate(current) ?? current`
       * treats a returned Promise as truthy — so the row was written as `JSON.stringify(Promise)`, i.e.
       * `{}`, silently discarding the job's entire data blob. Verified by driving it: the mutator's
       * resolved value was correct and the stored value was empty.
       */
      const next = (await mutate(current)) ?? current;
      // Null when the job finished meanwhile, so the caller knows its change was not stored.
      return this.sqliteQueue.updateJobData(id, next, readAs) ? next : null;
    } catch (err: any) {
      // Progress bookkeeping must never be able to fail the calculation it describes.
      console.warn(`[Queue] Job data mutation failed for ${id}:`, err.message);
      return null;
    }
  }

  async updateJobData(id: string, data: any): Promise<void> {
    this.sqliteQueue.updateJobData(id, data);
  }
}
