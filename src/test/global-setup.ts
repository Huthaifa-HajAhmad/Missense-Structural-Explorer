import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Per-run temporary parent directories for Vitest worker processes.
 *
 * Each test file still gets its own isolated directory via `src/test/setup.ts` and cleans up in
 * `afterAll`. This teardown sweeps the run's parent buckets from the main Vitest process after
 * every forked worker has exited, preventing Windows EBUSY directory leftovers without touching
 * directories from other runs.
 */
export default function globalSetup() {
  const stateRunRoot = fs.mkdtempSync(path.join(os.tmpdir(), "missense-vitest-run-"));
  const jobsBase = path.join(process.cwd(), "node_modules", ".cache", "tmp");
  fs.mkdirSync(jobsBase, { recursive: true });
  const jobsRunRoot = fs.mkdtempSync(path.join(jobsBase, "vitest-run-jobs-"));

  process.env.VITEST_TEST_STATE_ROOT_DIR = stateRunRoot;
  process.env.VITEST_TEST_JOBS_ROOT_DIR = jobsRunRoot;

  return () => {
    const rmOpts = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 };
    try {
      fs.rmSync(stateRunRoot, rmOpts);
    } catch {
      // Best-effort cleanup after worker exit.
    }
    try {
      fs.rmSync(jobsRunRoot, rmOpts);
    } catch {
      // Best-effort cleanup after worker exit.
    }
  };
}
