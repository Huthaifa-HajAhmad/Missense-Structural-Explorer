import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { migrateJobLabels } from "./queue-label-migration.ts";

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
