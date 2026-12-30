/**
 * dbnsfp-reader-core.ts — the store reads that scale with a gene's size, in ONE implementation.
 *
 * `geneNumbering` (a GROUP BY over every row of a gene) and the landscape window read are the two
 * statements whose cost grows with the gene: measured on the 5.4a store, TTN's GROUP BY takes 5.3 s
 * with a cold page cache and its whole-gene window returns 265,658 rows. `node:sqlite` is
 * synchronous, so on the main thread either one stops every in-flight request for that long.
 *
 * They therefore run in a worker (`server/workers/dbnsfp-reader-worker.ts`) on a built store, and
 * inline on small stores (tests, the dev stub). Both call THESE functions, and so does the ingest
 * that precomputes `gene_numbering`, so the three cannot disagree about which transcript's residue
 * numbers a gene's rows are read in. Keep this module free of side effects and of imports beyond the
 * pure landscape helpers: the worker loads it without the rest of the server.
 */
import type { DatabaseSync, SQLOutputValue, StatementSync } from "node:sqlite";
import { geneSymbolAliases } from "../infra/gene-symbols.ts";
import { stmtFor } from "../infra/sqlite-statements.ts";
import {
  aggregateLandscape,
  normalizeAminoAcid,
  parseAminoAcidChange,
  toFiniteOrNull,
  type AggregateOutput,
  type LandscapePositionData,
  type SnvCandidate,
  type SubstitutionScore,
  type TranscriptBasis,
} from "./landscape-aggregate.ts";

const storedGeneCacheByDb = new WeakMap<DatabaseSync, Map<string, string[]>>();
const arrayStmtCacheByDb = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

/**
 * Separate prepared-statement cache configured with `setReturnArrays(true)` so fused landscape reads
 * never mutate statements shared with object-mode callers in `stmtFor`. Returns `null` on Node
 * versions lacking `StatementSync.prototype.setReturnArrays` (22.5-22.15).
 */
function arrayStmtFor(db: DatabaseSync, sql: string): StatementSync | null {
  let map = arrayStmtCacheByDb.get(db);
  if (!map) {
    map = new Map();
    arrayStmtCacheByDb.set(db, map);
  }
  let stmt = map.get(sql);
  if (!stmt) {
    stmt = db.prepare(sql);
    if (typeof (stmt as { setReturnArrays?: unknown }).setReturnArrays !== "function") {
      return null;
    }
    stmt.setReturnArrays(true);
    map.set(sql, stmt);
  } else if (typeof (stmt as { setReturnArrays?: unknown }).setReturnArrays !== "function") {
    return null;
  }
  return stmt;
}

/**
 * Candidate spellings a symbol can have in `variant_scores.gene`: the trimmed input, its HGNC
 * current/retired aliases, and lowercase `orf` variants (`C9ORF72` -> `C9orf72`, `RPL17-C18ORF32`
 * -> `RPL17-C18orf32`).
 */
function geneSpellingCandidates(gene: string): string[] {
  const trimmed = gene.trim();
  if (!trimmed) return [];
  const candidates = new Set<string>([trimmed]);
  for (const alias of geneSymbolAliases(trimmed)) {
    candidates.add(alias);
    if (/(^|-)C(\d+|X|Y)ORF(\d+)/.test(alias)) {
      candidates.add(alias.replace(/(^|-)C(\d+|X|Y)ORF(\d+)/g, "$1C$2orf$3"));
    }
  }
  return [...candidates];
}

/**
 * Resolves the exact spelling(s) stored in `variant_scores.gene` for `gene` using bounded
 * index-only `LIMIT 1` seeks on `idx_gene_pos`, cached per `DatabaseSync` connection.
 *
 * An empty list means the store holds no row under any spelling of this gene. A store that could not
 * be read THROWS instead, because the callers want different answers to the two facts. The
 * single-variant reader lets the throw out, and the predictor ladder turns it into `"unreachable"`.
 * `computeGeneNumbering` and the landscape readers catch it and degrade to "nothing known", as they
 * did before. `queryLocalDbnsfpProteinAlleles` also catches it and answers `[]`, which its one caller
 * reads as "the two readings do not settle which alleles give this change" and which sends the run to
 * the full ladder — the conservative outcome, and the reason it was left alone.
 */
export function resolveStoredGeneSymbols(db: DatabaseSync, gene: string): string[] {
  const trimmed = gene.trim();
  if (!trimmed) return [];
  let byInput = storedGeneCacheByDb.get(db);
  if (!byInput) {
    byInput = new Map();
    storedGeneCacheByDb.set(db, byInput);
  }
  const hit = byInput.get(trimmed);
  if (hit) return hit;

  const probeStmt = stmtFor(db, "SELECT 1 FROM variant_scores WHERE gene = ? LIMIT 1");
  const found: string[] = [];
  for (const candidate of geneSpellingCandidates(trimmed)) {
    if ((probeStmt.get as any)(candidate)) found.push(candidate);
  }
  byInput.set(trimmed, found);
  return found;
}

/**
 * The one transcript whose residue numbers a gene's rows may be read in: MANE Select, else Ensembl
 * canonical, else the gene's only transcript. Two candidates at one level → `null` (serve nothing).
 * `transcript: undefined` marks a store built before per-row bases existed, which keeps the line-level
 * rule because it holds nothing to decide by.
 */
export interface GeneNumbering {
  transcript: string | null | undefined;
  basis: TranscriptBasis;
}

export interface NumberingGroup {
  basis: string | null;
  transcript: string | null;
}

export const NUMBERING_GROUPS_SQL =
  "SELECT transcript_basis AS basis, transcript FROM variant_scores WHERE gene = ? GROUP BY 1, 2";

export function deriveGeneNumbering(groups: ReadonlyArray<NumberingGroup>): GeneNumbering {
  if (!groups.some(g => typeof g.basis === "string")) return { transcript: undefined, basis: "unknown" };
  const at = (basis: string) => new Set(groups.filter(g => g.basis === basis && g.transcript).map(g => g.transcript as string));
  const any = new Set(groups.filter(g => g.basis !== "first-listed" && g.transcript).map(g => g.transcript as string));
  const pick = (set: Set<string>) => (set.size === 1 ? [...set][0] : null);
  const mane = at("mane");
  const canonical = at("ensembl-canonical");
  return mane.size > 0
    ? { transcript: pick(mane), basis: "mane" }
    : canonical.size > 0
      ? { transcript: pick(canonical), basis: "ensembl-canonical" }
      // A lone transcript with no MANE or canonical flag: its numbering is unambiguous but unconfirmed.
      : { transcript: pick(any), basis: "unknown" };
}

/**
 * HOW a gene-sized read reaches the table.
 *
 * Through `idx_gene_pos`, each row is a seek from an index page to a table page in another part of the
 * file, so the kernel never sees a sequential stream and never reads ahead: SQLite issues one 4 KB
 * `pread` at a time. A gene's rows were ingested in genomic order, so they occupy one contiguous rowid
 * range (measured density 0.98–1.00 for the 10-gene panel), and a scan of that range reads table pages
 * in file order. Measured on the 5.4a store with a cold page cache, fresh process per read:
 *
 *                       index order   rowid range
 *   TTN numbering        4.9 s         0.24 s
 *   TTN whole gene       6.5 s         1.8 s   (1.7 s of it is building the row objects, warm or cold)
 *   APOB / DMD / BRCA1   0.65/0.5/0.3  0.05/0.05/0.03 s
 *
 * The range is used only when the gene's rows fill it densely (`RANGE_MIN_DENSITY`), so a gene whose
 * rows were interleaved with another's would not read the other gene too. `+gene` stops the planner
 * from choosing the gene index again. The same rows are returned either way; callers that depend on
 * order re-sort them into index order.
 */
const RANGE_MIN_DENSITY = 0.5;

export interface GeneRowidSpan {
  lo: number;
  hi: number;
  rows: number;
}

/** The gene's rowid range when its rows fill it densely, else null (read through the index). Index-only. */
export function denseRowidSpan(db: DatabaseSync, gene: string): GeneRowidSpan | null {
  try {
    const r = (stmtFor(db, "SELECT MIN(rowid) AS lo, MAX(rowid) AS hi, COUNT(*) AS n FROM variant_scores WHERE gene = ?").get as any)(gene) as
      | { lo: number | null; hi: number | null; n: number }
      | undefined;
    if (!r || r.lo === null || r.hi === null || r.n === 0) return null;
    const span = r.hi - r.lo + 1;
    return r.n / span >= RANGE_MIN_DENSITY ? { lo: r.lo, hi: r.hi, rows: r.n } : null;
  } catch {
    return null;
  }
}

/** The scan itself. A store without the `transcript_basis` column keeps the line-level rule. */
export function computeGeneNumbering(db: DatabaseSync, gene: string): GeneNumbering {
  try {
    const stored = resolveStoredGeneSymbols(db, gene);
    if (stored.length === 0) return { transcript: undefined, basis: "unknown" };
    const groups: NumberingGroup[] = [];
    for (const symbol of stored) {
      const span = denseRowidSpan(db, symbol);
      const part = (span
        ? (stmtFor(db, "SELECT transcript_basis AS basis, transcript FROM variant_scores WHERE rowid BETWEEN ? AND ? AND +gene = ? GROUP BY 1, 2").all as any)(span.lo, span.hi, symbol)
        : (stmtFor(db, NUMBERING_GROUPS_SQL).all as any)(symbol)) as NumberingGroup[];
      groups.push(...part);
    }
    return deriveGeneNumbering(groups);
  } catch {
    return { transcript: undefined, basis: "unknown" };
  }
}

/**
 * Index order of `idx_variant_scores_gene_pos_ref_alt` (pos, ref, alt; ties by rowid; NULL first,
 * BINARY collation). A rowid-range read is put back into this order, because `aggregateLandscape` keeps
 * the first AlphaMissense value it meets for a substitution: a minus-strand gene's rows arrive in the
 * opposite order by rowid, and the aggregate must not depend on how the rows were fetched.
 */
function byIndexOrder(a: any, b: any): number {
  if (a.pos !== b.pos) return a.pos - b.pos;
  const rx = a.ref ?? null;
  const ry = b.ref ?? null;
  if (rx !== ry) {
    if (rx === null) return -1;
    if (ry === null) return 1;
    return rx < ry ? -1 : 1;
  }
  const ax = a.alt ?? null;
  const ay = b.alt ?? null;
  if (ax !== ay) {
    if (ax === null) return -1;
    if (ay === null) return 1;
    return ax < ay ? -1 : 1;
  }
  return (a._rid ?? 0) - (b._rid ?? 0);
}

/** Line-level rule: a `first-listed` row's numbering belongs to an arbitrary isoform and is never served. */
export function isUsableRow(row: { transcript_basis?: string | null } | null | undefined): boolean {
  return !!row && row.transcript_basis !== "first-listed";
}

/** Whether `row` may be read once its gene's numbering is known. */
export function rowFollowsNumbering(
  row: { transcript?: string | null; transcript_basis?: string | null } | null | undefined,
  numbering: GeneNumbering
): boolean {
  if (!isUsableRow(row)) return false;
  if (typeof row!.transcript_basis !== "string") return true;
  if (numbering.transcript === undefined) return true;
  return numbering.transcript !== null && row!.transcript === numbering.transcript;
}

/**
 * The numbering basis of the rows actually returned, for stores that predate per-gene bases: per row
 * when recorded (a lone transcript is no choice, so `single` agrees with either), else the build's
 * store-level label.
 */
export function windowBasisFromRows(
  rows: Array<{ transcript_basis?: string | null }>,
  storePolicy: () => string | null
): TranscriptBasis {
  const bases = new Set(rows.map(r => r.transcript_basis).filter((b): b is string => typeof b === "string"));
  if (bases.size === 0) {
    const policy = storePolicy();
    return policy === "mane" || policy === "ensembl-canonical" ? policy : "unknown";
  }
  bases.delete("single");
  if (bases.size === 0 || (bases.size === 1 && bases.has("mane"))) return "mane";
  if (bases.size === 1 && bases.has("ensembl-canonical")) return "ensembl-canonical";
  return "unknown";
}

/** One stored row as an `aggregateLandscape` candidate: one transcript's reading, keyed by genomic SNV. */
export function landscapeCandidateFromRow(row: any): SnvCandidate {
  const nucleotideKey = row.chr && row.pos_genomic ? `chr${String(row.chr).replace(/^chr/i, "")}:${row.pos_genomic}` : null;
  // The stored residues answer for 5.x stores; `aa_change` is parsed only when one is missing (it was
  // parsed for every row before: 1.3 s of TTN's 265,658-row read, for a value `??` then discarded).
  let parsed: { ref: string | null; alt: string | null } | null = null;
  const fromChange = () => (parsed ??= parseAminoAcidChange(row.aa_change));
  const aaref = normalizeAminoAcid(row.aaref) ?? fromChange().ref;
  const aaalt = normalizeAminoAcid(row.aaalt) ?? fromChange().alt;
  return {
    variantKey: nucleotideKey
      ? `${nucleotideKey}:${row.ref ?? "?"}>${row.alt ?? "?"}`
      : `${row.pos}:${row.ref ?? "?"}>${row.alt ?? "?"}:${aaref ?? "?"}${aaalt ?? "?"}`,
    nucleotideKey,
    aaref,
    aaalt,
    gerp: toFiniteOrNull(row.gerp),
    phylop: toFiniteOrNull(row.phylop),
    readings: [{
      transcript: row.transcript ?? null,
      pos: row.pos,
      revel: toFiniteOrNull(row.revel),
      am: toFiniteOrNull(row.alphamissense),
      isMane: false,
      isCanonical: false
    }]
  };
}

export interface LandscapeRowsResult {
  candidates: SnvCandidate[];
  maxPos: number;
  transcript: string | null;
  transcriptBasis: TranscriptBasis;
  /** The gene's numbering the rows were filtered on, so a caller that did not know it can cache it. */
  numbering: GeneNumbering;
}

/**
 * The columns a landscape candidate reads, instead of `SELECT *`: on TTN's 265,658-row window the
 * full row is ~30 columns per object. A store built before `aaref`/`aaalt`/`transcript` existed does
 * not have them, so the read falls back to `SELECT *`.
 */
const LANDSCAPE_COLUMNS =
  "chr, pos_genomic, pos, ref, alt, aaref, aaalt, aa_change, transcript, transcript_basis, revel, alphamissense, gerp, phylop";

/**
 * Rows for a gene window, filtered to the gene's numbering transcript and shaped for
 * `aggregateLandscape`. `storePolicy` reads `build_meta.transcript_policy` for old stores.
 *
 * `numbering` is normally resolved by the caller (precomputed table, process cache). Pass `null` when it
 * is not known yet: a whole-gene window then derives it from the rows it has just read — the same row
 * set the GROUP BY scans (`pos` is NOT NULL, so MIN..MAX covers every row of the gene) — instead of
 * scanning the gene a second time; a partial window runs {@link computeGeneNumbering}.
 */
function readSymbolLandscapeRows(
  db: DatabaseSync,
  storedGene: string,
  startPos: number | undefined,
  endPos: number | undefined,
  knownTranscript: string | null,
  strategy: "auto" | "index",
  includeRid: boolean
): { rows: any[]; minPos: number; maxPos: number } | null {
  const wholeGene = startPos === undefined || endPos === undefined;
  let sPos = startPos;
  let ePos = endPos;
  let raw: any[] | null = null;
  let filteredByTranscript = false;
  const span = wholeGene && strategy !== "index" ? denseRowidSpan(db, storedGene) : null;
  if (span) {
    if (knownTranscript !== null) {
      try {
        raw = (stmtFor(
          db,
          `SELECT rowid AS _rid, ${LANDSCAPE_COLUMNS} FROM variant_scores WHERE rowid BETWEEN ? AND ? AND +gene = ? AND (transcript = ? OR transcript_basis IS NULL)`
        ).all as any)(span.lo, span.hi, storedGene, knownTranscript);
        filteredByTranscript = true;
      } catch {
        raw = null;
        filteredByTranscript = false;
      }
    }
    if (!raw) {
      try {
        raw = (stmtFor(
          db,
          `SELECT rowid AS _rid, ${LANDSCAPE_COLUMNS} FROM variant_scores WHERE rowid BETWEEN ? AND ? AND +gene = ?`
        ).all as any)(span.lo, span.hi, storedGene);
      } catch {
        raw = (stmtFor(
          db,
          "SELECT rowid AS _rid, * FROM variant_scores WHERE rowid BETWEEN ? AND ? AND +gene = ?"
        ).all as any)(span.lo, span.hi, storedGene);
      }
    }
    // `_rid` stays on the intermediate rows: candidates are built from named fields, and deleting a
    // property from 265k objects pushes each into V8's slow dictionary representation.
    raw!.sort(byIndexOrder);
    if (raw!.length === 0) return null;
    if (filteredByTranscript) {
      const boundary = (stmtFor(db, "SELECT MIN(pos) as min_pos, MAX(pos) as max_pos FROM variant_scores WHERE gene = ?").get as any)(storedGene);
      sPos = boundary?.min_pos ?? raw![0].pos;
      ePos = boundary?.max_pos ?? raw![raw!.length - 1].pos;
    } else {
      sPos = raw![0].pos;
      ePos = raw![raw!.length - 1].pos;
    }
  }
  if (sPos === undefined || ePos === undefined) {
    const boundary = (stmtFor(db, "SELECT MIN(pos) as min_pos, MAX(pos) as max_pos FROM variant_scores WHERE gene = ?").get as any)(storedGene);
    if (!boundary || boundary.min_pos === null) return null;
    sPos = boundary.min_pos;
    ePos = boundary.max_pos;
  }
  if (!raw) {
    const ridPrefix = includeRid ? "rowid AS _rid, " : "";
    if (knownTranscript !== null) {
      try {
        raw = (stmtFor(
          db,
          `SELECT ${ridPrefix}${LANDSCAPE_COLUMNS} FROM variant_scores WHERE gene = ? AND pos BETWEEN ? AND ? AND (transcript = ? OR transcript_basis IS NULL)`
        ).all as any)(storedGene, sPos, ePos, knownTranscript);
      } catch {
        raw = null;
      }
    }
    if (!raw) {
      try {
        raw = (stmtFor(
          db,
          `SELECT ${ridPrefix}${LANDSCAPE_COLUMNS} FROM variant_scores WHERE gene = ? AND pos BETWEEN ? AND ?`
        ).all as any)(storedGene, sPos, ePos);
      } catch {
        raw = (stmtFor(
          db,
          `SELECT ${ridPrefix}* FROM variant_scores WHERE gene = ? AND pos BETWEEN ? AND ?`
        ).all as any)(storedGene, sPos, ePos);
      }
    }
  }
  if (!raw || raw.length === 0) return null;
  return { rows: raw, minPos: sPos as number, maxPos: ePos as number };
}

export function readLandscapeRows(
  db: DatabaseSync,
  gene: string,
  startPos: number | undefined,
  endPos: number | undefined,
  numberingIn: GeneNumbering | null,
  storePolicy: () => string | null,
  /** "auto" (default) uses the rowid range for whole-gene reads when it is dense; "index" forces the index (tests). */
  strategy: "auto" | "index" = "auto"
): LandscapeRowsResult | null {
  const stored = resolveStoredGeneSymbols(db, gene);
  if (stored.length === 0) return null;

  const wholeGene = startPos === undefined || endPos === undefined;
  const knownTranscript = typeof numberingIn?.transcript === "string" ? numberingIn.transcript : null;
  let fetched: any[];
  let ePos: number;

  if (stored.length === 1) {
    const part = readSymbolLandscapeRows(db, stored[0], startPos, endPos, knownTranscript, strategy, false);
    if (!part) return null;
    fetched = part.rows;
    ePos = part.maxPos;
  } else {
    const parts = stored
      .map(symbol => readSymbolLandscapeRows(db, symbol, startPos, endPos, knownTranscript, strategy, true))
      .filter((p): p is { rows: any[]; minPos: number; maxPos: number } => p !== null);
    if (parts.length === 0) return null;
    fetched = parts.flatMap(p => p.rows).sort(byIndexOrder);
    ePos = endPos ?? Math.max(...parts.map(p => p.maxPos));
  }

  let numbering = numberingIn;
  if (!numbering) {
    if (wholeGene) {
      const pairs = new Map<string, NumberingGroup>();
      for (const r of fetched) {
        const basis = typeof r.transcript_basis === "string" ? r.transcript_basis : null;
        const transcript = r.transcript ?? null;
        pairs.set(`${basis}|${transcript}`, { basis, transcript });
      }
      // A store without the transcript_basis column returns rows without it: the scan's own catch path.
      numbering = fetched.length > 0 && !("transcript_basis" in fetched[0])
        ? { transcript: undefined, basis: "unknown" }
        : deriveGeneNumbering([...pairs.values()]);
    } else {
      numbering = computeGeneNumbering(db, gene);
    }
  }
  const rows = fetched.filter(r => rowFollowsNumbering(r, numbering!));
  if (rows.length === 0) return null;
  const transcripts = new Set(rows.map(r => r.transcript).filter(Boolean));
  return {
    candidates: rows.map(landscapeCandidateFromRow),
    maxPos: ePos as number,
    transcript: transcripts.size === 1 ? ([...transcripts][0] as string) : null,
    transcriptBasis: numbering.transcript === undefined ? windowBasisFromRows(rows, storePolicy) : numbering.basis,
    numbering
  };
}

const FUSED_MAX_SNVS_PER_CODON = 9;
const FUSED_AMINO_ACIDS = new Set("ACDEFGHIKLMNPQRSTVWY".split(""));

const COL_RID = 0;
const COL_CHR = 1;
const COL_POS_GENOMIC = 2;
const COL_POS = 3;
const COL_REF = 4;
const COL_ALT = 5;
const COL_AAREF = 6;
const COL_AAALT = 7;
const COL_AA_CHANGE = 8;
const COL_TRANSCRIPT = 9;
const COL_TRANSCRIPT_BASIS = 10;
const COL_REVEL = 11;
const COL_AM = 12;
const COL_GERP = 13;
const COL_PHYLOP = 14;

function byArrayBucketOrder(a: SQLOutputValue[], b: SQLOutputValue[]): number {
  const rx = a[COL_REF] ?? null;
  const ry = b[COL_REF] ?? null;
  if (rx !== ry) {
    if (rx === null) return -1;
    if (ry === null) return 1;
    return rx < ry ? -1 : 1;
  }
  const ax = a[COL_ALT] ?? null;
  const ay = b[COL_ALT] ?? null;
  if (ax !== ay) {
    if (ax === null) return -1;
    if (ay === null) return 1;
    return ax < ay ? -1 : 1;
  }
  return ((a[COL_RID] as number | null) ?? 0) - ((b[COL_RID] as number | null) ?? 0);
}

function compareAsciiAlt(a: SubstitutionScore, b: SubstitutionScore): number {
  return a.alt < b.alt ? -1 : a.alt > b.alt ? 1 : 0;
}

function compareAscendingNumber(a: number, b: number): number {
  return a - b;
}

function fallbackReadAndAggregate(
  db: DatabaseSync,
  gene: string,
  startPos: number | undefined,
  endPos: number | undefined,
  numberingIn: GeneNumbering | null,
  storePolicy: () => string | null,
  aggregate: { start: number; end?: number; sequence: string | null },
  strategy: "auto" | "index"
): (LandscapeRowsResult & { aggregated: AggregateOutput }) | null {
  const res = readLandscapeRows(db, gene, startPos, endPos, numberingIn, storePolicy, strategy);
  if (!res) return null;
  const aggregated = aggregateLandscape(res.candidates, {
    start: aggregate.start,
    end: aggregate.end ?? res.maxPos,
    sequence: aggregate.sequence,
    choice: { transcript: res.transcript, basis: res.transcriptBasis },
  });
  return { ...res, candidates: [], aggregated };
}

/**
 * Fused array-mode read + per-residue aggregation with full SQL-window semantic parity against
 * `readLandscapeRows` followed by `aggregateLandscape`. Never pushes `aggregate.start`/`aggregate.end`
 * into SQL `WHERE`; falls back cleanly on multi-alias merges, legacy schemas, and Node builds without
 * `StatementSync.prototype.setReturnArrays`.
 */
export function readAndAggregateLandscapeRows(
  db: DatabaseSync,
  gene: string,
  startPos: number | undefined,
  endPos: number | undefined,
  numberingIn: GeneNumbering | null,
  storePolicy: () => string | null,
  aggregate: { start: number; end?: number; sequence: string | null },
  strategy: "auto" | "index" = "auto"
): (LandscapeRowsResult & { aggregated: AggregateOutput }) | null {
  const stored = resolveStoredGeneSymbols(db, gene);
  if (stored.length === 0) return null;
  if (stored.length > 1) {
    return fallbackReadAndAggregate(db, gene, startPos, endPos, numberingIn, storePolicy, aggregate, strategy);
  }

  const storedGene = stored[0];
  const wholeGene = startPos === undefined || endPos === undefined;
  const knownTranscript = typeof numberingIn?.transcript === "string" ? numberingIn.transcript : null;
  const span = wholeGene && strategy !== "index" ? denseRowidSpan(db, storedGene) : null;
  const hasRid = span !== null;

  let sPos = startPos;
  let ePos = endPos;
  let raw: SQLOutputValue[][] | null = null;
  let filteredByTranscript = false;

  if (span) {
    if (knownTranscript !== null) {
      try {
        const stmt = arrayStmtFor(
          db,
          `SELECT rowid, ${LANDSCAPE_COLUMNS} FROM variant_scores WHERE rowid BETWEEN ? AND ? AND +gene = ? AND (transcript = ? OR transcript_basis IS NULL)`
        );
        if (!stmt) {
          return fallbackReadAndAggregate(db, gene, startPos, endPos, numberingIn, storePolicy, aggregate, strategy);
        }
        raw = stmt.all(span.lo, span.hi, storedGene, knownTranscript) as unknown as SQLOutputValue[][];
        filteredByTranscript = true;
      } catch {
        return fallbackReadAndAggregate(db, gene, startPos, endPos, numberingIn, storePolicy, aggregate, strategy);
      }
    } else {
      try {
        const stmt = arrayStmtFor(
          db,
          `SELECT rowid, ${LANDSCAPE_COLUMNS} FROM variant_scores WHERE rowid BETWEEN ? AND ? AND +gene = ?`
        );
        if (!stmt) {
          return fallbackReadAndAggregate(db, gene, startPos, endPos, numberingIn, storePolicy, aggregate, strategy);
        }
        raw = stmt.all(span.lo, span.hi, storedGene) as unknown as SQLOutputValue[][];
      } catch {
        return fallbackReadAndAggregate(db, gene, startPos, endPos, numberingIn, storePolicy, aggregate, strategy);
      }
    }
    if (raw.length === 0) return null;

    // Scan maxPos across all fetched rows BEFORE rowFollowsNumbering filtering.
    let hasNumericPos = false;
    let maxRawPos = -Infinity;
    for (let i = 0; i < raw.length; i++) {
      const p = raw[i][COL_POS];
      if (typeof p === "number" && (!hasNumericPos || p > maxRawPos)) {
        hasNumericPos = true;
        maxRawPos = p;
      }
    }
    const fallbackMax = hasNumericPos ? maxRawPos : (raw[raw.length - 1][COL_POS] as number);
    if (filteredByTranscript) {
      const boundary = (stmtFor(db, "SELECT MIN(pos) as min_pos, MAX(pos) as max_pos FROM variant_scores WHERE gene = ?").get as any)(storedGene) as
        | { min_pos: number | null; max_pos: number | null }
        | undefined;
      ePos = boundary?.max_pos ?? fallbackMax;
    } else {
      ePos = fallbackMax;
    }
  } else {
    if (sPos === undefined || ePos === undefined) {
      const boundary = (stmtFor(db, "SELECT MIN(pos) as min_pos, MAX(pos) as max_pos FROM variant_scores WHERE gene = ?").get as any)(storedGene) as
        | { min_pos: number | null; max_pos: number | null }
        | undefined;
      if (!boundary || boundary.min_pos === null) return null;
      sPos = boundary.min_pos;
      ePos = boundary.max_pos as number;
    }
    if (knownTranscript !== null) {
      try {
        const stmt = arrayStmtFor(
          db,
          `SELECT rowid, ${LANDSCAPE_COLUMNS} FROM variant_scores WHERE gene = ? AND pos BETWEEN ? AND ? AND (transcript = ? OR transcript_basis IS NULL)`
        );
        if (!stmt) {
          return fallbackReadAndAggregate(db, gene, startPos, endPos, numberingIn, storePolicy, aggregate, strategy);
        }
        raw = stmt.all(storedGene, sPos, ePos, knownTranscript) as unknown as SQLOutputValue[][];
      } catch {
        return fallbackReadAndAggregate(db, gene, startPos, endPos, numberingIn, storePolicy, aggregate, strategy);
      }
    } else {
      try {
        const stmt = arrayStmtFor(
          db,
          `SELECT rowid, ${LANDSCAPE_COLUMNS} FROM variant_scores WHERE gene = ? AND pos BETWEEN ? AND ?`
        );
        if (!stmt) {
          return fallbackReadAndAggregate(db, gene, startPos, endPos, numberingIn, storePolicy, aggregate, strategy);
        }
        raw = stmt.all(storedGene, sPos, ePos) as unknown as SQLOutputValue[][];
      } catch {
        return fallbackReadAndAggregate(db, gene, startPos, endPos, numberingIn, storePolicy, aggregate, strategy);
      }
    }
    if (raw.length === 0) return null;
  }

  const maxPos = ePos as number;
  let numbering = numberingIn;
  if (!numbering) {
    if (wholeGene) {
      const pairs = new Map<string, NumberingGroup>();
      for (let i = 0; i < raw.length; i++) {
        const r = raw[i];
        const rawBasis = r[COL_TRANSCRIPT_BASIS];
        const basis = typeof rawBasis === "string" ? rawBasis : null;
        const transcript = (r[COL_TRANSCRIPT] ?? null) as string | null;
        pairs.set(`${basis ?? ""}|${transcript ?? ""}`, { basis, transcript });
      }
      numbering = deriveGeneNumbering([...pairs.values()]);
    } else {
      numbering = computeGeneNumbering(db, gene);
    }
  }

  const aggStart = aggregate.start;
  const aggEnd = aggregate.end ?? maxPos;
  const sequence = aggregate.sequence;
  const validAggBounds = aggEnd >= aggStart && Number.isFinite(aggStart) && Number.isFinite(aggEnd);
  const aggSpan = validAggBounds ? Math.floor(aggEnd - aggStart) + 1 : 0;
  const byPos = validAggBounds ? new Array<SQLOutputValue[][] | undefined>(aggSpan) : null;

  // Pass 1: numbering filter, full SQL-window metadata, and residue bucketing.
  let numberedCount = 0;
  const distinctTranscripts = new Set<SQLOutputValue>();
  const windowBases = numbering.transcript === undefined ? new Set<string>() : null;

  for (let i = 0; i < raw.length; i++) {
    const r = raw[i];
    const rowBasis = r[COL_TRANSCRIPT_BASIS];
    if (rowBasis === "first-listed") continue;
    const rowTx = r[COL_TRANSCRIPT];
    if (typeof rowBasis === "string" && numbering.transcript !== undefined) {
      if (numbering.transcript === null || rowTx !== numbering.transcript) continue;
    }
    numberedCount++;
    if (rowTx && distinctTranscripts.size < 2) distinctTranscripts.add(rowTx);
    if (windowBases && typeof rowBasis === "string") windowBases.add(rowBasis);

    if (byPos) {
      const rPos = r[COL_POS];
      if (typeof rPos === "number" && rPos >= aggStart && rPos <= aggEnd && Number.isInteger(rPos - aggStart)) {
        const idx = rPos - aggStart;
        let bucket = byPos[idx];
        if (!bucket) {
          bucket = [];
          byPos[idx] = bucket;
        }
        bucket.push(r);
      }
    }
  }

  if (numberedCount === 0) return null;

  const resTranscript = distinctTranscripts.size === 1 ? (([...distinctTranscripts][0]) as string) : null;
  let transcriptBasis: TranscriptBasis;
  if (windowBases) {
    if (windowBases.size === 0) {
      const policy = storePolicy();
      transcriptBasis = policy === "mane" || policy === "ensembl-canonical" ? policy : "unknown";
    } else {
      windowBases.delete("single");
      if (windowBases.size === 0 || (windowBases.size === 1 && windowBases.has("mane"))) transcriptBasis = "mane";
      else if (windowBases.size === 1 && windowBases.has("ensembl-canonical")) transcriptBasis = "ensembl-canonical";
      else transcriptBasis = "unknown";
    }
  } else {
    transcriptBasis = numbering.basis;
  }

  if (!validAggBounds || !byPos) {
    return {
      candidates: [],
      maxPos,
      transcript: resTranscript,
      transcriptBasis,
      numbering,
      aggregated: { positions: [], qualityFlags: [] },
    };
  }

  // Per-call scratch collections (never module-global) cleared once per non-empty residue.
  const seenKeys = new Set<string>();
  const ntGerp = new Map<string, number>();
  const ntPhylop = new Map<string, number>();
  const aarefCounts = new Map<string, number>();
  const subsMap = new Map<string, SubstitutionScore>();
  const unnamedList: Array<{ revel: number | null; am: number | null }> = [];

  let lastRawChr: SQLOutputValue = undefined as unknown as SQLOutputValue;
  let lastChrPrefix = "";

  const qualityFlags: string[] = [];
  let mismatches = 0;
  const positions = new Array<LandscapePositionData>(aggSpan);

  for (let idx = 0; idx < aggSpan; idx++) {
    const pos = aggStart + idx;
    const bucket = byPos[idx];
    if (!bucket) {
      positions[idx] = {
        residx: pos,
        aaref: null,
        refMismatch: false,
        revelMean: null,
        revelMin: null,
        revelMax: null,
        revelCount: 0,
        amMean: null,
        amMin: null,
        amMax: null,
        amCount: 0,
        gerp: null,
        phylop: null,
        nucleotideCount: 0,
        substitutions: [],
      };
      continue;
    }

    if (hasRid && bucket.length > 1) bucket.sort(byArrayBucketOrder);

    seenKeys.clear();
    ntGerp.clear();
    ntPhylop.clear();
    aarefCounts.clear();
    subsMap.clear();
    unnamedList.length = 0;

    for (let j = 0; j < bucket.length; j++) {
      const r = bucket[j];
      if (resTranscript && (r[COL_TRANSCRIPT] ?? null) !== resTranscript) continue;

      const rawChr = r[COL_CHR];
      const rawPosGenomic = r[COL_POS_GENOMIC];
      let nucleotideKey: string | null = null;
      if (rawChr && rawPosGenomic) {
        if (rawChr !== lastRawChr) {
          lastRawChr = rawChr;
          lastChrPrefix = `chr${String(rawChr).replace(/^chr/i, "")}:`;
        }
        nucleotideKey = `${lastChrPrefix}${String(rawPosGenomic)}`;
      }

      let parsed: { ref: string | null; alt: string | null } | null = null;
      const fromChange = () => (parsed ??= parseAminoAcidChange(r[COL_AA_CHANGE]));
      const aaref = normalizeAminoAcid(r[COL_AAREF]) ?? fromChange().ref;
      const aaalt = normalizeAminoAcid(r[COL_AAALT]) ?? fromChange().alt;

      const rawRef = r[COL_REF];
      const rawAlt = r[COL_ALT];
      const refStr = rawRef === null || rawRef === undefined ? "?" : String(rawRef);
      const altStr = rawAlt === null || rawAlt === undefined ? "?" : String(rawAlt);
      const variantKey = nucleotideKey
        ? `${nucleotideKey}:${refStr}>${altStr}`
        : `${pos}:${refStr}>${altStr}:${aaref ?? "?"}${aaalt ?? "?"}`;

      const gerp = toFiniteOrNull(r[COL_GERP]);
      const phylop = toFiniteOrNull(r[COL_PHYLOP]);
      const nt = nucleotideKey ?? variantKey;
      if (gerp !== null) ntGerp.set(nt, gerp);
      if (phylop !== null) ntPhylop.set(nt, phylop);
      if (aaref) aarefCounts.set(aaref, (aarefCounts.get(aaref) ?? 0) + 1);

      const isKnownAa = aaalt !== null && FUSED_AMINO_ACIDS.has(aaalt);
      if (aaalt !== null && (!isKnownAa || (aaref !== null && aaalt === aaref))) continue;
      if (seenKeys.has(variantKey)) continue;
      seenKeys.add(variantKey);

      const revel = toFiniteOrNull(r[COL_REVEL]);
      const am = toFiniteOrNull(r[COL_AM]);
      if (isKnownAa) {
        const prev = subsMap.get(aaalt);
        if (!prev) {
          subsMap.set(aaalt, {
            alt: aaalt,
            am,
            revel,
            revelSnvs: revel === null ? [] : [revel],
          });
        } else {
          if (prev.am === null) prev.am = am;
          if (revel !== null) {
            prev.revel = prev.revel === null ? revel : Math.max(prev.revel, revel);
            prev.revelSnvs!.push(revel);
          }
        }
      } else {
        unnamedList.push({ revel, am });
      }
    }

    let aaref: string | null = null;
    let bestCount = 0;
    for (const [aa, count] of aarefCounts) {
      if (count > bestCount) {
        bestCount = count;
        aaref = aa;
      }
    }
    const refMismatch = Boolean(sequence && aaref && sequence[pos - 1] && sequence[pos - 1] !== aaref);
    if (refMismatch) mismatches++;

    // Sum in insertion order (subsMap values, then unnamedList) before sorting substitutions
    // to preserve exact IEEE-754 addition order.
    const substitutions: SubstitutionScore[] = [];
    let revelSum = 0;
    let revelCount = 0;
    let revelMin = Infinity;
    let revelMax = -Infinity;
    let amSum = 0;
    let amCount = 0;
    let amMin = Infinity;
    let amMax = -Infinity;

    for (const sub of subsMap.values()) {
      const snvs = sub.revelSnvs!;
      if (snvs.length > 1) snvs.sort(compareAscendingNumber);
      substitutions.push(sub);
      if (sub.revel !== null) {
        revelSum += sub.revel;
        revelCount++;
        if (sub.revel < revelMin) revelMin = sub.revel;
        if (sub.revel > revelMax) revelMax = sub.revel;
      }
      if (sub.am !== null) {
        amSum += sub.am;
        amCount++;
        if (sub.am < amMin) amMin = sub.am;
        if (sub.am > amMax) amMax = sub.am;
      }
    }
    for (let k = 0; k < unnamedList.length; k++) {
      const u = unnamedList[k];
      if (u.revel !== null) {
        revelSum += u.revel;
        revelCount++;
        if (u.revel < revelMin) revelMin = u.revel;
        if (u.revel > revelMax) revelMax = u.revel;
      }
      if (u.am !== null) {
        amSum += u.am;
        amCount++;
        if (u.am < amMin) amMin = u.am;
        if (u.am > amMax) amMax = u.am;
      }
    }
    if (substitutions.length > 1) substitutions.sort(compareAsciiAlt);
    if (seenKeys.size > FUSED_MAX_SNVS_PER_CODON) qualityFlags.push(`overcount:${pos}`);

    let gerpSum = 0;
    for (const v of ntGerp.values()) gerpSum += v;
    let phylopSum = 0;
    for (const v of ntPhylop.values()) phylopSum += v;

    positions[idx] = {
      residx: pos,
      aaref,
      refMismatch,
      revelMean: revelCount ? revelSum / revelCount : null,
      revelMin: revelCount ? revelMin : null,
      revelMax: revelCount ? revelMax : null,
      revelCount,
      amMean: amCount ? amSum / amCount : null,
      amMin: amCount ? amMin : null,
      amMax: amCount ? amMax : null,
      amCount,
      gerp: ntGerp.size ? gerpSum / ntGerp.size : null,
      phylop: ntPhylop.size ? phylopSum / ntPhylop.size : null,
      nucleotideCount: Math.max(ntGerp.size, ntPhylop.size),
      substitutions,
    };
  }
  if (mismatches > 0) qualityFlags.push(`ref-mismatch:${mismatches}`);

  return {
    candidates: [],
    maxPos,
    transcript: resTranscript,
    transcriptBasis,
    numbering,
    aggregated: { positions, qualityFlags },
  };
}
