import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import {
  resolveBiophysicalConcurrency,
  resolveP2RankConcurrency,
  resolveP2RankJvmOpts,
  resolveP2RankThreads
} from "../../../config.ts";
import {
  P2RankConcurrencyGate,
  _setP2RankCommandRunner,
  applyP2RankJvmOptions,
  buildP2RankPredictArgs,
  p2rankConcurrencyGate,
  runP2RankTool
} from "./p2rank.ts";
import type { JobPaths } from "./types.ts";

const ENV_KEYS = [
  "BIOPHYSICAL_CONCURRENCY",
  "P2RANK_CONCURRENCY",
  "P2RANK_THREADS",
  "P2RANK_JVM_OPTS",
  "JAVA_TOOL_OPTIONS"
] as const;

type EnvKey = (typeof ENV_KEYS)[number];
const savedEnv: Partial<Record<EnvKey, string | undefined>> = {};

function mockCores(n: number) {
  return vi.spyOn(os, "cpus").mockReturnValue(new Array(n).fill({}) as os.CpuInfo[]);
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  _setP2RankCommandRunner(null);
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe("P2Rank concurrency, thread, and JVM flag resolution", () => {
  it("caps P2Rank concurrency to 1 on a 2-core host while preserving queue concurrency of 4", () => {
    mockCores(2);
    expect(resolveBiophysicalConcurrency()).toBe(4);
    expect(resolveP2RankConcurrency()).toBe(1);
  });

  it("scales default P2Rank concurrency with cores up to the biophysical queue bound", () => {
    mockCores(1);
    expect(resolveP2RankConcurrency()).toBe(1);

    mockCores(4);
    expect(resolveP2RankConcurrency()).toBe(3);

    mockCores(16);
    expect(resolveP2RankConcurrency()).toBe(4);

    process.env.BIOPHYSICAL_CONCURRENCY = "2";
    expect(resolveP2RankConcurrency()).toBe(2);
  });

  it("honors explicit P2RANK_CONCURRENCY and ignores non-positive or invalid values", () => {
    mockCores(2);
    process.env.P2RANK_CONCURRENCY = "2";
    expect(resolveP2RankConcurrency()).toBe(2);

    process.env.P2RANK_CONCURRENCY = "0";
    expect(resolveP2RankConcurrency()).toBe(1);

    process.env.P2RANK_CONCURRENCY = "-5";
    expect(resolveP2RankConcurrency()).toBe(1);

    process.env.P2RANK_CONCURRENCY = "invalid";
    expect(resolveP2RankConcurrency()).toBe(1);
  });

  it("defaults P2Rank threads to 1 on <=2 cores, scales up to 4, and honors P2RANK_THREADS", () => {
    mockCores(1);
    expect(resolveP2RankThreads()).toBe(1);

    mockCores(2);
    expect(resolveP2RankThreads()).toBe(1);

    mockCores(4);
    expect(resolveP2RankThreads()).toBe(3);

    mockCores(20);
    expect(resolveP2RankThreads()).toBe(4);

    mockCores(2);
    process.env.P2RANK_THREADS = "2";
    expect(resolveP2RankThreads()).toBe(2);

    process.env.P2RANK_THREADS = "0";
    expect(resolveP2RankThreads()).toBe(1);
  });

  it("defaults P2RANK_JVM_OPTS to C1-only compilation, disables on none/off, and trims custom flags", () => {
    expect(resolveP2RankJvmOpts()).toBe("-XX:TieredStopAtLevel=1");

    process.env.P2RANK_JVM_OPTS = "   ";
    expect(resolveP2RankJvmOpts()).toBe("-XX:TieredStopAtLevel=1");

    for (const disabled of ["none", "off", " NONE ", "Off"]) {
      process.env.P2RANK_JVM_OPTS = disabled;
      expect(resolveP2RankJvmOpts()).toBe("");
    }

    process.env.P2RANK_JVM_OPTS = "  -XX:TieredStopAtLevel=1 -XX:ActiveProcessorCount=1  ";
    expect(resolveP2RankJvmOpts()).toBe("-XX:TieredStopAtLevel=1 -XX:ActiveProcessorCount=1");
  });
});

describe("applyP2RankJvmOptions", () => {
  it("injects default JVM options into a cloned child env without mutating input or process.env", () => {
    const input: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    const result = applyP2RankJvmOptions(input);

    expect(result.JAVA_TOOL_OPTIONS).toBe("-XX:TieredStopAtLevel=1");
    expect(input.JAVA_TOOL_OPTIONS).toBeUndefined();
    expect(process.env.JAVA_TOOL_OPTIONS).toBeUndefined();
  });

  it("preserves existing JAVA_TOOL_OPTIONS without duplicating tokens", () => {
    const withExisting = applyP2RankJvmOptions({ JAVA_TOOL_OPTIONS: "-Xmx1g -Dfile.encoding=UTF-8" });
    expect(withExisting.JAVA_TOOL_OPTIONS).toBe("-Xmx1g -Dfile.encoding=UTF-8 -XX:TieredStopAtLevel=1");

    const alreadyPresent = applyP2RankJvmOptions({
      JAVA_TOOL_OPTIONS: "-Xmx1g -XX:TieredStopAtLevel=1"
    });
    expect(alreadyPresent.JAVA_TOOL_OPTIONS).toBe("-Xmx1g -XX:TieredStopAtLevel=1");

    const dedupCustom = applyP2RankJvmOptions(
      { JAVA_TOOL_OPTIONS: "-Xmx1g" },
      "-Xmx1g -XX:TieredStopAtLevel=1 -XX:TieredStopAtLevel=1"
    );
    expect(dedupCustom.JAVA_TOOL_OPTIONS).toBe("-Xmx1g -XX:TieredStopAtLevel=1");
  });

  it("leaves JAVA_TOOL_OPTIONS untouched when P2RANK_JVM_OPTS is disabled", () => {
    process.env.P2RANK_JVM_OPTS = "none";
    const empty = applyP2RankJvmOptions({});
    expect(empty.JAVA_TOOL_OPTIONS).toBeUndefined();

    const preserved = applyP2RankJvmOptions({ JAVA_TOOL_OPTIONS: "-Xmx1g" });
    expect(preserved.JAVA_TOOL_OPTIONS).toBe("-Xmx1g");
  });
});

describe("buildP2RankPredictArgs and runP2RankTool wiring", () => {
  const samplePaths: JobPaths = {
    jobDir: path.join("tmp", "p2rank-job"),
    pdbPath: path.join("tmp", "p2rank-job", "wt.pdb"),
    outDir: path.join("tmp", "p2rank-job", "out")
  };

  it("includes -threads alongside profile, visualization, and descriptor flags", () => {
    const args = buildP2RankPredictArgs("alphafold", samplePaths, 1);
    expect(args).toEqual([
      "predict",
      "-f",
      path.resolve(samplePaths.pdbPath),
      "-o",
      path.resolve(samplePaths.outDir),
      "-c",
      "alphafold",
      "-threads",
      "1",
      "-visualizations",
      "0",
      "-export_pocket_descriptors",
      "1"
    ]);
  });

  it("passes scoped JAVA_TOOL_OPTIONS and -threads into the P2Rank child invocation", async () => {
    mockCores(2);
    process.env.JAVA_TOOL_OPTIONS = "-Duser.timezone=UTC";
    let capturedArgs: string[] = [];
    let capturedEnv: NodeJS.ProcessEnv | undefined;

    _setP2RankCommandRunner(async (_cmd, args, opt) => {
      capturedArgs = args;
      capturedEnv = opt.env;
      return "P2Rank finished";
    });

    await runP2RankTool("alphafold", samplePaths);

    const threadsIdx = capturedArgs.indexOf("-threads");
    expect(threadsIdx).toBeGreaterThan(-1);
    expect(capturedArgs[threadsIdx + 1]).toBe("1");
    expect(capturedEnv?.JAVA_TOOL_OPTIONS).toBe("-Duser.timezone=UTC -XX:TieredStopAtLevel=1");
    // Host process.env was not mutated
    expect(process.env.JAVA_TOOL_OPTIONS).toBe("-Duser.timezone=UTC");
  });

  it("gates concurrent runP2RankTool calls to resolveP2RankConcurrency() and releases on error", async () => {
    mockCores(2); // default P2Rank concurrency = 1
    let inFlight = 0;
    let maxInFlight = 0;
    let callCount = 0;
    const unblockFirst: Array<() => void> = [];

    _setP2RankCommandRunner(async () => {
      callCount++;
      const thisCall = callCount;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (thisCall === 1) {
          await new Promise<void>((resolve) => unblockFirst.push(resolve));
          throw new Error("simulated p2rank failure");
        }
        return "ok";
      } finally {
        inFlight--;
      }
    });

    const first = runP2RankTool("alphafold", samplePaths);
    const second = runP2RankTool("alphafold", samplePaths);

    // Let the first run enter the command runner while the second queues on the gate
    await vi.waitFor(() => expect(unblockFirst).toHaveLength(1));
    expect(inFlight).toBe(1);
    expect(p2rankConcurrencyGate.activeCount).toBe(1);
    expect(p2rankConcurrencyGate.queuedCount).toBe(1);

    unblockFirst[0]();
    await expect(first).rejects.toThrow("simulated p2rank failure");
    await expect(second).resolves.toBeUndefined();

    expect(maxInFlight).toBe(1);
    expect(p2rankConcurrencyGate.activeCount).toBe(0);
    expect(p2rankConcurrencyGate.queuedCount).toBe(0);
  });
});

describe("P2RankConcurrencyGate abort safety and dynamic permits", () => {
  it("tracks dynamic permit limits without leaking permits on double release", async () => {
    let limit = 1;
    const gate = new P2RankConcurrencyGate(() => limit);

    const release1 = await gate.acquire();
    expect(gate.activeCount).toBe(1);

    let secondAcquired = false;
    const secondPromise = gate.acquire().then((rel) => {
      secondAcquired = true;
      return rel;
    });
    await Promise.resolve();
    expect(secondAcquired).toBe(false);
    expect(gate.queuedCount).toBe(1);

    // Double release must be idempotent
    release1();
    release1();
    const release2 = await secondPromise;
    expect(secondAcquired).toBe(true);
    expect(gate.activeCount).toBe(1);

    // Raising permit ceiling dynamically allows a concurrent acquire
    limit = 2;
    const release3 = await gate.acquire();
    expect(gate.activeCount).toBe(2);

    release2();
    release3();
    expect(gate.activeCount).toBe(0);
    expect(gate.queuedCount).toBe(0);
  });

  it("rejects pre-aborted callers immediately without consuming a permit", async () => {
    const gate = new P2RankConcurrencyGate(() => 1);
    const ac = new AbortController();
    ac.abort(new Error("already cancelled"));

    await expect(gate.acquire(ac.signal)).rejects.toThrow("already cancelled");
    expect(gate.activeCount).toBe(0);
    expect(gate.queuedCount).toBe(0);
  });

  it("rejects aborted queued waiters immediately and never leaks a permit", async () => {
    const gate = new P2RankConcurrencyGate(() => 1);
    const release1 = await gate.acquire();

    const acWaiter = new AbortController();
    const abortedWaiter = gate.acquire(acWaiter.signal);
    const thirdWaiter = gate.acquire();

    expect(gate.activeCount).toBe(1);
    expect(gate.queuedCount).toBe(2);

    acWaiter.abort(new Error("caller disconnected"));
    await expect(abortedWaiter).rejects.toThrow("caller disconnected");
    expect(gate.activeCount).toBe(1);
    expect(gate.queuedCount).toBe(1);

    release1();
    const release3 = await thirdWaiter;
    expect(gate.activeCount).toBe(1);
    expect(gate.queuedCount).toBe(0);

    release3();
    expect(gate.activeCount).toBe(0);
    expect(gate.queuedCount).toBe(0);
  });
});
