import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { SQLiteQueue } from "./biophysical-queue.ts";
import { tableProblems } from "./queue-invariants.fixture.ts";

/**
 * Two processes share the queue file during a deploy, and each SQL statement is atomic on its own, but
 * nothing stops the other process from writing between two statements of one function. These tests put
 * the other process's write at exactly that point. `formal/tla/JobQueue.tla` checks every such ordering;
 * its `JobQueue_BuggyCancelReadThenWrite.cfg` is the cancel case below.
 */

const files: string[] = [];
const queues: SQLiteQueue[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const q of queues.splice(0)) q.shutdown();
  for (const f of files.splice(0)) fs.rmSync(path.dirname(f), { recursive: true, force: true });
});

function twoProcesses(): [SQLiteQueue, SQLiteQueue] {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "queue-race-")), "jobs.db");
  files.push(file);
  const never = () => new Promise<never>(() => {});
  // The serving process, and the paused one that is draining but still answers requests.
  const active = new SQLiteQueue(file, 1, never, false);
  const draining = new SQLiteQueue(file, 1, never, true);
  queues.push(active, draining);
  return [active, draining];
}

/** Runs `write` once, just before `queue` prepares its `n`th SQL statement from now (1 = the next). */
function beforeStatement(queue: SQLiteQueue, n: number, write: () => void): void {
  const db = (queue as any).db;
  const prepare = db.prepare.bind(db);
  let seen = 0;
  db.prepare = (sql: string) => {
    if (++seen === n) {
      db.prepare = prepare;
      write();
    }
    return prepare(sql);
  };
}

describe("a cancel that races a paired computer's claim in the other process", () => {
  // The claim lands before the first, second or third statement of the cancel.
  it.each([1, 2, 3])("leaves no claim open on a failed job when the claim lands before statement %i (rule R7)", async (n) => {
    const [active, draining] = twoProcesses();
    await active.addJob("j1", "foldx", {}, { ownerId: "U1", placement: "agent:A1" });
    let claimed = false;
    beforeStatement(draining, n, () => {
      claimed = active.claimForAgent({ agentId: "A1", userId: "U1" }, ["foldx"], () => true, 60_000)?.id === "j1";
    });
    (draining as any).stopJob("j1", "Cancelled.");

    const db = (active as any).db;
    expect(db.prepare("SELECT status FROM biophysical_jobs WHERE id = 'j1'").get().status).toBe("failed");
    expect(db.prepare("SELECT outcome FROM agent_claims WHERE job_id = 'j1'").all()).toEqual(claimed ? [{ outcome: "cancelled" }] : []);
    expect(tableProblems(db, new Map())).toEqual([]);
  });
});

describe("a claim that races a cancel from the other process", () => {
  // The cancel lands before each of the claim's statements in turn.
  it.each([1, 2, 3, 4, 5])("leaves no claim open on a failed job when the cancel lands before statement %i (rule R7)", async (n) => {
    const [active, draining] = twoProcesses();
    await active.addJob("j1", "foldx", {}, { ownerId: "U1", placement: "agent:A1" });
    // A writer that finds the file locked waits for the lock in real life. Here both "processes" share
    // one thread, so the cancel cannot wait inside the hook: it fails at once and runs once the claim
    // has returned, which is the order the lock would give it.
    (draining as any).db.exec("PRAGMA busy_timeout = 0");
    let waitedForLock = false;
    beforeStatement(active, n, () => {
      try {
        (draining as any).stopJob("j1", "Cancelled.");
      } catch (err: any) {
        if (!/locked|busy/i.test(String(err?.message))) throw err;
        waitedForLock = true;
      }
    });
    active.claimForAgent({ agentId: "A1", userId: "U1" }, ["foldx"], () => true, 60_000);
    if (waitedForLock) (draining as any).stopJob("j1", "Cancelled.");

    const db = (active as any).db;
    expect(db.prepare("SELECT status FROM biophysical_jobs WHERE id = 'j1'").get().status).toBe("failed");
    expect(tableProblems(db, new Map())).toEqual([]);
  });
});

describe("a claim that races a lost lease in the other process", () => {
  // Without FoldX on the server the job is held and can be claimed again at once. The new claim lands
  // before each of the reaper's statements in turn, and must stay open.
  it.each([1, 2, 3, 4, 5, 6, 7, 8])("keeps a new claim open when it lands before statement %i (rule R7)", async (n) => {
    vi.stubEnv("FOLDX_BINARY", path.join(os.tmpdir(), "no-such-foldx"));
    const [active, draining] = twoProcesses();
    const claim = (leaseMs: number) => active.claimForAgent({ agentId: "A1", userId: "U1" }, ["foldx"], () => true, leaseMs);
    await active.addJob("j1", "foldx", {}, { ownerId: "U1" });
    expect(claim(-1)?.id).toBe("j1"); // a lease that has already run out
    (active as any).db.exec("PRAGMA busy_timeout = 0");
    beforeStatement(draining, n, () => {
      try {
        claim(60_000);
      } catch (err: any) {
        if (!/locked|busy/i.test(String(err?.message))) throw err;
      }
    });
    draining.reapAgentLeases();

    expect(tableProblems((active as any).db, new Map())).toEqual([]);
  });
});

describe("a cached result served as a finished job", () => {
  it("never replaces an existing row: a final row stays final (rule R5)", async () => {
    const [active] = twoProcesses();
    await active.addJob("j1", "p2rank", {}, { ownerId: "U1" });
    (active as any).stopJob("j1", "Cancelled.");

    expect(() => active.addCompletedJob("j1", "p2rank", {}, { pockets: [] })).toThrow();
    const row = (active as any).db.prepare("SELECT status, result FROM biophysical_jobs WHERE id = 'j1'").get();
    expect(row).toEqual({ status: "failed", result: null });
  });
});

/**
 * Runs `change` on `queue` and, before every SQL statement it prepares, lets `look` read the tables through
 * the other process's connection. Returns everything `look` found wrong: a change of several statements that is
 * one transaction is never seen half done.
 */
function problemsSeenDuring(queue: SQLiteQueue, look: () => string[], change: () => void): string[] {
  const seen: string[] = [];
  const db = (queue as any).db;
  const prepare = db.prepare.bind(db);
  db.prepare = (sql: string) => {
    seen.push(...look());
    return prepare(sql);
  };
  try {
    change();
  } finally {
    db.prepare = prepare;
  }
  return [...seen, ...look()];
}

const HOST = { hostId: "agent:A1", hostClass: "x64-native-8c-16g", wallMs: 1_000, peakRssBytes: null, toolVersion: null };

describe("a change of several statements, read by the other process while it is being written", () => {
  /** A P2Rank job that computer A1 is running, with a stage reported; its lease has already run out. */
  async function runningOnComputer() {
    const [active, draining] = twoProcesses();
    await active.addJob("j1", "p2rank", { phase: "modelling" }, { ownerId: "U1" });
    expect(active.claimForAgent({ agentId: "A1", userId: "U1" }, ["p2rank"], () => true, -1)?.id).toBe("j1");
    const db = (draining as any).db;
    const look = () => {
      const row = db.prepare("SELECT status, placement, routing, data FROM biophysical_jobs WHERE id = 'j1'").get();
      const handedBack = row.status === "queued" && row.placement === "server";
      const problems = tableProblems(db, new Map());
      if (handedBack && JSON.parse(row.routing ?? "{}").note !== "handed_back") problems.push("handed back without its reason");
      if (handedBack && JSON.parse(row.data).phase) problems.push("handed back with the last attempt's stage");
      return problems;
    };
    return { active, look };
  }

  it("a result from a computer ends the job and its claim together", async () => {
    const { active, look } = await runningOnComputer();
    expect(problemsSeenDuring(active, look, () => expect(active.completeAgentJob("j1", "A1", { pockets: [] }, HOST)).toBe(true))).toEqual([]);
    expect((await active.getJob("j1"))?.status).toBe("completed");
  });

  it("a computer giving the job back queues it, explains it and ends the claim together", async () => {
    const { active, look } = await runningOnComputer();
    const ending = { outcome: "failed", telemetry: "failed", errorClass: "agent:tool_failed", host: HOST } as const;
    expect(problemsSeenDuring(active, look, () => expect(active.requeueAgentJobToServer("j1", "A1", ending)).toBe(true))).toEqual([]);
    expect(await active.getJob("j1")).toMatchObject({ status: "queued", placement: "server" });
  });

  it("a lost lease queues the job, explains it and ends the claim together", async () => {
    const { active, look } = await runningOnComputer();
    expect(problemsSeenDuring(active, look, () => expect(active.reapAgentLeases()).toBe(1))).toEqual([]);
    expect(await active.getJob("j1")).toMatchObject({ status: "queued", placement: "server" });
  });

  it("a cancel ends the job, its claim and its watchers together", async () => {
    const { active, look } = await runningOnComputer();
    const db = (queues[1] as any).db;
    const lookAtWatchers = () => {
      const failed = db.prepare("SELECT 1 FROM biophysical_jobs WHERE id = 'j1' AND status = 'failed'").get();
      return [...look(), ...(failed && queues[1].watchersOf("j1").length > 0 ? ["cancelled, but still watched"] : [])];
    };
    expect(problemsSeenDuring(active, lookAtWatchers, () => expect(active.cancelFor("j1", "U1", false)).toMatchObject({ aborted: true }))).toEqual([]);
  });

  it("a claim records where the job runs together with the claim", async () => {
    const [active, draining] = twoProcesses();
    await active.addJob("j1", "p2rank", {}, { ownerId: "U1" });
    const db = (draining as any).db;
    const look = () => {
      const row = db.prepare("SELECT claimed_by, routing FROM biophysical_jobs WHERE id = 'j1'").get();
      const problems = tableProblems(db, new Map());
      if (row.claimed_by && JSON.parse(row.routing ?? "{}").host !== row.claimed_by) problems.push("claimed without a record of the computer");
      return problems;
    };
    expect(problemsSeenDuring(active, look, () => void active.claimForAgent({ agentId: "A1", userId: "U1" }, ["p2rank"], () => true, 60_000))).toEqual([]);
  });

  it("a wait that ends gives the job to the server and marks it companion-only together", async () => {
    vi.stubEnv("FOLDX_BINARY", path.join(os.tmpdir(), "no-such-foldx"));
    const [active, draining] = twoProcesses();
    await active.addJob("j1", "foldx", {}, { ownerId: "U1" });
    active.claimForAgent({ agentId: "A1", userId: "U1" }, ["foldx"], () => true, -1);
    expect(active.reapAgentLeases()).toBe(1); // held for the computer
    const db = (draining as any).db;
    const look = () => {
      const row = db.prepare("SELECT placement, json_extract(data, '$.companionOnly') AS only FROM biophysical_jobs WHERE id = 'j1'").get();
      return row.placement === "server" && !row.only ? ["the server's, but not companion-only"] : [];
    };
    expect(problemsSeenDuring(active, look, () => active.endAgentGrace("A1"))).toEqual([]);
    expect(await active.getJob("j1")).toMatchObject({ placement: "server", data: { companionOnly: true } });
  });

  it("recovery after a restart is one change", async () => {
    const { active, look } = await runningOnComputer();
    const file = files[files.length - 1];
    active.shutdown();
    const original = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "prepare")!.value as (sql: string) => StatementSync;
    const seen: string[] = [];
    let looking = false;
    vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (!looking) {
        looking = true;
        seen.push(...look());
        looking = false;
      }
      return original.call(this, sql);
    });
    const restarted = new SQLiteQueue(file, 1, () => new Promise<never>(() => {}));
    queues.push(restarted);
    expect([...seen, ...look()]).toEqual([]);
    expect(await restarted.getJob("j1")).toMatchObject({ status: "queued", placement: "server" });
  });
});

describe("someone joining a job (addWatcher)", () => {
  it("adds no watcher to a job that has finished", async () => {
    const [active] = twoProcesses();
    await active.addJob("j1", "p2rank", {}, { ownerId: "U1" });
    active.cancelFor("j1", "U1", false);
    active.addWatcher("j1", "U2");
    active.addWatcher("no-such-job", "U2");
    expect(active.watchersOf("j1")).toEqual([]);
    expect(active.watchersOf("no-such-job")).toEqual([]);
  });

  // The join lands before each of the cancel's statements in turn.
  it.each([1, 2, 3, 4, 5, 6])("is never cancelled along with the submitter when the join lands before statement %i", async (n) => {
    const [active, draining] = twoProcesses();
    await active.addJob("j1", "p2rank", {}, { ownerId: "U1" });
    (draining as any).db.exec("PRAGMA busy_timeout = 0");
    let joined = false;
    beforeStatement(active, n, () => {
      try {
        draining.addWatcher("j1", "U2");
        joined = draining.watchersOf("j1").includes("U2");
      } catch (err: any) {
        if (!/locked|busy/i.test(String(err?.message))) throw err;
      }
    });
    active.cancelFor("j1", "U1", false);
    expect((await active.getJob("j1"))?.status).toBe(joined ? "queued" : "failed");
    expect(active.watchersOf("j1")).toEqual(joined ? ["U2"] : []);
  });
});

describe("submitting a job (addJob)", () => {
  it("leaves no job behind when its first watcher cannot be written", async () => {
    const [active] = twoProcesses();
    (active as any).db.exec("DROP TABLE job_watchers");
    await expect(active.addJob("j1", "p2rank", {}, { ownerId: "U1" })).rejects.toThrow(/job_watchers/);
    expect(active.jobExists("j1")).toBe(false);
  });
});
