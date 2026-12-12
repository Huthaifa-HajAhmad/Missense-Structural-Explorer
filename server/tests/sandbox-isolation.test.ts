import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  resolveAuditLogPath,
  resolveGeminiCacheDir,
  resolveLandscapeCacheDbPath,
  resolveTempJobsDir,
} from "../utils/runtime-paths.ts";
import { buildE2eSandboxEnv, buildE2eSandboxPaths } from "../../tests/e2e-sandbox.ts";

const REPO_ROOT = process.cwd();
const REAL_STATE_DIRS = ["data", "logs", "temp_jobs"].map((d) => path.resolve(REPO_ROOT, d));

function isInsideRealState(target: string): boolean {
  const resolved = path.resolve(target);
  return REAL_STATE_DIRS.some((dir) => resolved === dir || resolved.startsWith(dir + path.sep));
}

describe("Runtime path sandboxing & test/E2E environment isolation", () => {
  const savedEnv = new Map<string, string | undefined>();
  const envKeys = ["TEMP_JOBS_DIR", "AUDIT_LOG_PATH", "GEMINI_CACHE_DIR", "LANDSCAPE_CACHE_DB_PATH"];

  afterEach(() => {
    for (const key of envKeys) {
      if (!savedEnv.has(key)) continue;
      const prev = savedEnv.get(key);
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
    savedEnv.clear();
  });

  function setTempEnv(key: string, value: string | undefined): void {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  it("redirects every mutable Vitest store and temp path outside live data/, logs/, and temp_jobs/", () => {
    const redirectedEnvKeys = [
      "LANDSCAPE_CACHE_DB_PATH",
      "DBNSFP_SQLITE_PATH",
      "GENCC_CONTEXT_PATH",
      "G2P_CONTEXT_PATH",
      "DGTEX_CONTEXT_PATH",
      "TOOL_BUNDLES_DIR",
      "DEPLOYMENT_ROLE_PATH",
      "AUDIT_LOG_PATH",
      "RASP_CSV_PATH",
      "RASP_SQLITE_PATH",
      "FOLDX_CACHE_DIR",
      "GEMINI_CACHE_DIR",
      "TEMP_JOBS_DIR",
    ];

    for (const key of redirectedEnvKeys) {
      const value = process.env[key];
      expect(value, `${key} must be set by src/test/setup.ts`).toBeTruthy();
      expect(isInsideRealState(value!), `${key} (${value}) must not resolve inside real state dirs`).toBe(false);
    }

    expect(process.env.ANALYSIS_DB_PATH).toBe(":memory:");
    expect(process.env.ACCOUNTS_DB_PATH).toBe(":memory:");
    expect(process.env.SHARED_STATE_DB_PATH).toBe(":memory:");
    expect(isInsideRealState(resolveTempJobsDir())).toBe(false);
    expect(isInsideRealState(resolveAuditLogPath())).toBe(false);
    expect(isInsideRealState(resolveGeminiCacheDir())).toBe(false);
    expect(isInsideRealState(resolveLandscapeCacheDbPath())).toBe(false);
  });

  it("keeps TEMP_JOBS_DIR inside the repository cache on Windows so FoldX writes outputs reliably", () => {
    const tempJobsDir = resolveTempJobsDir();
    expect(path.resolve(tempJobsDir).startsWith(path.resolve(REPO_ROOT, "node_modules", ".cache", "tmp"))).toBe(true);
  });

  it("falls back to repository-root defaults when overrides are unset", () => {
    setTempEnv("TEMP_JOBS_DIR", undefined);
    setTempEnv("AUDIT_LOG_PATH", undefined);
    setTempEnv("GEMINI_CACHE_DIR", undefined);
    setTempEnv("LANDSCAPE_CACHE_DB_PATH", undefined);

    expect(resolveTempJobsDir()).toBe(path.join(REPO_ROOT, "temp_jobs"));
    expect(resolveAuditLogPath()).toBe(path.join(REPO_ROOT, "logs", "audit.jsonl"));
    expect(resolveGeminiCacheDir()).toBe(path.join(REPO_ROOT, "logs", "gemini_cache"));
    expect(resolveLandscapeCacheDbPath()).toBe(path.join(REPO_ROOT, "data", "landscape_cache.sqlite"));
  });

  it("resolves E2E sandbox paths under .e2e/sandbox/ without creating directories on disk", () => {
    const paths = buildE2eSandboxPaths("probe-suite", REPO_ROOT);
    expect(fs.existsSync(paths.root)).toBe(false);
    expect(paths.root.startsWith(path.join(REPO_ROOT, ".e2e", "sandbox"))).toBe(true);

    for (const suite of ["legacy", "accounts"] as const) {
      const env = buildE2eSandboxEnv(suite, REPO_ROOT);
      expect(Object.keys(env)).toHaveLength(13);
      expect(env.RASP_AUTO_INIT).toBe("false");
      for (const [k, v] of Object.entries(env)) {
        if (k === "RASP_AUTO_INIT") continue;
        expect(v.startsWith(path.join(REPO_ROOT, ".e2e", "sandbox")), `${k} must live in .e2e/sandbox`).toBe(true);
        expect(isInsideRealState(v), `${k} must not touch live state`).toBe(false);
      }
    }
  });
});
