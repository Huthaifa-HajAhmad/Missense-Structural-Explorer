import crypto from "node:crypto";
import path from "node:path";

/**
 * Isolated per-run filesystem paths for Playwright/e2e app servers.
 *
 * Computes deterministic paths under `.e2e/sandbox/` without touching disk at module load so
 * `npx e2e list` creates no files, while launched servers never mutate real `data/`, `logs/`, or
 * `temp_jobs/`.
 */
export function buildE2eSandboxPaths(suite: string, cwd = process.cwd()): {
  root: string;
  accountsDbPath: string;
  sharedStateDbPath: string;
  analysisDbPath: string;
  landscapeCacheDbPath: string;
  raspCsvPath: string;
  raspSqlitePath: string;
  toolBundlesDir: string;
  deploymentRolePath: string;
  auditLogPath: string;
  foldxCacheDir: string;
  geminiCacheDir: string;
  tempJobsDir: string;
} {
  const safeSuite = suite.replace(/[^a-zA-Z0-9_-]/g, "_");
  const runIdKey = `E2E_${safeSuite.toUpperCase()}_RUN_ID`;
  const runId = (process.env[runIdKey] ??= crypto.randomBytes(6).toString("hex"));
  const root = path.join(cwd, ".e2e", "sandbox", `${safeSuite}-${runId}`);

  return {
    root,
    accountsDbPath: path.join(root, "data", "accounts.sqlite"),
    sharedStateDbPath: path.join(root, "data", "shared_state.sqlite"),
    analysisDbPath: path.join(root, "data", "analyses.sqlite"),
    landscapeCacheDbPath: path.join(root, "data", "landscape_cache.sqlite"),
    raspCsvPath: path.join(root, "data", "df_rasp_gnomad_clinvar.csv"),
    raspSqlitePath: path.join(root, "data", "df_rasp_gnomad_clinvar.sqlite"),
    toolBundlesDir: path.join(root, "data", "tool-bundles"),
    deploymentRolePath: path.join(root, "data", ".deployment-role"),
    auditLogPath: path.join(root, "logs", "audit.jsonl"),
    foldxCacheDir: path.join(root, "logs", "foldx_cache"),
    geminiCacheDir: path.join(root, "logs", "gemini_cache"),
    tempJobsDir: path.join(root, "temp_jobs"),
  };
}

export function buildE2eSandboxEnv(suite: string, cwd = process.cwd()): Record<string, string> {
  const paths = buildE2eSandboxPaths(suite, cwd);
  return {
    ACCOUNTS_DB_PATH: paths.accountsDbPath,
    SHARED_STATE_DB_PATH: paths.sharedStateDbPath,
    ANALYSIS_DB_PATH: paths.analysisDbPath,
    LANDSCAPE_CACHE_DB_PATH: paths.landscapeCacheDbPath,
    RASP_CSV_PATH: paths.raspCsvPath,
    RASP_SQLITE_PATH: paths.raspSqlitePath,
    RASP_AUTO_INIT: "false",
    TOOL_BUNDLES_DIR: paths.toolBundlesDir,
    DEPLOYMENT_ROLE_PATH: paths.deploymentRolePath,
    AUDIT_LOG_PATH: paths.auditLogPath,
    FOLDX_CACHE_DIR: paths.foldxCacheDir,
    GEMINI_CACHE_DIR: paths.geminiCacheDir,
    TEMP_JOBS_DIR: paths.tempJobsDir,
  };
}
