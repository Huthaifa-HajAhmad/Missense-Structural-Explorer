import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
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
