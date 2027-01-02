import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  getAnalysisDbPool,
  runListRecentAnalysesInWorker,
  shutdownDbPool,
} from "./analysis-db-pool.ts";

describe("analysis-db-pool", () => {
  const savedWorkers = process.env.ANALYSIS_DB_WORKERS;
  const savedVitest = process.env.VITEST;
  const savedExecArgv = [...process.execArgv];

  afterEach(async () => {
    await shutdownDbPool();
    if (savedWorkers === undefined) delete process.env.ANALYSIS_DB_WORKERS;
    else process.env.ANALYSIS_DB_WORKERS = savedWorkers;
    if (savedVitest === undefined) delete process.env.VITEST;
    else process.env.VITEST = savedVitest;
    process.execArgv = [...savedExecArgv];
  });

  it("defaults maxThreads to 1 when ANALYSIS_DB_WORKERS is unset", () => {
    delete process.env.ANALYSIS_DB_WORKERS;
    const pool = getAnalysisDbPool();
    expect(pool.options.maxThreads).toBe(1);
    expect(pool.options.minThreads).toBeLessThanOrEqual(pool.options.maxThreads);
  });

  it("preserves explicit ANALYSIS_DB_WORKERS override", () => {
    process.env.ANALYSIS_DB_WORKERS = "3";
    const pool = getAnalysisDbPool();
    expect(pool.options.maxThreads).toBe(3);
  });

  it("filters invalid process.execArgv flags when VITEST is unset and runs a worker call", async () => {
    delete process.env.VITEST;
    process.execArgv = ["--max-old-space-size=1536", "--expose-gc", "--import", "tsx"];
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mse-db-pool-test-"));
    const dbPath = path.join(tmpDir, "pool.sqlite");

    try {
      const pool = getAnalysisDbPool();
      expect(pool.options.execArgv).toEqual(["--import", "tsx"]);
      const rows = await runListRecentAnalysesInWorker({ dbPath, limit: 1 });
      expect(rows).toEqual([]);
    } finally {
      await shutdownDbPool();
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch (_) {}
    }
  });

  it("sends back only the row id and its dates from a variant analysis save", async () => {
    delete process.env.VITEST;
    process.execArgv = ["--import", "tsx"];
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mse-db-save-test-"));
    const params = {
      gene: "PAH",
      variant: "p.Arg408Trp",
      uniprotId: "P00439",
      pos: 408,
      wildType: "R",
      mutant: "W",
      payload: { metadata: { gene: "PAH" } },
    };

    try {
      const ack = await getAnalysisDbPool().run(
        { dbPath: path.join(tmpDir, "worker.sqlite"), params },
        { name: "workerSaveVariantAnalysis" }
      );
      expect(Object.keys(ack).sort((a, b) => a.localeCompare(b))).toEqual(["createdAt", "id", "updatedAt"]);
    } finally {
      await shutdownDbPool();
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch (_) {}
    }
  });
});
