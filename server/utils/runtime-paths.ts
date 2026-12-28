import path from "path";

/**
 * Resolves runtime state directories and file paths with optional environment overrides.
 *
 * Keeping these resolvers in a leaf module allows Vitest (`src/test/setup.ts`) and E2E suites
 * (`tests/e2e-sandbox.ts`) to isolate mutable server storage without touching live `data/`, `logs/`,
 * or `temp_jobs/`.
 */
export function resolveTempJobsDir(): string {
  const raw = process.env.TEMP_JOBS_DIR?.trim();
  return raw ? path.resolve(raw) : path.join(process.cwd(), "temp_jobs");
}

export function resolveAuditLogPath(): string {
  const raw = process.env.AUDIT_LOG_PATH?.trim();
  return raw ? path.resolve(raw) : path.join(process.cwd(), "logs", "audit.jsonl");
}

export function resolveGeminiCacheDir(): string {
  const raw = process.env.GEMINI_CACHE_DIR?.trim();
  return raw ? path.resolve(raw) : path.join(process.cwd(), "logs", "gemini_cache");
}

export function resolveLandscapeCacheDbPath(): string {
  const raw = process.env.LANDSCAPE_CACHE_DB_PATH?.trim();
  return raw ? path.resolve(raw) : path.join(process.cwd(), "data", "landscape_cache.sqlite");
}

export function resolveAgentBundleDir(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string {
  const raw = (env === process.env ? process.env.AGENT_BUNDLE_DIR : env.AGENT_BUNDLE_DIR)?.trim();
  return raw ? path.resolve(cwd, raw) : path.join(cwd, "data", "agent-bundles");
}

export function agentBundlePath(
  platform: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  return path.join(resolveAgentBundleDir(env, cwd), `MissenseAgent-${platform}.zip`);
}
