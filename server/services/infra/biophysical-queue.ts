import path from "path";
import crypto from "crypto";
import { CONFIG } from "../../config.ts";
import { initialDeploymentPaused } from "../../deployment-role.ts";
import { LEGACY_OWNER, SYSTEM_OWNER, SYSTEM_PRIORITY, QueueLimitError } from "./queue-owners.ts";
import { AdmissionError, routingMode } from "./admission.ts";
import { serverHostFacts } from "./host-probe.ts";
import { hostClassOf, type HostFeatures, type JobType } from "../../../src/shared/computeRouting.ts";
import type { JobRunsOn, JobSummary, QueueHold } from "../../../src/shared/jobPlacement.ts";
import { QueueJobData } from "./sqlite-queue/job-data.ts";
import { SQLiteQueue } from "./sqlite-queue/sqlite-queue.ts";
import { enforceSubmitterLimits, placeSubmission, startOfUtcDay, type Placement } from "./sqlite-queue/submission.ts";
import type { CancelOutcome, EnqueueOptions, QueueJobUpdateEvent } from "./sqlite-queue/types.ts";

export { LEGACY_OWNER, SYSTEM_OWNER, SYSTEM_PRIORITY, QueueLimitError, AdmissionError, SQLiteQueue };
export { ENDED_ELSEWHERE_CHECK_MS, PLACEMENT_IDLE_PATIENCE_MS, jobRetentionMs } from "./sqlite-queue/constants.ts";
export type {
  AgentClaimedJob,
  AgentClaimOutcome,
  AgentHostStamp,
  CancelOutcome,
  EnqueueOptions,
  QueueJob,
  QueueJobUpdateEvent,
} from "./sqlite-queue/types.ts";
export type { QueueHold, JobSummary };

/** The process's one job queue: submission, limits and placement over the SQLite store. */
export class BiophysicalJobQueue extends QueueJobData {
  private static instance: BiophysicalJobQueue | null = null;
  private static jobUpdateListeners = new Set<(event: QueueJobUpdateEvent) => void>();

  private concurrency: number;
  /** Global backstop on queued + running jobs; a person meets their own limits (`opts.limits`) first. */
  private maxQueueLength = CONFIG.queue.maxTotal;

  private constructor(
    concurrency = 2,
    processCallback: (type: string, data: any, signal?: AbortSignal, jobId?: string) => Promise<any>
  ) {
    super();
    this.concurrency = concurrency;
    if (process.env.REDIS_URL) {
      console.info("[Queue] BullMQ job queue backend is retired; using SQLiteQueue (REDIS_URL applies to state pub/sub only).");
    }

    /**
     * Under test the queue stays IN-MEMORY, and that ordering is deliberate.
     *
     * `SHARED_STATE_DB_PATH` is honoured first in production, but if it took precedence under
     * test the queue would become file-backed: the resulting disk write per enqueue is slower
     * and asynchronous in a way some of these tests are sensitive to (a job observed as
     * "queued" that the old in-memory queue had already flipped to "running"). The path is
     * still redirected by the test setup, so production state is untouched either way — this
     * keeps the tests measuring queue behaviour rather than SQLite latency.
     */
    const dbPath = process.env.NODE_ENV === "test"
      ? ":memory:"
      : (process.env.SHARED_STATE_DB_PATH ?? path.join(process.cwd(), "data", "shared_state.sqlite"));
    this.sqliteQueue = new SQLiteQueue(
      dbPath,
      this.concurrency,
      processCallback,
      initialDeploymentPaused(),
      (event) => BiophysicalJobQueue.notifyJobUpdate(event)
    );
  }

  static onJobUpdate(listener: (event: QueueJobUpdateEvent) => void): () => void {
    BiophysicalJobQueue.jobUpdateListeners.add(listener);
    return () => {
      BiophysicalJobQueue.jobUpdateListeners.delete(listener);
    };
  }

  private static notifyJobUpdate(event: QueueJobUpdateEvent): void {
    for (const listener of BiophysicalJobQueue.jobUpdateListeners) {
      try {
        listener(event);
      } catch (err: any) {
        console.warn(`[Queue] Job update listener error for ${event.jobId}:`, err?.message ?? err);
      }
    }
  }

  static initialize(
    concurrency = 2,
    processCallback: (type: string, data: any, signal?: AbortSignal, jobId?: string) => Promise<any>
  ): BiophysicalJobQueue {
    if (!BiophysicalJobQueue.instance) {
      BiophysicalJobQueue.instance = new BiophysicalJobQueue(concurrency, processCallback);
    }
    return BiophysicalJobQueue.instance;
  }

  static resetForTesting() {
    if (BiophysicalJobQueue.instance) {
      void BiophysicalJobQueue.instance.shutdown();
      BiophysicalJobQueue.instance = null;
    }
  }

  static getInstance(): BiophysicalJobQueue {
    if (!BiophysicalJobQueue.instance) {
      throw new Error("BiophysicalJobQueue not initialized. Call initialize() first.");
    }
    return BiophysicalJobQueue.instance;
  }

  /**
   * `opts.ownerId` is the submitter (`req.principal.userId`); without it the job is `legacy` and
   * shares one rotation slot with every other unowned job.
   */
  /**
   * Submissions are serialised: every limit below is check-then-insert with `await`s in between (the
   * host probe, the queue length), so two concurrent submissions from one person could both pass a
   * limit they jointly exceed. Submitting is rare and cheap next to the jobs, so one chain is enough in
   * this process; for the other process of a deploy, `addJob` checks the person's limits again.
   */
  private submitChain: Promise<unknown> = Promise.resolve();

  pushJob(type: "foldx" | "p2rank", data: any, opts: EnqueueOptions = {}): Promise<string> {
    const run = this.submitChain.then(() => this.pushJobNow(type, data, opts), () => this.pushJobNow(type, data, opts));
    this.submitChain = run.then(() => undefined, () => undefined);
    return run;
  }

  private async pushJobNow(type: "foldx" | "p2rank", data: any, opts: EnqueueOptions = {}): Promise<string> {
    const jobId = crypto.randomUUID();
    const owner = opts.ownerId || LEGACY_OWNER;

    // A runaway script must not be able to fill the queue for everyone else.
    const { limits } = opts;
    const checkLimits = () => {
      if (limits && owner !== SYSTEM_OWNER && owner !== LEGACY_OWNER) enforceSubmitterLimits(this.sqliteQueue, this.maxQueueLength, owner, limits);
    };
    checkLimits();
    // The placement engine: off, logged only (shadow), or allowed to refuse and to place (on). Skipped when
    // the structure's size is unknown, because every rule it applies is about size or tools.
    let placed: Placement = {
      placement: opts.placement ?? null,
      routing: opts.routing ?? null,
      data,
      costEstimateMs: opts.costEstimateMs,
    };
    if (this.sqliteQueue && opts.residues && opts.residues > 0) {
      const mode = routingMode();
      if (mode !== "off") {
        placed = await placeSubmission(this.sqliteQueue, () => this.agentHostsFor(owner), { type, opts, owner, mode }, placed);
      }
    }

    // Backstop for the whole host.
    const totalJobs = await this.getQueueLength();
    if (totalJobs >= this.maxQueueLength) {
      throw new Error("BUSY: Concurrency and queue limits reached (503)");
    }

    await this.sqliteQueue.addJob(jobId, type, placed.data, {
      ...opts,
      costEstimateMs: placed.costEstimateMs,
      placement: placed.placement,
      routing: placed.routing,
    }, checkLimits); // Again with the insert: the other process of a deploy may have queued a job since.

    return jobId;
  }

  /**
   * The SQLite queue, for the paired-computer protocol (WP-F).
   */
  agentQueue(): SQLiteQueue {
    return this.sqliteQueue;
  }

  /**
   * The owner's paired computers as placement-engine hosts. Registered by the agent routes, which own the
   * registry (accounts database); a server without them, or a person without a computer, gets none.
   */
  private static agentHostsProvider: ((ownerId: string, queue: SQLiteQueue) => HostFeatures[]) | null = null;

  static setAgentHostsProvider(provider: ((ownerId: string, queue: SQLiteQueue) => HostFeatures[]) | null): void {
    BiophysicalJobQueue.agentHostsProvider = provider;
  }

  private agentHostsFor(ownerId: string): HostFeatures[] {
    const provider = BiophysicalJobQueue.agentHostsProvider;
    if (!provider || !this.sqliteQueue || ownerId === LEGACY_OWNER || ownerId === SYSTEM_OWNER) return [];
    try {
      return provider(ownerId, this.sqliteQueue);
    } catch (err: any) {
      console.warn("[routing] Could not list the submitter's computers; deciding without them:", err?.message ?? err);
      return [];
    }
  }

  /** Where a job runs, for one viewer (WP-G2); null when nothing beyond the server is known. */
  runsOn(jobId: string, viewerId: string | null): JobRunsOn | null {
    return this.sqliteQueue.runsOn(jobId, viewerId);
  }

  /** The person (or `legacy`/`system`) a job belongs to; `null` when unknown. */
  async getJobOwner(id: string): Promise<string | null> {
    return (await this.sqliteQueue.getJob(id))?.ownerId ?? null;
  }

  /** Someone else asked for the same work: they now wait on this job and may cancel their own interest. */
  addWatcher(jobId: string, userId: string): void {
    this.sqliteQueue.addWatcher(jobId, userId);
  }

  /** Cancel on behalf of a person. See `SQLiteQueue.cancelFor` for the watcher rule. */
  async cancelFor(jobId: string, userId: string, isAdmin: boolean): Promise<CancelOutcome> {
    return this.sqliteQueue.cancelFor(jobId, userId, isAdmin);
  }

  /** Server seconds this person's jobs used today (UTC) and in the last 7 days. Informational. */
  usageFor(userId: string, now = Date.now()): { todaySeconds: number; weekSeconds: number } | null {
    return {
      todaySeconds: Math.round(this.sqliteQueue.serverMsSince(userId, startOfUtcDay(now), now) / 1000),
      weekSeconds: Math.round(this.sqliteQueue.serverMsSince(userId, now - 7 * 86_400_000, now) / 1000),
    };
  }

  /** Admin action: forget learned out-of-memory ceilings (e.g. after a misclassified failure or more RAM). */
  forgetOomCeilings(): number {
    return this.sqliteQueue.forgetOomCeilings();
  }

  /**
   * The out-of-memory size limits learned so far, for the admin page: per job type and host class, the
   * smallest structure size that ran out of memory there. `onServer` marks this server's own class.
   */
  learnedCeilings(): { type: JobType; hostClass: string; residues: number; onServer: boolean }[] {
    const serverClass = hostClassOf(serverHostFacts());
    return Object.entries(this.sqliteQueue.getCostModels())
      .filter(([, m]) => m.oomCeilingResidues != null)
      .map(([key, m]) => {
        const [type, hostClass] = key.split("|") as [JobType, string];
        return { type, hostClass, residues: m.oomCeilingResidues as number, onServer: hostClass === serverClass };
      })
      .sort((a, b) => Number(b.onServer) - Number(a.onServer) || a.type.localeCompare(b.type) || a.hostClass.localeCompare(b.hostClass));
  }

  /** A disabled account stops costing the host anything: its waiting and running work is cancelled. */
  cancelAllFor(userId: string): number {
    return this.sqliteQueue.cancelAllFor(userId);
  }

  async listFor(userId: string, limit?: number): Promise<JobSummary[]> {
    return this.sqliteQueue.listFor(userId, limit);
  }

  async getEta(id: string): Promise<{ waitMs: number | null; runMs: number | null } | null> {
    return this.sqliteQueue.getEta(id);
  }

  getHold(): QueueHold | null {
    return this.sqliteQueue.getHold();
  }

  getHoldFor(id: string): QueueHold | null {
    return this.sqliteQueue.holdFor(id);
  }

  async addCompletedJob(id: string, type: "foldx" | "p2rank", data: any, result: any): Promise<void> {
    this.sqliteQueue.addCompletedJob(id, type, data, result);
  }

  async getQueueLength(): Promise<number> {
    return this.sqliteQueue.getJobCount();
  }

  async getQueuePosition(id: string): Promise<number | null> {
    return this.sqliteQueue.getQueuePosition(id);
  }

  getQueuedPollSummary(id: string): { queuedAhead: number | null; queuedEtaMs: number | null } {
    return this.sqliteQueue.getQueuedPollSummary(id);
  }

  async abortJob(id: string) {
    this.sqliteQueue.abortJob(id);
  }

  async shutdown() {
    await this.sqliteQueue.drainAndShutdown();
  }

  getDeploymentState(): { backend: "sqlite"; paused: boolean; activeJobs: number } {
    return {
      backend: "sqlite",
      paused: this.sqliteQueue.paused,
      activeJobs: this.sqliteQueue.activeCount,
    };
  }

  pauseProcessing(): void {
    this.sqliteQueue.pauseProcessing();
  }

  resumeProcessing(): void {
    this.sqliteQueue.resumeProcessing();
  }
}
