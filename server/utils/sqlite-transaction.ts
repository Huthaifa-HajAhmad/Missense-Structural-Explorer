import type { DatabaseSync } from "node:sqlite";

/**
 * Runs `fn` as one write transaction: either every statement in it is saved, or none is.
 *
 * `BEGIN IMMEDIATE` takes the database's write lock at the start, so another writer (another process
 * sharing the file, as during a deploy) waits until this one commits instead of writing between two of
 * its statements. How long it waits is that connection's `busy_timeout`.
 */
export function inWriteTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch (_) {
      // The connection is already closed: report the original failure, not the rollback's.
    }
    throw err;
  }
}
