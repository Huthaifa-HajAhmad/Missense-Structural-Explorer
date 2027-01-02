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

it("computes single-pass queued poll summaries matching getQueuePosition and getEta", () => {
  vi.spyOn(Date, "now").mockReturnValue(12000);
  const { queue, db } = fixture();
  db.exec(`
    UPDATE biophysical_jobs SET placement='agent:a', routing='{"host":"agent:a","expectedMs":{"p50":2000,"p90":3000}}' WHERE id IN ('j3','j4');
    UPDATE biophysical_jobs SET agent_retry_until=99999, agent_retry_for='a' WHERE id='j7';
    UPDATE biophysical_jobs SET cost_estimate_ms=NULL WHERE id='j10';
    INSERT INTO biophysical_jobs (id,type,data,status,created_at,started_at,claimed_by,owner_id,routing)
    VALUES ('agent-running','foldx','{}','running',1,11000,'agent:a','v','{"host":"agent:a","expectedMs":{"p50":3000,"p90":4000}}');
  `);
  for (const id of ["j2", "j3", "j4", "j7", "j10", "running", "missing"]) {
    const summary = queue.getQueuedPollSummary(id);
    if (id === "missing") {
      expect(summary).toEqual({ queuedAhead: null, queuedEtaMs: null });
    } else if (id === "running") {
      expect(summary).toEqual({ queuedAhead: 0, queuedEtaMs: null });
    } else if (id === "j7") {
      // Held jobs are excluded from server start order.
      expect(summary).toEqual({ queuedAhead: null, queuedEtaMs: null });
    } else {
      expect(summary, id).toEqual({
        queuedAhead: queue.getQueuePosition(id),
        queuedEtaMs: queue.getEta(id)?.waitMs ?? null,
      });
    }
  }
  const spy = vi.spyOn(queue as unknown as { queuedInStartOrder: () => unknown[] }, "queuedInStartOrder");
  queue.getQueuedPollSummary("j2");
  expect(spy).toHaveBeenCalledTimes(1);
});

it("uses per-status owner caps and owner-excluding watcher EXCEPT in listFor with exact tie-breaking", () => {
  const { queue, db } = fixture();
  db.exec(`
    INSERT INTO biophysical_jobs (id,type,data,status,created_at,completed_at,owner_id)
    VALUES ('done-1','foldx','{}','completed',100,101,'u'),
           ('other-w','foldx','{}','failed',102,103,'other');
    INSERT INTO job_watchers VALUES ('done-1','u'), ('other-w','u');
  `);
  const queries = vi.spyOn(DatabaseSync.prototype, "prepare");
  const listed = queue.listFor("u", 2);
  expect(listed.map(j => j.id)).toEqual(["other-w", "done-1"]);
  const listSql = queries.mock.calls.map(([sql]) => sql).find(sql => sql.includes("ORDER BY created_at DESC"));
  expect(listSql).toContain("EXCEPT");
  expect(listSql).toContain("UNION");
  const returned = db.prepare(listSql!).all("u", "u", 25);
  expect(returned.every(row => !Object.hasOwn(row, "data") && !Object.hasOwn(row, "rid"))).toBe(true);
});

it("keeps queuedInStartOrder aligned with oldestOf across mixed priorities per owner", () => {
  const { queue, db } = fixture();
  db.exec("DELETE FROM biophysical_jobs;");
  db.exec(`
    INSERT INTO biophysical_jobs (id,type,data,status,created_at,owner_id,priority,cost_estimate_ms) VALUES
      ('a-old-low', 'foldx', '{}', 'queued', 1, 'a', -10, 1000),
      ('a-new-def', 'foldx', '{}', 'queued', 50, 'a', 0, 1000),
      ('b-mid-def', 'foldx', '{}', 'queued', 10, 'b', 0, 1000);
  `);
  const order = (queue as unknown as { queuedInStartOrder: () => Array<{ id: string }> }).queuedInStartOrder();
  // Owner 'a' has oldest remaining job at t=1 (even though it is priority -10), so 'a-new-def' beats 'b-mid-def'.
  expect(order.map(j => j.id)).toEqual(["a-new-def", "b-mid-def", "a-old-low"]);
});

it("batches offline placement releases without nesting holdForComputer transactions", async () => {
  vi.stubEnv("FOLDX_BINARY", "C:/nonexistent/foldx_missing_binary");
  const { queue, db } = fixture();
  db.exec("DELETE FROM biophysical_jobs;");
  await queue.addJob("fx-hold", "foldx", { wtPdb: "ATOM" }, { ownerId: "u1", placement: "agent:off" });
  await queue.addJob("fx-rel", "foldx", { wtPdb: "ATOM", companionOnly: true }, { ownerId: "u1", placement: "agent:off", placementPref: "server_only" });
  await queue.addJob("p2-rel", "p2rank", { pdbText: "ATOM" }, { ownerId: "u1", placement: "agent:off" });

  const released = queue.releasePlacementsOf(
    () => false,
    undefined,
    Date.now(),
    () => true,
  );
  expect(released).toBe(3);
  const rows = db.prepare("SELECT id, placement, agent_retry_until AS held FROM biophysical_jobs ORDER BY id").all() as Array<{ id: string; placement: string | null; held: number | null }>;
  expect(rows).toEqual([
    { id: "fx-hold", placement: null, held: expect.any(Number) },
    { id: "fx-rel", placement: null, held: null },
    { id: "p2-rel", placement: null, held: null },
  ]);
});

it("marks a FoldX job released to a server without FoldX as companion-only, until a computer claims it", async () => {
  vi.stubEnv("FOLDX_BINARY", "C:/nonexistent/foldx_missing_binary");
  const { queue, db } = fixture();
  db.exec("DELETE FROM biophysical_jobs;");
  await queue.addJob("fx", "foldx", { wtPdb: "ATOM" }, { ownerId: "u1", placement: "agent:off", costEstimateMs: 400_000 });
  await queue.addJob("p2", "p2rank", { pdbText: "ATOM" }, { ownerId: "u1", placement: "agent:off", costEstimateMs: 9_000 });
  expect(queue.releasePlacementsOf(() => false)).toBe(2);

  // Same marks as a hand-back, but still unplaced, so another computer of the owner may take it.
  expect(await queue.getJob("fx")).toMatchObject({
    placement: null, costEstimateMs: 15_000,
    data: { wtPdb: "ATOM", companionOnly: true, foldxUnavailableReason: "binary_missing" },
  });
  expect(await queue.getJob("p2")).toMatchObject({ placement: null, costEstimateMs: 9_000, data: { pdbText: "ATOM" } });

  // That computer does run FoldX, so the mark goes with the claim.
  queue.resumeProcessing();
  const claimed = queue.claimForAgent({ agentId: "a2", userId: "u1" }, ["foldx"], () => true, 60_000);
  expect(claimed?.data).toEqual({ wtPdb: "ATOM" });
  expect((await queue.getJob("fx"))?.data).toEqual({ wtPdb: "ATOM" });
});

it("keeps a computer's own run-time prediction when it claims the job again after an interruption", async () => {
  vi.stubEnv("FOLDX_BINARY", "C:/nonexistent/foldx_missing_binary");
  const { queue, db } = fixture();
  db.exec("DELETE FROM biophysical_jobs;");
  const expectedMs = { p50: 60_000, p90: 90_000 };
  const routing = { host: "agent:a" as const, computerName: "Lab PC", expectedMs, basis: "measured" as const, samples: 12, reasons: ["fast"], decidedAt: 1, note: null };
  await queue.addJob("fx", "foldx", { wtPdb: "ATOM" }, { ownerId: "u1", placement: "agent:a", routing });
  const claim = (agentId: string, leaseMs: number) => queue.claimForAgent({ agentId, userId: "u1", name: "Lab PC" }, ["foldx"], () => true, leaseMs)?.id;
  queue.resumeProcessing();
  expect(claim("a", -1)).toBe("fx");
  expect(queue.reapAgentLeases()).toBe(1); // held for the computer

  const shown = { where: "your_computer", expectedMs, basis: "measured", samples: 12 };
  expect(queue.listFor("u1")[0].runsOn).toMatchObject(shown);
  expect(claim("a", -1)).toBe("fx");
  expect(queue.listFor("u1")[0].runsOn).toMatchObject({ ...shown, started: true });
  const now = Date.now();
  expect(queue.agentLoad("a", now).runningCostMs).toBeGreaterThan(50_000);

  // Another computer is another prediction: the first one's time is never shown for it.
  expect(queue.reapAgentLeases()).toBe(1);
  expect(claim("b", 60_000)).toBe("fx");
  expect(queue.listFor("u1")[0].runsOn).toMatchObject({ where: "your_computer", started: true, expectedMs: null, samples: null });
});

it("reads job status without selecting data while enforcing R4 on missing or corrupt completed results", () => {
  const { queue, db } = fixture();
  db.exec(`
    INSERT INTO biophysical_jobs (id,type,data,status,result,created_at,completed_at)
    VALUES ('ok','p2rank','{"pdbText":"HEAVY"}','completed','{"score":1}',10,20),
           ('empty','p2rank','{"pdbText":"HEAVY"}','completed',NULL,10,20),
           ('bad','p2rank','{"pdbText":"HEAVY"}','completed','{bad',10,20);
  `);
  const queries = vi.spyOn(DatabaseSync.prototype, "prepare");
  const ok = queue.getJobStatusRecord("ok");
  const empty = queue.getJobStatusRecord("empty");
  const bad = queue.getJobStatusRecord("bad");
  expect(ok?.status).toBe("completed");
  expect(ok?.result).toEqual({ score: 1 });
  expect(empty?.status).toBe("failed");
  expect(bad?.status).toBe("failed");
  const sqls = queries.mock.calls.map(([sql]) => sql);
  expect(sqls.every(s => !s.includes("SELECT *"))).toBe(true);
});

it("falls back to valid data JSON when non-null poll_meta is malformed", () => {
  vi.stubEnv("BIOPHYSICAL_CONCURRENCY", "1");
  vi.spyOn(Date, "now").mockReturnValue(12000);
  const { queue, db } = fixture();
  db.exec("DELETE FROM biophysical_jobs; DELETE FROM job_watchers;");
  db.exec(`
    INSERT INTO biophysical_jobs (id,type,data,poll_meta,status,created_at,owner_id,cost_estimate_ms,started_at) VALUES
      ('bad-meta-tail','foldx','{"foldxUpdate":{"ddg":1.2}}','{bad','running',1,'v',5000,10000),
      ('bad-meta-active','foldx','{"mutation":"A1V"}','{bad','running',2,'v',2500,11000);
    INSERT INTO biophysical_jobs (id,type,data,status,created_at,owner_id,cost_estimate_ms) VALUES
      ('q-foldx','foldx','{}','queued',3,'u',1000);
  `);

  expect((queue as unknown as { serverFoldxCoresRunning(): number }).serverFoldxCoresRunning()).toBe(1);
  expect(queue.getQueuePosition("q-foldx")).toBe(1);
  expect(queue.getEta("q-foldx")).toEqual({ waitMs: 1500, runMs: 1000 });
  expect(queue.getQueuedPollSummary("q-foldx")).toEqual({ queuedAhead: 1, queuedEtaMs: 1500 });
  expect(queue.listFor("u", 10)).toMatchObject([
    { id: "q-foldx", queuedAhead: 1, etaMs: 1500 },
  ]);
});
