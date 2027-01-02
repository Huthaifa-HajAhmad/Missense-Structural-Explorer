import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BiophysicalJobQueue, SQLiteQueue } from "./biophysical-queue.ts";
import { closeAccountsDb, createUser, insertAgentToken, updateAgentReport, updateUser } from "../../auth/store.ts";
import { AGENT_PROTOCOL_VERSION } from "../../../src/shared/agentProtocol.ts";

describe("BiophysicalJobQueue Unit Tests", () => {
  let originalRedisUrl: string | undefined;

  beforeEach(() => {
    originalRedisUrl = process.env.REDIS_URL;
    delete process.env.REDIS_URL;
    BiophysicalJobQueue.resetForTesting();
    // NOTE: this suite used to `fs.rmSync` the shared queue database here and in afterEach.
    // That file is the developer's real state: the queue already runs against `:memory:`
    // under NODE_ENV=test (the `biophysical-queue.ts` constructor), so `resetForTesting()` alone gives
    // a clean queue and the deletions only ever destroyed real data.
  });

  afterEach(() => {
    BiophysicalJobQueue.resetForTesting();
    if (originalRedisUrl !== undefined) {
      process.env.REDIS_URL = originalRedisUrl;
    } else {
      delete process.env.REDIS_URL;
    }
  });

  it("should process jobs sequentially up to concurrency limit", async () => {
    let runningCount = 0;
    let maxRunning = 0;
    const activeResolvers: (() => void)[] = [];

    const queue = BiophysicalJobQueue.initialize(2, async (type, data) => {
      runningCount++;
      if (runningCount > maxRunning) {
        maxRunning = runningCount;
      }
      return new Promise<string>((resolve) => {
        activeResolvers.push(() => {
          runningCount--;
          resolve(`done:${type}:${data.val}`);
        });
      });
    });

    const job1 = await queue.pushJob("foldx", { val: 1 });
    const job2 = await queue.pushJob("foldx", { val: 2 });
    const job3 = await queue.pushJob("foldx", { val: 3 });

    // Wait short time for queue scheduler to cycle
    await new Promise((resolve) => setTimeout(resolve, 150));

    // Concurrency limit is 2, so 2 should be active/running, 1 queued
    expect(maxRunning).toBe(2);

    let status1 = await queue.getJobStatus(job1);
    let status2 = await queue.getJobStatus(job2);
    let status3 = await queue.getJobStatus(job3);

    expect(status1?.status).toBe("running");
    expect(status2?.status).toBe("running");
    expect(status3?.status).toBe("queued");

    // Resolve first job
    activeResolvers[0]();
    await new Promise((resolve) => setTimeout(resolve, 150));

    // Job 3 should now start running
    status1 = await queue.getJobStatus(job1);
    status3 = await queue.getJobStatus(job3);

    expect(status1?.status).toBe("completed");
    expect(status1?.result).toBe("done:foldx:1");
    expect(status3?.status).toBe("running");

    // Resolve remaining jobs
    activeResolvers[1]();
    activeResolvers[2]();
    await new Promise((resolve) => setTimeout(resolve, 150));

    status2 = await queue.getJobStatus(job2);
    status3 = await queue.getJobStatus(job3);
    expect(status2?.status).toBe("completed");
    expect(status3?.status).toBe("completed");
  });

  it("should reject jobs and return 503 backpressure when queue limit is reached", async () => {
    const queue = BiophysicalJobQueue.initialize(1, async () => {
      return new Promise((resolve) => setTimeout(resolve, 1000));
    });

    // Make the max limit 3 for this test
    (queue as any).maxQueueLength = 3;

    await queue.pushJob("foldx", { val: 1 }); // runs
    await queue.pushJob("foldx", { val: 2 }); // queued 1
    await queue.pushJob("foldx", { val: 3 }); // queued 2

    // 4th job should fail due to backpressure (limit is 3)
    await expect(queue.pushJob("foldx", { val: 4 })).rejects.toThrow("BUSY");
  });

  it("should handle job abort controller signals correctly", async () => {
    let wasAborted = false;

    const queue = BiophysicalJobQueue.initialize(1, async (type, data, signal) => {
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => resolve("done"), 1000);
        signal?.addEventListener("abort", () => {
          clearTimeout(timeout);
          wasAborted = true;
          reject(new Error("Job aborted"));
        });
      });
    });

    const job = await queue.pushJob("foldx", { val: 1 });
    await new Promise((resolve) => setTimeout(resolve, 150));

    let status = await queue.getJobStatus(job);
    expect(status?.status).toBe("running");

    // Abort job
    await queue.abortJob(job);
    await new Promise((resolve) => setTimeout(resolve, 150));

    status = await queue.getJobStatus(job);
    expect(status?.status).toBe("failed");
    expect(status?.error).toContain("Job aborted");
    expect(wasAborted).toBe(true);
  });

  it("should mark jobs failed with the exact engine error when the worker callback rejects", async () => {
    const queue = BiophysicalJobQueue.initialize(1, async () => {
      throw new Error("FoldX binary not found or not executable at: tools/foldx");
    });

    const job = await queue.pushJob("foldx", { val: 1 });
    // Allow the scheduler to pick up and fail the job
    await new Promise((resolve) => setTimeout(resolve, 300));

    const status = await queue.getJobStatus(job);
    expect(status?.status).toBe("failed");
    expect(status?.error).toContain("FoldX binary not found or not executable");
  });

  /**
   * ─────────────────────────────────────────────────────────────────────────────
   * PROGRESS THE JOB RECORD CARRIES
   * ─────────────────────────────────────────────────────────────────────────────
   * The UI used to fabricate a stage from elapsed time because nothing ever told it what the FoldX
   * worker was doing. These two accessors are how the truth gets out — and they must not be able to
   * fail the job whose progress they describe.
   */
  it("records the phase on the job record, and reports when the job started executing", async () => {
    let releaseJob: () => void = () => {};
    const queue = BiophysicalJobQueue.initialize(1, async () => {
      return new Promise<string>((resolve) => { releaseJob = () => resolve("done"); });
    });

    const job = await queue.pushJob("foldx", { val: 1 });
    await new Promise((resolve) => setTimeout(resolve, 150));

    const started = await queue.getJobStatus(job);
    expect(started?.status).toBe("running");
    expect(
      typeof started?.startedAt,
      "without startedAt the client can only measure its own spinner, not the job"
    ).toBe("number");
    expect(typeof started?.createdAt).toBe("number");

    await queue.updateJobPhase(job, "repairing");
    const data = await queue.getJobData(job);
    expect(data.phase).toBe("repairing");
    expect(typeof data.phaseAt).toBe("number");
    // The rest of the record survives the annotation — companion metadata in particular.
    await queue.updateJobData(job, { ...data, remoteJobs: { thermompnnStatus: "done", thermompnnVal: 0.42 } });
    await queue.updateJobPhase(job, "modelling");
    const after = await queue.getJobData(job);
    expect(after.phase).toBe("modelling");
    expect(after.remoteJobs.thermompnnStatus).toBe("done");
    expect(after.remoteJobs.thermompnnVal).toBe(0.42);

    releaseJob();
    await new Promise((resolve) => setTimeout(resolve, 150));
  });

  it("counts the jobs ahead of a queued job instead of leaving the wait unexplained", async () => {
    let release: () => void = () => {};
    const queue = BiophysicalJobQueue.initialize(1, async () => {
      return new Promise<string>((resolve) => { release = () => resolve("done"); });
    });

    const first = await queue.pushJob("foldx", { val: 1 }); // runs
    const second = await queue.pushJob("foldx", { val: 2 });
    await new Promise((resolve) => setTimeout(resolve, 200));

    // `first` is RUNNING and `second` is waiting behind it: one job is ahead of `second`, not zero.
    // Excluding running jobs (the old query) is what made the count under-report the wait.
    expect(await queue.getQueuePosition(second)).toBe(1);

    const third = await queue.pushJob("foldx", { val: 3 });
    // Two ahead: the running job and the one waiting before it. Pushed in the same millisecond as
    // `second` more often than not, so this also pins the rowid tie-break — `created_at < ?` alone
    // reported "Next in line" for both.
    expect(await queue.getQueuePosition(third)).toBe(2);
    expect(await queue.getQueuePosition(first)).toBe(0);

    // An unknown id answers null rather than throwing.
    expect(await queue.getQueuePosition("no-such-job")).toBeNull();

    release();
    await new Promise((resolve) => setTimeout(resolve, 250));
  });

  it("does not lose a phase written while another job-record write is in flight", async () => {
    let release: () => void = () => {};
    const queue = BiophysicalJobQueue.initialize(1, async () => {
      return new Promise<string>((resolve) => { release = () => resolve("done"); });
    });

    const job = await queue.pushJob("foldx", { val: 1 });
    await new Promise((resolve) => setTimeout(resolve, 200));

    /**
     * The real interleaving: a worker recording its phase while the route records a newly-submitted
     * remote job id. Both are read-modify-write of the SAME json blob, and the second writer's read
     * used to happen before the first writer's write — so one of the two updates was silently lost
     * (a run that stopped reporting its stage mid-flight).
     */
    const slowRemoteWrite = queue.mutateJobData(job, async data => {
      await new Promise(resolve => setTimeout(resolve, 50));
      return { ...(data || {}), remoteJobs: { thermompnnStatus: "done" } };
    });
    const phaseWrite = queue.updateJobPhase(job, "repairing");

    await Promise.all([slowRemoteWrite, phaseWrite]);

    const data = await queue.getJobData(job);
    expect(data.remoteJobs?.thermompnnStatus, "the remote job status was lost").toBe("done");
    expect(data.phase, "the phase was lost to the other writer").toBe("repairing");

    release();
    await new Promise((resolve) => setTimeout(resolve, 200));
  });

  describe("a job-data write whose job changed while the new data was being prepared", () => {
    /** Runs a slow `mutateJobData` on a queued job; `during` is a write from outside this process's write chain. */
    async function mutateWhile(during: (sqlite: SQLiteQueue, id: string) => void, mutate = (data: any) => ({ ...data, remoteJobs: { raspStatus: "done" } })) {
      const queue = BiophysicalJobQueue.initialize(1, async () => "done");
      queue.pauseProcessing();
      const id = await queue.pushJob("foldx", { wtPdb: "ATOM", phase: "repairing", phaseAt: 1 });
      const returned = await queue.mutateJobData(id, async (data) => {
        const next = mutate(data);
        during(queue.agentQueue(), id);
        return next;
      });
      return { returned, data: await queue.getJobData(id) };
    }

    it("keeps a stage reported meanwhile", async () => {
      const { data } = await mutateWhile((sqlite, id) => sqlite.updateJobPhase(id, "modelling"));
      expect(data).toMatchObject({ phase: "modelling", remoteJobs: { raspStatus: "done" } });
      expect(data.phaseAt).toBeGreaterThan(1);
    });

    it("does not bring back a stage that was cleared meanwhile", async () => {
      const { data } = await mutateWhile((sqlite, id) => (sqlite as any).clearAttemptMarks(id));
      expect(data).toEqual({ wtPdb: "ATOM", remoteJobs: { raspStatus: "done" } });
    });

    it("writes the stage the change itself sets", async () => {
      const { data } = await mutateWhile(() => {}, (d) => ({ ...d, phase: "finalizing", phaseAt: 9 }));
      expect(data).toMatchObject({ phase: "finalizing", phaseAt: 9 });
    });

    it("writes nothing to a job that ended meanwhile, and says so", async () => {
      const { returned, data } = await mutateWhile((sqlite, id) => void sqlite.cancelFor(id, "ADMIN", true));
      expect(returned).toBeNull();
      expect(data).toEqual({ phase: "repairing", phaseAt: 1 }); // the structure stays removed
    });
  });

  it("marks corrupt-JSON queued payloads as failed and continues processing subsequent jobs", async () => {
    const queue = BiophysicalJobQueue.initialize(1, async (type, data) => `done:${type}:${data.val}`);
    const sqliteQueue = (queue as any).sqliteQueue;
    const now = Date.now();
    sqliteQueue.db.prepare(`
      INSERT INTO biophysical_jobs (id, type, data, status, created_at)
      VALUES (?, 'foldx', ?, 'queued', ?)
    `).run("corrupt-job-1", "{not valid json", now - 10);

    const healthyId = await queue.pushJob("foldx", { val: 42 });
    await new Promise((resolve) => setTimeout(resolve, 250));

    const corruptStatus = await queue.getJobStatus("corrupt-job-1");
    expect(corruptStatus).toMatchObject({ status: "failed", error: "Corrupt job payload JSON" });

    const healthyStatus = await queue.getJobStatus(healthyId);
    expect(healthyStatus).toMatchObject({ status: "completed", result: "done:foldx:42" });
  });

  it("backfills legacy NULL poll_meta rows when updating phase via trigger without dropping keys", async () => {
    let release: () => void = () => {};
    const queue = BiophysicalJobQueue.initialize(1, async () => {
      return new Promise<string>((resolve) => { release = () => resolve("done"); });
    });

    const sqliteQueue = (queue as any).sqliteQueue;
    const now = Date.now();
    // Simulate a legacy row created before the `poll_meta` column/triggers existed.
    sqliteQueue.db.prepare(`
      INSERT INTO biophysical_jobs (id, type, data, poll_meta, status, created_at)
      VALUES (?, 'foldx', ?, ?, 'queued', ?)
    `).run(
      "legacy-poll-meta-1",
      JSON.stringify({ mutation: "RA159C", remoteJobs: { thermompnnStatus: "done" }, wtPdb: "ATOM..." }),
      "",
      now - 10
    );
    sqliteQueue.db.prepare("UPDATE biophysical_jobs SET poll_meta = NULL WHERE id = ?").run("legacy-poll-meta-1");

    await queue.updateJobPhase("legacy-poll-meta-1", "modelling");
    const snap = await queue.getJobPollSnapshot("legacy-poll-meta-1");
    expect(snap).not.toBeNull();
    expect(snap!.data.phase).toBe("modelling");
    expect(snap!.data.mutation).toBe("RA159C");
    expect(snap!.data.remoteJobs).toEqual({ thermompnnStatus: "done" });

    release();
    await new Promise((resolve) => setTimeout(resolve, 150));
  });

  it("always uses the SQLite backend even when REDIS_URL is configured", async () => {
    vi.stubEnv("REDIS_URL", "redis://fake:6379");
    const queue = BiophysicalJobQueue.initialize(1, async (type, data) => `done:${type}:${data.val}`);
    expect(queue.getDeploymentState().backend).toBe("sqlite");
    const id = await queue.pushJob("foldx", { val: 7 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await queue.getJobStatus(id)).toMatchObject({ status: "completed", result: "done:foldx:7" });
    vi.unstubAllEnvs();
  });
});

describe("joining a companion-only job", () => {
  afterEach(() => {
    BiophysicalJobQueue.resetForTesting();
    closeAccountsDb();
  });

  it("is refused to a person whose own computer can run FoldX", async () => {
    closeAccountsDb();
    const queue = new SQLiteQueue(":memory:", 1, () => new Promise(() => {}), true);
    const now = Date.now();
    const user = createUser({ email: "own@lab.org", displayName: "Own", passwordHash: "hash", role: "member", now });
    insertAgentToken({ id: "agent-join", userId: user.id, tokenHash: "tok-join", name: "Lab PC", now });
    updateAgentReport("agent-join", {
      now,
      paused: false,
      hostJson: JSON.stringify({
        agentVersion: "1.0.0", protocol: AGENT_PROTOCOL_VERSION, os: "win32", arch: "x64", cores: 8,
        totalRamBytes: 16 * 1024 ** 3, freeRamBytes: 8 * 1024 ** 3, paused: false,
        tools: {
          foldx: { state: "ready", version: "5.1", detail: null, expiry: "2999-12-31" },
          p2rank: { state: "missing", version: null, detail: null },
        },
        foldxSource: "guided", foldxBundleVersion: null,
      }),
    });
    await queue.addJob("j-companion", "foldx", { companionOnly: true }, { ownerId: "someone-else" });
    await queue.addJob("j-full", "foldx", {}, { ownerId: "someone-else" });
    const shares = () => true;

    expect(queue.mayJoin("j-companion", user.id, shares)).toBe(false);
    expect(queue.mayJoin("j-full", user.id, shares)).toBe(true);
    expect(queue.mayJoin("j-companion", null, shares)).toBe(true);
    updateUser(user.id, { placementPref: "server_only" });
    expect(queue.mayJoin("j-companion", user.id, shares)).toBe(true);
    queue.shutdown();
  });
});

describe("a FoldX result the server was still finishing when it stopped", () => {
  const FINISH_LEASE_MS = 15 * 60_000;
  const HOST = { hostId: "agent:A1", hostClass: "agent/test", wallMs: 5, peakRssBytes: null, toolVersion: "5.1" };
  const PROVENANCE = { computedOn: "agent", hostClass: "test", toolVersion: "5.1", ownerId: "U1", shared: false, validated: true };
  const FOLDX = { status: "success", pdb: "MUTANT", ddG: 1.8, foldedResidueIndex: 2, energetics: { foldxMean: 1.8 }, computeProvenance: PROVENANCE };
  const FINISH = { foldxResult: FOLDX, host: HOST, cacheKey: "key-1" };
  const DATA = {
    wtPdb: "ATOM", mutation: "VA2E", phase: "modelling",
    remoteJobs: { raspStatus: "done", raspVal: 0.9 }, structureProvenance: { source: "alphafold" },
  };
  let directory: string;
  const queues: SQLiteQueue[] = [];

  beforeEach(() => {
    vi.useFakeTimers(); // no queue timer runs, so each row stays as start-up left it
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "mse-finish-lease-"));
  });
  afterEach(() => {
    queues.splice(0).forEach((queue) => queue.shutdown());
    vi.useRealTimers();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const open = (paused = false) => {
    const queue = new SQLiteQueue(path.join(directory, "jobs.sqlite"), 1, () => new Promise(() => {}), paused);
    queues.push(queue);
    return queue;
  };
  const dbOf = (queue: SQLiteQueue) => (queue as any).db;
  const rowOf = (queue: SQLiteQueue) => dbOf(queue).prepare("SELECT * FROM biophysical_jobs WHERE id = 'f1'").get();
  const claimOutcome = (queue: SQLiteQueue) => dbOf(queue).prepare("SELECT outcome FROM agent_claims WHERE job_id = 'f1'").get().outcome;
  /** A job computer A1 holds; `finish` is what the server was doing with it when the process stopped. */
  const stopWhile = async (finish: (queue: SQLiteQueue) => void) => {
    const queue = open();
    await queue.addJob("f1", "foldx", DATA, { ownerId: "U1" });
    expect(queue.claimForAgent({ agentId: "A1", userId: "U1" }, ["foldx"], () => true, 60_000)?.id).toBe("f1");
    finish(queue);
    queue.shutdown();
  };

  it("is stored in the same write as the finish lease, and only for the computer that holds the job", async () => {
    const queue = open();
    await queue.addJob("f1", "foldx", DATA, { ownerId: "U1" });
    queue.claimForAgent({ agentId: "A1", userId: "U1" }, ["foldx"], () => true, 60_000);
    const before = rowOf(queue);

    expect(queue.beginAgentFinish("f1", "A2", FINISH_LEASE_MS, FINISH)).toBe(false);
    expect(rowOf(queue)).toEqual(before);

    expect(queue.beginAgentFinish("f1", "A1", FINISH_LEASE_MS, FINISH)).toBe(true);
    expect(rowOf(queue).lease_expires_at).toBe(Date.now() + FINISH_LEASE_MS);
    expect(JSON.parse(rowOf(queue).data)).toEqual({ ...DATA, validatedAgentFinish: FINISH });
  });

  it("is removed when the job ends", async () => {
    const queue = open();
    await queue.addJob("f1", "foldx", DATA, { ownerId: "U1" });
    queue.claimForAgent({ agentId: "A1", userId: "U1" }, ["foldx"], () => true, 60_000);
    queue.beginAgentFinish("f1", "A1", FINISH_LEASE_MS, FINISH);
    expect(queue.cancelFor("f1", "ADMIN", true)).toMatchObject({ ok: true });
    expect(JSON.parse(rowOf(queue).data)).not.toHaveProperty("validatedAgentFinish");
  });

  it("completes the job as soon as the serving process starts again", async () => {
    await stopWhile((queue) => void queue.beginAgentFinish("f1", "A1", FINISH_LEASE_MS, FINISH));

    const after = open();
    const job = await after.getJob("f1");
    expect(job?.status).toBe("completed");
    expect(job?.result).toMatchObject({
      pdb: "MUTANT", ddG: 1.8, foldedResidueIndex: 2, computeProvenance: PROVENANCE,
      energetics: { foldxMean: 1.8, rasp: 0.9 }, provenance: { source: "alphafold" },
    });
    expect(job?.data).not.toHaveProperty("validatedAgentFinish");
    expect(rowOf(after).lease_expires_at).toBeNull();
    expect(claimOutcome(after)).toBe("completed");
    // The computer got no answer before the stop. Its next delivery is told "accepted", not "no longer yours".
    expect(after.completedBy("f1", "A1")).toBe(true);
  });

  it("is left alone by a paused standby, whose serving process may still be finishing it", async () => {
    const serving = open();
    await serving.addJob("f1", "foldx", DATA, { ownerId: "U1" });
    serving.claimForAgent({ agentId: "A1", userId: "U1" }, ["foldx"], () => true, 60_000);
    serving.beginAgentFinish("f1", "A1", FINISH_LEASE_MS, FINISH);
    const before = rowOf(serving);

    const standby = open(true);
    (standby as any).recoverInterruptedJobs();
    expect(rowOf(serving)).toEqual(before);
    expect(serving.completeAgentJob("f1", "A1", FOLDX, HOST)).toBe(true);
  });

  it.each([
    ["is missing", (queue: SQLiteQueue) => void queue.renewAgentLease("f1", "A1", FINISH_LEASE_MS)],
    ["is not an object", (queue: SQLiteQueue) => void queue.beginAgentFinish("f1", "A1", FINISH_LEASE_MS, "garbage" as any)],
    ["has lost its host", (queue: SQLiteQueue) => void queue.beginAgentFinish("f1", "A1", FINISH_LEASE_MS, { ...FINISH, host: null } as any)],
    ["cannot be read", (queue: SQLiteQueue) => {
      queue.renewAgentLease("f1", "A1", FINISH_LEASE_MS);
      dbOf(queue).prepare("UPDATE biophysical_jobs SET data = '{broken' WHERE id = 'f1'").run();
    }],
  ])("hands the job to the server when the stored result %s", async (_name, finish) => {
    await stopWhile(finish);

    const after = open();
    const row = rowOf(after);
    expect(row).toMatchObject({ status: "queued", placement: "server", started_at: null, lease_expires_at: null, claimed_by: null, requeued_at: Date.now() });
    expect(JSON.parse(row.routing).note).toBe("handed_back");
    expect(claimOutcome(after)).toBe("requeued");
  });

  it("leaves a job the computer is still working on under its ordinary lease", async () => {
    await stopWhile(() => {});
    const after = open();
    expect(rowOf(after)).toMatchObject({ status: "running", claimed_by: "agent:A1" });
  });

  it("drops a stored result whose lease ran out while the server was down, and hands the job to the server", async () => {
    await stopWhile((queue) => void queue.beginAgentFinish("f1", "A1", FINISH_LEASE_MS, FINISH));
    vi.setSystemTime(Date.now() + FINISH_LEASE_MS + 1_000);

    const after = open();
    expect((await after.getJob("f1"))?.status).toBe("queued");
    expect((await after.getJob("f1"))?.data).not.toHaveProperty("validatedAgentFinish");
  });
});

/** Counts the SQL statements prepared on a queue's database from now on. */
function countPrepares(queue: SQLiteQueue): string[] {
  const db = (queue as any).db;
  const real = db.prepare.bind(db);
  const seen: string[] = [];
  vi.spyOn(db, "prepare").mockImplementation((sql: any) => {
    seen.push(String(sql));
    return real(sql);
  });
  return seen;
}

describe("what the owner's computers list shows, read for every computer at once", () => {
  const DAY = 86_400_000;
  const queues: SQLiteQueue[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    queues.splice(0).forEach((queue) => queue.shutdown());
  });
  const open = () => {
    const queue = new SQLiteQueue(":memory:", 1, () => new Promise(() => {}), true);
    queues.push(queue);
    return queue;
  };

  it("asks the database nothing when there are no computers", () => {
    const queue = open();
    const seen = countPrepares(queue);
    expect(queue.agentWorkSummaries([])).toEqual(new Map());
    expect(seen).toEqual([]);
  });

  it("gives every computer the same running count and recent work as the one-computer reads, in at most 3 queries", async () => {
    const queue = open();
    const db = (queue as any).db;
    const now = Date.now();
    const telemetry = db.prepare(`INSERT INTO job_telemetry (job_id, type, host_id, host_class, residues, wall_ms, outcome, created_at)
      VALUES (?, ?, ?, 'agent/test', ?, ?, ?, ?)`);
    const claim = db.prepare("INSERT INTO agent_claims (job_id, agent_id, claimed_at, outcome) VALUES (?, ?, ?, ?)");
    // A1: an odd and an even number of runs, a zero and a missing time (left out of the median), and one too old to count.
    [[100, 300], [200, 120], [400, 500], [0, 80]].forEach(([w, r], i) => telemetry.run(`a1-fx-${i}`, "foldx", "agent:A1", r, w, "completed", now - i * DAY));
    telemetry.run("a1-fx-null", "foldx", "agent:A1", 90, null, "completed", now);
    telemetry.run("a1-fx-old", "foldx", "agent:A1", 90, 999, "completed", now - 40 * DAY);
    [[700, 50], [900, 70], [1000, 60]].forEach(([w, r], i) => telemetry.run(`a1-p2-${i}`, "p2rank", "agent:A1", r, w, "completed", now - i * DAY));
    telemetry.run("a1-failed", "foldx", "agent:A1", 90, 100, "failed", now);
    claim.run("c1", "A1", now - DAY, "lease_lost");
    claim.run("c2", "A1", now - DAY, "completed");
    claim.run("c3", "A1", now - 40 * DAY, "failed");
    // A2: only gave work back. A3: only ran P2Rank. A4: nothing at all.
    claim.run("c4", "A2", now, "over_cap");
    claim.run("c5", "A2", now, "invalid_result");
    telemetry.run("a3-p2", "p2rank", "agent:A3", 40, 333, "completed", now);
    await queue.addJob("r1", "foldx", { wtPdb: "ATOM" }, { ownerId: "U1" });
    await queue.addJob("r2", "p2rank", { pdbText: "ATOM" }, { ownerId: "U1" });
    db.prepare("UPDATE biophysical_jobs SET status = 'running', claimed_by = 'agent:A1' WHERE id = 'r1'").run();
    db.prepare("UPDATE biophysical_jobs SET status = 'running', claimed_by = 'agent:A3' WHERE id = 'r2'").run();

    const ids = ["A1", "A2", "A3", "A4", "A5"];
    const seen = countPrepares(queue);
    const summaries = queue.agentWorkSummaries(ids, now);
    expect(seen.length).toBeLessThanOrEqual(3);
    vi.restoreAllMocks();

    for (const id of ids) {
      expect(summaries.get(id)).toEqual({ runningJobs: queue.runningOnAgent(id), recent: queue.agentRecentWork(id, 30, now) });
    }
    expect(summaries.get("A1")?.recent).toMatchObject({ completed: 7, handedBack: 1, foldx: { jobs: 4, medianMs: 200, medianResidues: 210 }, p2rank: { jobs: 3, medianMs: 900, medianResidues: 60 } });
    expect(summaries.get("A4")).toEqual({ runningJobs: 0, recent: null });
  });
});

describe("a computer's result completes its job in one write", () => {
  const HOST = { hostId: "agent:A1", hostClass: "agent/test", wallMs: 5, peakRssBytes: null, toolVersion: "2.6" };
  beforeEach(() => vi.useFakeTimers()); // no queue timer runs, so the server never takes the job first
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("reads the job's type from the update itself, and writes nothing for a computer that does not hold the job", async () => {
    const queue = new SQLiteQueue(":memory:", 1, () => new Promise(() => {}), false);
    try {
      await queue.addJob("p1", "p2rank", { pdbText: "ATOM", mutIndex: 1 }, { ownerId: "U1" });
      queue.claimForAgent({ agentId: "A1", userId: "U1" }, ["p2rank"], () => true, 60_000);
      const seen = countPrepares(queue);
      expect(queue.completeAgentJob("p1", "A2", { ok: 1 }, { ...HOST, hostId: "agent:A2" })).toBe(false);
      expect(queue.completeAgentJob("p1", "A1", { ok: 1 }, HOST)).toBe(true);
      const touching = seen.filter((sql) => /biophysical_jobs/.test(sql) && /\bid = \?/.test(sql));
      expect(touching.filter((sql) => /^\s*SELECT type FROM biophysical_jobs/.test(sql))).toEqual([]);
      expect(touching.some((sql) => /UPDATE biophysical_jobs[\s\S]*RETURNING type/.test(sql))).toBe(true);
      expect((await queue.getJob("p1"))?.status).toBe("completed");
    } finally {
      queue.shutdown();
    }
  });
});

describe("publishing the FoldX value while the companions finish", () => {
  const UPDATE = { foldx: 1.25, foldxMean: 1.25, foldxStatus: "success" };
  const WT = "ATOM      1  N   ALA A   1".padEnd(80, " ").repeat(200);
  afterEach(() => {
    vi.restoreAllMocks();
    BiophysicalJobQueue.resetForTesting();
  });

  const setUp = async () => {
    const queue = BiophysicalJobQueue.initialize(1, () => new Promise(() => {}));
    const sqlite = queue.agentQueue();
    const db = (sqlite as any).db;
    await sqlite.addJob("run", "foldx", { wtPdb: WT, mutation: "AA1V", phase: "modelling" }, { ownerId: "U1" });
    await sqlite.addJob("wait", "foldx", { wtPdb: WT, mutation: "AA1G" }, { ownerId: "U1" });
    db.prepare("UPDATE biophysical_jobs SET status = 'running' WHERE id = 'run'").run();
    return { queue, sqlite, db };
  };

  it("writes only the value, without reading or rewriting the job's structure", async () => {
    const { queue, sqlite, db } = await setUp();
    const getJob = vi.spyOn(sqlite, "getJob");
    const updateJobData = vi.spyOn(sqlite, "updateJobData");

    await queue.updateJobFoldxUpdate("run", UPDATE);
    await queue.updateJobFoldxUpdate("wait", UPDATE);

    expect(getJob).not.toHaveBeenCalled();
    expect(updateJobData).not.toHaveBeenCalled();
    for (const id of ["run", "wait"]) {
      const row = db.prepare("SELECT data, poll_meta FROM biophysical_jobs WHERE id = ?").get(id);
      expect(JSON.parse(row.data)).toMatchObject({ wtPdb: WT, foldxUpdate: UPDATE });
      expect(JSON.parse(row.poll_meta).foldxUpdate).toEqual(UPDATE);
    }
    expect(JSON.parse(db.prepare("SELECT data FROM biophysical_jobs WHERE id = 'run'").get().data).phase).toBe("modelling");
    expect((await queue.getJobPollSnapshot("run"))?.data.foldxUpdate).toEqual(UPDATE);
  });

  it("leaves finished jobs and unreadable data as they are", async () => {
    const { queue, sqlite, db } = await setUp();
    sqlite.addCompletedJob("done", "foldx", { mutation: "AA1V" }, { ddG: 1 });
    db.prepare("UPDATE biophysical_jobs SET status = 'failed' WHERE id = 'wait'").run();
    await sqlite.addJob("broken", "foldx", { wtPdb: WT }, { ownerId: "U1" });
    db.prepare("UPDATE biophysical_jobs SET data = '{broken' WHERE id = 'broken'").run();
    const before = db.prepare("SELECT id, data, poll_meta FROM biophysical_jobs WHERE id IN ('done', 'wait', 'broken') ORDER BY id").all();

    for (const id of ["done", "wait", "broken"]) await queue.updateJobFoldxUpdate(id, UPDATE);

    expect(db.prepare("SELECT id, data, poll_meta FROM biophysical_jobs WHERE id IN ('done', 'wait', 'broken') ORDER BY id").all()).toEqual(before);
  });
});
