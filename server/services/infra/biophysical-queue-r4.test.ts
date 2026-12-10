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
