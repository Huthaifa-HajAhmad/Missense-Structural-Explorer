/**
 * One prepared statement per connection and SQL text.
 *
 * Preparing (parsing) SQL costs more than running a small query, so each connection keeps the statements
 * it has already prepared. The outer map is weak: closing and dropping a connection also drops its statements.
 * Keep this module free of side effects: the dbNSFP reader worker loads it without the rest of the server.
 */
import type { DatabaseSync, StatementSync } from "node:sqlite";

const stmtCacheByDb = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

export function stmtFor(db: DatabaseSync, sql: string): StatementSync {
  let map = stmtCacheByDb.get(db);
  if (!map) {
    map = new Map();
    stmtCacheByDb.set(db, map);
  }
  let stmt = map.get(sql);
  if (!stmt) {
    stmt = db.prepare(sql);
    map.set(sql, stmt);
  }
  return stmt;
}
