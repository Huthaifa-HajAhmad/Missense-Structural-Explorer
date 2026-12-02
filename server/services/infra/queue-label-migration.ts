import type { DatabaseSync } from "node:sqlite";
import { inWriteTransaction } from "../../utils/sqlite-transaction.ts";

/** Keep display metadata separate from large worker inputs, including writes by an older server. */
export function migrateJobLabels(db: DatabaseSync): void {
  inWriteTransaction(db, () => {
    const columns = db.prepare("PRAGMA table_info(biophysical_jobs)").all();
    if (!columns.some(column => column.name === "label")) {
      db.exec("ALTER TABLE biophysical_jobs ADD COLUMN label TEXT");
    }
    const label = `CASE
      WHEN json_type(CASE WHEN json_valid(data) THEN data END, '$.mutation') = 'text'
        THEN json_extract(data, '$.mutation')
      WHEN json_type(CASE WHEN json_valid(data) THEN data END, '$.uniprotId') = 'text'
        THEN json_extract(data, '$.uniprotId')
      ELSE NULL END`;
    for (const event of ["INSERT", "UPDATE OF data"]) {
      const name = event === "INSERT" ? "insert" : "update";
      db.exec(`CREATE TRIGGER IF NOT EXISTS job_label_${name}
        AFTER ${event} ON biophysical_jobs BEGIN
          UPDATE biophysical_jobs SET label = ${label} WHERE id = NEW.id;
        END`);
    }
  });
  // Each batch commits separately. Reopening an older database can safely repeat the backfill.
  let after = 0;
  for (;;) {
    const rows = db.prepare("SELECT rowid FROM biophysical_jobs WHERE rowid > ? ORDER BY rowid LIMIT 100").all(after);
    if (rows.length === 0) break;
    const last = Number(rows[rows.length - 1].rowid);
    db.prepare("UPDATE biophysical_jobs SET data = data WHERE rowid > ? AND rowid <= ?").run(after, last);
    after = last;
  }
}
