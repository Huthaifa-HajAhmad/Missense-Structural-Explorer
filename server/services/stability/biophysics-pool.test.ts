import os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getBiophysicsPool, shutdownPool } from "./biophysics-pool.ts";

describe("biophysics-pool", () => {
  const savedWorkers = process.env.BIOPHYSICS_WORKERS;
  const savedConcurrency = process.env.BIOPHYSICAL_CONCURRENCY;
  const savedVitest = process.env.VITEST;
  const savedExecArgv = [...process.execArgv];

  afterEach(async () => {
    await shutdownPool();
    vi.restoreAllMocks();
    if (savedWorkers === undefined) delete process.env.BIOPHYSICS_WORKERS;
    else process.env.BIOPHYSICS_WORKERS = savedWorkers;
    if (savedConcurrency === undefined) delete process.env.BIOPHYSICAL_CONCURRENCY;
    else process.env.BIOPHYSICAL_CONCURRENCY = savedConcurrency;
    if (savedVitest === undefined) delete process.env.VITEST;
    else process.env.VITEST = savedVitest;
    process.execArgv = [...savedExecArgv];
  });

  const mockCores = (count: number) =>
    vi.spyOn(os, "cpus").mockReturnValue(new Array(count).fill({}) as os.CpuInfo[]);

  it("caps default maxThreads to min(4, resolveBiophysicalConcurrency(), max(1, cpus - 1))", async () => {
    delete process.env.BIOPHYSICS_WORKERS;
    delete process.env.BIOPHYSICAL_CONCURRENCY;

    mockCores(16);
    expect(getBiophysicsPool().options.maxThreads).toBe(4);
    await shutdownPool();

    mockCores(2);
    expect(getBiophysicsPool().options.maxThreads).toBe(1);
    await shutdownPool();

    mockCores(16);
    process.env.BIOPHYSICAL_CONCURRENCY = "2";
    expect(getBiophysicsPool().options.maxThreads).toBe(2);
    await shutdownPool();

    process.env.BIOPHYSICAL_CONCURRENCY = "8";
    expect(getBiophysicsPool().options.maxThreads).toBe(4);
  });

  it("preserves explicit BIOPHYSICS_WORKERS override and keeps minThreads <= maxThreads", async () => {
    mockCores(2);
    process.env.BIOPHYSICS_WORKERS = "6";
    let pool = getBiophysicsPool();
    expect(pool.options.maxThreads).toBe(6);
    expect(pool.options.minThreads).toBeLessThanOrEqual(pool.options.maxThreads);
    await shutdownPool();

    delete process.env.VITEST;
    process.execArgv = ["--import", "tsx"];
    process.env.BIOPHYSICS_WORKERS = "1";
    pool = getBiophysicsPool();
    expect(pool.options.maxThreads).toBe(1);
    expect(pool.options.minThreads).toBeLessThanOrEqual(1);
  });

  it("sets minThreads to 0 under Vitest so idle test suites do not pre-spawn tsx workers", async () => {
    process.env.VITEST = "true";
    delete process.env.BIOPHYSICS_WORKERS;
    const vitestPool = getBiophysicsPool();
    expect(vitestPool.options.minThreads).toBe(0);
    expect(vitestPool.threads.length).toBe(0);
    await shutdownPool();

    delete process.env.VITEST;
    process.execArgv = ["--import", "tsx"];
    const runtimePool = getBiophysicsPool();
    expect(runtimePool.options.minThreads).toBe(1);
    expect(runtimePool.options.minThreads).toBeLessThanOrEqual(runtimePool.options.maxThreads);
  });

  it("sanitizes process.execArgv via resolveWorkerExecArgv when VITEST is unset", () => {
    delete process.env.VITEST;
    process.execArgv = ["--max-old-space-size=1536", "--expose-gc", "--import", "tsx"];
    const pool = getBiophysicsPool();
    expect(pool.options.execArgv).toEqual(["--import", "tsx"]);
  });
});
