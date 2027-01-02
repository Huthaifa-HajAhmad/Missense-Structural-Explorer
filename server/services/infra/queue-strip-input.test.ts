import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { SQLiteQueue } from "./biophysical-queue.ts";
import { recordTelemetry } from "./compute-telemetry.ts";
import { serverHostFacts, SERVER_HOST_ID } from "./host-probe.ts";
import { hostClassOf } from "../../../src/shared/computeRouting.ts";

const PDB = "ATOM      1  CA  ALA A   1       0.000   0.000   0.000  1.00 90.00           C\n";
const open: SQLiteQueue[] = [];
const tick = (ms = 150) => new Promise((r) => setTimeout(r, ms));

function makeQueue(
  worker: (type: string, data: any, signal?: AbortSignal, jobId?: string) => Promise<any>,
  paused = false,
): SQLiteQueue {
  const q = new SQLiteQueue(":memory:", 2, worker, paused);
  open.push(q);
  return q;
}

function rawData(q: SQLiteQueue, id: string): string {
  const db = (q as any).db as DatabaseSync;
  return (db.prepare("SELECT data FROM biophysical_jobs WHERE id = ?").get(id) as { data: string }).data;
}

function parsedData(q: SQLiteQueue, id: string): Record<string, any> {
  return JSON.parse(rawData(q, id));
}

function foldxData(extra: Record<string, unknown> = {}) {
  return {
    wtPdb: PDB,
    mutation: "AA1V",
    uniprotId: "P12345",
    remoteJobs: { thermompnnStatus: "done" },
    structureProvenance: { source: "alphafold" },
    foldxUpdate: { foldxStatus: "success" },
    ...extra,
  };
}

afterEach(() => {
  while (open.length) open.pop()!.shutdown();
  vi.unstubAllEnvs();
});

describe("stripping input structures from finished jobs", () => {
  it("strips wtPdb and pdbText on server completion while keeping metadata", async () => {
    const q = makeQueue(async () => ({ ddG: 1.2 }));
    await q.addJob("done-fx", "foldx", foldxData({ pdbText: PDB }), { ownerId: "u1" });
    await tick();

    expect((await q.getJob("done-fx"))?.status).toBe("completed");
    const data = parsedData(q, "done-fx");
    expect(data).not.toHaveProperty("wtPdb");
    expect(data).not.toHaveProperty("pdbText");
    expect(data.mutation).toBe("AA1V");
    expect(data.uniprotId).toBe("P12345");
    expect(data.remoteJobs).toEqual({ thermompnnStatus: "done" });
    expect(data.structureProvenance).toEqual({ source: "alphafold" });
    expect(data.foldxUpdate).toEqual({ foldxStatus: "success" });
    expect(q.getJobPollSnapshot("done-fx")?.data.mutation).toBe("AA1V");
  });

  it("strips wtPdb when the server worker throws", async () => {
    const q = makeQueue(async () => { throw new Error("boom"); });
    await q.addJob("fail-fx", "foldx", foldxData(), { ownerId: "u1" });
    await tick();

    expect((await q.getJob("fail-fx"))?.status).toBe("failed");
    const data = parsedData(q, "fail-fx");
    expect(data).not.toHaveProperty("wtPdb");
    expect(data.mutation).toBe("AA1V");
  });

  it("strips wtPdb when a learned OOM ceiling refuses a queued job", async ({ onTestFinished }) => {
    vi.stubEnv("COMPUTE_ROUTING", "on");
    // FoldX's size limit applies only while the server can run FoldX, so look like a server that can.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "strip-input-foldx-"));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, "foldx_program"), Buffer.alloc(1024 * 1024 + 16));
    fs.writeFileSync(path.join(dir, "rotabase.txt"), "rotabase");
    vi.stubEnv("FOLDX_BINARY", path.join(dir, "foldx_program"));
    vi.stubEnv("BOX64_PATH", path.join(dir, "rotabase.txt")); // only its existence is checked
    const q = makeQueue(async () => "ok", true);
    const db = (q as any).db as DatabaseSync;
    const baseRow = {
      type: "foldx" as const,
      hostId: SERVER_HOST_ID,
      hostClass: hostClassOf(serverHostFacts()),
      repaired: false,
      runs: 5,
      wallMs: 1000,
      peakRssBytes: null,
      outcome: "oom" as const,
      errorClass: "oom",
      toolVersion: "5.1",
      createdAt: Date.now(),
    };
    recordTelemetry(db, { ...baseRow, jobId: "prev-oom-1", residues: 120 });
    recordTelemetry(db, { ...baseRow, jobId: "prev-oom-2", residues: 100 });
    (q as any).costModels.noteRecorded("oom");
    await q.addJob("refused", "foldx", foldxData(), { ownerId: "u1", residues: 200 });
    q.resumeProcessing();
    await tick();

    expect((await q.getJob("refused"))?.status).toBe("failed");
    expect(parsedData(q, "refused")).not.toHaveProperty("wtPdb");
    expect(parsedData(q, "refused").mutation).toBe("AA1V");
  });

  it("leaves invalid JSON intact when failing a corrupt queued row", async () => {
    const q = makeQueue(async () => "ok", true);
    const db = (q as any).db as DatabaseSync;
    db.prepare(`
      INSERT INTO biophysical_jobs (id, type, data, status, created_at)
      VALUES ('corrupt-1', 'foldx', '{broken', 'queued', ?)
    `).run(Date.now() - 10);
    q.resumeProcessing();
    await tick();

    expect((await q.getJob("corrupt-1"))?.status).toBe("failed");
    expect(rawData(q, "corrupt-1")).toBe("{broken");
  });

  it("strips structure text on agent completion, cancel, and reaper, while keeping input on requeue", async () => {
    const q = makeQueue(() => new Promise(() => {}), false);
    // Use one blocker job to keep concurrency slot 1 busy; test queue has concurrency 2 so add two blockers.
    await q.addJob("blk1", "foldx", { mutation: "B1" }, { ownerId: "blk" });
    await q.addJob("blk2", "foldx", { mutation: "B2" }, { ownerId: "blk" });
    await tick();

    // Agent completion strips pdbText.
    await q.addJob("agent-ok", "p2rank", { pdbText: PDB, mutIndex: 2, targetChain: "A" }, { ownerId: "u1" });
    const claimed = q.claimForAgent({ agentId: "a1", userId: "u1" }, ["p2rank"], () => true, 60_000);
    expect(claimed?.id).toBe("agent-ok");
    const completed = q.completeAgentJob(
      "agent-ok",
      "a1",
      { status: "success" },
      { hostId: "agent:a1", hostClass: "agent/test", wallMs: 100, peakRssBytes: null, toolVersion: "2.4" },
    );
    expect(completed).toBe(true);
    expect(parsedData(q, "agent-ok")).not.toHaveProperty("pdbText");
    expect(parsedData(q, "agent-ok").mutIndex).toBe(2);

    // Agent hand-back keeps wtPdb.
    await q.addJob("agent-back", "foldx", foldxData(), { ownerId: "u2" });
    expect(q.claimForAgent({ agentId: "a2", userId: "u2" }, ["foldx"], () => true, 60_000)?.id).toBe("agent-back");
    expect(q.requeueAgentJobToServer("agent-back", "a2", {
      outcome: "requeued",
      telemetry: "failed",
      errorClass: "agent:tool_failed",
      host: { hostId: "agent:a2", hostClass: "agent/test", wallMs: 50, peakRssBytes: null, toolVersion: "5.1" },
    })).toBe(true);
    expect((await q.getJob("agent-back"))?.status).toBe("queued");
    expect(parsedData(q, "agent-back").wtPdb).toBe(PDB);

    // Lease expiry hand-back keeps wtPdb.
    await q.addJob("agent-lease", "foldx", foldxData(), { ownerId: "u3" });
    const t0 = Date.now();
    expect(q.claimForAgent({ agentId: "a3", userId: "u3" }, ["foldx"], () => true, 100, t0)?.id).toBe("agent-lease");
    expect(q.reapAgentLeases(t0 + 5_000)).toBeGreaterThanOrEqual(1);
    expect((await q.getJob("agent-lease"))?.status).toBe("queued");
    expect(parsedData(q, "agent-lease").wtPdb).toBe(PDB);

    // Cancel queued strips wtPdb.
    expect(q.cancelFor("agent-back", "u2", false)).toMatchObject({ ok: true, aborted: true });
    expect(parsedData(q, "agent-back")).not.toHaveProperty("wtPdb");
    expect(parsedData(q, "agent-back").mutation).toBe("AA1V");

    // Cancel running strips wtPdb.
    const db = (q as any).db as DatabaseSync;
    db.prepare("UPDATE biophysical_jobs SET data = ? WHERE id = 'blk1'").run(JSON.stringify(foldxData()));
    expect(q.cancelFor("blk1", "blk", false)).toMatchObject({ ok: true, aborted: true });
    expect(parsedData(q, "blk1")).not.toHaveProperty("wtPdb");

    // Reaper stale running and stale queued strip wtPdb.
    db.prepare("UPDATE biophysical_jobs SET data = ?, started_at = ? WHERE id = 'blk2'").run(JSON.stringify(foldxData()), 1);
    db.prepare("UPDATE biophysical_jobs SET created_at = ?, requeued_at = NULL WHERE id = 'agent-lease'").run(1);
    (q as any).reapStaleJobs();
    expect((await q.getJob("blk2"))?.status).toBe("failed");
    expect(parsedData(q, "blk2")).not.toHaveProperty("wtPdb");
    expect((await q.getJob("agent-lease"))?.status).toBe("failed");
    expect(parsedData(q, "agent-lease")).not.toHaveProperty("wtPdb");
  });

  it("keeps input on restart recovery", async () => {
    const q = makeQueue(async () => "ok", true);
    const db = (q as any).db as DatabaseSync;
    db.prepare(`
      INSERT INTO biophysical_jobs (id, type, data, status, created_at, started_at)
      VALUES ('interrupted', 'foldx', ?, 'running', ?, ?)
    `).run(JSON.stringify(foldxData()), Date.now() - 1000, Date.now() - 500);
    (q as any).recoverInterruptedJobs();
    expect((await q.getJob("interrupted"))?.status).toBe("queued");
    expect(parsedData(q, "interrupted").wtPdb).toBe(PDB);
  });
});

describe("metadata-first claimForAgent projection (R26-TRIM-01)", () => {
  it("omits data from the candidate scan, inlines job_watchers EXISTS, and caches statements via stmtFor", async () => {
    const q = makeQueue(async () => "ok", true);
    const enqueuePaused = async (id: string, type: "foldx" | "p2rank" = "foldx") => {
      (q as any).processingPaused = true;
      await q.addJob(id, type, foldxData({ wtPdb: PDB.repeat(200) }), { ownerId: "u1" });
      (q as any).processingPaused = false;
    };

    for (const id of ["j1", "j2", "j3", "j4", "j5"]) {
      await enqueuePaused(id);
    }
    (q as any).processingPaused = true;
    q.addWatcher("j1", "u2");
    (q as any).processingPaused = false;

    const prepareSpy = vi.spyOn((q as any).db, "prepare");
    // Exclude handback.ts helpers (`expireAgentGrace` and `setRouting`) so we measure `claimForAgent`'s own SQL preparations.
    const claimPreparedSqls = () =>
      prepareSpy.mock.calls
        .map(([s]) => String(s))
        .filter((s) => !s.includes("agent_retry_for AS agentId") && !s.includes("SET routing = ?"));

    const claimed = q.claimForAgent(
      { agentId: "a1", userId: "u1" },
      ["foldx"],
      (row) => !row.othersWatching && row.id === "j5",
      60_000,
    );
    expect(claimed?.id).toBe("j5");
    expect(claimed?.data.mutation).toBe("AA1V");

    const firstSqls = claimPreparedSqls();
    const scanSql = firstSqls.find((s) => /LIMIT\s+25\b/i.test(s));
    expect(scanSql).toBeDefined();
    expect(scanSql).not.toMatch(/(?:SELECT|,)\s*data\b/i);
    expect(scanSql).toMatch(/\bjson_valid\(data\)\s+AS\s+data_valid\b/i);
    expect(scanSql).toMatch(/EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+job_watchers\b/i);
    expect(firstSqls.filter((s) => /^\s*SELECT\s+1\s+FROM\s+job_watchers\b/i.test(s))).toHaveLength(0);

    // j1..j4 remain queued from the first scan, so `() => true` claims them in FIFO order.
    await enqueuePaused("j6");
    prepareSpy.mockClear();
    expect(q.claimForAgent({ agentId: "a1", userId: "u1" }, ["foldx"], () => true, 60_000)?.id).toBe("j1");
    expect(claimPreparedSqls()).toHaveLength(0);

    await enqueuePaused("j7");
    prepareSpy.mockClear();
    expect(q.claimForAgent({ agentId: "a1", userId: "u1" }, ["foldx", "foldx"], () => true, 60_000)?.id).toBe("j2");
    expect(claimPreparedSqls()).toHaveLength(0);

    await enqueuePaused("j8");
    prepareSpy.mockClear();
    expect(q.claimForAgent({ agentId: "a1", userId: "u1" }, ["foldx", "p2rank"], () => true, 60_000)?.id).toBe("j3");
    expect(claimPreparedSqls().length).toBeLessThanOrEqual(1);
    expect(claimPreparedSqls()[0]).toMatch(/LIMIT\s+25\b/i);
  });

  it("handles TOCTOU concurrent status changes and late watcher joins between metadata scan and point payload read", async () => {
    const q = makeQueue(async () => "ok", true);
    const db = (q as any).db as DatabaseSync;
    await q.addJob("j1", "foldx", foldxData(), { ownerId: "u1" });
    await q.addJob("j2", "foldx", foldxData(), { ownerId: "u1" });
    await q.addJob("j3", "foldx", foldxData(), { ownerId: "u1" });
    (q as any).processingPaused = false;

    const j2WatchStates: boolean[] = [];
    const claimed = q.claimForAgent(
      { agentId: "a1", userId: "u1" },
      ["foldx"],
      (row) => {
        if (row.id === "j1") {
          db.prepare("UPDATE biophysical_jobs SET status = 'failed' WHERE id = 'j1'").run();
          return true;
        }
        if (row.id === "j2") {
          j2WatchStates.push(row.othersWatching);
          if (!row.othersWatching) {
            q.addWatcher("j2", "u2");
            return true;
          }
          return false;
        }
        return !row.othersWatching;
      },
      60_000,
    );

    expect(claimed?.id).toBe("j3");
    expect(j2WatchStates).toEqual([false, true]);
    expect((await q.getJob("j1"))?.status).toBe("failed");
    expect((await q.getJob("j2"))?.status).toBe("queued");
    expect((await q.getJob("j3"))?.status).toBe("running");
  });

  it("fails corrupt JSON payloads before accept and handles TOCTOU corruption on point payload read", async () => {
    const q = makeQueue(async () => "ok", true);
    const db = (q as any).db as DatabaseSync;
    await q.addJob("corrupt-skip", "foldx", foldxData(), { ownerId: "u1" });
    await q.addJob("corrupt-take", "foldx", foldxData(), { ownerId: "u1" });
    await q.addJob("corrupt-toctou", "foldx", foldxData(), { ownerId: "u1" });
    await q.addJob("good-3", "foldx", foldxData(), { ownerId: "u1" });
    db.prepare("UPDATE biophysical_jobs SET data = '{broken' WHERE id IN ('corrupt-skip', 'corrupt-take')").run();
    (q as any).processingPaused = false;

    const seenByAccept: string[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let claimed: ReturnType<SQLiteQueue["claimForAgent"]>;
    try {
      claimed = q.claimForAgent(
        { agentId: "a1", userId: "u1" },
        ["foldx"],
        (row) => {
          seenByAccept.push(row.id);
          if (row.id === "corrupt-toctou") {
            db.prepare("UPDATE biophysical_jobs SET data = '{broken' WHERE id = 'corrupt-toctou'").run();
            return true;
          }
          return row.id !== "corrupt-skip";
        },
        60_000,
      );
    } finally {
      errSpy.mockRestore();
    }

    expect(claimed?.id).toBe("good-3");
    expect(claimed?.data.mutation).toBe("AA1V");
    expect(seenByAccept).toEqual(["corrupt-toctou", "good-3"]);

    for (const id of ["corrupt-skip", "corrupt-take", "corrupt-toctou"]) {
      const job = await q.getJob(id);
      expect(job?.status).toBe("failed");
      expect(job?.error).toBe("Corrupt job payload JSON");
      expect(rawData(q, id)).toBe("{broken");
    }

    const endings = db
      .prepare("SELECT job_id, outcome, error_class FROM job_telemetry WHERE job_id LIKE 'corrupt-%' ORDER BY job_id ASC")
      .all() as { job_id: string; outcome: string; error_class: string }[];
    expect(endings).toEqual([
      { job_id: "corrupt-skip", outcome: "failed", error_class: "corrupt-payload" },
      { job_id: "corrupt-take", outcome: "failed", error_class: "corrupt-payload" },
      { job_id: "corrupt-toctou", outcome: "failed", error_class: "corrupt-payload" },
    ]);
  });

  it("fails 25 corrupt non-JSON rows ahead of valid job #26, records corrupt-payload endings, and claims job #26 immediately", async () => {
    const q = makeQueue(async () => "ok", true);
    const db = (q as any).db as DatabaseSync;
    const corruptIds = Array.from({ length: 25 }, (_, i) => `corrupt-${String(i + 1).padStart(2, "0")}`);
    for (let i = 0; i < corruptIds.length; i++) {
      await q.addJob(corruptIds[i], "foldx", foldxData(), {
        ownerId: "u1",
        residues: i % 2 === 0 ? 9000 : 100,
      });
    }
    await q.addJob("job-26", "foldx", foldxData(), { ownerId: "u1", residues: 100 });
    db.prepare("UPDATE biophysical_jobs SET data = '{broken' WHERE id LIKE 'corrupt-%'").run();
    (q as any).processingPaused = false;

    const seenByAccept: string[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let claimed: ReturnType<SQLiteQueue["claimForAgent"]>;
    try {
      claimed = q.claimForAgent(
        { agentId: "a1", userId: "u1" },
        ["foldx"],
        (row) => {
          seenByAccept.push(row.id);
          return (row.residues ?? 0) <= 500;
        },
        60_000,
      );
    } finally {
      errSpy.mockRestore();
    }

    expect(claimed?.id).toBe("job-26");
    expect(claimed?.data.mutation).toBe("AA1V");
    expect(seenByAccept).toEqual(["job-26"]);

    for (const id of corruptIds) {
      const job = await q.getJob(id);
      expect(job?.status).toBe("failed");
      expect(job?.error).toBe("Corrupt job payload JSON");
      expect(rawData(q, id)).toBe("{broken");
    }

    const endings = db
      .prepare("SELECT job_id, outcome, error_class FROM job_telemetry WHERE job_id LIKE 'corrupt-%' ORDER BY job_id ASC")
      .all() as { job_id: string; outcome: string; error_class: string }[];
    expect(endings).toHaveLength(25);
    for (const ending of endings) {
      expect(ending).toMatchObject({ outcome: "failed", error_class: "corrupt-payload" });
    }
  });
});
