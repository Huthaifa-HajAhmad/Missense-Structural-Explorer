import path from "path";
import fs from "fs";
import { AuditLogger } from "./audit-logger.ts";
import { resolveTempJobsDir } from "./runtime-paths.ts";
import { CONFIG } from "../config.ts";
import { initialDeploymentPaused } from "../deployment-role.ts";
import { accountsDbPath, authSettings } from "../auth/config.ts";
import { deleteExpiredPairingCodes, deleteExpiredSessions } from "../auth/store.ts";

let janitorTimer: ReturnType<typeof setInterval> | null = null;

/** A temp file younger than this is left alone: its writer may run in another container, out of our sight. */
const TMP_FILE_GRACE_MS = 10 * 60 * 1000;
/** No write lasts a day: an older file whose process number is in use was left by an earlier holder of it. */
const TMP_FILE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0); // signal 0 sends nothing; it only asks whether the process exists
    return true;
  } catch (err: any) {
    return err.code !== "ESRCH";
  }
}

/**
 * Deletes the temp files in `dir` that their writer will never finish. `pidPattern` matches the temp files'
 * names, and its first group is the process id (PID) of the writer.
 */
export async function sweepAbandonedTmpFiles(dir: string, pidPattern: RegExp): Promise<void> {
  const names = await fs.promises.readdir(dir).catch((err: any) => {
    if (err.code === "ENOENT") return [] as string[];
    throw err;
  });
  for (const name of names) {
    const pid = pidPattern.exec(name)?.[1];
    if (!pid) continue;
    const filePath = path.join(dir, name);
    // The writer can rename or remove the file between the listing and this call.
    const stats = await fs.promises.stat(filePath).catch(() => null);
    if (!stats?.isFile()) continue;
    const age = Date.now() - stats.mtimeMs;
    if (age < TMP_FILE_GRACE_MS || (age < TMP_FILE_MAX_AGE_MS && isProcessAlive(Number(pid)))) continue;
    console.log(`[Janitor] Deleting abandoned temp file: ${filePath}`);
    await fs.promises.rm(filePath, { force: true });
  }
}

type TmpSweep = () => Promise<void>;

/** What each pass sweeps. A module that writes temp files elsewhere adds its own sweep. */
const tmpSweeps = new Set<TmpSweep>([() => sweepAbandonedTmpFiles(path.join(process.cwd(), "data"), /\.(\d+)\.tmp$/)]);

export function registerTmpSweep(sweep: TmpSweep): void {
  tmpSweeps.add(sweep);
}

/**
 * How old a job folder must be before it counts as left behind. A running job need not write to its folder
 * for its whole run, so the age must exceed the longest run: a job at the queue's lease, or a background repair.
 */
export function resolveTempJobsMaxAgeMs(): number {
  const longestRunMs = Math.max(CONFIG.timeouts.foldxReaperLeaseMs, CONFIG.timeouts.foldxBackgroundRepairMaxMs);
  return Math.max(30 * 60 * 1000, longestRunMs + 10 * 60 * 1000);
}

/** Stops the background janitor interval on server shutdown or test teardown. */
export function stopTempJobsJanitor(): void {
  if (janitorTimer) {
    clearInterval(janitorTimer);
    janitorTimer = null;
  }
}

/**
 * Starts a background janitor that runs periodically to delete job directories in temp_jobs/ left behind
 * by finished runs, abandoned temp files, expired audit logs, and expired auth sessions / agent pairing codes.
 */
export function runTempJobsJanitor(): void {
  if (janitorTimer) return;
  const MAX_AGE = resolveTempJobsMaxAgeMs();
  const RUN_INTERVAL = 5 * 60 * 1000; // run every 5 minutes (M-4)

  janitorTimer = setInterval(async () => {
    if (initialDeploymentPaused()) return;
    // 1. Sweep temp jobs
    try {
      const tempJobsDir = resolveTempJobsDir();
      if (fs.existsSync(tempJobsDir)) {
        const files = await fs.promises.readdir(tempJobsDir);
        const now = Date.now();

        for (const file of files) {
          const filePath = path.join(tempJobsDir, file);
          try {
            const stats = await fs.promises.stat(filePath);
            if (stats.isDirectory()) {
              const age = now - stats.mtimeMs;
              if (age > MAX_AGE) {
                console.log(`[Janitor] Deleting expired job directory: ${filePath} (age: ${Math.round(age / 1000 / 60)} mins)`);
                await fs.promises.rm(filePath, { recursive: true, force: true });
              }
            }
          } catch (fileErr: any) {
            console.error(`[Janitor] Failed to inspect/delete ${filePath}:`, fileErr.message);
          }
        }
      }
    } catch (err: any) {
      console.error("[Janitor] Failed to read temp_jobs directory:", err.message);
    }

    // 2. Sweep expired audit log files using configured retention age
    try {
      await AuditLogger.purgeExpiredLogs(CONFIG.limits.maxAuditLogAgeDays);
    } catch (auditErr: any) {
      console.error("[Janitor] Failed to purge expired audit logs:", auditErr.message);
    }

    // 3. Sweep expired user sessions and pairing codes (skip creating an unused DB file)
    try {
      const dbPath = accountsDbPath();
      if (dbPath === ":memory:" || fs.existsSync(dbPath)) {
        const now = Date.now();
        deleteExpiredSessions(now, authSettings().sessionIdleMs);
        deleteExpiredPairingCodes(now);
      }
    } catch (authErr: any) {
      console.error("[Janitor] Failed to purge expired auth sessions/codes:", authErr.message);
    }

    // 4. Sweep temp files whose writer died
    for (const sweep of tmpSweeps) {
      await sweep().catch((tmpErr: any) => console.error("[Janitor] Failed to sweep temp files:", tmpErr.message));
    }
  }, RUN_INTERVAL);
  janitorTimer.unref?.();
}
