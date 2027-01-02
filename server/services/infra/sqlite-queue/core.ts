import type { DatabaseSync } from "node:sqlite";
import type { ProcessTreeSampler } from "../process-sampler.ts";
import type { QueueHold } from "../../../../src/shared/jobPlacement.ts";
import { type CostModelCache, recordTelemetry } from "../compute-telemetry.ts";
import type { QueueJobUpdateEvent, AgentHostStamp } from "./types.ts";
import type { classifyJobFailure } from "../failure-class.ts";
import { SERVER_HOST_ID, serverHostFacts, serverToolVersion } from "../host-probe.ts";
import { hostClassOf } from "../../../../src/shared/computeRouting.ts";
import { inWriteTransaction } from "../../../utils/sqlite-transaction.ts";

/** The state every layer of the queue shares, and what each of them needs: events, aborting, scheduling, telemetry. */
export abstract class QueueCore {
  protected db!: DatabaseSync;
  protected concurrency!: number;
  protected runningCount = 0;
  protected activeJobs = new Map<string, { abortController?: AbortController; meter?: ProcessTreeSampler; promise?: Promise<void> }>();
  protected processCallback!: (type: string, data: any, signal?: AbortSignal, jobId?: string) => Promise<any>;

  protected timer: NodeJS.Timeout | null = null;
  protected reaperInterval: NodeJS.Timeout | null = null;
  protected endedElsewhereInterval: NodeJS.Timeout | null = null;
  protected isShutdown = false;
  protected processingPaused!: boolean;
  /** Set while the scheduler holds every job back (too little available memory); cleared once it can start one. */
  protected hold: QueueHold | null = null;
  protected costModels!: CostModelCache;
  protected lastStartedAt = 0;
  protected lastPrunedAt = 0;
  protected onJobUpdate?: (event: QueueJobUpdateEvent) => void;
  protected pollSnapshotStmt: ReturnType<DatabaseSync["prepare"]> | null = null;
  protected updatePhaseStmt: ReturnType<DatabaseSync["prepare"]> | null = null;

  /**
   * Runs `change` as one write transaction, so the other process of a deploy never sees it half done. Inside a
   * transaction that is already open it joins that one: SQLite has no nested `BEGIN`.
   */
  protected inTransaction<T>(change: () => T): T {
    return this.db.isTransaction ? change() : inWriteTransaction(this.db, change);
  }

  protected emitJobUpdate(event: QueueJobUpdateEvent): void {
    if (!this.onJobUpdate) return;
    try {
      this.onJobUpdate(event);
    } catch (err: any) {
      console.warn(`[Queue] Job update listener failed for ${event.jobId}:`, err?.message ?? err);
    }
  }

  abortJob(id: string) {
    const active = this.activeJobs.get(id);
    if (active && active.abortController) {
      console.log(`[Queue] Aborting SQLite job: ${id}`);
      active.abortController.abort();
    }
  }

  protected scheduleNext(delayMs = 50) {
    if (this.isShutdown || this.processingPaused) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.processQueue(), delayMs);
    this.timer.unref();
  }

  /**
   * One telemetry row for a job that has just ended. Never throws: bookkeeping must not be able to
   * change how the job itself ended.
   */
  protected recordEnding(
    jobId: string,
    outcome: "completed" | ReturnType<typeof classifyJobFailure>,
    errorClass: string | null,
    peakRssBytes: number | null = null,
    /** The tool version that actually ran the job; `undefined` means "ask the probe by job type". */
    toolVersion?: string | null,
    /** A paired computer ran it (WP-F): its host, and the wall time it measured for the tool itself. */
    agent?: Pick<AgentHostStamp, "hostId" | "hostClass" | "wallMs">,
  ) {
    try {
      const row = this.db.prepare("SELECT type, residues, repaired, started_at, completed_at FROM biophysical_jobs WHERE id = ?").get(jobId) as any;
      if (!row) return;
      const measuredWall = row.started_at ? Math.max(0, (row.completed_at ?? Date.now()) - row.started_at) : null;
      recordTelemetry(this.db, {
        // An agent's attempt gets its own row: a job handed back to the server is recorded again under its
        // plain id, and that row must not erase what the computer's attempt taught (an out-of-memory death
        // sets a ceiling for the computer's class).
        jobId: agent ? `${jobId}@${agent.hostId}` : jobId,
        type: row.type,
        hostId: agent?.hostId ?? SERVER_HOST_ID,
        hostClass: agent?.hostClass ?? hostClassOf(serverHostFacts()),
        residues: row.residues ?? 0,
        repaired: row.repaired == null ? null : row.repaired === 1,
        runs: row.type === "foldx" ? 5 : null,
        // An agent's own measurement excludes the network; the server's clock bounds it, so a computer
        // cannot report a time longer than the job was actually out.
        wallMs: agent?.wallMs != null && measuredWall != null ? Math.min(agent.wallMs, measuredWall) : measuredWall,
        peakRssBytes,
        outcome,
        errorClass,
        toolVersion: toolVersion === undefined ? serverToolVersion(row.type) : toolVersion,
        createdAt: Date.now(),
      });
      this.costModels.noteRecorded(outcome);
    } catch (err: any) {
      console.warn(`[Queue] Could not record telemetry for ${jobId}:`, err?.message ?? err);
    }
  }

  protected abstract processQueue(): Promise<void>;
}
