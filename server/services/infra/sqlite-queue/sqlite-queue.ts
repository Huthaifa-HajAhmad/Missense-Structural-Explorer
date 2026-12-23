import type { QueueJobUpdateEvent } from "./types.ts";
import path from "path";
import fs from "fs";
import { DatabaseSync } from "node:sqlite";
import { migrateJobLabels } from "../queue-label-migration.ts";
import { ensureTelemetryTable, CostModelCache } from "../compute-telemetry.ts";
import { ENDED_ELSEWHERE_CHECK_MS } from "./constants.ts";
import { createJobsTable, migrateOwnership } from "./schema.ts";
import { QueueScheduler } from "./scheduler.ts";

export class SQLiteQueue extends QueueScheduler {
  constructor(
    dbPath: string,
    concurrency: number,
    processCallback: (type: string, data: any, signal?: AbortSignal, jobId?: string) => Promise<any>,
    paused = false,
    onJobUpdate?: (event: QueueJobUpdateEvent) => void
  ) {
    super();
    this.processingPaused = paused;
    this.concurrency = concurrency;
    this.processCallback = processCallback;
    this.onJobUpdate = onJobUpdate;

    if (dbPath !== ":memory:") {
      const dir = path.dirname(dbPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }

    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    createJobsTable(this.db);
    migrateOwnership(this.db);
    migrateJobLabels(this.db);
    ensureTelemetryTable(this.db);
    this.costModels = new CostModelCache(this.db);

    // A standby shares the database with the serving process. Its running jobs are still alive.
    if (!paused) this.recoverInterruptedJobs();
    this.scheduleNext();
    if (!paused) this.startReaper();
    // Runs while paused too: a draining process must still stop work another process cancelled.
    this.endedElsewhereInterval = setInterval(() => this.abortJobsEndedElsewhere(), ENDED_ELSEWHERE_CHECK_MS);
    this.endedElsewhereInterval.unref();
  }

  get activeCount(): number { return this.activeJobs.size; }

  get paused(): boolean { return this.processingPaused; }

  pauseProcessing(): void {
    this.processingPaused = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.reaperInterval) clearInterval(this.reaperInterval);
    this.timer = null;
    this.reaperInterval = null;
  }

  resumeProcessing(): void {
    if (this.isShutdown) throw new Error("Cannot resume a closed queue");
    if (!this.processingPaused) return;
    // Ownership transfers only after the old process drains. Never reset another process's jobs.
    this.processingPaused = false;
    this.startReaper();
    this.scheduleNext();
  }

  /**
   * Aborts active workers, awaits a bounded drain so child-process cleanup can finish before SQLite
   * closes, and then synchronously shuts down the database handle.
   */
  async drainAndShutdown(drainMs = 5000): Promise<void> {
    if (this.isShutdown) return;
    this.isShutdown = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.reaperInterval) {
      clearInterval(this.reaperInterval);
      this.reaperInterval = null;
    }
    if (this.endedElsewhereInterval) {
      clearInterval(this.endedElsewhereInterval);
      this.endedElsewhereInterval = null;
    }
    console.log("[Queue] Draining and aborting all active SQLite jobs...");
    const pending: Promise<void>[] = [];
    for (const [, active] of this.activeJobs.entries()) {
      if (active.abortController) {
        active.abortController.abort();
      }
      if (active.promise) {
        pending.push(active.promise.catch(() => {}));
      }
    }
    if (pending.length > 0 && drainMs > 0) {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, drainMs);
          t.unref();
        }),
      ]);
    }
    try {
      this.db.close();
    } catch (_) {}
  }

  shutdown() {
    this.isShutdown = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.reaperInterval) {
      clearInterval(this.reaperInterval);
      this.reaperInterval = null;
    }
    if (this.endedElsewhereInterval) {
      clearInterval(this.endedElsewhereInterval);
      this.endedElsewhereInterval = null;
    }
    console.log("[Queue] Aborting all active SQLite jobs...");
    for (const [, active] of this.activeJobs.entries()) {
      if (active.abortController) {
        active.abortController.abort();
      }
    }
    try {
      this.db.close();
    } catch (_) {}
  }
}
