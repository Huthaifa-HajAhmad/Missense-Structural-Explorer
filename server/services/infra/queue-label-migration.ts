import type { DatabaseSync } from "node:sqlite";
import { inWriteTransaction } from "../../utils/sqlite-transaction.ts";

const VALID_TRIGGER_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const LABEL_EXPR = `CASE
      WHEN json_type(CASE WHEN json_valid(data) THEN data END, '$.mutation') = 'text'
        THEN json_extract(data, '$.mutation')
      WHEN json_type(CASE WHEN json_valid(data) THEN data END, '$.uniprotId') = 'text'
        THEN json_extract(data, '$.uniprotId')
      ELSE NULL END`;

function normalizeTriggerSql(sql: string): string {
  return sql
    .trim()
    .replace(/;+$/, "")
    .replace(/^CREATE\s+TRIGGER\s+IF\s+NOT\s+EXISTS\b/i, "CREATE TRIGGER")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Ensures a SQLite trigger exists and matches `createTriggerSql`.
 *
 * - Missing trigger: created additively via `CREATE TRIGGER IF NOT EXISTS ...`.
 * - Matching SQL (normalized): no-op (no DDL, no write lock).
 * - Drifted SQL with `paused`: left untouched so a blue/green standby never drops a live trigger mid-write.
 * - Drifted SQL with `!paused`: atomically dropped and recreated inside a write transaction.
 */
export function ensureTriggerSql(
  db: DatabaseSync,
  triggerName: string,
  createTriggerSql: string,
  options?: { paused?: boolean },
): void {
  if (!VALID_TRIGGER_NAME.test(triggerName)) {
    throw new Error(`Invalid SQLite trigger name: ${triggerName}`);
  }
  const paused = options?.paused ?? false;
  const canonicalCreateSql = createTriggerSql
    .trim()
    .replace(/;+$/, "")
    .replace(/^CREATE\s+TRIGGER\s+IF\s+NOT\s+EXISTS\b/i, "CREATE TRIGGER");
  const additiveCreateSql = canonicalCreateSql.replace(
    /^CREATE\s+TRIGGER\b/i,
    "CREATE TRIGGER IF NOT EXISTS",
  );
  const expectedNormalized = normalizeTriggerSql(canonicalCreateSql);

  const readExistingSql = (): string | null => {
    const row = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?")
      .get(triggerName) as { sql?: string | null } | undefined;
    return typeof row?.sql === "string" ? row.sql : null;
  };

  const existingSql = readExistingSql();
  if (existingSql === null) {
    db.exec(additiveCreateSql);
    return;
  }
  if (normalizeTriggerSql(existingSql) === expectedNormalized) {
    return;
  }
  if (paused) {
    return;
  }

  const reconcile = () => {
    const currentSql = readExistingSql();
    if (currentSql === null) {
      db.exec(additiveCreateSql);
      return;
    }
    if (normalizeTriggerSql(currentSql) === expectedNormalized) {
      return;
    }
    db.exec(`DROP TRIGGER IF EXISTS ${triggerName}`);
    db.exec(canonicalCreateSql);
  };

  if (db.isTransaction) {
    reconcile();
  } else {
    inWriteTransaction(db, reconcile);
  }
}

/** Keep display metadata separate from large worker inputs, including writes by an older server. */
export function migrateJobLabels(db: DatabaseSync, options?: { paused?: boolean }): void {
  const paused = options?.paused ?? false;
  const hasLabelColumn = (): boolean => {
    const columns = db.prepare("PRAGMA table_info(biophysical_jobs)").all() as { name?: string }[];
    return columns.some((column) => column.name === "label");
  };

  if (!hasLabelColumn()) {
    inWriteTransaction(db, () => {
      if (!hasLabelColumn()) {
        db.exec("ALTER TABLE biophysical_jobs ADD COLUMN label TEXT");
      }
    });
  }

  for (const event of ["INSERT", "UPDATE OF data"] as const) {
    const name = event === "INSERT" ? "insert" : "update";
    const triggerName = `job_label_${name}`;
    ensureTriggerSql(
      db,
      triggerName,
      `CREATE TRIGGER ${triggerName}
        AFTER ${event} ON biophysical_jobs BEGIN
          UPDATE biophysical_jobs SET label = ${LABEL_EXPR} WHERE id = NEW.id;
        END`,
      { paused },
    );
  }

  // A blue/green standby shares the database with the serving process: skip row backfills on standby boot.
  if (paused) return;

  // Each batch commits separately. Only rows with NULL labels are scanned and updated directly so
  // `AFTER UPDATE OF data` triggers do not fire and large `data` blobs are never rewritten.
  // Advancing `after = last` guarantees rows whose `data` genuinely resolves to NULL terminate.
  let after = 0;
  const selectBatch = db.prepare(
    "SELECT rowid FROM biophysical_jobs WHERE rowid > ? AND label IS NULL ORDER BY rowid LIMIT 100",
  );
  const updateBatch = db.prepare(
    `UPDATE biophysical_jobs SET label = ${LABEL_EXPR} WHERE rowid > ? AND rowid <= ? AND label IS NULL`,
  );
  for (;;) {
    const rows = selectBatch.all(after) as { rowid: number | bigint }[];
    if (rows.length === 0) break;
    const last = Number(rows[rows.length - 1].rowid);
    updateBatch.run(after, last);
    after = last;
  }
}
