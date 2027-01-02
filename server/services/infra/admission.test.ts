import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { SQLiteQueue, BiophysicalJobQueue, AdmissionError } from "./biophysical-queue.ts";
import { classifyJobFailure, isOutOfMemory } from "./failure-class.ts";
import { _resetHostProbe, serverHostFacts } from "./host-probe.ts";
import { recordTelemetry } from "./compute-telemetry.ts";
import { meterChildProcess } from "./job-meter.ts";
import { _resetProcessTableCache } from "./process-sampler.ts";
import { ceilingRefusal, companionOnlyCanStandIn, routingMode, routingPolicyFromEnv } from "./admission.ts";
import { hostClassOf } from "../../../src/shared/computeRouting.ts";
import { classifyFoldxFailure, describeFoldxFailure } from "../stability/foldx/failure.ts";

/**
 * WP-0 (telemetry) and WP-D (admission, out-of-memory) acceptance, against the real queue.
 * The server's tools are pinned so the result does not depend on what this machine has installed.
 */

const tick = (ms = 150) => new Promise((r) => setTimeout(r, ms));
/**
 * Poll a condition instead of sleeping a fixed interval. A fixed sleep races the real queue: too short and
 * the assertion runs before the write (a flaky failure under load), too long and the suite pays for it.
 */
const waitFor = async (check: () => boolean | Promise<boolean>, timeoutMs = 5000) => {
  const startedAt = Date.now();
  while (!(await check())) {
    if (Date.now() - startedAt > timeoutMs) throw new Error(`timed out after ${timeoutMs} ms waiting for the queue`);
    await new Promise((r) => setTimeout(r, 10));
  }
};
const BOTH_TOOLS = [
  { name: "foldx", version: "unknown", verified: true },
  { name: "p2rank", version: "unknown", verified: true },
];
const serverClass = () => hostClassOf(serverHostFacts());

let savedMode: string | undefined;
beforeEach(() => {
  savedMode = process.env.COMPUTE_ROUTING;
  _resetHostProbe(BOTH_TOOLS);
  _resetProcessTableCache();
  BiophysicalJobQueue.resetForTesting();
});
afterEach(() => {
  if (savedMode === undefined) delete process.env.COMPUTE_ROUTING;
  else process.env.COMPUTE_ROUTING = savedMode;
  _resetHostProbe();
  BiophysicalJobQueue.resetForTesting();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** Makes the server able to run FoldX, as far as `resolveFoldxReadiness` can tell, whatever this machine has. */
function installFoldx(): () => void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "admission-foldx-"));
  fs.writeFileSync(path.join(dir, "foldx_program"), Buffer.alloc(1024 * 1024 + 16));
  fs.writeFileSync(path.join(dir, "rotabase.txt"), "rotabase");
  vi.stubEnv("FOLDX_BINARY", path.join(dir, "foldx_program"));
  vi.stubEnv("BOX64_PATH", path.join(dir, "rotabase.txt")); // only its existence is checked
  return () => fs.rmSync(dir, { recursive: true, force: true });
}

const dbOf = (q: BiophysicalJobQueue) => ((q as any).sqliteQueue as any).db as DatabaseSync;
const sqliteOf = (q: BiophysicalJobQueue) => (q as any).sqliteQueue as SQLiteQueue;

function seedOom(db: DatabaseSync, residues: number, id = `oom-${residues}`) {
  recordTelemetry(db, {
    jobId: id, type: "foldx", hostId: "server", hostClass: serverClass(), residues, repaired: false, runs: 5,
    wallMs: 1000, peakRssBytes: null, outcome: "oom", errorClass: "oom", toolVersion: null, createdAt: Date.now(),
  });
}

describe("failure classification", () => {
  it("tells an out-of-memory death from our own timeout, a cancel and an ordinary failure", () => {
    expect(classifyJobFailure({ message: "Command failed", signal: "SIGKILL", killed: false })).toBe("oom");
    expect(classifyJobFailure({ message: "Command failed", signal: "SIGTERM", killed: true })).toBe("timeout");
    expect(classifyJobFailure(new Error("Exception in thread main java.lang.OutOfMemoryError: Java heap space"))).toBe("oom");
    expect(classifyJobFailure(new Error("FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory"))).toBe("oom");
    expect(classifyJobFailure(new Error("Job execution timed out"))).toBe("timeout");
    expect(classifyJobFailure(new Error("Cancelled."))).toBe("cancelled");
    expect(classifyJobFailure(new Error("Mutation mismatch at 175"))).toBe("failed");
    expect(isOutOfMemory({ code: 137 })).toBe(true);
  });

  it("FoldX says the structure did not fit in memory instead of calling a kernel kill a crash or a timeout", () => {
    const oomKill = { message: "Command failed: box64 foldx", signal: "SIGKILL", killed: false, stderr: "Unhandled signal caught" };
    expect(classifyFoldxFailure(oomKill)).toBe("out-of-memory");
    const text = describeFoldxFailure(oomKill, false);
    expect(text).toContain("did not fit in memory on the server");
    expect(text).not.toContain("execution budget");
    // Our own budget kill is still a timeout.
    expect(classifyFoldxFailure({ ...oomKill, killed: true, signal: "SIGTERM" })).toBe("timeout");
  });
});

describe("telemetry (WP-0)", () => {
  it("writes a row for a completed job and for a failed one", async () => {
    const q = new SQLiteQueue(":memory:", 2, async (_t, d) => {
      if (d.fail) throw new Error("engine rejected input");
      return "ok";
    });
    try {
      await q.addJob("ok", "foldx", {}, { ownerId: "X", residues: 154 });
      await q.addJob("bad", "p2rank", { fail: true }, { ownerId: "X", residues: 300 });
      const db = (q as any).db as DatabaseSync;
      await waitFor(() => (db.prepare("SELECT count(*) AS n FROM job_telemetry").get() as any).n >= 2);
      const rows = ((q as any).db as DatabaseSync).prepare("SELECT job_id, type, residues, repaired, outcome, wall_ms, host_class FROM job_telemetry ORDER BY job_id").all() as any[];
      expect(rows).toEqual([
        expect.objectContaining({ job_id: "bad", type: "p2rank", residues: 300, repaired: null, outcome: "failed", host_class: serverClass() }),
        expect.objectContaining({ job_id: "ok", type: "foldx", residues: 154, repaired: 1, outcome: "completed" }),
      ]);
      expect(rows[1].wall_ms).toBeGreaterThanOrEqual(0);
    } finally {
      q.shutdown();
    }
  });

  it("records the peak memory of the tool a job ran, and the tool's version, whether it completed or failed", async () => {
    _resetHostProbe([
      { name: "foldx", version: "5.1", verified: true },
      { name: "p2rank", version: "2.6-alpha", verified: true },
    ]);
    const MiB = 1024 * 1024;
    // What a runner does: start the tool and hand it to the meter. This "tool" holds 128 MiB.
    const runTool = async () => {
      const child = spawn(process.execPath, ["-e", `const b = Buffer.alloc(128 * 1024 * 1024, 1); process.stdout.write("ready"); setInterval(() => b[0]++, 1000);`], { stdio: ["ignore", "pipe", "inherit"] });
      meterChildProcess(child);
      await new Promise((r) => child.stdout!.once("data", r));
      await tick(2_500); // at least one timed sample on every platform (Windows samples every 2 s)
      await new Promise((r) => { child.once("exit", r); child.kill("SIGKILL"); });
    };
    const q = new SQLiteQueue(":memory:", 2, async (_t, d) => {
      await runTool();
      if (d.fail) throw new Error("engine rejected input");
      return "ok";
    });
    try {
      await q.addJob("ok", "foldx", {}, { ownerId: "X", residues: 154 });
      await q.addJob("bad", "p2rank", { fail: true }, { ownerId: "X", residues: 300 });
      const db = (q as any).db as DatabaseSync;
      for (let i = 0; i < 100 && (db.prepare("SELECT count(*) AS n FROM job_telemetry").get() as any).n < 2; i++) await tick(100);
      const rows = db.prepare("SELECT job_id, outcome, peak_rss_bytes, tool_version FROM job_telemetry ORDER BY job_id").all() as any[];
      expect(rows.map((r) => [r.job_id, r.outcome, r.tool_version])).toEqual([["bad", "failed", "2.6-alpha"], ["ok", "completed", "5.1"]]);
      for (const r of rows) {
        expect(r.peak_rss_bytes).toBeGreaterThanOrEqual(120 * MiB);
        expect(r.peak_rss_bytes).toBeLessThan(1024 * MiB);
      }
    } finally {
      q.shutdown();
    }
  }, 30_000);

  it("records an fpocket fallback as a failed P2Rank run, crediting it to neither tool's version", async () => {
    _resetHostProbe([
      { name: "foldx", version: "5.1", verified: true },
      { name: "p2rank", version: "2.6-alpha", verified: true },
    ]);
    const fallback = { status: "fallback", computeProvenance: { computedOn: "server", hostClass: null, toolVersion: null, ownerId: null } };
    const q = new SQLiteQueue(":memory:", 2, async () => fallback);
    try {
      await q.addJob("fb", "p2rank", {}, { ownerId: "X", residues: 300 });
      const db = (q as any).db as DatabaseSync;
      for (let i = 0; i < 100 && (db.prepare("SELECT count(*) AS n FROM job_telemetry").get() as any).n < 1; i++) await tick(50);
      const row = db.prepare("SELECT outcome, error_class, tool_version FROM job_telemetry WHERE job_id = 'fb'").get() as any;
      expect(row.outcome).toBe("failed"); // it ran a DIFFERENT tool; it must not teach P2Rank's curves
      expect(row.error_class).toBe("result:fallback");
      expect(row.tool_version).toBeNull();
    } finally {
      q.shutdown();
    }
  });
});

describe("admission (WP-D)", () => {
  it("on: a job larger than the learned ceiling is refused with the reason before it starts", async () => {
    process.env.COMPUTE_ROUTING = "on";
    const started: string[] = [];
    const queue = BiophysicalJobQueue.initialize(1, async (_t, d) => { started.push(d.name); return "ok"; });
    // Two deaths at or below 800: one alone is never enforced.
    seedOom(dbOf(queue), 800);
    seedOom(dbOf(queue), 780, "oom-780");
    sqliteOf(queue).getCostModels(); // first fit

    const refused = await queue.pushJob("foldx", { name: "big" }, { ownerId: "X", residues: 900 }).catch((e) => e);
    expect(refused).toBeInstanceOf(AdmissionError);
    expect(refused).toMatchObject({ status: 422, code: "CANNOT_RUN_HERE" });
    expect(refused.message).toMatch(/900 residues/);
    expect(refused.message).toMatch(/800/);

    // Below the ceiling it is admitted and runs.
    await expect(queue.pushJob("foldx", { name: "small" }, { ownerId: "X", residues: 300 })).resolves.toBeTruthy();
    await tick();
    expect(started).toEqual(["small"]);
  });

  it("on: two killed children set the ceiling, and the next larger job is refused, not run into the same death", async ({ onTestFinished }) => {
    process.env.COMPUTE_ROUTING = "on";
    onTestFinished(installFoldx());
    const started: string[] = [];
    const kill = new Map<string, () => void>();
    const queue = BiophysicalJobQueue.initialize(1, (_t, d) => {
      started.push(d.name);
      if (d.name.startsWith("dies")) {
        return new Promise((_res, rej) => {
          kill.set(d.name, () => rej(Object.assign(new Error("Command failed: box64 foldx"), { signal: "SIGKILL", killed: false })));
        });
      }
      return Promise.resolve("ok");
    });

    const first = await queue.pushJob("foldx", { name: "dies-1" }, { ownerId: "X", residues: 700 });
    await queue.pushJob("foldx", { name: "dies-2" }, { ownerId: "Y", residues: 720 });
    // Queued behind them, and larger: admitted now, because nothing has died yet.
    const waiting = await queue.pushJob("foldx", { name: "waiting" }, { ownerId: "Z", residues: 750 });
    await tick();
    kill.get("dies-1")!();
    await tick(250);
    // One death teaches nothing enforceable: the second job still starts.
    expect(started).toEqual(["dies-1", "dies-2"]);
    kill.get("dies-2")!();
    // Wait for the queue's own recorded verdict, not for a wall-clock interval.
    await waitFor(async () => (await queue.getJobStatus(waiting))?.status === "failed");

    const firstStatus = await queue.getJobStatus(first);
    expect(firstStatus?.status).toBe("failed");
    expect(firstStatus?.error).toMatch(/This structure \(700 residues\) did not fit in memory on the server/);

    const waitingStatus = await queue.getJobStatus(waiting);
    expect(waitingStatus?.status).toBe("failed");
    expect(waitingStatus?.error).toMatch(/too large to run on the shared server: a structure of 720 residues ran out of memory/);
    expect(started).toEqual(["dies-1", "dies-2"]); // never started

    const later = await queue.pushJob("foldx", { name: "later" }, { ownerId: "Q", residues: 760 }).catch((e) => e);
    expect(later).toBeInstanceOf(AdmissionError);

    // The admin can forget the learned limit; the same job is then admitted.
    expect(queue.forgetOomCeilings()).toBe(2);
    await expect(queue.pushJob("foldx", { name: "later" }, { ownerId: "Q", residues: 760 })).resolves.toBeTruthy();
  });

  it("a job we kill ourselves (cancel, timeout) is never recorded as out of memory", async () => {
    process.env.COMPUTE_ROUTING = "on";
    const queue = BiophysicalJobQueue.initialize(1, (_t, _d, signal) => new Promise((_res, rej) => {
      // What a tool killed with SIGKILL by our abort looks like: no `killed` flag, as with process.kill(-pid).
      signal?.addEventListener("abort", () => rej(Object.assign(new Error("Command failed"), { signal: "SIGKILL", killed: false })));
    }));
    const id = await queue.pushJob("foldx", { name: "j" }, { ownerId: "X", residues: 500 });
    await tick();
    await queue.cancelFor(id, "X", false);
    await waitFor(() => (dbOf(queue).prepare("SELECT count(*) AS n FROM job_telemetry WHERE job_id = ?").get(id) as any).n === 1);
    const rows = dbOf(queue).prepare("SELECT outcome FROM job_telemetry WHERE job_id = ?").all(id) as any[];
    expect(rows.map((r) => r.outcome)).toEqual(["cancelled"]);
  });

  it("shadow (the default outside tests): logs the decision and refuses nothing", async () => {
    process.env.COMPUTE_ROUTING = "shadow";
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const queue = BiophysicalJobQueue.initialize(1, async () => "ok");
    seedOom(dbOf(queue), 800);
    seedOom(dbOf(queue), 790, "oom-790");

    await expect(queue.pushJob("foldx", { name: "big" }, { ownerId: "X", residues: 900 })).resolves.toBeTruthy();
    const line = log.mock.calls.map((c) => String(c[0])).find((l) => l.startsWith("[routing:shadow]"));
    expect(line).toBeTruthy();
    expect(JSON.parse(line!.slice("[routing:shadow] ".length))).toMatchObject({ type: "foldx", residues: 900, decision: "reject", actual: "server" });
  });

  it("on: a tool the server does not have is refused up front with that reason", async () => {
    process.env.COMPUTE_ROUTING = "on";
    _resetHostProbe([{ name: "foldx", version: "unknown", verified: true }]);
    const queue = BiophysicalJobQueue.initialize(1, async () => "ok");
    const refused = await queue.pushJob("p2rank", { name: "pocket" }, { ownerId: "X", residues: 300 }).catch((e) => e);
    expect(refused).toBeInstanceOf(AdmissionError);
    expect(refused.message).toMatch(/P2Rank/i);
  });

  it("on: a companion-only job runs although FoldX once ran out of memory at its size", async () => {
    process.env.COMPUTE_ROUTING = "on";
    const queue = BiophysicalJobQueue.initialize(1, async () => "ok");
    seedOom(dbOf(queue), 500);
    seedOom(dbOf(queue), 520);
    await sqliteOf(queue).addJob("j-companion", "foldx", { companionOnly: true }, { ownerId: "X", residues: 600 });
    await waitFor(async () => (await queue.getJobStatus("j-companion"))?.status === "completed");
  });

  it("on: a FoldX job the server can only run without FoldX is not refused for FoldX's size limit", async () => {
    process.env.COMPUTE_ROUTING = "on";
    vi.stubEnv("FOLDX_BINARY", path.join(os.tmpdir(), "no-such-foldx"));
    const queue = BiophysicalJobQueue.initialize(1, async () => "ok");
    seedOom(dbOf(queue), 500);
    seedOom(dbOf(queue), 520);
    // FoldX stopped being available after this job was queued, so it carries no companion-only mark.
    await sqliteOf(queue).addJob("j-unmarked", "foldx", {}, { ownerId: "X", residues: 600 });
    await waitFor(async () => ["completed", "failed"].includes((await queue.getJobStatus("j-unmarked"))?.status ?? ""));
    expect(await queue.getJobStatus("j-unmarked")).toMatchObject({ status: "completed" });
  });

  it("an unknown size is never refused (every rule is about size or tools)", () => {
    expect(ceilingRefusal("foldx", 0, serverHostFacts(), {})).toBeNull();
  });
});

describe("the cost estimate a job is queued with", () => {
  /** Ten completed runs of 10 ms per residue, enough for a fitted curve. */
  function seedRuns(db: DatabaseSync, type: "foldx" | "p2rank") {
    for (let i = 1; i <= 10; i++) {
      recordTelemetry(db, {
        jobId: `${type}-${i}`, type, hostId: "server", hostClass: serverClass(), residues: i * 100, repaired: null, runs: null,
        wallMs: i * 1000, peakRssBytes: null, outcome: "completed", errorClass: null, toolVersion: null, createdAt: Date.now(),
      });
    }
  }

  it.each(["shadow", "on"])("is the engine's prediction for this server, for both tools (COMPUTE_ROUTING=%s)", async (mode) => {
    process.env.COMPUTE_ROUTING = mode;
    vi.spyOn(console, "log").mockImplementation(() => {});
    const queue = BiophysicalJobQueue.initialize(1, async () => "ok");
    queue.pauseProcessing();
    seedRuns(dbOf(queue), "foldx");
    seedRuns(dbOf(queue), "p2rank");

    const pocket = await queue.pushJob("p2rank", {}, { ownerId: "X", residues: 400 });
    // The submitter's own guess gives way to what was measured.
    const foldx = await queue.pushJob("foldx", {}, { ownerId: "X", residues: 300, costEstimateMs: 999_000 });
    expect((await sqliteOf(queue).getJob(pocket))?.costEstimateMs).toBe(4000);
    expect((await sqliteOf(queue).getJob(foldx))?.costEstimateMs).toBe(3000);
  });

  it("is the time shown to the owner of a job the engine keeps on the server", async () => {
    process.env.COMPUTE_ROUTING = "on";
    vi.spyOn(console, "log").mockImplementation(() => {});
    const queue = BiophysicalJobQueue.initialize(1, async () => "ok");
    queue.pauseProcessing();
    // A computer without the tool: routing had a choice to record, and the server wins.
    BiophysicalJobQueue.setAgentHostsProvider(() => [{
      id: "agent:a", kind: "agent", ownerId: "X", label: "Lab PC", online: true, arch: "x64", emulated: false, os: "win32",
      cores: 8, totalRamBytes: 2 ** 34, freeRamBytes: 2 ** 33, tools: [], runningJobs: 0, runningCostMs: 0, queuedCostMs: 0,
      linkRttMs: null, leaseLossRate: 0, minFreeBytes: 0,
    }]);
    try {
      const id = await queue.pushJob("foldx", {}, { ownerId: "X", residues: 300, costEstimateMs: 1 });
      const job = await sqliteOf(queue).getJob(id);
      expect(job?.routing).toMatchObject({ host: "server" });
      expect(job?.costEstimateMs).toBe(job?.routing?.expectedMs?.p50);
    } finally {
      BiophysicalJobQueue.setAgentHostsProvider(null);
    }
  });

  it("stays the submitter's when the engine is not asked", async () => {
    process.env.COMPUTE_ROUTING = "off";
    const queue = BiophysicalJobQueue.initialize(1, async () => "ok");
    queue.pauseProcessing();
    const id = await queue.pushJob("foldx", {}, { ownerId: "X", residues: 300, costEstimateMs: 7000 });
    expect((await sqliteOf(queue).getJob(id))?.costEstimateMs).toBe(7000);
  });

  it("stays the submitter's when the size is unknown, and unknown when nothing was measured", async () => {
    process.env.COMPUTE_ROUTING = "on";
    const queue = BiophysicalJobQueue.initialize(1, async () => "ok");
    queue.pauseProcessing();
    const unsized = await queue.pushJob("foldx", {}, { ownerId: "X", costEstimateMs: 7000 });
    const unmeasured = await queue.pushJob("p2rank", {}, { ownerId: "X", residues: 300 });
    expect((await sqliteOf(queue).getJob(unsized))?.costEstimateMs).toBe(7000);
    expect((await sqliteOf(queue).getJob(unmeasured))?.costEstimateMs).toBeNull();
  });
});

describe("a person's queue limit", () => {
  it("holds when the other process queues their job between the check and the insert", async () => {
    const queue = BiophysicalJobQueue.initialize(1, async () => "ok");
    queue.pauseProcessing();
    vi.spyOn(queue, "getQueueLength").mockImplementation(async () => {
      await sqliteOf(queue).addJob("other-process", "foldx", {}, { ownerId: "X" });
      return 1;
    });
    const limits = { queuedPerUser: 1, queuedPerUserExplicit: true, serverSecondsPerDay: null };
    await expect(queue.pushJob("foldx", {}, { ownerId: "X", limits })).rejects.toMatchObject({ code: "QUEUED_PER_USER" });
    expect(sqliteOf(queue).countQueuedFor("X")).toBe(1);
  });
});

describe("engine tunables from the environment", () => {
  const names = ["COST_MODEL_MIN_SAMPLES", "ROUTING_RAM_HEADROOM", "ROUTING_TIE_MARGIN"] as const;
  let saved: Record<string, string | undefined>;
  beforeEach(() => { saved = Object.fromEntries(names.map((n) => [n, process.env[n]])); });
  afterEach(() => { for (const n of names) { if (saved[n] === undefined) delete process.env[n]; else process.env[n] = saved[n]; } });

  it("reads valid values, and ignores invalid ones with the defaults", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    process.env.COST_MODEL_MIN_SAMPLES = "12";
    process.env.ROUTING_RAM_HEADROOM = "1.5";
    process.env.ROUTING_TIE_MARGIN = "0.1";
    expect(routingPolicyFromEnv("server_only")).toEqual({ placementPref: "server_only", minSamples: 12, ramHeadroom: 1.5, nearTieFraction: 0.1 });
    process.env.COST_MODEL_MIN_SAMPLES = "zero";
    process.env.ROUTING_RAM_HEADROOM = "0.5"; // below 1 would admit jobs that do not fit
    process.env.ROUTING_TIE_MARGIN = "-1";
    expect(routingPolicyFromEnv()).toEqual({ placementPref: "auto", minSamples: 8, ramHeadroom: 1.25, nearTieFraction: 0.2 });
  });
});

describe("companion-only stand-in for a refused FoldX job", () => {
  const decision = (rejected: { hostId: string; because: string }[]) =>
    ({ placement: { kind: "reject" }, rejected, reasons: [], ranked: [] }) as unknown as Parameters<typeof companionOnlyCanStandIn>[0];
  const noTool = { hostId: "server", because: "FoldX has not passed its self-test" };
  const smallComputer = { hostId: "agent:a1", because: "it needs about 9 GB free for this structure" };

  it("stands in when a computer is too small and the server cannot run FoldX", () => {
    const refused = decision([noTool, smallComputer]);
    expect(companionOnlyCanStandIn(refused, { serverFoldxReady: false })).toBe(true);
    expect(companionOnlyCanStandIn(refused, { serverFoldxReady: false, placementPref: "my_machine" })).toBe(false);
    expect(companionOnlyCanStandIn(refused, { serverFoldxReady: true })).toBe(false);
  });

  it("never stands in for a server that refused the size", () => {
    const tooLarge = decision([{ hostId: "server", because: "FoldX has run out of memory at this size" }, smallComputer]);
    expect(companionOnlyCanStandIn(tooLarge, { serverFoldxReady: false })).toBe(false);
  });
});

describe("COMPUTE_ROUTING", () => {
  it("warns once about a value it does not know, and uses the default", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    process.env.COMPUTE_ROUTING = "enabled";
    expect(routingMode()).toBe("off"); // the default under test
    routingMode();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("COMPUTE_ROUTING");
  });
});
