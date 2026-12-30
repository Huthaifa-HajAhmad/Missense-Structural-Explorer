import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { ensureTriggerSql, migrateJobLabels } from "./queue-label-migration.ts";

it("backfills older jobs and maintains labels for older writers", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE biophysical_jobs (id TEXT PRIMARY KEY, data TEXT)");
  const insert = db.prepare("INSERT INTO biophysical_jobs VALUES (?, ?)");
  for (let i = 0; i < 205; i++) insert.run(String(i), JSON.stringify({ mutation: "R1W" }));
  insert.run("bad", "{");
  migrateJobLabels(db);
  expect(db.prepare("SELECT count(*) AS n FROM biophysical_jobs WHERE label = 'R1W'").get()?.n).toBe(205);
  expect(db.prepare("SELECT label FROM biophysical_jobs WHERE id = 'bad'").get()?.label).toBe(null);
  db.prepare("INSERT INTO biophysical_jobs (id, data) VALUES (?, ?)").run("new", '{"uniprotId":"P00439"}');
  expect(db.prepare("SELECT label FROM biophysical_jobs WHERE id = 'new'").get()?.label).toBe("P00439");
  db.prepare("UPDATE biophysical_jobs SET data = ? WHERE id = 'new'").run('{"mutation":"V2A"}');
  migrateJobLabels(db);
  expect(db.prepare("SELECT label FROM biophysical_jobs WHERE id = 'new'").get()?.label).toBe("V2A");
  db.close();
});

it("backfills only NULL labels without firing UPDATE OF data triggers or rewriting already-labeled rows", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE biophysical_jobs (id TEXT PRIMARY KEY, data TEXT, poll_meta TEXT, label TEXT);
    CREATE TABLE audit_data_updates (id TEXT);
    CREATE TRIGGER audit_data_update AFTER UPDATE OF data ON biophysical_jobs BEGIN
      INSERT INTO audit_data_updates VALUES (NEW.id);
    END;
    CREATE TRIGGER job_poll_meta_update AFTER UPDATE OF data ON biophysical_jobs BEGIN
      UPDATE biophysical_jobs SET poll_meta = '{"overwritten":true}' WHERE id = NEW.id;
    END;
    INSERT INTO biophysical_jobs VALUES
      ('labeled', '{"mutation":"NEW_VAL"}', '{"keep":1}', 'KEEP_EXISTING'),
      ('missing-mut', '{"mutation":"R1W"}', '{"keep":2}', NULL),
      ('missing-uni', '{"uniprotId":"P00439"}', '{"keep":3}', NULL),
      ('empty-json', '{}', '{"keep":4}', NULL),
      ('invalid-json', '{', '{"keep":5}', NULL);
  `);

  migrateJobLabels(db);

  // Already-labeled row untouched; unlabeled rows backfilled; NULL-resolving rows terminate cleanly.
  expect(db.prepare("SELECT id, label, poll_meta FROM biophysical_jobs ORDER BY id").all()).toEqual([
    { id: "empty-json", label: null, poll_meta: '{"keep":4}' },
    { id: "invalid-json", label: null, poll_meta: '{"keep":5}' },
    { id: "labeled", label: "KEEP_EXISTING", poll_meta: '{"keep":1}' },
    { id: "missing-mut", label: "R1W", poll_meta: '{"keep":2}' },
    { id: "missing-uni", label: "P00439", poll_meta: '{"keep":3}' },
  ]);
  expect(db.prepare("SELECT count(*) AS n FROM audit_data_updates").get()?.n).toBe(0);
  db.close();
});

it("skips row backfill and preserves existing drifted triggers when paused is true", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE biophysical_jobs (id TEXT PRIMARY KEY, data TEXT, label TEXT);
    CREATE TABLE audit_row_updates (id TEXT);
    CREATE TRIGGER audit_any_update AFTER UPDATE ON biophysical_jobs BEGIN
      INSERT INTO audit_row_updates VALUES (NEW.id);
    END;
    CREATE TRIGGER job_label_insert AFTER INSERT ON biophysical_jobs BEGIN SELECT 1; END;
    CREATE TRIGGER job_label_update AFTER UPDATE OF data ON biophysical_jobs BEGIN SELECT 1; END;
    INSERT INTO biophysical_jobs VALUES ('u1', '{"mutation":"R1W"}', NULL);
  `);

  migrateJobLabels(db, { paused: true });

  expect(db.prepare("SELECT label FROM biophysical_jobs WHERE id = 'u1'").get()?.label).toBe(null);
  expect(db.prepare("SELECT count(*) AS n FROM audit_row_updates").get()?.n).toBe(0);
  expect(
    (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'job_label_insert'").get() as { sql?: string })?.sql,
  ).toContain("SELECT 1");
  expect(
    (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'job_label_update'").get() as { sql?: string })?.sql,
  ).toContain("SELECT 1");

  // Active boot reconciles drifted triggers and completes the backfill.
  migrateJobLabels(db, { paused: false });
  expect(db.prepare("SELECT label FROM biophysical_jobs WHERE id = 'u1'").get()?.label).toBe("R1W");
  expect(
    (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'job_label_insert'").get() as { sql?: string })?.sql,
  ).not.toContain("SELECT 1");
  expect(
    (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'job_label_update'").get() as { sql?: string })?.sql,
  ).not.toContain("SELECT 1");
  db.close();
});

it("adds missing label column and triggers additively when paused without backfilling existing rows", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE biophysical_jobs (id TEXT PRIMARY KEY, data TEXT);
    INSERT INTO biophysical_jobs VALUES ('legacy', '{"mutation":"R1W"}');
  `);

  migrateJobLabels(db, { paused: true });

  expect(db.prepare("SELECT label FROM biophysical_jobs WHERE id = 'legacy'").get()?.label).toBe(null);
  expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'job_label_%' ORDER BY name").all()).toEqual([
    { name: "job_label_insert" },
    { name: "job_label_update" },
  ]);
  db.close();
});

it("reconciles drifted triggers only when active via ensureTriggerSql", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE t (id TEXT PRIMARY KEY, v TEXT)");
  const expected = "CREATE TRIGGER tr_test AFTER INSERT ON t BEGIN UPDATE t SET v = 'ok' WHERE id = NEW.id; END";

  // Absent trigger is created additively even when paused.
  ensureTriggerSql(db, "tr_test", expected, { paused: true });
  expect(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'tr_test'").get()).toBeTruthy();

  // Simulate drift; paused keeps existing trigger untouched.
  db.exec("DROP TRIGGER tr_test; CREATE TRIGGER tr_test AFTER INSERT ON t BEGIN SELECT 1; END;");
  ensureTriggerSql(db, "tr_test", expected, { paused: true });
  expect((db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'tr_test'").get() as { sql?: string })?.sql).toContain(
    "SELECT 1",
  );

  // Active boot reconciles drift atomically.
  ensureTriggerSql(db, "tr_test", expected, { paused: false });
  expect((db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'tr_test'").get() as { sql?: string })?.sql).toContain(
    "SET v = 'ok'",
  );
  db.close();
});
