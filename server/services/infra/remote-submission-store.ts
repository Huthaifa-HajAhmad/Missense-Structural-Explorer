/**
 * The `remote_submissions` table: what one server process tells another about a ThermoMPNN answer that is
 * still on its way. During a deployment handover the process that holds the token's promise and the process
 * that receives the client's long-poll can differ; both open the same shared-state database.
 *
 * The database is opened on first use, never on import.
 */
import fs from "fs";
import path from "path";
import { DatabaseSync } from "node:sqlite";

export interface RemoteSubmissionOutcome {
  thermompnnStatus: string | null;
  thermompnnError: string | null;
  thermompnnVal: number | null;
}

let database: DatabaseSync | null = null;

export function closeRemoteSubmissionStore(): void {
  process.off("exit", closeRemoteSubmissionStore);
  database?.close();
  database = null;
}

function openStore(): DatabaseSync {
  if (database) return database;
  const dbPath = process.env.SHARED_STATE_DB_PATH ?? path.join(process.cwd(), "data", "shared_state.sqlite");
  if (dbPath !== ":memory:") fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    // The timeout comes first, so switching to WAL (write-ahead logging) also waits for another process's lock.
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec(`
      CREATE TABLE IF NOT EXISTS remote_submissions (
        token TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        outcome_json TEXT,
        expires_at INTEGER NOT NULL
      );
    `);
  } catch (err) {
    db.close();
    throw err;
  }
  process.once("exit", closeRemoteSubmissionStore);
  database = db;
  return db;
}

/** Runs one query. A database failure is logged and answered with `fallback`, so it never fails the mutant reply. */
function withStore<T>(fallback: T, query: (db: DatabaseSync) => T): T {
  try {
    return query(openStore());
  } catch (err: unknown) {
    console.warn("[RemoteSubmissions] Shared-state database failed:", err instanceof Error ? err.message : String(err));
    return fallback;
  }
}

export function deleteExpiredSubmissions(): void {
  withStore(undefined, db => {
    db.prepare("DELETE FROM remote_submissions WHERE expires_at <= ?").run(Date.now());
  });
}

export function insertPendingSubmission(token: string, expiresAt: number): void {
  withStore(undefined, db => {
    db.prepare("INSERT INTO remote_submissions (token, status, expires_at) VALUES (?, 'pending', ?)").run(token, expiresAt);
  });
}

export function storeSubmissionOutcome(token: string, outcome: RemoteSubmissionOutcome): void {
  withStore(undefined, db => {
    db.prepare("UPDATE remote_submissions SET status = 'settled', outcome_json = ? WHERE token = ?").run(JSON.stringify(outcome), token);
  });
}

/** The stored outcome, "pending" while the engine runs, or "unknown" without an unexpired row. */
export function readStoredSubmission(token: string): RemoteSubmissionOutcome | "pending" | "unknown" {
  return withStore<RemoteSubmissionOutcome | "pending" | "unknown">("unknown", db => {
    const row = db
      .prepare("SELECT outcome_json FROM remote_submissions WHERE token = ? AND expires_at > ?")
      .get(token, Date.now()) as { outcome_json: string | null } | undefined;
    if (!row) return "unknown";
    return row.outcome_json === null ? "pending" : (JSON.parse(row.outcome_json) as RemoteSubmissionOutcome);
  });
}
