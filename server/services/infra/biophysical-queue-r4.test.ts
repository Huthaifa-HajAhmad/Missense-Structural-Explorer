import fs from "fs";
import os from "os";
import path from "path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { SQLiteQueue } from "./biophysical-queue.ts";

describe("SQLiteQueue Invariant R4 on corrupt or missing completed result JSON", () => {
  it("degrades a completed row with corrupt or empty result JSON to failed instead of returning status=completed with result=undefined", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mse-queue-r4-"));
    const dbFile = path.join(dir, "queue.sqlite");
    const queue = new SQLiteQueue(dbFile, 1, async () => ({ status: "success" }), true);

    try {
      const rawDb = new DatabaseSync(dbFile);
      try {
        const now = Date.now();
        rawDb
          .prepare(
            `INSERT INTO biophysical_jobs (id, type, data, status, result, created_at, started_at, completed_at)
             VALUES (?, ?, ?, 'completed', ?, ?, ?, ?)`,
          )
          .run("corrupt-job", "foldx", "{}", "{not-valid-json", now - 1000, now - 500, now);
        rawDb
          .prepare(
            `INSERT INTO biophysical_jobs (id, type, data, status, result, created_at, started_at, completed_at)
             VALUES (?, ?, ?, 'completed', NULL, ?, ?, ?)`,
          )
          .run("empty-result-job", "foldx", "{}", now - 1000, now - 500, now);
      } finally {
        rawDb.close();
      }

      const corrupt = await queue.getJob("corrupt-job");
      expect(corrupt?.status).toBe("failed");
      expect(corrupt?.result).toBeUndefined();
      expect(corrupt?.error).toContain("corrupt");

      const empty = await queue.getJob("empty-result-job");
      expect(empty?.status).toBe("failed");
      expect(empty?.result).toBeUndefined();
      expect(empty?.error).toContain("missing");
    } finally {
      queue.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("SQLiteQueue.getPocketPollSnapshot", () => {
  it("projects status, result, error, and runsOn without parsing data and omits empty result/error", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mse-pocket-poll-"));
    const dbFile = path.join(dir, "queue.sqlite");
    const queue = new SQLiteQueue(dbFile, 1, async () => ({ status: "success" }), true);

    try {
      const rawDb = new DatabaseSync(dbFile);
      try {
        const now = Date.now();
        const bigData = JSON.stringify({ pdbText: "A".repeat(1_100_000) });
        const insert = rawDb.prepare(
          `INSERT INTO biophysical_jobs (id, type, data, status, result, error, created_at, started_at, completed_at)
           VALUES (?, 'p2rank', ?, ?, ?, ?, ?, ?, ?)`,
        );
        insert.run("running-corrupt-data", "{corrupt-unparseable-data", "running", null, null, now - 1000, now - 500, null);
        insert.run("running-1mb-data", bigData, "running", "", "", now - 1000, now - 500, null);
        insert.run(
          "completed-ok",
          "{corrupt-unparseable-data",
          "completed",
          JSON.stringify({ pocketScore: 0.91, pockets: [{ rank: 1 }] }),
          null,
          now - 2000,
          now - 1000,
          now,
        );
        insert.run("failed-err", "{}", "failed", null, "P2Rank failed", now - 2000, now - 1000, now);
      } finally {
        rawDb.close();
      }

      const originalParse = JSON.parse;
      let parseCalls = 0;
      JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
        parseCalls += 1;
        return originalParse(...args);
      }) as typeof JSON.parse;

      let runningCorrupt: ReturnType<SQLiteQueue["getPocketPollSnapshot"]>;
      let runningBig: ReturnType<SQLiteQueue["getPocketPollSnapshot"]>;
      try {
        runningCorrupt = queue.getPocketPollSnapshot("running-corrupt-data", null);
        runningBig = queue.getPocketPollSnapshot("running-1mb-data", null);
      } finally {
        JSON.parse = originalParse;
      }

      expect(parseCalls).toBe(0);
      expect(runningCorrupt).toEqual({
        status: "running",
        result: undefined,
        error: undefined,
        runsOn: null,
      });
      expect(JSON.stringify(runningCorrupt)).not.toContain('"result"');
      expect(JSON.stringify(runningCorrupt)).not.toContain('"error"');

      expect(runningBig).toEqual({
        status: "running",
        result: undefined,
        error: undefined,
        runsOn: null,
      });
      expect(JSON.stringify(runningBig)).not.toContain('"result"');
      expect(JSON.stringify(runningBig)).not.toContain('"error"');

      expect(queue.getPocketPollSnapshot("completed-ok", null)).toEqual({
        status: "completed",
        result: { pocketScore: 0.91, pockets: [{ rank: 1 }] },
        error: undefined,
        runsOn: null,
      });
      expect(queue.getPocketPollSnapshot("failed-err", null)).toEqual({
        status: "failed",
        result: undefined,
        error: "P2Rank failed",
        runsOn: null,
      });
      expect(queue.getPocketPollSnapshot("missing-job-id", "user-1")).toBeNull();
    } finally {
      queue.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces Queue Invariant R4 identically to getJob for missing, empty, and corrupt completed results", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mse-pocket-poll-r4-"));
    const dbFile = path.join(dir, "queue.sqlite");
    const queue = new SQLiteQueue(dbFile, 1, async () => ({ status: "success" }), true);

    try {
      const rawDb = new DatabaseSync(dbFile);
      try {
        const now = Date.now();
        const insert = rawDb.prepare(
          `INSERT INTO biophysical_jobs (id, type, data, status, result, error, created_at, started_at, completed_at)
           VALUES (?, 'p2rank', '{}', 'completed', ?, NULL, ?, ?, ?)`,
        );
        insert.run("r4-null", null, now - 1000, now - 500, now);
        insert.run("r4-empty", "", now - 1000, now - 500, now);
        insert.run("r4-corrupt", "{not-valid-json", now - 1000, now - 500, now);
      } finally {
        rawDb.close();
      }

      for (const id of ["r4-null", "r4-empty", "r4-corrupt"]) {
        const snap = queue.getPocketPollSnapshot(id, null);
        const full = await queue.getJob(id);
        expect(snap?.status).toBe("failed");
        expect(snap?.result).toBeUndefined();
        expect(snap?.error).toMatch(/missing|corrupt/);
        expect(snap?.status).toBe(full?.status);
        expect(snap?.result).toBe(full?.result);
        expect(snap?.error).toBe(full?.error);
      }
    } finally {
      queue.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("matches queue.runsOn owner-privacy semantics across owner, non-owner, and null viewerId", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mse-pocket-poll-runs-"));
    const dbFile = path.join(dir, "queue.sqlite");
    const queue = new SQLiteQueue(dbFile, 1, async () => ({ status: "success" }), true);

    try {
      const rawDb = new DatabaseSync(dbFile);
      try {
        const now = Date.now();
        const agentRouting = JSON.stringify({
          host: "agent:a1",
          computerName: "Lab Rig",
          expectedMs: { p50: 3200, p90: 5100 },
          basis: "measured",
          samples: 8,
          reasons: ["Faster on your paired computer."],
          decidedAt: now - 1000,
          note: null,
        });
        const serverHandbackRouting = JSON.stringify({
          host: "server",
          computerName: null,
          expectedMs: null,
          basis: null,
          samples: null,
          reasons: ["Server picked up the job."],
          decidedAt: now - 500,
          note: "handed_back",
        });
        const insert = rawDb.prepare(
          `INSERT INTO biophysical_jobs (id, type, data, status, result, error, owner_id, claimed_by, placement, routing, created_at, started_at, completed_at)
           VALUES (?, 'p2rank', '{}', ?, ?, NULL, 'owner-1', ?, ?, ?, ?, ?, ?)`,
        );
        insert.run("queued-agent", "queued", null, null, "agent:a1", agentRouting, now - 1000, null, null);
        insert.run("running-agent", "running", null, "agent:a1", "agent:a1", agentRouting, now - 1000, now - 500, null);
        insert.run(
          "completed-handback",
          "completed",
          JSON.stringify({ pocketScore: 0.77 }),
          null,
          "server",
          serverHandbackRouting,
          now - 2000,
          now - 1000,
          now,
        );
      } finally {
        rawDb.close();
      }

      for (const id of ["queued-agent", "running-agent", "completed-handback"]) {
        for (const viewerId of ["owner-1", "other-user", null]) {
          expect(queue.getPocketPollSnapshot(id, viewerId)?.runsOn).toEqual(queue.runsOn(id, viewerId));
        }
      }

      expect(queue.getPocketPollSnapshot("running-agent", "owner-1")?.runsOn).toMatchObject({
        where: "your_computer",
        computerName: "Lab Rig",
        started: true,
        expectedMs: { p50: 3200, p90: 5100 },
        reasons: ["Faster on your paired computer."],
      });
      for (const viewerId of ["other-user", null] as const) {
        expect(queue.getPocketPollSnapshot("running-agent", viewerId)?.runsOn).toMatchObject({
          where: "teammate_computer",
          computerName: null,
          expectedMs: null,
          reasons: [],
        });
      }
    } finally {
      queue.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Invariant R4 in the poll snapshot and the jobs list", () => {
  it("reports a completed row without a readable result as failed, with the same words as getJob", async () => {
    const queue = new SQLiteQueue(":memory:", 1, async () => null, true);
    try {
      const db = (queue as unknown as { db: DatabaseSync }).db;
      const insert = db.prepare(
        `INSERT INTO biophysical_jobs (id, type, data, status, result, created_at, started_at, completed_at, owner_id)
         VALUES (?, 'foldx', '{}', ?, ?, 1, 2, 3, 'u')`,
      );
      insert.run("ok", "completed", '{"ddG":1.5}');
      insert.run("null-json", "completed", "null");
      insert.run("corrupt", "completed", "{not-valid-json");
      insert.run("missing", "completed", null);
      insert.run("blank", "completed", "");
      insert.run("failed", "failed", null);

      const listed = new Map(queue.listFor("u").map((j) => [j.id, j]));
      for (const id of ["ok", "null-json", "corrupt", "missing", "blank", "failed"]) {
        const job = (await queue.getJob(id))!;
        const expected = { status: job.status, error: job.error };
        expect(queue.getJobPollSnapshot(id), id).toMatchObject(expected);
        expect(listed.get(id), id).toMatchObject(expected);
      }
      expect(listed.get("ok")).toMatchObject({ status: "completed", error: undefined });
      expect(listed.get("corrupt")).toMatchObject({ status: "failed", error: "Stored job result JSON was corrupt" });
      expect(listed.get("missing")).toMatchObject({ status: "failed", error: "Completed job row was missing its result payload" });
    } finally {
      queue.shutdown();
    }
  });
});
