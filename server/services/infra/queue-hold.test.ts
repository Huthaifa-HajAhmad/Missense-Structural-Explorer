import { describe, it, expect, vi, afterEach } from "vitest";
import type { DatabaseSync } from "node:sqlite";

// The queue's memory floor is 0 under NODE_ENV=test, so a reading below zero is what holds it here.
const freeRam = vi.hoisted(() => ({ bytes: -1 }));
vi.mock("./host-probe.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./host-probe.ts")>()),
  freeRamBytes: () => freeRam.bytes,
}));

import { SQLiteQueue } from "./biophysical-queue.ts";

const tick = (ms = 150) => new Promise((r) => setTimeout(r, ms));
const open: SQLiteQueue[] = [];
afterEach(() => {
  while (open.length) open.pop()!.shutdown();
  vi.useRealTimers();
  freeRam.bytes = -1;
});

describe("queue hold", () => {
  it("says it is held for memory while it cannot start jobs, and clears that once it can", async () => {
    const started: string[] = [];
    const q = new SQLiteQueue(":memory:", 2, async (_t, data) => { started.push(data.name); return "ok"; });
    open.push(q);
    await q.addJob("a", "foldx", { name: "a" }, { ownerId: "X" });
    await tick();
    expect(started).toEqual([]);
    expect(q.getHold()).toBe("memory");
    expect(q.listFor("X")[0].hold).toBe("memory");
    expect(q.holdFor("a")).toBe("memory");

    freeRam.bytes = 8 * 1024 ** 3;
    await tick(2_300);
    expect(started).toEqual(["a"]);
    expect(q.getHold()).toBeNull();
  });

  it("checks memory before loading job data, backs off 2000 ms, and logs hold start and end once", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const q = new SQLiteQueue(":memory:", 2, async () => "ok");
      open.push(q);
      const db = (q as any).db as DatabaseSync;
      const seenSql: string[] = [];
      const origPrepare = db.prepare.bind(db);
      vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
        seenSql.push(sql);
        return origPrepare(sql);
      }) as typeof db.prepare);

      await q.addJob("m1", "foldx", { name: "m1", wtPdb: "ATOM".repeat(100) }, { ownerId: "X" });
      seenSql.length = 0;

      // First scheduler run enters memory hold.
      await vi.advanceTimersByTimeAsync(60);
      expect(q.getHold()).toBe("memory");
      expect(seenSql.some((s) => /SELECT\s+\*\s+FROM\s+biophysical_jobs/i.test(s))).toBe(false);
      expect(seenSql.some((s) => /SELECT\s+j\.\*\s+FROM\s+biophysical_jobs/i.test(s))).toBe(false);
      expect(warn.mock.calls.filter(([m]) => String(m).includes("High memory pressure"))).toHaveLength(1);

      // Should not retry at 50 ms intervals; wait 2000 ms between checks.
      const beforeWait = seenSql.length;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(seenSql.length).toBe(beforeWait);

      // Next check at 2000 ms stays held without repeating the warning.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(q.getHold()).toBe("memory");
      expect(warn.mock.calls.filter(([m]) => String(m).includes("High memory pressure"))).toHaveLength(1);

      // Once memory recovers, the next check clears the hold, logs once, and loads the row.
      freeRam.bytes = 8 * 1024 ** 3;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(q.getHold()).toBeNull();
      expect(info.mock.calls.filter(([m]) => String(m).toLowerCase().includes("memory"))).toHaveLength(1);
      expect(seenSql.some((s) => /SELECT\s+\*\s+FROM\s+biophysical_jobs\s+WHERE\s+id\s*=/i.test(s))).toBe(true);
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it("selects only the job id in the sorted pickNext query while preserving order", async () => {
    const q = new SQLiteQueue(":memory:", 1, async () => "ok", true);
    open.push(q);
    await q.addJob("low", "foldx", { wtPdb: "A".repeat(200) }, { ownerId: "A", priority: 0 });
    await q.addJob("high", "foldx", { wtPdb: "B".repeat(200) }, { ownerId: "B", priority: 10 });

    const db = (q as any).db as DatabaseSync;
    const sqls: string[] = [];
    const origPrepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      sqls.push(sql);
      return origPrepare(sql);
    }) as typeof db.prepare);

    const picked = (q as any).pickNext(false, false);
    expect(picked).toEqual({ id: "high" });
    expect(sqls).toHaveLength(1);
    expect(sqls[0]).toMatch(/SELECT\s+j\.id\s+FROM\s+biophysical_jobs\s+j/i);
    expect(sqls[0]).not.toMatch(/SELECT\s+j\.\*/i);
  });

  it("is not held, and does not warn, when there is nothing waiting to start", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const q = new SQLiteQueue(":memory:", 2, async () => "ok");
      open.push(q);
      await tick(1_300);
      expect(q.getHold()).toBeNull();
      expect(warn.mock.calls.some(([m]) => String(m).includes("High memory pressure"))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it("gives a queued job the same position in the jobs list as in its own poll", async () => {
    freeRam.bytes = 8 * 1024 ** 3;
    const previous = process.env.BIOPHYSICAL_CONCURRENCY;
    process.env.BIOPHYSICAL_CONCURRENCY = "1";
    try {
      const release: Array<() => void> = [];
      const q = new SQLiteQueue(":memory:", 2, () => new Promise((resolve) => release.push(() => resolve("ok"))));
      open.push(q);
      await q.addJob("f1", "foldx", { name: "f1" }, { ownerId: "A" });
      await q.addJob("p1", "p2rank", { name: "p1" }, { ownerId: "B" });
      await tick();
      await q.addJob("f2", "foldx", { name: "f2" }, { ownerId: "X" });
      const listed = q.listFor("X").find((j) => j.id === "f2")!;
      expect(listed.queuedAhead).toBe(q.getQueuePosition("f2"));
      expect(listed.queuedAhead).toBe(1);
      release.forEach((r) => r());
    } finally {
      if (previous === undefined) delete process.env.BIOPHYSICAL_CONCURRENCY;
      else process.env.BIOPHYSICAL_CONCURRENCY = previous;
    }
  });
});
