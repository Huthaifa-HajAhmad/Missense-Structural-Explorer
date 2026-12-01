import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { accountsDb, closeAccountsDb, deleteExpiredPairingCodes } from "../../auth/store.ts";
import { SQLiteQueue } from "./biophysical-queue.ts";
import { ensureTelemetryTable } from "./compute-telemetry.ts";
import { migrateLiteratureSchema } from "../llm/literature-rag.ts";

const databases: DatabaseSync[] = [];
const queues: SQLiteQueue[] = [];
const directories: string[] = [];
afterEach(() => {
  closeAccountsDb();
  for (const queue of queues.splice(0)) queue.shutdown();
  for (const db of databases.splice(0)) db.close();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function plan(db: DatabaseSync, sql: string, ...values: SQLInputValue[]): string {
  return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values) as { detail: string }[])
    .map(row => row.detail).join("\n");
}

function scratchPath(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "query-indexes-"));
  directories.push(dir);
  return path.join(dir, "test.sqlite");
}

describe("account query plans on existing databases", () => {
  it.each([
    ["invite replacement", "DELETE FROM invites WHERE email = ? AND used_at IS NULL", ["a@example.org"], /SEARCH invites .*\(email=\?\)/],
    ["pending invites", "SELECT token_hash FROM invites WHERE used_at IS NULL AND expires_at > ? ORDER BY expires_at DESC", [100], /SEARCH invites .*\(expires_at>\?\)/],
    ["reset replacement", "DELETE FROM password_resets WHERE user_id = ? AND used_at IS NULL", ["u"], /SEARCH password_resets .*\(user_id=\?\)/],
    ["pairing replacement", "DELETE FROM agent_pairing_codes WHERE user_id = ? AND used_at IS NULL", ["u"], /SEARCH agent_pairing_codes .*\(user_id=\?\)/],
    ["session cleanup", "DELETE FROM sessions WHERE expires_at <= ? OR last_seen <= ?", [100, 50], /MULTI-INDEX OR/],
  ] as const)("uses selective indexes for %s after reopening", (_name, sql, values, expected) => {
    vi.stubEnv("ACCOUNTS_DB_PATH", scratchPath());
    const db = accountsDb();
    db.exec("INSERT INTO users (id,email,display_name,role,created_at) VALUES ('u','a@example.org','A','admin',1)");
    db.exec("INSERT INTO sessions VALUES ('s','u',1,1000,900,NULL,NULL)");
    closeAccountsDb();
    const reopened = accountsDb();
    expect(reopened.prepare("SELECT count(*) AS n FROM sessions").get()).toEqual({ n: 1 });
    const detail = plan(reopened, sql, ...values);
    expect(detail).toMatch(expected);
    expect(detail).not.toMatch(/USE TEMP B-TREE/);
  });
});

it("cleans expired and used pairing codes without scanning live codes", () => {
  vi.stubEnv("ACCOUNTS_DB_PATH", ":memory:");
  const db = accountsDb();
  db.exec(`
    INSERT INTO users (id,email,display_name,role,created_at) VALUES ('u','a@example.org','A','admin',1);
    INSERT INTO agent_pairing_codes VALUES ('live','u',200,NULL), ('expired','u',100,NULL),
      ('used','u',200,0), ('both','u',100,50);
  `);
  const queries = vi.spyOn(db, "prepare");
  deleteExpiredPairingCodes(100);
  const deletes = queries.mock.calls.map(([sql]) => sql).filter(sql => sql.startsWith("DELETE"));
  queries.mockRestore();
  expect(db.prepare("SELECT code_hash FROM agent_pairing_codes").all()).toEqual([{ code_hash: "live" }]);
  expect(deletes.length).toBeGreaterThan(0);
  for (const sql of deletes) {
    expect(plan(db, sql, ...(sql.includes("?") ? [100] : []))).not.toMatch(/SCAN agent_pairing_codes/);
  }
});

describe("queue query plans on existing databases", () => {
  it.each([
    ["running on a computer", "SELECT count(*) FROM biophysical_jobs WHERE status = 'running' AND claimed_by = ?", ["agent:a"], /SEARCH biophysical_jobs .*\(status=\? AND claimed_by=\?\)/],
    ["computer wait order", "SELECT id, routing FROM biophysical_jobs WHERE status = 'queued' AND placement = ? ORDER BY priority DESC, created_at ASC, rowid ASC", ["agent:a"], /SEARCH biophysical_jobs .*\(status=\? AND placement=\?\)/],
    ["finished job cleanup", "DELETE FROM biophysical_jobs WHERE status IN ('completed','failed') AND coalesce(completed_at,created_at) < ?", [100], /SEARCH biophysical_jobs .*<expr></],
    ["claim cleanup", "DELETE FROM agent_claims WHERE claimed_at < ?", [100], /SEARCH agent_claims .*\(claimed_at<\?\)/],
  ] as const)("uses selective indexes for %s after reopening", async (_name, sql, values, expected) => {
    const target = scratchPath();
    const first = new SQLiteQueue(target, 1, async () => null, true);
    await first.addJob("kept", "foldx", {}, { ownerId: "u" });
    first.shutdown();
    const queue = new SQLiteQueue(target, 1, async () => null, true);
    queues.push(queue);
    expect((await queue.getJob("kept"))?.id).toBe("kept");
    const db = new DatabaseSync(target);
    databases.push(db);
    const detail = plan(db, sql, ...values);
    expect(detail).toMatch(expected);
    expect(detail).not.toMatch(/USE TEMP B-TREE/);
  });
});

it("reads recent telemetry in order and selects expired rows without sorting or table scans", () => {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  ensureTelemetryTable(db);
  db.exec("INSERT INTO job_telemetry (job_id,type,host_id,host_class,residues,outcome,created_at) VALUES ('j','foldx','server','test',10,'completed',200)");
  ensureTelemetryTable(db);
  expect(plan(db, "SELECT type FROM job_telemetry WHERE residues > 0 AND outcome != 'cancelled' AND (outcome != 'oom' OR created_at >= ?) ORDER BY created_at DESC LIMIT ?", 100, 50))
    .not.toMatch(/USE TEMP B-TREE/);
  expect(plan(db, "DELETE FROM job_telemetry WHERE created_at < ?", 100))
    .toMatch(/SEARCH job_telemetry .*\(created_at<\?\)/);
});

it("finds literature membership by paper before backfilling existing rows", () => {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  db.exec(`
    CREATE TABLE literature_abstracts (id TEXT PRIMARY KEY, gene TEXT, created_at INTEGER);
    CREATE TABLE literature_query_members (cache_key TEXT, paper_id TEXT NOT NULL, added_at INTEGER, PRIMARY KEY(cache_key,paper_id));
    INSERT INTO literature_abstracts VALUES ('1','PAH',1), ('2','BRAF',2);
    INSERT INTO literature_query_members VALUES ('custom','2',2);
  `);
  migrateLiteratureSchema(db);
  migrateLiteratureSchema(db);
  expect(db.prepare("SELECT cache_key, paper_id FROM literature_query_members ORDER BY paper_id").all())
    .toEqual([{ cache_key: "PAH", paper_id: "1" }, { cache_key: "custom", paper_id: "2" }]);
  const detail = plan(db, "SELECT id FROM literature_abstracts a WHERE NOT EXISTS (SELECT 1 FROM literature_query_members m WHERE m.paper_id = a.id)");
  expect(detail).toMatch(/SEARCH m .*\(paper_id=\?\)/);
  expect(detail).not.toMatch(/SCAN m\b/);
});

// These two stores keep their connection private. Execute their actual schema SQL in a scratch
// database to check the expiry query without changing the process mode or opening an app database.
it.each([
  ["landscape_data", "../prediction/landscape.ts"],
  ["inflight_prewarms", "../../routes/state.ts"],
])("selects expired %s rows through an index, including on an existing table", (table, relativeFile) => {
  const source = readFileSync(new URL(relativeFile, import.meta.url), "utf8");
  const schema = [...source.matchAll(/\.exec\(`([^`]+)`\)/g)]
    .map(match => match[1]).find(sql => sql.includes(`CREATE TABLE IF NOT EXISTS ${table}`));
  if (!schema) throw new Error(`Missing schema for ${table}`);
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  db.exec(schema);
  db.prepare(`INSERT INTO ${table} (key, expires_at${table === "landscape_data" ? ", data" : ""}) VALUES ('kept', 200${table === "landscape_data" ? ", '{}'" : ""})`).run();
  db.exec(schema);
  expect(plan(db, `DELETE FROM ${table} WHERE expires_at < ?`, 100))
    .toMatch(new RegExp(`SEARCH ${table} .*\\(expires_at<\\?\\)`));
  expect(db.prepare(`SELECT key FROM ${table}`).all()).toEqual([{ key: "kept" }]);
});
