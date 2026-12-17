import { afterEach, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { SQLiteQueue } from "./biophysical-queue.ts";

const queues: SQLiteQueue[] = [];
afterEach(() => {
  for (const queue of queues.splice(0)) queue.shutdown();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function fixture() {
  const queue = new SQLiteQueue(":memory:", 2, async () => null, true);
  queues.push(queue);
  const db = (queue as unknown as { db: DatabaseSync }).db;
  db.exec(`
    WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<25)
    INSERT INTO biophysical_jobs (id,type,data,status,created_at,owner_id,cost_estimate_ms)
    SELECT 'j'||x, CASE WHEN x%2=0 THEN 'foldx' ELSE 'p2rank' END,
      '{}','queued',x,'u',1000 FROM n;
    INSERT INTO biophysical_jobs (id,type,data,status,created_at,owner_id,cost_estimate_ms,started_at)
    VALUES ('running','p2rank','{}','running',0,'v',5000,10000),
      ('tail','foldx','{"foldxUpdate":{}}','running',0,'v',5000,10000);
    INSERT INTO job_watchers VALUES ('j1','u'), ('j1','v');
  `);
  return { queue, db };
}

it("keeps job-list database reads constant as the number of queued rows grows", () => {
  const { queue } = fixture();
  const queries = vi.spyOn(DatabaseSync.prototype, "prepare");
  expect(queue.listFor("u", 1)).toHaveLength(1);
  const one = queries.mock.calls.length;
  queries.mockClear();
  expect(queue.listFor("u", 25)).toHaveLength(25);
  expect(queries.mock.calls.length).toBe(one);
  expect(queries.mock.calls.length).toBeLessThanOrEqual(8);
});

it("matches individual polls for server and computer jobs, including unknown estimates", () => {
  vi.spyOn(Date, "now").mockReturnValue(12000);
  const { queue, db } = fixture();
  db.exec(`
    UPDATE biophysical_jobs SET placement='agent:a', routing='{"host":"agent:a","expectedMs":{"p50":2000,"p90":3000}}' WHERE id IN ('j3','j4');
    UPDATE biophysical_jobs SET placement='agent:b' WHERE id IN ('j5','j6');
    UPDATE biophysical_jobs SET cost_estimate_ms=NULL WHERE id='j10';
    INSERT INTO biophysical_jobs (id,type,data,status,created_at,started_at,claimed_by,owner_id,routing)
    VALUES ('agent-running','foldx','{}','running',1,11000,'agent:a','v','{"host":"agent:a","expectedMs":{"p50":3000,"p90":4000}}');
  `);
  const listed = queue.listFor("u", 25);
  for (const job of listed) {
    expect(job.queuedAhead, job.id).toBe(queue.getQueuePosition(job.id));
    expect(job.etaMs, job.id).toBe(queue.getEta(job.id)?.waitMs);
    expect(job.hold, job.id).toBe(queue.holdFor(job.id));
  }
  expect(listed.find(job => job.id === "j1")?.watchers).toBe(2);
  const queries = vi.spyOn(DatabaseSync.prototype, "prepare");
  queue.listFor("u", 25);
  expect(queries.mock.calls.length).toBeLessThanOrEqual(8);
});

it("treats only lowercase agent: placements as computer jobs and reads them through the indexed prefix range", () => {
  const { queue, db } = fixture();
  db.exec(`INSERT INTO biophysical_jobs (id,type,data,status,created_at,owner_id,placement)
    VALUES ('upper','p2rank','{}','queued',99,'u','AGENT:a');`);
  const queries = vi.spyOn(DatabaseSync.prototype, "prepare");
  const listed = queue.listFor("u", 25);
  expect(listed.find(job => job.id === "upper")?.queuedAhead).toBe(null);
  const agentSql = queries.mock.calls.map(([sql]) => sql).find(sql => /agent:/.test(sql) && /ORDER BY priority/.test(sql));
  expect(agentSql).toBeDefined();
  const plan = (db.prepare(`EXPLAIN QUERY PLAN ${agentSql}`).all() as { detail: string }[]).map(row => row.detail).join("\n");
  expect(plan).toMatch(/SEARCH biophysical_jobs/);
  expect(plan).not.toMatch(/SCAN biophysical_jobs/);
  expect(plan).toMatch(/placement>\?/);
});

it("lists labels without transferring structure inputs from SQLite", () => {
  const { queue, db } = fixture();
  db.prepare("UPDATE biophysical_jobs SET data = ? WHERE id = 'j1'").run(JSON.stringify({ mutation: "R1W", pdbText: "A".repeat(1024 * 1024) }));
  const queries = vi.spyOn(DatabaseSync.prototype, "prepare");
  expect(queue.listFor("u", 25).find(j => j.id === "j1")?.label).toBe("R1W");
  const listQuery = queries.mock.calls.find(([sql]) => sql.includes("ORDER BY created_at DESC"));
  const returned = db.prepare(listQuery![0]).all("u", "u", 25);
  expect(returned.every(row => !Object.hasOwn(row, "data"))).toBe(true);
});

it("respects P2RANK_CONCURRENCY in queue-list snapshots and matches individual polls", () => {
  vi.stubEnv("P2RANK_CONCURRENCY", "1");
  vi.stubEnv("BIOPHYSICAL_CONCURRENCY", "1");
  vi.spyOn(Date, "now").mockReturnValue(12000);
  const { queue } = fixture();
  const listed = queue.listFor("u", 25);
  for (const job of listed) {
    expect(job.queuedAhead, job.id).toBe(queue.getQueuePosition(job.id));
    expect(job.etaMs, job.id).toBe(queue.getEta(job.id)?.waitMs);
  }
  const p2rankJobs = listed
    .filter((j) => j.type === "p2rank" && j.status === "queued")
    .sort((a, b) => (a.queuedAhead ?? 0) - (b.queuedAhead ?? 0));
  expect(p2rankJobs[0]?.queuedAhead).toBe(1);
  expect(p2rankJobs[0]?.etaMs).toBe(3000);
  expect(p2rankJobs[1]?.queuedAhead).toBe(2);
  expect(p2rankJobs[1]?.etaMs).toBe(4000);
});
