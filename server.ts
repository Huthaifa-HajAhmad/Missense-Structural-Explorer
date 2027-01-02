import path from "path";
import dotenv from "dotenv";

// Resolve deployment secrets from the project working directory, not dist/.
// This is required when the bundled production entrypoint runs as node dist/server.cjs.
dotenv.config({ path: path.resolve(process.cwd(), ".env") });

import fs from "fs";
import crypto from "crypto";
import { runTempJobsJanitor, stopTempJobsJanitor, AuditLogger } from "./server/utils.ts";
import { resolveAuditLogPath, resolveTempJobsDir } from "./server/utils/runtime-paths.ts";
import { initializeRaspDatabase, findBindingPocket } from "./server/services/stability/biophysics.ts";
import { runFoldxQueueJobOnServer } from "./server/services/stability/foldx-queue-job.ts";
import { deferFoldxJobDirCleanup } from "./server/services/stability/foldx/runner.ts";
import { BiophysicalJobQueue } from "./server/services/infra/biophysical-queue.ts";
import { shutdownPool } from "./server/services/stability/biophysics-pool.ts";
import { shutdownDbPool } from "./server/services/infra/analysis-db-pool.ts";
import { AnalysisDatabase } from "./server/services/infra/analysis-db.ts";
import { warmServerTools } from "./server/services/infra/host-probe.ts";
import { warmAtlasGrpcChannel } from "./server/services/external-api/alphagenome-client.ts";
import { startSidecarSupervisor } from "./server/sidecar-supervisor.ts";
import { createExpressApp } from "./server/express-config.ts";
import { keepRunningOnUnhandledRejection, registerGracefulShutdown } from "./server/graceful-shutdown.ts";
import { activeBackgroundTasks } from "./server/routes.ts";
import { closeStateStores } from "./server/routes/state.ts";
import { closeAccountsDb } from "./server/auth/store.ts";
import { closeLocalDbnsfpStore } from "./server/services/prediction/dbnsfp_local.ts";
import { closeLiteratureDb } from "./server/services/llm/literature-rag.ts";
import { closeObservabilityTelemetry } from "./server/services/infra/observability-telemetry.ts";
import { CONFIG } from "./server/config.ts";
import { warmConstraintIndex } from "./server/services/external-api/constraint-snapshot.ts";
import { initialDeploymentPaused } from "./server/deployment-role.ts";

/**
 * Initializes audit log directory and purges stale logs (>30 days old).
 */
async function initAuditLogs(): Promise<void> {
  try {
    const logFile = resolveAuditLogPath();
    const dir = path.dirname(logFile);
    await fs.promises.mkdir(dir, { recursive: true });
    if (!fs.existsSync(logFile)) {
      await fs.promises.writeFile(logFile, "", "utf8");
    }
    const purged = initialDeploymentPaused() ? 0 : await AuditLogger.purgeExpiredLogs(CONFIG.limits.maxAuditLogAgeDays);
    if (purged > 0) {
      console.log(`[Startup] Purged ${purged} expired audit log entries (> ${CONFIG.limits.maxAuditLogAgeDays} days old).`);
    }
  } catch (err: any) {
    console.warn("[Startup] Failed to initialize audit logs:", err.message);
  }
}

/**
 * Ensures user-installed Python scripts directories are in PATH on Windows (e.g. uv.exe).
 */
function patchWindowsPythonPath(): void {
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || "";
    const pythonDir = path.join(appData, "Python");
    if (fs.existsSync(pythonDir)) {
      try {
        const subdirs = fs.readdirSync(pythonDir);
        for (const subdir of subdirs) {
          const scriptsPath = path.join(pythonDir, subdir, "Scripts");
          if (fs.existsSync(scriptsPath) && !process.env.PATH?.includes(scriptsPath)) {
            process.env.PATH = `${scriptsPath};${process.env.PATH || ""}`;
          }
        }
      } catch (_) {}
    }
  }
}

/**
 * Deletes one job folder, and only one that lies inside temp_jobs/: one of these paths is read back from a
 * stored job record, and a recursive delete must not follow it anywhere else.
 */
async function removeJobDir(dir: string): Promise<void> {
  const inside = path.relative(resolveTempJobsDir(), path.resolve(dir));
  if (!inside || inside.startsWith("..") || path.isAbsolute(inside)) return;
  try {
    if (fs.existsSync(dir)) {
      await fs.promises.rm(dir, { recursive: true, force: true });
      console.log(`[Queue Worker] Cleaned up temporary job directory: ${dir}`);
    }
  } catch (cleanupErr: any) {
    console.error(`[Queue Worker Cleanup Error] Failed to delete ${dir}:`, cleanupErr.message);
  }
}

/**
 * Initializes the scalable persistent BiophysicalJobQueue with worker handlers.
 */
function initBiophysicalJobQueue(): void {
  BiophysicalJobQueue.initialize(CONFIG.server.biophysicalConcurrency, async (type, data, signal, jobId) => {
    // A new folder for every attempt. A job recovered after a crash still names the folder of the run
    // that died, and FoldX appends to an existing Dif_wt.fxout, so reusing it would mix two runs.
    const attemptJobDir = path.join(resolveTempJobsDir(), `${jobId}-${crypto.randomUUID().slice(0, 8)}`);
    try {
      if (type === "foldx") {
        // RaSP and StabilityOracle beside FoldX, then the enriched result (services/stability/foldx-queue-job.ts).
        return await runFoldxQueueJobOnServer({ ...data, jobDir: attemptJobDir }, signal, jobId);
      } else if (type === "p2rank") {
        return await findBindingPocket(data.pdbText, data.mutIndex, attemptJobDir, data.targetChain, signal);
      }
      throw new Error(`Unknown biophysical job type: ${type}`);
    } finally {
      // Another caller may still be sharing this FoldX run; the runner then removes the folder itself.
      if (!(type === "foldx" && deferFoldxJobDirCleanup(attemptJobDir))) await removeJobDir(attemptJobDir);
      // The folder named at submission. This attempt did not use it; an earlier attempt may have.
      if (data.jobDir) await removeJobDir(data.jobDir);
    }
  });
}

/**
 * Aborts any pending asynchronous background prewarm tasks.
 */
async function abortActiveBackgroundTasks(): Promise<void> {
  if (activeBackgroundTasks && activeBackgroundTasks.length > 0) {
    console.log(`[Shutdown] Aborting ${activeBackgroundTasks.length} background pre-warm tasks...`);
    for (const task of activeBackgroundTasks) {
      task.controller.abort();
    }
    await Promise.allSettled(activeBackgroundTasks.map(t => t.promise));
    console.log("[Shutdown] All background pre-warm tasks completed/aborted.");
  }
}

/**
 * Cleans up temporary job directories inside temp_jobs/ on shutdown.
 */
async function cleanupTempJobsRoot(): Promise<void> {
  try {
    const tempJobsRoot = resolveTempJobsDir();
    if (!fs.existsSync(tempJobsRoot)) return;
    console.log(`[Shutdown] Cleaning up temporary jobs directory: ${tempJobsRoot}`);
    const entries = await fs.promises.readdir(tempJobsRoot, { withFileTypes: true });
    for (const entry of entries) {
      await fs.promises.rm(path.join(tempJobsRoot, entry.name), { recursive: true, force: true });
    }
  } catch (err: any) {
    console.error(`[Shutdown Error] Failed to clean up temp jobs directory:`, err.message);
  }
}

/**
 * Bootstraps the application, external sidecars, queues, and HTTP server.
 */
async function startServer(): Promise<void> {
  await initAuditLogs();
  patchWindowsPythonPath();

  // Start background janitor & load RaSP SQLite database
  runTempJobsJanitor();
  void initializeRaspDatabase().catch((err) => console.error("[RaSP] The startup index check failed:", err));

  /**
   * Load the gnomAD constraint snapshot before any request can arrive. It is a synchronous read,
   * checksum, gunzip and parse of ~126,000 rows — 281 ms with the event loop blocked throughout — and
   * lazily that fell on the first variant analysis after each restart, stalling every other request
   * with it. It never throws: a bad snapshot must leave the server running with constraint evidence
   * unavailable, not stop the whole app from starting. See `warmConstraintIndex`.
   */
  warmConstraintIndex();

  // Initialize job worker queue & ML model sidecar
  initBiophysicalJobQueue();
  // FoldX and P2Rank self-tests (versions, licence date) in the background, logged as [host-probe].
  warmServerTools();
  const sidecar = startSidecarSupervisor();

  // Build configured Express application
  const app = await createExpressApp();
  const PORT = CONFIG.server.port;

  const serverInstance = app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
    // Open the AlphaGenome channel now so the first Test connection or variant query is not the cold one.
    void warmAtlasGrpcChannel().then((ready) => console.log(`[alphagenome] gRPC channel ${ready ? "ready" : "not ready yet"}`));
  });

  serverInstance.on("error", (err: any) => {
    if (err.code === "EADDRINUSE") {
      console.error(`\n[FATAL PORT COLLISION] Port ${PORT} is already in use by another process!`);
      console.error(`Please terminate the conflicting process on port ${PORT} or configure a different port via PORT=...\n`);
      process.exit(1);
    }
  });

  // Register graceful shutdown coordinator
  registerGracefulShutdown(serverInstance, [
    { name: "Temp Jobs Janitor", fn: stopTempJobsJanitor },
    { name: "Sidecar Process", fn: () => sidecar.stop() },
    { name: "Route Background Tasks", fn: abortActiveBackgroundTasks },
    { name: "Biophysical Job Queue", fn: () => BiophysicalJobQueue.getInstance().shutdown() },
    { name: "Biophysics Worker Pool", fn: shutdownPool },
    { name: "Analysis DB Worker Pool", fn: shutdownDbPool },
    { name: "Main-Thread Analysis DB", fn: () => AnalysisDatabase.closeInstance() },
    { name: "Accounts SQLite DB", fn: closeAccountsDb },
    { name: "Shared State & Redis", fn: closeStateStores },
    { name: "Local dbNSFP Store", fn: closeLocalDbnsfpStore },
    { name: "Literature RAG DB", fn: closeLiteratureDb },
    { name: "Observability Telemetry DB", fn: closeObservabilityTelemetry },
    { name: "Temp Jobs Cleanup", fn: cleanupTempJobsRoot }
  ]);
}

keepRunningOnUnhandledRejection();
startServer().catch((err) => {
  // Without this the process stays alive but never listens, and the platform never restarts it.
  console.error("[FATAL] The server could not start:", err);
  process.exit(1);
});
