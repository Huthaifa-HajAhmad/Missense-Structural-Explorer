/**
 * energy-models.ts — Energy model integrations: DDGun (sequence-based) and RaSP (structural).
 *
 * Extracted from biophysics.ts. Contains:
 *   - ddgunCache + runDdgunSeq (DDGun online sequence-based ΔΔG)
 *   - raspCache + RaSP database helpers + runRaspLocal + initializeRaspDatabase + lookupPrecomputedRaspScore
 *
 * Depends on: os, path, fs, readline, stream, lru-cache, aminoAcids
 *
 * RaSP lookup hierarchy (Part4 #1 architectural fix):
 *   1. SQLite (data/df_rasp_gnomad_clinvar.sqlite) — O(log n) indexed lookup.
 *      Build once with: npx tsx scripts/build-rasp-sqlite.ts
 *   2. CSV + byte-offset sidecar (legacy) — used only until SQLite is built.
 */
import path from "path";
import fs from "fs";
import { LRUCache } from "lru-cache";
import { AMINO_ACID_3_TO_1 } from "../../../src/shared/aminoAcids.ts";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import crypto from "crypto";
import { Worker } from "node:worker_threads";
import { anySignal } from "../../utils.ts";
import { DatabaseSync } from "node:sqlite";
import { computeStabilityConsensus } from "../../../src/shared/thresholds.ts";
import {
  verifyRaspIndex,
  RASP_INDEX_READABLE_VERSIONS,
  type RaspCoverage,
  type RaspIndexMeta,
  type RaspIndexVerdict,
  type RaspSource,
  type RaspSourceCounts
} from "../../../src/shared/raspIndex.ts";
import { CONFIG } from "../../config.ts";
import { defaultCacheRegistry } from "../infra/cache-registry.ts";
import { governedFetch } from "../infra/http-client.ts";
import { SIDECAR_BUDGET_HEADER, sidecarFailure } from "../infra/sidecar-budget.ts";

// ---------------------------------------------------------------------------
// RaSP (Rapid Stability Prediction — precomputed human proteome lookup)
// ---------------------------------------------------------------------------

const raspCache = new LRUCache<string, RaspLookup>({ max: 200 });
defaultCacheRegistry.registerCache("raspCache", raspCache, { ttlDesc: "none" });

/**
 * RaSP lookup sources. Resolved from the environment so tests can redirect them.
 *
 * These were frozen module constants pointing into the repository, which let
 * `energy-models.test.ts` overwrite the real 414 MB `data/df_rasp_gnomad_clinvar.csv` with a
 * five-line mock — restoring it only in `afterAll`, so any interrupt destroyed it for good.
 *
 * Exported deliberately: the diagnostics route must resolve the index through the SAME indirection.
 * It previously joined `process.cwd()` itself, so it described a different file than the loader read
 * — the developer's real index under test, and a divergent path in any deployment that overrides
 * `RASP_SQLITE_PATH`.
 */
export const RASP_SQLITE_PATH = process.env.RASP_SQLITE_PATH ?? path.join(process.cwd(), "data", "df_rasp_gnomad_clinvar.sqlite");
const RASP_CSV_PATH = process.env.RASP_CSV_PATH ?? path.join(process.cwd(), "data", "df_rasp_gnomad_clinvar.csv");

/**
 * The reason a lookup returns when the STORE is unusable, rather than when the variant is uncovered.
 *
 * Exported and compared by identity below: a miss with this reason is a fact about the deployment,
 * not about the variant, so it must never be memoised — see `runRaspLocal`.
 */
export const RASP_STORE_UNAVAILABLE_REASON = "Pre-computed RaSP database unavailable";

let raspSqliteDb: DatabaseSync | null = null;

const RASP_SKIP_SCAN_SQL = `
  WITH RECURSIVE distinct_p(u) AS (
    SELECT MIN(uniprot_id) FROM rasp_variants
    UNION ALL
    SELECT (SELECT MIN(uniprot_id) FROM rasp_variants WHERE uniprot_id > u)
    FROM distinct_p WHERE u IS NOT NULL
  )
  SELECT COUNT(u) AS c FROM distinct_p
`;

/**
 * True only when `rasp_variants` has a non-partial index whose leading key column is
 * `uniprot_id` sorted ascending with `BINARY` collation, matching `WHERE uniprot_id > u`.
 */
export function hasUniprotLeadingIndex(db: DatabaseSync): boolean {
  try {
    const indexes = db.prepare("PRAGMA index_list(rasp_variants)").all() as Array<{ name: string; partial?: number }>;
    for (const idx of indexes) {
      if (idx.partial === 1) continue;
      const safeName = idx.name.replace(/"/g, '""');
      const cols = db.prepare(`PRAGMA index_xinfo("${safeName}")`).all() as Array<{
        seqno: number;
        name: string | null;
        key: number;
        desc: number;
        coll: string;
      }>;
      if (cols.some(c => c.seqno === 0 && c.key === 1 && c.name === "uniprot_id" && c.desc === 0 && c.coll === "BINARY")) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/** Reads the counts an index actually contains. */
function readRaspIndexCounts(db: DatabaseSync): { rows: number; proteins: number } {
  const rows = (db.prepare("SELECT COUNT(*) AS c FROM rasp_variants").get() as any)?.c ?? 0;
  const proteinsQuery = hasUniprotLeadingIndex(db)
    ? RASP_SKIP_SCAN_SQL
    : "SELECT COUNT(DISTINCT uniprot_id) AS c FROM rasp_variants";
  const proteins = (db.prepare(proteinsQuery).get() as any)?.c ?? 0;
  return { rows: Number(rows), proteins: Number(proteins) };
}

/** Reads the index's own completeness record, or null when it has none. */
function readRaspIndexMeta(db: DatabaseSync): RaspIndexMeta | null {
  try {
    const row = db.prepare("SELECT * FROM rasp_index_meta LIMIT 1").get() as any;
    if (!row) return null;
    let sources: RaspSourceCounts | null = null;
    try {
      sources = typeof row.sources === "string" ? (JSON.parse(row.sources) as RaspSourceCounts) : null;
    } catch {
      sources = null;
    }
    return {
      schemaVersion: Number(row.schema_version),
      rows: Number(row.rows),
      proteins: Number(row.proteins),
      builtAt: row.built_at ?? null,
      // A v2 index predates the column and holds the experimental CSV only.
      sources: sources ?? { experimental: Number(row.proteins) }
    };
  } catch {
    // The table itself is missing: an index built by an older script.
    return null;
  }
}

/**
 * Inspects an ALREADY-OPEN index and decides whether it can be trusted.
 *
 * The check it replaces was "bigger than 1 KB and has at least one row", which a truncated index
 * satisfies exactly as well as a complete one — that is how a 6-protein prefix came to serve
 * "no precomputed profile" for 1,339 covered proteins without anything failing.
 */
export function inspectRaspIndex(db: DatabaseSync): RaspIndexVerdict {
  try {
    return verifyRaspIndex(readRaspIndexCounts(db), readRaspIndexMeta(db));
  } catch (err: any) {
    return {
      usable: false,
      rows: 0,
      proteins: 0,
      meta: null,
      reason: `the index could not be read (${err?.message ?? "unknown error"})`
    };
  }
}

/** `inspectRaspIndexFile`'s readings, by resolved path. One entry per path the app names. */
const raspFileVerdicts = new Map<string, { identity: string; verdict: RaspIndexVerdict }>();
defaultCacheRegistry.onClear(() => raspFileVerdicts.clear());

/**
 * A CHEAP verdict for a path, for the diagnostics route.
 *
 * Deliberately does **not** re-count the table. Verifying completeness means `COUNT(*)` plus
 * `COUNT(DISTINCT uniprot_id)` over 8.3 M rows, which measured 0.42 s warm and exceeded 5 s cold —
 * and this route is unauthenticated and on the request path, so doing that work per call blocks the
 * event loop for every other request (the suite caught it as a 5 s timeout).
 *
 * The **loader** is the verifier: `getRaspSqliteDb` runs the full check once, expensively, and
 * refuses an index that fails. This function reports what the index *records* about itself, plus the
 * cheap facts a diagnostic needs (file present, table non-empty, schema version).
 *
 * `verified` distinguishes the two, so the diagnostics screen never presents a recorded count as a
 * checked one.
 *
 * A reading is kept until the file changes, so repeated status calls do not reopen the database.
 */
export function inspectRaspIndexFile(dbPath: string = RASP_SQLITE_PATH): RaspIndexVerdict {
  const file = path.resolve(dbPath);
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) {
    raspFileVerdicts.delete(file);
    return { usable: false, rows: 0, proteins: 0, meta: null, reason: "the index file is not present" };
  }
  // `ino` too, for the reason `raspIndexIdentity` gives.
  const identity = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  const known = raspFileVerdicts.get(file);
  if (known?.identity === identity) return known.verdict;

  try {
    const verdict = readRaspIndexRecord(file);
    raspFileVerdicts.set(file, { identity, verdict });
    return verdict;
  } catch (err: any) {
    // Not remembered: a locked or briefly unreadable file can be fine on the next call.
    return {
      usable: false,
      rows: 0,
      proteins: 0,
      meta: null,
      reason: `the index could not be opened (${err?.message ?? "unknown error"})`
    };
  }
}

function readRaspIndexRecord(file: string): RaspIndexVerdict {
  const db = new DatabaseSync(file, { open: true } as any);
  try {
    const meta = readRaspIndexMeta(db);
    // O(1) existence probe: enough to tell "usable store" from "empty file".
    const hasRow = Boolean(db.prepare("SELECT 1 AS one FROM rasp_variants LIMIT 1").get());
    if (!hasRow) {
      return { usable: false, rows: 0, proteins: 0, meta, reason: "the index contains no rows" };
    }
    if (!meta) {
      return {
        usable: false,
        rows: 0,
        proteins: 0,
        meta: null,
        reason:
          "the index carries no completeness record, so a truncated index would be indistinguishable from a complete one"
      };
    }
    if (!RASP_INDEX_READABLE_VERSIONS.includes(meta.schemaVersion)) {
      return {
        usable: false,
        rows: meta.rows,
        proteins: meta.proteins,
        meta,
        reason: `the index was built with schema v${meta.schemaVersion} but this build reads v${RASP_INDEX_READABLE_VERSIONS.join(" or v")}`
      };
    }
    // Reported as usable on the strength of its own record; the loader confirms it with a count.
    return { usable: true, rows: meta.rows, proteins: meta.proteins, meta, verified: false };
  } finally {
    db.close();
  }
}

/**
 * Identity of the index the cached verdict belongs to: `"<size>:<mtimeMs>"`.
 *
 * The verdict is cached against this rather than against a one-shot `checked` boolean, because a
 * boolean conflated two different situations: "this file is bad" (a fact about the file, safe to
 * remember) and "there is no usable file" (a fact about the *deployment*, which changes the moment
 * somebody rebuilds the index). The old flag latched on both, so a rejected or absent index stayed
 * rejected for the life of the process even after a correct one was put in its place.
 */
let raspSqliteKey: string | null = null;
/** Whether the index identified by `raspSqliteKey` verified. Meaningless when the key is null. */
let raspSqliteUsable = false;

let raspLookupStmt: any = null;

/** Closes the cached handle, if any, without touching the cached verdict. */
function closeRaspSqliteHandle(): void {
  raspLookupStmt = null;
  if (raspSqliteDb) {
    try {
      raspSqliteDb.close();
    } catch {}
    raspSqliteDb = null;
  }
}

type RaspWorkerVerifyOutcome = "usable" | "invalid" | "superseded";

let raspVerifyGen = 0;
let raspVerifyWorker: Worker | null = null;
let raspVerifyInFlight: { key: string; promise: Promise<RaspWorkerVerifyOutcome> } | null = null;

const RASP_VERIFY_WORKER_CODE = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");

function hasUniprotLeadingIndex(db) {
  try {
    const indexes = db.prepare("PRAGMA index_list(rasp_variants)").all();
    for (const idx of indexes) {
      if (idx.partial === 1) continue;
      const safeName = idx.name.replace(/"/g, '""');
      const cols = db.prepare('PRAGMA index_xinfo("' + safeName + '")').all();
      if (cols.some(c => c.seqno === 0 && c.key === 1 && c.name === "uniprot_id" && c.desc === 0 && c.coll === "BINARY")) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function readMeta(db) {
  try {
    const row = db.prepare("SELECT * FROM rasp_index_meta LIMIT 1").get();
    if (!row) return null;
    let sources = null;
    try {
      sources = typeof row.sources === "string" ? JSON.parse(row.sources) : null;
    } catch {
      sources = null;
    }
    return {
      schemaVersion: Number(row.schema_version),
      rows: Number(row.rows),
      proteins: Number(row.proteins),
      builtAt: row.built_at ?? null,
      sources: sources ?? { experimental: Number(row.proteins) }
    };
  } catch {
    return null;
  }
}

let db;
try {
  try {
    db = new DatabaseSync(workerData.dbPath, { open: true, readOnly: true });
  } catch {
    db = new DatabaseSync(workerData.dbPath, { open: true });
  }
  const rows = Number(db.prepare("SELECT COUNT(*) AS c FROM rasp_variants").get()?.c ?? 0);
  const proteinsQuery = hasUniprotLeadingIndex(db)
    ? "WITH RECURSIVE distinct_p(u) AS (" +
      "SELECT MIN(uniprot_id) FROM rasp_variants " +
      "UNION ALL " +
      "SELECT (SELECT MIN(uniprot_id) FROM rasp_variants WHERE uniprot_id > u) " +
      "FROM distinct_p WHERE u IS NOT NULL" +
      ") SELECT COUNT(u) AS c FROM distinct_p"
    : "SELECT COUNT(DISTINCT uniprot_id) AS c FROM rasp_variants";
  const proteins = Number(db.prepare(proteinsQuery).get()?.c ?? 0);
  const meta = readMeta(db);
  const hasSource = db.prepare("PRAGMA table_info(rasp_variants)").all().some(c => c.name === "source");
  parentPort.postMessage({ ok: true, counts: { rows, proteins }, meta, hasSource });
} catch (err) {
  parentPort.postMessage({ ok: false, error: err && err.message ? err.message : "unknown error" });
} finally {
  if (db) {
    try { db.close(); } catch {}
  }
}
`;

function verifyRaspIndexInWorker(dbPath: string, key: string): Promise<RaspWorkerVerifyOutcome> {
  if (raspVerifyInFlight && raspVerifyInFlight.key === key) {
    return raspVerifyInFlight.promise;
  }
  const gen = raspVerifyGen;
  let worker: Worker;
  try {
    // Clear execArgv so dev loaders (e.g. --import tsx) are not inherited by the inline JS worker.
    worker = new Worker(RASP_VERIFY_WORKER_CODE, { eval: true, execArgv: [], workerData: { dbPath } });
  } catch (err: any) {
    console.warn(`[RaSP SQLite] Worker unavailable, falling back to sync verify: ${err?.message ?? "unknown error"}`);
    if (gen !== raspVerifyGen || raspIndexIdentity() !== key) {
      return Promise.resolve("superseded");
    }
    const db = getRaspSqliteDb();
    if (db) return Promise.resolve("usable");
    return Promise.resolve(raspSqliteKey === key ? "invalid" : "superseded");
  }

  if (gen !== raspVerifyGen) {
    void worker.terminate().catch(() => {});
    return Promise.resolve("superseded");
  }

  const staleWorker = raspVerifyWorker;
  raspVerifyWorker = worker;
  if (staleWorker) {
    void staleWorker.terminate().catch(() => {});
  }

  let settled = false;
  let promise!: Promise<RaspWorkerVerifyOutcome>;
  promise = new Promise<RaspWorkerVerifyOutcome>((resolve) => {
    const isSuperseded = (): boolean =>
      gen !== raspVerifyGen || raspVerifyWorker !== worker || raspIndexIdentity() !== key;

    const finish = (outcome: RaspWorkerVerifyOutcome) => {
      if (settled) return;
      settled = true;
      if (raspVerifyWorker === worker) raspVerifyWorker = null;
      if (raspVerifyInFlight && raspVerifyInFlight.promise === promise) {
        raspVerifyInFlight = null;
      }
      resolve(outcome);
    };

    worker.once("message", (msg: any) => {
      if (settled) return;
      if (isSuperseded()) {
        finish("superseded");
        return;
      }
      // If a synchronous caller (e.g. getRaspCoverage) already verified and opened this same file
      // while the worker was in flight, keep that live handle instead of tearing it down.
      if (raspSqliteKey === key && raspSqliteUsable && raspSqliteDb) {
        finish("usable");
        return;
      }
      closeRaspSqliteHandle();
      raspSqliteKey = key;
      raspSqliteUsable = false;

      if (!msg?.ok) {
        console.warn(`[RaSP SQLite] Index unreadable: ${msg?.error ?? "unknown error"}`);
        finish("invalid");
        return;
      }

      const verdict = verifyRaspIndex(msg.counts, msg.meta);
      if (!verdict.usable) {
        console.warn(
          `[RaSP SQLite] Rejecting the index at ${dbPath}: ${verdict.reason}. ` +
            `RaSP will report a database-unavailable miss until it is rebuilt (npm run migrate:rasp).`
        );
        finish("invalid");
        return;
      }

      try {
        const stat = fs.statSync(dbPath);
        if (`${stat.ino}:${stat.size}:${stat.mtimeMs}` !== key) {
          raspSqliteKey = null;
          finish("superseded");
          return;
        }
        const db = new DatabaseSync(dbPath, { open: true });
        try {
          db.exec("PRAGMA temp_store = MEMORY; PRAGMA cache_size = -32768; PRAGMA mmap_size = 268435456;");
        } catch {}
        raspSqliteDb = db;
        raspSqliteUsable = true;
        raspCoverage = { proteins: verdict.proteins, sources: verdict.meta?.sources ?? { experimental: verdict.proteins } };
        raspHasSourceColumn = Boolean(msg.hasSource);
        console.log(
          `[RaSP SQLite] Index verified: ${verdict.rows.toLocaleString()} rows across ` +
            `${verdict.proteins.toLocaleString()} proteins (schema v${verdict.meta?.schemaVersion}, ` +
            `${(stat.size / 1024 / 1024).toFixed(1)} MB, built ${verdict.meta?.builtAt ?? "unknown"}).`
        );
        finish("usable");
      } catch (err: any) {
        if (raspIndexIdentity() !== key) {
          raspSqliteKey = null;
          finish("superseded");
          return;
        }
        console.warn(`[RaSP SQLite] Index unreadable: ${err?.message ?? "unknown error"}`);
        finish("invalid");
      }
    });

    worker.once("error", (err: any) => {
      if (settled) return;
      if (isSuperseded()) {
        finish("superseded");
        return;
      }
      console.warn(`[RaSP SQLite] Verification worker error: ${err?.message ?? "unknown error"}`);
      finish("invalid");
    });

    worker.once("exit", (code) => {
      if (settled) return;
      if (isSuperseded()) {
        finish("superseded");
        return;
      }
      if (code !== 0) {
        console.warn(`[RaSP SQLite] Verification worker exited with code ${code}`);
        finish("invalid");
        return;
      }
      finish(raspSqliteKey === key && raspSqliteUsable ? "usable" : "superseded");
    });
  });

  if (!settled) {
    raspVerifyInFlight = { key, promise };
  }
  return promise;
}

/** Forgets the cached verdict so the next lookup re-verifies whatever is on disk now. */
function resetRaspIndexVerdict(): void {
  raspVerifyGen++;
  const activeWorker = raspVerifyWorker;
  raspVerifyWorker = null;
  if (activeWorker) {
    void activeWorker.terminate().catch(() => {});
  }
  raspVerifyInFlight = null;
  closeRaspSqliteHandle();
  raspSqliteKey = null;
  raspSqliteUsable = false;
  raspCoverage = null;
  raspHasSourceColumn = false;
}

/**
 * Whether the loader has COUNTED and verified the index that is on disk right now.
 *
 * This is the question `/capabilities` could not ask. The route reads the index's own completeness
 * record, and that record endorses a truncated index whose `rasp_index_meta` row survived the
 * truncation — the shipped 35,000-of-8,770,220-row prefix was exactly that — so a record-based
 * `usable` is a CLAIM, not a check. The loader's verdict is a check, but only of the file it
 * actually looked at.
 *
 * Hence the identity comparison. If the file has been rebuilt since the verdict was recorded, that
 * verdict describes a different file, and this returns false until the next lookup re-verifies.
 * One `statSync`, so it is safe to call from a diagnostics route.
 */
export function hasLoaderVerifiedRaspIndex(): boolean {
  const key = raspIndexIdentity();
  return key !== null && key === raspSqliteKey && raspSqliteUsable;
}

function raspIndexIdentity(): string | null {
  try {
    const stat = fs.statSync(RASP_SQLITE_PATH);
    if (stat.size < 1024) return null; // placeholder / empty
    /**
     * `ino` is included because size+mtime alone can collide: a rebuild that produces an index of
     * the same size within the same millisecond would look like the file already judged — and if
     * that judgement was "unusable", RaSP would stay off despite a perfectly good replacement.
     * A replaced file gets a new inode/file-id even when both of those match.
     */
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return null;
  }
}

function getRaspSqliteDb(): DatabaseSync | null {
  const key = raspIndexIdentity();

  if (key === null) {
    // Absent or a placeholder. Drop any handle to a file that has gone away, but keep retrying on
    // the next call — this is the state a rebuild is about to change.
    resetRaspIndexVerdict();
    return null;
  }

  // Same file we already judged: reuse the verdict rather than re-counting 8.3 M rows per lookup.
  if (key === raspSqliteKey) return raspSqliteUsable ? raspSqliteDb : null;

  // A different file — first sight, or it has just been replaced. Re-verify, and close the handle
  // to the previous inode so a swapped index cannot be served from a stale descriptor.
  closeRaspSqliteHandle();
  raspSqliteKey = key;
  raspSqliteUsable = false;

  try {
    const stat = fs.statSync(RASP_SQLITE_PATH);
    const db = new DatabaseSync(RASP_SQLITE_PATH, { open: true });
    const verdict = inspectRaspIndex(db);

    if (!verdict.usable) {
      db.close();
      console.warn(
        `[RaSP SQLite] Rejecting the index at ${RASP_SQLITE_PATH}: ${verdict.reason}. ` +
          `RaSP will report a database-unavailable miss until it is rebuilt (npm run migrate:rasp).`
      );
      return null;
    }

    try {
      db.exec("PRAGMA temp_store = MEMORY; PRAGMA cache_size = -32768; PRAGMA mmap_size = 268435456;");
    } catch {}
    raspSqliteDb = db;
    raspSqliteUsable = true;
    raspCoverage = { proteins: verdict.proteins, sources: verdict.meta?.sources ?? { experimental: verdict.proteins } };
    raspHasSourceColumn = hasSourceColumn(db);
    console.log(
      `[RaSP SQLite] Index verified: ${verdict.rows.toLocaleString()} rows across ` +
        `${verdict.proteins.toLocaleString()} proteins (schema v${verdict.meta?.schemaVersion}, ` +
        `${(stat.size / 1024 / 1024).toFixed(1)} MB, built ${verdict.meta?.builtAt ?? "unknown"}).`
    );
    return raspSqliteDb;
  } catch (err: any) {
    console.warn(`[RaSP SQLite] Index unreadable: ${err?.message ?? "unknown error"}`);
    return null;
  }
}

/** What the verified index covers; null until an index has verified. */
let raspCoverage: RaspCoverage | null = null;
/** v3 indexes carry a per-row `source`; v2 ones are experimental-only. */
let raspHasSourceColumn = false;

function hasSourceColumn(db: DatabaseSync): boolean {
  try {
    return (db.prepare("PRAGMA table_info(rasp_variants)").all() as Array<{ name: string }>).some(c => c.name === "source");
  } catch {
    return false;
  }
}

/**
 * The coverage of the index this process has verified, for the "not covered" copy. Null when no
 * index is usable (the caller then reports a store fault, not a coverage miss).
 */
export function getRaspCoverage(): RaspCoverage | null {
  return getRaspSqliteDb() ? raspCoverage : null;
}

export interface RaspLookup {
  score: number | null;
  reason?: string;
  /** Which table served the score. */
  source?: RaspSource;
}

function lookupRaspSqlite(
  db: DatabaseSync,
  uniprotId: string,
  pos: number,
  wt: string,
  mut: string
): RaspLookup {
  try {
    const wt1 = wt.length === 3 ? AMINO_ACID_3_TO_1[wt.toUpperCase()] || wt : wt;
    const mut1 = mut.length === 3 ? AMINO_ACID_3_TO_1[mut.toUpperCase()] || mut : mut;
    /**
     * With both sources present, the AlphaFold-proteome row wins: it is UniProt-numbered by
     * construction and was checked against its own sequence at ingest, whereas the authors note that
     * some experimental-set positions were shifted to the structure's numbering.
     */
    if (!raspLookupStmt) {
      raspLookupStmt = db.prepare(
        raspHasSourceColumn
          ? "SELECT rasp_score, source FROM rasp_variants WHERE uniprot_id = ? AND pos = ? AND wt = ? AND mut = ? " +
              "ORDER BY CASE source WHEN 'alphafold' THEN 0 ELSE 1 END LIMIT 1"
          : "SELECT rasp_score, 'experimental' AS source FROM rasp_variants WHERE uniprot_id = ? AND pos = ? AND wt = ? AND mut = ? LIMIT 1"
      );
    }
    const row = (raspLookupStmt.get as any)(uniprotId, pos, wt1.toUpperCase(), mut1.toUpperCase()) as
      | { rasp_score: number | null; source: RaspSource }
      | undefined;
    if (row === undefined) return { score: null, reason: "Residue position is not present in the pre-computed database" };
    return { score: row.rasp_score, source: row.source };
  } catch (err: any) {
    console.warn("[RaSP SQLite] Lookup error:", err.message);
    return { score: null, reason: "Error querying pre-computed RaSP database" };
  }
}

function getFileMd5(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("md5");
    const stream = fs.createReadStream(filePath);
    stream.on("data", data => hash.update(data));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", err => reject(err));
  });
}

async function downloadRaspDatabase(csvPath: string): Promise<void> {
  const dataDir = path.dirname(csvPath);
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  console.log("[RaSP] Querying Zenodo for human proteome database links...");
  const metadataRes = await governedFetch("https://zenodo.org/api/records/6835877");
  if (!metadataRes.ok) {
    throw new Error(`Failed to query Zenodo metadata: ${metadataRes.statusText}`);
  }
  const metadata = await metadataRes.json();
  const fileInfo = metadata.files.find((f: any) => (f.key || f.filename) === "df_rasp_gnomad_clinvar.csv");
  if (!fileInfo) {
    throw new Error("Could not find df_rasp_gnomad_clinvar.csv in Zenodo record.");
  }

  const downloadUrl = fileInfo.links.self || fileInfo.links.download;
  console.log(`[RaSP] Downloading human proteome database from Zenodo (size: ${(fileInfo.size / 1024 / 1024).toFixed(1)} MB)...`);

  const response = await governedFetch(downloadUrl);
  if (!response.ok) {
    throw new Error(`Failed to download database: ${response.statusText}`);
  }

  // The CSV name is given only to a complete, verified file: the next start indexes whatever has it.
  const partPath = `${csvPath}.part`;
  try {
    await pipeline(Readable.fromWeb(response.body as any), fs.createWriteStream(partPath));
    console.log("[RaSP] Download complete. Verifying database checksum...");

    const actualHash = await getFileMd5(partPath);
    const expectedHash = fileInfo.checksum.replace(/^md5:/, "");
    if (actualHash !== expectedHash) {
      throw new Error(`Checksum mismatch for downloaded database: expected ${expectedHash}, got ${actualHash}`);
    }
    fs.renameSync(partPath, csvPath);
  } finally {
    fs.rmSync(partPath, { force: true }); // nothing to remove after the rename
  }
}

/** A download or index build whose file has not changed for this long counts as abandoned. */
const RASP_ABANDONED_FILE_MS = 10 * 60 * 1000;

/** Removes the half-written download and index that a killed process left beside the real files. */
function removeAbandonedRaspFiles(): void {
  for (const file of [`${RASP_CSV_PATH}.part`, `${RASP_SQLITE_PATH}.building`]) {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (stat && Date.now() - stat.mtimeMs > RASP_ABANDONED_FILE_MS) fs.rmSync(file, { force: true });
  }
}

const RASP_VERIFY_MAX_SUPERSEDED_RETRIES = 3;

export async function initializeRaspDatabase(): Promise<void> {
  removeAbandonedRaspFiles();
  for (let attempt = 0; attempt <= RASP_VERIFY_MAX_SUPERSEDED_RETRIES; attempt++) {
    const existingKey = raspIndexIdentity();
    if (existingKey === null) {
      resetRaspIndexVerdict();
      break;
    }
    if (existingKey === raspSqliteKey) {
      if (raspSqliteUsable) return;
      break;
    }
    const outcome = await verifyRaspIndexInWorker(RASP_SQLITE_PATH, existingKey);
    if (outcome === "usable") return;
    if (outcome === "invalid") break;
  }
  if (process.env.RASP_AUTO_INIT === "false") return;

  const { buildRaspSqliteDatabase } = await import("./build-rasp-sqlite.ts");

  if (fs.existsSync(RASP_CSV_PATH)) {
    // Reached both when no index exists AND when one exists but failed verification (truncated,
    // corrupt, or built by an older schema). The second case is the self-healing path that was
    // missing: the loader used to accept a truncated index forever, so the rebuild never ran.
    console.log("[RaSP] CSV present and no verified SQLite index. Rebuilding the index...");
    try {
      closeRaspSqliteHandle();
      await buildRaspSqliteDatabase(RASP_CSV_PATH, RASP_SQLITE_PATH);
      // Forget the previous verdict, and drop memoised misses: a lookup that failed while the store
      // was unusable was cached without a TTL, so RaSP stayed silently missing for the rest of the
      // process even after the index had been repaired. Losing an engine that produced nothing is
      // the failure this whole contract exists to prevent, so the cache is cleared with the verdict.
      resetRaspIndexVerdict();
      raspCache.clear();
      getRaspSqliteDb();
      return;
    } catch (err: any) {
      console.error("[RaSP SQLite Migration Error]", err.message);
    }
  } else if (fs.existsSync(RASP_SQLITE_PATH)) {
    console.warn(
      "[RaSP] The index exists but did not verify, and no source CSV is available to rebuild it. " +
        "RaSP will report a database-unavailable miss. Restore data/df_rasp_gnomad_clinvar.csv and restart."
    );
  }

  if (!fs.existsSync(RASP_SQLITE_PATH)) {
    console.log("[RaSP] Human proteome database not found locally. Triggering background download...");
    downloadRaspDatabase(RASP_CSV_PATH)
      .then(async () => {
        console.log("[RaSP] Building SQLite index from downloaded database...");
        await buildRaspSqliteDatabase(RASP_CSV_PATH, RASP_SQLITE_PATH);
        resetRaspIndexVerdict();
        raspCache.clear();
        getRaspSqliteDb();
      })
      .catch(err => {
        console.error("[RaSP Initialization Error] Failed to download precomputed RaSP database:", err.message);
      });
  }
}

export async function lookupPrecomputedRaspScore(
  uniprotId: string,
  pos: number,
  wt: string,
  mut: string
): Promise<RaspLookup> {
  const key = raspIndexIdentity();
  if (key !== null && raspVerifyInFlight && raspVerifyInFlight.key === key) {
    await raspVerifyInFlight.promise;
  }
  const sqliteDb = getRaspSqliteDb();
  if (sqliteDb) {
    return lookupRaspSqlite(sqliteDb, uniprotId, pos, wt, mut);
  }

  return { score: null, reason: RASP_STORE_UNAVAILABLE_REASON };
}

/**
 * Release any open RaSP database file descriptors and reset in-memory caches.
 */
export function closeRaspResources(): void {
  resetRaspIndexVerdict();
  raspCache.clear();
}

/**
 * Runs the local RaSP stability predictor via precomputed human proteome lookup.
 * Sign convention: positive = destabilizing (ΔΔG > 0, matching FoldX standard convention).
 */
export async function runRaspLocal(
  wtPdbPath: string,
  mutPdbPath: string,
  chain: string,
  pos: number,
  wtAa: string,
  mutAa: string,
  uniprotId?: string | null
): Promise<RaspLookup | null> {
  // P1-1 Fix: Key cache on canonical protein/variant identifiers rather than temp file paths
  const cacheKey = `${uniprotId ?? ""}|${chain}|${pos}|${wtAa}|${mutAa}`;
  const cached = raspCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  if (uniprotId) {
    try {
      const resObj = await lookupPrecomputedRaspScore(uniprotId, pos, wtAa, mutAa);
      /**
       * A miss caused by the STORE being unusable is a property of the deployment, not of this
       * variant, so it must not be memoised.
       *
       * This LRU has no TTL. Caching "the database is unavailable" meant that a run which happened
       * while the index was missing or mid-rebuild kept returning that answer for the life of the
       * process — RaSP (a weight-1.5 consensus engine) silently absent from those variants with no
       * log line, even after the index had been repaired.
       */
      if (resObj.reason !== RASP_STORE_UNAVAILABLE_REASON) {
        raspCache.set(cacheKey, resObj);
      }
      return resObj;
    } catch (err: any) {
      console.warn(`[RaSP] Precomputed database lookup failed for ${uniprotId}:`, err.message);
    }
  }

  const defaultObj = { score: null, reason: "Residue position is not present in the pre-computed database" };
  raspCache.set(cacheKey, defaultObj);
  return defaultObj;
}

// ---------------------------------------------------------------------------
// ThermoMPNN (Local Python Sidecar — Kuhlman-Lab ProteinMPNN Neural Backbone)
// ---------------------------------------------------------------------------

/**
 * How long the model server may spend BEFORE it starts a ThermoMPNN pass (sent as `X-Budget-Ms`), and
 * how long this call then waits for its answer.
 *
 * The prediction itself takes < 1.6 s on CPU up to ~711 aa (97–1,508 ms measured on OCI ARM64);
 * the wait is the queue behind StabilityOracle's `pdb2pqr` pass on the shared CPU gate, and a
 * running pass cannot be stopped.
 *
 * Two numbers, on purpose: the budget is what the sidecar may use to refuse a pass it cannot start
 * (`PriorityCpuGate` answers its own `503 busy`), and the wait is 30 s longer so that refusal REACHES
 * us. Both stay below the 180 s `BACKGROUND_REMOTE_TIMEOUT_MS` on `/generate-mutant`.
 */
const THERMOMPNN_SIDECAR_BUDGET_MS = 120_000;
const THERMOMPNN_SIDECAR_TIMEOUT_MS = 150_000;
export const THERMOMPNN_SIDECAR_BUDGET = { budgetMs: THERMOMPNN_SIDECAR_BUDGET_MS, waitMs: THERMOMPNN_SIDECAR_TIMEOUT_MS };
export const thermompnnCache = new LRUCache<string, { prediction: number | null; status: "done" | "error" }>({ max: 200 });
defaultCacheRegistry.registerCache("thermompnnCache", thermompnnCache, { ttlDesc: "none" });

export function clearEnergyModelCaches(): void {
  thermompnnCache.clear();
  raspCache.clear();
}

export async function submitThermoMpnnJob(
  pdbContent: string,
  mutation: string,
  signal?: AbortSignal
): Promise<{ jobId: string | null; prediction: number | null; status: "done" | "error" | "busy" | "unavailable"; error?: string }> {
  const pdbHash = crypto.createHash("sha256").update(pdbContent).digest("hex").slice(0, 16);
  const cacheKey = `${mutation}_${pdbHash}`;
  const cached = thermompnnCache.get(cacheKey);
  if (cached && cached.prediction !== null) {
    return { jobId: null, prediction: cached.prediction, status: "done" };
  }

  let chain = "A";
  const colonMatch = mutation.match(/^([a-zA-Z]):([a-zA-Z])\d+[a-zA-Z]$/);
  const fourPartMatch = mutation.match(/^[a-zA-Z]([a-zA-Z])\d+[a-zA-Z]$/);
  if (colonMatch) {
    chain = colonMatch[1].toUpperCase();
  } else if (fourPartMatch) {
    chain = fourPartMatch[1].toUpperCase();
  }

  try {
    const sidecarSecret = process.env.SIDECAR_SECRET || "";
    const fetchSignal = signal
      ? anySignal([signal, AbortSignal.timeout(THERMOMPNN_SIDECAR_TIMEOUT_MS)])
      : AbortSignal.timeout(THERMOMPNN_SIDECAR_TIMEOUT_MS);

    const localRes = await governedFetch(`${CONFIG.services.sidecarBaseUrl}/predict/thermompnn`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Sidecar-Secret": sidecarSecret,
        // How long we wait, so the model server does not start a pass nobody is waiting for.
        [SIDECAR_BUDGET_HEADER]: String(THERMOMPNN_SIDECAR_BUDGET_MS)
      },
      body: JSON.stringify({
        pdb_content: pdbContent,
        mutation,
        chain
      }),
      signal: fetchSignal
    });

    if (localRes.ok) {
      const localData = await localRes.json() as { status?: string; ddG?: number; error?: string };
      if (localData && typeof localData.ddG === "number") {
        thermompnnCache.set(cacheKey, { prediction: localData.ddG, status: "done" });
        return { jobId: null, prediction: localData.ddG, status: "done" };
      }
      return { jobId: null, prediction: null, status: "error", error: localData?.error || "Local ThermoMPNN returned no ΔΔG prediction." };
    }

    const errJson = await localRes.json().catch(() => ({}));
    const detail = (errJson as any)?.detail || `HTTP ${localRes.status}`;
    console.warn(`[ThermoMPNN] Local sidecar rejected (${localRes.status}): ${detail}`);
    if ((errJson as any)?.status === "busy") {
      return { jobId: null, prediction: null, status: "busy", error: sidecarFailure("ThermoMPNN", localRes.status).error };
    }
    if (localRes.status === 503 || /warming|initializing/i.test(String(detail))) {
      return { jobId: null, prediction: null, status: "unavailable", error: `ThermoMPNN engine is warming up: ${detail}` };
    }
    return { jobId: null, prediction: null, status: "unavailable", error: `Local ThermoMPNN in standby: ${detail}` };
  } catch (localErr: any) {
    console.warn("[ThermoMPNN] Local sidecar evaluation unavailable:", localErr.message);
    if (localErr?.name === "TimeoutError") {
      return {
        jobId: null,
        prediction: null,
        status: "busy",
        error: `ThermoMPNN did not answer within ${THERMOMPNN_SIDECAR_TIMEOUT_MS / 1000} s: the model service was busy with earlier work. Retrying ThermoMPNN on its own usually succeeds.`
      };
    }
    return { jobId: null, prediction: null, status: "unavailable", error: `Local ThermoMPNN sidecar in standby: ${localErr.message}` };
  }
}

/**
 * Enriches raw FoldX calculations with live remote job outputs, RaSP stability scores,
 * and the stability agreement (`computeStabilityConsensus`: engines past their own mark, median ΔΔG).
 */
export function enrichBiophysicalResult(
  foldxRawResult: any,
  remoteJobs?: Partial<{
    thermompnnStatus: "pending" | "done" | "unavailable" | "error" | "busy" | string | null;
    thermompnnError: string | null;
    thermompnnVal: number | null;
    raspStatus: "pending" | "done" | "unavailable" | "error" | string | null;
    raspVal: number | null;
    raspReason: string | null;
    raspSource: RaspSource | null;
    raspCoverage: RaspCoverage | null;
    raspError: string | null;
    stabilityoracleStatus: "pending" | "done" | "unavailable" | "error" | string | null;
    stabilityoracleVal: number | null;
    stabilityoracleError: string | null;
    protvarStatus: "pending" | "done" | "unavailable" | "error" | string | null;
    protvarVal: number | null;
    protvarPlddt: number | null;
    protvarModel: string | null;
    protvarReason: string | null;
    protvarError: string | null;
  }> | null,
  structureProvenance: any = null,
  posNum: number = 0
) {
  const jobs = remoteJobs || {};
  const finalPdb = foldxRawResult?.pdb ?? null;
  const finalDdG = foldxRawResult?.ddG ?? null;
  const finalStatus = foldxRawResult?.status ?? "unknown";

  const foldxMean = foldxRawResult?.energetics?.foldxMean ?? finalDdG;
  const foldxSd = foldxRawResult?.energetics?.foldxSd ?? null;
  const vdw = foldxRawResult?.energetics?.vdw ?? null;
  const electrostatics = foldxRawResult?.energetics?.electrostatics ?? null;
  const stericClashWarning = foldxRawResult?.energetics?.stericClashWarning ?? false;
  const localSidechainRmsd = foldxRawResult?.energetics?.localSidechainRmsd ?? null;
  const localSidechainRmsdReference = foldxRawResult?.energetics?.localSidechainRmsdReference ?? null;
  const foldxRawDdGs = foldxRawResult?.energetics?.rawDdGs ?? null;
  const foldxSeed = foldxRawResult?.energetics?.seed ?? null;
  const rasp = jobs.raspVal ?? foldxRawResult?.energetics?.rasp ?? null;
  const raspReason = jobs.raspReason ?? foldxRawResult?.energetics?.raspReason ?? undefined;
  const raspStatus = jobs.raspStatus ?? foldxRawResult?.energetics?.raspStatus ?? null;
  const raspError = jobs.raspError ?? foldxRawResult?.energetics?.raspError ?? null;
  const stabilityoracleVal = jobs.stabilityoracleVal ?? foldxRawResult?.energetics?.stabilityoracle ?? null;
  const stabilityoracleStatus = jobs.stabilityoracleStatus ?? foldxRawResult?.energetics?.stabilityoracleStatus ?? null;
  const stabilityoracleError = jobs.stabilityoracleError ?? foldxRawResult?.energetics?.stabilityoracleError ?? null;
  const thermompnnVal = jobs.thermompnnVal ?? foldxRawResult?.energetics?.thermompnn ?? null;
  /**
   * ProtVar's precomputed FoldX: carried, NOT listed in `pendingTools` (a reference lookup must not
   * hold the verdict provisional), and never a second vote beside local FoldX. It reaches
   * `computeStabilityConsensus` only so the shared rule can let it count as THE FoldX reading when the
   * run has no local value and its template is the AlphaFold model.
   */
  const priorEnergetics = foldxRawResult?.energetics ?? {};
  const protvarFields = {
    protvar: jobs.protvarVal ?? priorEnergetics.protvar ?? null,
    protvarStatus: jobs.protvarStatus ?? priorEnergetics.protvarStatus ?? null,
    protvarPlddt: jobs.protvarPlddt ?? priorEnergetics.protvarPlddt ?? null,
    protvarModel: jobs.protvarModel ?? priorEnergetics.protvarModel ?? null,
    protvarReason: jobs.protvarReason ?? priorEnergetics.protvarReason ?? null,
    protvarError: jobs.protvarError ?? priorEnergetics.protvarError ?? null,
  };

  const pendingTools: string[] = [];
  if (jobs.thermompnnStatus === "pending" && thermompnnVal === null) pendingTools.push("ThermoMPNN");
  if (raspStatus === "pending" && rasp === null) pendingTools.push("RaSP");
  if (stabilityoracleStatus === "pending" && stabilityoracleVal === null) pendingTools.push("StabilityOracle");

  const evidenceComplete = pendingTools.length === 0;
  const foldxRepairFailed = foldxRawResult?.energetics?.foldxRepairFailed ?? false;
  const foldxBinaryMissing = foldxRawResult?.energetics?.foldxBinaryMissing ?? false;
  // Repair disclosure, carried without alteration from the runner. See the returned literal.
  const foldxRepairSkipped = foldxRawResult?.energetics?.foldxRepairSkipped ?? false;
  const foldxRepairSkippedReason = foldxRawResult?.energetics?.foldxRepairSkippedReason ?? null;
  const foldxRepairCached = foldxRawResult?.energetics?.foldxRepairCached === true;
  const calResult = computeStabilityConsensus({
    foldxMean,
    rasp,
    thermompnn: thermompnnVal,
    stabilityoracle: stabilityoracleVal,
    foldxRepairFailed,
    foldxBinaryMissing,
    // ProtVar counts as the FoldX reading only on an AlphaFold template with no local value
    // (`FOLDX_STAND_IN_RULE`); the same rule the screen applies, so the stored verdict matches it.
    protvar: protvarFields.protvar,
    structureProvenance
  });
  /**
   * The verdict is a **closed-set** value; provisionality is a separate typed fact.
   */
  const consensusVerdict = calResult.consensusVerdict;

  return {
    // Where the FoldX result was computed (WP-E/F): the server or the owner's own computer. Carried through
    // this whitelist so the poll response can say so; `withProvenanceFor` hides the owner from others.
    ...(foldxRawResult?.computeProvenance ? { computeProvenance: foldxRawResult.computeProvenance } : {}),
    pdb: finalPdb,
    // FoldX's paired wild type from the same BuildModel run; null for results cached before it was kept.
    wtReferencePdb: typeof foldxRawResult?.wtReferencePdb === "string" ? foldxRawResult.wtReferencePdb : null,
    ddG: finalDdG,
    foldxDdG: foldxMean,
    thermompnnDdG: thermompnnVal,
    status: finalStatus,
    ...(foldxRawResult?.foldxUnavailableReason ? { foldxUnavailableReason: foldxRawResult.foldxUnavailableReason } : {}),
    foldedResidueIndex: posNum,
    thermompnnStatus: jobs.thermompnnStatus ?? null,
    thermompnnError: jobs.thermompnnError ?? null,
    error: foldxRawResult?.error ?? foldxRawResult?.energetics?.foldxError ?? null,
    energetics: {
      foldx: foldxMean,
      /**
       * The ensemble mean and spread.
       */
      foldxMean,
      foldxSd,
      vdw,
      electrostatics,
      stericClashWarning,
      localSidechainRmsd,
      // What the RMSD was measured against; absent on results cached before the paired wild type.
      ...(localSidechainRmsdReference ? { localSidechainRmsdReference } : {}),
      rawDdGs: foldxRawDdGs,
      seed: foldxSeed,
      foldxRepairFailed,
      foldxBinaryMissing: foldxRawResult?.energetics?.foldxBinaryMissing ?? false,
      ...(foldxRawResult?.energetics?.foldxStatus ? { foldxStatus: foldxRawResult.energetics.foldxStatus } : {}),
      ...(foldxRawResult?.energetics?.foldxUnavailableReason
        ? { foldxUnavailableReason: foldxRawResult.energetics.foldxUnavailableReason }
        : {}),
      ...(typeof foldxRawResult?.energetics?.foldxBuildExpired === "boolean"
        ? { foldxBuildExpired: foldxRawResult.energetics.foldxBuildExpired }
        : {}),
      foldxRepairSkipped,
      foldxRepairCacheKey: foldxRawResult?.energetics?.foldxRepairCacheKey,
      foldxRepairRefresh: foldxRawResult?.energetics?.foldxRepairRefresh,
      ...(foldxRepairSkippedReason ? { foldxRepairSkippedReason } : {}),
      ...(foldxRepairCached ? { foldxRepairCached: true } : {}),
      // Which repair the template got and under what conditions: the whitelist drops what it does not name.
      ...(foldxRawResult?.energetics?.repairMode ? {
        repairMode: foldxRawResult.energetics.repairMode,
        repairModeIntended: foldxRawResult.energetics.repairModeIntended,
        ...(foldxRawResult.energetics.repairShell ? { repairShell: foldxRawResult.energetics.repairShell } : {}),
        conditions: foldxRawResult.energetics.conditions,
        templateExtent: foldxRawResult.energetics.templateExtent
      } : {}),
      foldxError: foldxRawResult?.energetics?.foldxError ?? foldxRawResult?.error ?? null,
      rasp,
      raspReason,
      raspStatus,
      raspError,
      // Which RaSP table served the value, and what the installed index covers (for "not covered").
      ...((jobs.raspSource ?? foldxRawResult?.energetics?.raspSource) ? { raspSource: jobs.raspSource ?? foldxRawResult.energetics.raspSource } : {}),
      ...((jobs.raspCoverage ?? foldxRawResult?.energetics?.raspCoverage) ? { raspCoverage: jobs.raspCoverage ?? foldxRawResult.energetics.raspCoverage } : {}),
      thermompnn: thermompnnVal,
      stabilityoracle: stabilityoracleVal,
      stabilityoracleStatus,
      stabilityoracleError,
      ...protvarFields,
      consensusVerdict,
      consensusEnginesCounted: calResult.enginesCounted,
      consensusEnginesDestabilizing: calResult.enginesDestabilizing,
      consensusMedianDdg: calResult.medianDdg,
      evidenceComplete,
      pendingTools
    },
    provenance: structureProvenance
  };
}
