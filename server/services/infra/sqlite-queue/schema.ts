/** The job tables, their added columns, triggers and indexes. */
import type { DatabaseSync } from "node:sqlite";
import { LEGACY_OWNER } from "../queue-owners.ts";
import { ensureTriggerSql } from "../queue-label-migration.ts";

export function createJobsTable(db: DatabaseSync): void {
  db.exec(`
      CREATE TABLE IF NOT EXISTS biophysical_jobs (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        data TEXT NOT NULL,
        status TEXT NOT NULL,
        result TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        completed_at INTEGER
      );
    `);
}

/**
 * Additive migration. `CREATE TABLE IF NOT EXISTS` never adds a column to a table that already
 * exists, so a database written by an earlier version gets each column here, once. Existing rows
 * take the column default, which is what makes them `legacy` rather than ownerless.
 */
export function migrateOwnership(db: DatabaseSync, options?: { paused?: boolean }): void {
  const paused = options?.paused ?? false;
  const have = new Set((db.prepare("PRAGMA table_info(biophysical_jobs)").all() as any[]).map(c => c.name));
  const add = (name: string, ddl: string) => {
    if (!have.has(name)) db.exec(`ALTER TABLE biophysical_jobs ADD COLUMN ${name} ${ddl}`);
  };
  add("owner_id", `TEXT NOT NULL DEFAULT '${LEGACY_OWNER}'`);
  add("priority", "INTEGER NOT NULL DEFAULT 0");
  add("cost_estimate_ms", "INTEGER");
  add("placement", "TEXT");
  add("lease_expires_at", "INTEGER");
  add("claimed_by", "TEXT");
  add("residues", "INTEGER");
  // When a job last went back to waiting after a paired computer gave it up (WP-F). The stale-queued
  // reaper measures the wait from here, not from submission: a computer takes a job only while the
  // server is busy, so on hand-back the server usually still is, and the original clock may be spent.
  add("requeued_at", "INTEGER");
  // A FoldX job held for an interrupted computer: until when, and for which computer.
  add("agent_retry_until", "INTEGER");
  add("agent_retry_for", "TEXT");
  // The submitter's placement preference: a "server only" job is never held for a computer.
  add("placement_pref", "TEXT");
  add("repaired", "INTEGER");
  // Live routing (WP-G2): the placement decision, as a `RoutingRecord` JSON, shown to the job's owner.
  add("routing", "TEXT");
  // Compact JSON projection of small poll/progress metadata (~200 bytes) kept in sync via
  // triggers on `biophysical_jobs.data` so `/foldx-job/:jobId` never scans multi-MB `wtPdb` blobs.
  add("poll_meta", "TEXT");
  const pollMetaExpr = `CASE WHEN json_valid(NEW.data) THEN json_object(
      'phase', json_extract(NEW.data, '$.phase'),
      'phaseAt', json_extract(NEW.data, '$.phaseAt'),
      'mutation', json_extract(NEW.data, '$.mutation'),
      'remoteJobs', json_extract(NEW.data, '$.remoteJobs'),
      'structureProvenance', json_extract(NEW.data, '$.structureProvenance'),
      'foldxUpdate', json_extract(NEW.data, '$.foldxUpdate')
    ) ELSE '{}' END`;
  ensureTriggerSql(
    db,
    "job_poll_meta_insert",
    `CREATE TRIGGER job_poll_meta_insert
      AFTER INSERT ON biophysical_jobs WHEN NEW.poll_meta IS NULL BEGIN
        UPDATE biophysical_jobs SET poll_meta = ${pollMetaExpr} WHERE id = NEW.id;
      END`,
    { paused },
  );
  ensureTriggerSql(
    db,
    "job_poll_meta_update",
    `CREATE TRIGGER job_poll_meta_update
      AFTER UPDATE OF data ON biophysical_jobs BEGIN
        UPDATE biophysical_jobs SET poll_meta = ${pollMetaExpr} WHERE id = NEW.id;
      END`,
    { paused },
  );
  db.exec(`
      CREATE INDEX IF NOT EXISTS idx_jobs_owner_status ON biophysical_jobs(owner_id, status, created_at);
      CREATE INDEX IF NOT EXISTS idx_jobs_owner_started ON biophysical_jobs(owner_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_jobs_owner_server_usage ON biophysical_jobs(owner_id, started_at, completed_at, claimed_by);
      CREATE INDEX IF NOT EXISTS idx_jobs_status_created ON biophysical_jobs(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_jobs_status_claimed ON biophysical_jobs(status, claimed_by);
      CREATE INDEX IF NOT EXISTS idx_jobs_status_placement_order ON biophysical_jobs(status, placement, priority DESC, created_at);
      CREATE INDEX IF NOT EXISTS idx_jobs_queued_poll_cover ON biophysical_jobs(status, placement, agent_retry_until, owner_id, type, priority, cost_estimate_ms, created_at, id) WHERE status = 'queued';
      CREATE INDEX IF NOT EXISTS idx_jobs_status_finished ON biophysical_jobs(status, coalesce(completed_at, created_at));
      CREATE TABLE IF NOT EXISTS job_watchers (
        job_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        PRIMARY KEY (job_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_job_watchers_user ON job_watchers(user_id);
      CREATE TABLE IF NOT EXISTS agent_claims (
        job_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        claimed_at INTEGER NOT NULL,
        ended_at INTEGER,
        outcome TEXT,
        PRIMARY KEY (job_id, claimed_at)
      );
      CREATE INDEX IF NOT EXISTS idx_agent_claims_agent ON agent_claims(agent_id, claimed_at);
      CREATE INDEX IF NOT EXISTS idx_agent_claims_time ON agent_claims(claimed_at);
    `);
}
