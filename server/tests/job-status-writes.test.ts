import { describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";
import { INITIAL_JOB_STATUSES, JOB_STATUSES, JOB_STATUS_MOVES } from "../../src/shared/jobStatus.ts";

/**
 * Keeps the job table's status moves (`src/shared/jobStatus.ts`) and the SQL that makes them in step.
 *
 * It reads every SQL statement in the server that writes `biophysical_jobs.status` and checks that:
 *   1. only the queue's own files write a status (one owner);
 *   2. every UPDATE names the status it expects to replace in its WHERE clause, so a write that lost a
 *      race to another writer changes nothing ("compare-and-swap");
 *   3. every move a statement can make is in JOB_STATUS_MOVES, and every new row starts in one of
 *      INITIAL_JOB_STATUSES;
 *   4. every move in the table is made by at least one statement, so the table lists no move the code
 *      cannot make. The Lean proofs (`formal/lean`) are about this table, so this is what ties them to
 *      the code.
 */

const ROOT = path.resolve(__dirname, "../..");
/** The queue: its public file and the folder of modules behind it. */
const OWNER_FILE = "server/services/infra/biophysical-queue.ts";
const OWNER_FOLDER = "server/services/infra/sqlite-queue/";
const isOwner = (file: string) => file === OWNER_FILE || file.startsWith(OWNER_FOLDER);
const STATUS_WORD = new Set<string>(JOB_STATUSES);

interface StatusWrite { line: number; sql: string; to: string | null; from: string[]; initial: string | null; problem: string | null }

/** Replaces `${NAME}` with the value of a `const NAME = "..."` or a template constant found in `source`. */
function constantsOf(source: string): Map<string, string> {
  const constants = new Map<string, string>();
  for (const m of source.matchAll(/const (\w+) = (?:`([^`]*)`|"((?:[^"\\]|\\.)*)");/g)) constants.set(m[1], m[2] ?? m[3]);
  return constants;
}

function expand(sql: string, constants: Map<string, string>, depth = 0): string {
  if (depth > 5) return sql;
  return sql.replace(/\$\{(\w+)\}/g, (whole, name: string) => (constants.has(name) ? expand(constants.get(name)!, constants, depth + 1) : whole));
}

function statusesIn(text: string): string[] {
  const found: string[] = [];
  for (const m of text.matchAll(/(?<![\w.])status\s*(?:=\s*'(\w+)'|IN\s*\(([^)]*)\))/gi)) {
    const words = m[1] ? [m[1]] : [...m[2].matchAll(/'(\w+)'/g)].map((w) => w[1]);
    found.push(...words);
  }
  return found;
}

/** Every statement in `source` that writes a job's status, with the move it makes. */
function statusWrites(source: string, constants = constantsOf(source)): StatusWrite[] {
  const writes: StatusWrite[] = [];
  for (const m of source.matchAll(/`([^`]*)`|"((?:[^"\\]|\\.)*)"/g)) {
    const sql = expand(m[1] ?? m[2], constants).replace(/\s+/g, " ").trim();
    if (!/biophysical_jobs/i.test(sql)) continue;
    const line = source.slice(0, m.index).split("\n").length;
    const insert = /INSERT\s+(?:OR\s+\w+\s+)?INTO\s+biophysical_jobs\s*\(([^)]*)\)\s*VALUES\s*\(([^)]*)\)/i.exec(sql);
    const upsert = /ON CONFLICT[\s\S]*DO UPDATE SET[\s\S]*(?<![\w.])status\s*=/i.test(sql);
    if (insert && /(?<![\w.])status\b/i.test(insert[1])) {
      const initial = [...insert[2].matchAll(/'(\w+)'/g)].map((w) => w[1]).find((w) => STATUS_WORD.has(w)) ?? null;
      const problem = upsert ? "an upsert can overwrite a row in any status"
        : initial === null ? "the starting status is not written as a literal, so it cannot be checked" : null;
      writes.push({ line, sql, to: null, from: [], initial, problem });
      continue;
    }
    const update = /UPDATE\s+biophysical_jobs\s+SET\s+([\s\S]*?)\s+WHERE\s+([\s\S]*)$/i.exec(sql);
    if (!update) continue;
    const to = statusesIn(update[1])[0] ?? null;
    if (to === null && !/(?<![\w.])status\s*=/i.test(update[1])) continue;
    const from = statusesIn(update[2]);
    const problem = to === null ? "the new status is not written as a literal, so its move cannot be checked"
      : from.length === 0 ? "the WHERE clause does not name the status it replaces" : null;
    writes.push({ line, sql, to, from, initial: null, problem });
  }
  return writes;
}

function serverSources(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (/\.ts$/.test(e.name) && !/\.test\.ts$|\.fixture\.ts$/.test(e.name)) out.push(path.relative(ROOT, full).replace(/\\/g, "/"));
    }
  };
  walk(path.join(ROOT, "server"));
  return out;
}

const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8");
const allowed = new Set(JOB_STATUS_MOVES.map((m) => `${m.from}->${m.to}`));
const ownerFiles = serverSources().filter(isOwner);
// One queue file uses SQL fragments declared in another, so the constants are collected from all of them.
const ownerConstants = constantsOf(ownerFiles.map(read).join("\n"));
const ownerWrites = ownerFiles.flatMap((file) => statusWrites(read(file), ownerConstants).map((w) => ({ ...w, file })));

describe("job status writes", () => {
  it("are made only by the queue", () => {
    const others = serverSources().filter((f) => !isOwner(f)).flatMap((f) => statusWrites(read(f)).map((w) => `${f}:${w.line}`));
    expect(others).toEqual([]);
  });

  it("each name the status they replace, and none is an upsert", () => {
    expect(ownerWrites.filter((w) => w.problem).map((w) => `${w.file}:${w.line}: ${w.problem}`)).toEqual([]);
  });

  it("make only the moves in JOB_STATUS_MOVES, and start rows only in INITIAL_JOB_STATUSES", () => {
    const moves = ownerWrites.flatMap((w) => w.from.map((f) => `${f}->${w.to}`));
    expect(moves.filter((m) => !allowed.has(m))).toEqual([]);
    const initials = ownerWrites.filter((w) => w.to === null).map((w) => w.initial);
    expect(initials.filter((s) => !(INITIAL_JOB_STATUSES as readonly (string | null)[]).includes(s))).toEqual([]);
  });

  it("make every move and use every start status the table lists", () => {
    const made = new Set(ownerWrites.flatMap((w) => w.from.map((f) => `${f}->${w.to}`)));
    expect([...allowed].filter((m) => !made.has(m))).toEqual([]);
    const started = new Set(ownerWrites.map((w) => w.initial));
    expect(INITIAL_JOB_STATUSES.filter((s) => !started.has(s))).toEqual([]);
  });

  // The reader must not pass because it found nothing: it has to catch each kind of bad write.
  // It reads SQL written as template or double-quoted strings, one string per statement, as the queue
  // writes it. A statement split over several strings would not be read.
  it("catches an unguarded write, an unlisted move, an upsert and a status passed as a parameter", () => {
    const src = [
      "const A = `UPDATE biophysical_jobs SET status = 'failed' WHERE id = ?`;",
      "const B = `UPDATE biophysical_jobs SET status = 'running' WHERE id = ? AND status = 'failed'`;",
      "const C = `INSERT INTO biophysical_jobs (id, status) VALUES (?, 'completed') ON CONFLICT(id) DO UPDATE SET status = 'completed'`;",
      "const W = \"status = 'queued'\";",
      "const D = `UPDATE biophysical_jobs SET status = 'running' WHERE ${W}`;",
      "const E = `UPDATE biophysical_jobs SET status = ? WHERE id = ? AND status = 'queued'`;",
      "const F = `INSERT INTO biophysical_jobs (id, status) VALUES (?, ?)`;",
    ].join("\n");
    const found = statusWrites(src);
    expect(found.map((w) => [w.to, w.from, w.problem !== null])).toEqual([
      ["failed", [], true],
      ["running", ["failed"], false],
      [null, [], true],
      ["running", ["queued"], false],
      [null, ["queued"], true],
      [null, [], true],
    ]);
    expect(allowed.has("failed->running")).toBe(false);
  });
});
