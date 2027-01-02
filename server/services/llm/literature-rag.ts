import { DatabaseSync } from "node:sqlite";
import path from "path";
import fs from "fs";
import { getGeminiClient } from "./gemini-client.ts";
import { governedFetch, UPSTREAM_USER_AGENT } from "../infra/http-client.ts";
import { isEgressRefusal } from "../infra/egress-governor.ts";
import { EUROPE_PMC_SEARCH_TIMEOUT_MS } from "../../../src/shared/europePmcBudgets.ts";
import { inWriteTransaction } from "../../utils/sqlite-transaction.ts";
import { CircuitBreaker } from "../../utils/concurrency.ts";

/**
 * Bring a pre-existing table up to the current schema.
 *
 * `CREATE TABLE IF NOT EXISTS` is a no-op on an existing database, so a table created by
 * an older build would silently lack `cache_key`/`has_embedding`/`url` and every query
 * selecting them would throw. The columns are added with ALTER and backfilled: rows
 * written before query-scoping existed are attributed to their gene's default query.
 */
export function migrateLiteratureSchema(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(literature_abstracts)").all() as Array<{ name: string }>;
  if (columns.length === 0) return;

  const existing = new Set(columns.map((column) => column.name));
  for (const [name, definition] of [
    ["has_embedding", "INTEGER NOT NULL DEFAULT 1"],
    ["url", "TEXT"],
    ["publication_types", "TEXT"],
    ["mesh_headings", "TEXT"],
    ["author_keywords", "TEXT"]
  ] as Array<[string, string]>) {
    if (!existing.has(name)) {
      db.exec(`ALTER TABLE literature_abstracts ADD COLUMN ${name} ${definition}`);
    }
  }

  const syncColumns = db.prepare("PRAGMA table_info(literature_syncs)").all() as Array<{ name: string }>;
  if (syncColumns.length > 0 && !syncColumns.some((column) => column.name === "hit_count")) {
    db.exec("ALTER TABLE literature_syncs ADD COLUMN hit_count INTEGER");
  }
  if (syncColumns.length > 0 && !syncColumns.some(column => column.name === "next_cursor")) {
    db.exec("ALTER TABLE literature_syncs ADD COLUMN next_cursor TEXT");
  }
  if (syncColumns.length > 0 && !syncColumns.some(column => column.name === "embedded_at")) {
    db.exec("ALTER TABLE literature_syncs ADD COLUMN embedded_at INTEGER");
  }

  // Rows written before query-scoping existed carry no membership; attribute them to the
  // gene's default query, which is the set they were fetched for. The NOT EXISTS clause is
  // what makes this safe to run on every startup: papers whose only membership is a custom
  // query (GENE::query) *do* have membership, so they are never re-attributed to the
  // gene's default set. An unguarded INSERT here re-attributed custom-search papers to the
  // default list on every restart, polluting it until the gene's next default sync.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_literature_members_paper ON literature_query_members(paper_id);
    INSERT OR IGNORE INTO literature_query_members (cache_key, paper_id, added_at)
      SELECT UPPER(TRIM(gene)), id, created_at FROM literature_abstracts
       WHERE NOT EXISTS (
         SELECT 1 FROM literature_query_members m WHERE m.paper_id = literature_abstracts.id
       );
  `);
}

/**
 * Shared-state database path.
 *
 * Resolved per call and preferring the explicit override: the same file is written by the
 * biophysical queue, and gating only on `NODE_ENV === "test"` made test safety depend on a
 * variable Vitest merely defaults — an ambient value would have used the real database.
 */
function resolveSharedStatePath(): string {
  // In-memory under test (ordering matters: this module reads the DB synchronously, and the
  // tests assert on an empty database rather than on a redirected file). The override is
  // honoured in production so an operator can relocate the file.
  if (process.env.NODE_ENV === "test") return ":memory:";
  return process.env.SHARED_STATE_DB_PATH ?? path.join(process.cwd(), "data", "shared_state.sqlite");
}

let dbInstance: DatabaseSync | null = null;

function getDb(): DatabaseSync {
  if (!dbInstance) {
    const targetDbPath = resolveSharedStatePath();
    if (targetDbPath !== ":memory:") {
      const dir = path.dirname(targetDbPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }
    dbInstance = new DatabaseSync(targetDbPath);
    if (targetDbPath !== ":memory:") {
      dbInstance.exec("PRAGMA journal_mode = WAL;");
      dbInstance.exec("PRAGMA busy_timeout = 5000;");
    }
    dbInstance.exec(`
      CREATE TABLE IF NOT EXISTS literature_abstracts (
        id TEXT PRIMARY KEY,
        gene TEXT NOT NULL,
        title TEXT NOT NULL,
        abstract TEXT NOT NULL,
        authors TEXT,
        journal TEXT,
        year INTEGER,
        embedding BLOB NOT NULL,
        created_at INTEGER NOT NULL,
        has_embedding INTEGER NOT NULL DEFAULT 1,
        url TEXT,
        publication_types TEXT,
        mesh_headings TEXT,
        author_keywords TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_literature_gene ON literature_abstracts(gene);

      /* Which queries a paper belongs to. A paper can match the gene's default query and
         an ad-hoc custom query at once, and one row per PMID cannot express that, so
         membership lives here and the abstract row stays single-copy. */
      CREATE TABLE IF NOT EXISTS literature_query_members (
        cache_key TEXT NOT NULL,
        paper_id TEXT NOT NULL,
        added_at INTEGER NOT NULL,
        PRIMARY KEY (cache_key, paper_id)
      );
      CREATE INDEX IF NOT EXISTS idx_literature_members_key ON literature_query_members(cache_key);

      /* Last successful sweep per query, so a stale set can be refreshed on a TTL rather
         than only when the caller passes force=true. The hit_count column holds what
         Europe PMC reported, which lets the UI explain a list shorter than the live
         site's count. The embedded_at column is the last sweep that also tried to embed the
         papers; it stays NULL for a set that was only browsed. */
      CREATE TABLE IF NOT EXISTS literature_syncs (
        cache_key TEXT PRIMARY KEY,
        query TEXT NOT NULL,
        synced_at INTEGER NOT NULL,
        hit_count INTEGER,
        embedded_at INTEGER
      );
    `);
    migrateLiteratureSchema(dbInstance);
  }
  return dbInstance;
}

/**
 * How long a per-gene sync stays authoritative.
 *
 * Without this the table was append-only: `force` re-inserted rows via
 * `INSERT OR REPLACE` but nothing ever left, so every later request returned every
 * paper ever matched — including papers only matched by a one-off custom query.
 */
const LITERATURE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Bump when the cached citation payload changes so old incomplete rows are re-fetched. */
export const LITERATURE_CACHE_SCHEMA_VERSION = 3;

/** Cache key for a (gene, query) pair. The query is part of the identity of the result
 *  set, so it must be part of the key — otherwise a custom search overwrites the
 *  default view's rows and all later default reads report the custom results. */
export function literatureCacheKey(gene: string, query?: string): string {
  const cleanGene = gene.trim().toUpperCase();
  const normalizedQuery = query?.trim() ? query.trim() : "";
  const prefix = `v${LITERATURE_CACHE_SCHEMA_VERSION}::${cleanGene}`;
  return normalizedQuery ? `${prefix}::${normalizedQuery}` : prefix;
}

/** Records a completed sweep. A sweep that did not embed leaves `embeddedAt` out, which keeps the
 *  time already stored. */
export function recordLiteratureSync(
  cacheKey: string,
  query: string,
  hitCount: number | null = null,
  nextCursor: string | null = null,
  syncedAt = Date.now(),
  embeddedAt: number | null = null
): void {
  getDb()
    .prepare(
      `INSERT INTO literature_syncs (cache_key, query, synced_at, hit_count, next_cursor, embedded_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET
         query = excluded.query,
         synced_at = excluded.synced_at,
         hit_count = excluded.hit_count,
         next_cursor = excluded.next_cursor,
         embedded_at = COALESCE(excluded.embedded_at, literature_syncs.embedded_at)`
    )
    .run(cacheKey, query, syncedAt, hitCount, nextCursor, embeddedAt);
}

export function getLiteratureNextCursor(cacheKey: string): string | null {
  const row = getDb().prepare("SELECT next_cursor FROM literature_syncs WHERE cache_key = ?").get(cacheKey) as { next_cursor: string | null } | undefined;
  return row?.next_cursor ?? null;
}

export function getLastLiteratureSync(cacheKey: string): number | null {
  const row = getDb()
    .prepare("SELECT synced_at FROM literature_syncs WHERE cache_key = ?")
    .get(cacheKey) as { synced_at: number } | undefined;
  return row ? row.synced_at : null;
}

/**
 * How many records Europe PMC reported matching the query on the last sweep.
 *
 * The API returns one page, so this is normally larger than the number of stored rows;
 * surfacing it is what lets the UI say "showing 25 of 1,204" instead of appearing to
 * have lost results.
 */
export function getLiteratureHitCount(cacheKey: string): number | null {
  const row = getDb()
    .prepare("SELECT hit_count FROM literature_syncs WHERE cache_key = ?")
    .get(cacheKey) as { hit_count: number | null } | undefined;
  return row && typeof row.hit_count === "number" ? row.hit_count : null;
}

/**
 * Whether a cached result set should be refreshed.
 *
 * A missing sync record means the set was never completed, and an expired one means it is
 * older than the TTL. Both cases re-fetch; a warm set inside the window is served as-is.
 */
export function isLiteratureCacheStale(cacheKey: string): boolean {
  const syncedAt = getLastLiteratureSync(cacheKey);
  if (syncedAt === null) return true;
  return Date.now() - syncedAt > LITERATURE_CACHE_TTL_MS;
}

/**
 * Whether the set needs an embedding sweep before its papers can be ranked.
 *
 * Kept apart from `isLiteratureCacheStale` because browsing stores papers without embeddings: a
 * set that was only browsed is fresh to list but has nothing to rank.
 */
export function isLiteratureEmbeddingStale(cacheKey: string): boolean {
  const row = getDb()
    .prepare("SELECT embedded_at FROM literature_syncs WHERE cache_key = ?")
    .get(cacheKey) as { embedded_at: number | null } | undefined;
  const embeddedAt = row?.embedded_at ?? null;
  return embeddedAt === null || Date.now() - embeddedAt > LITERATURE_CACHE_TTL_MS;
}

/** Strip control characters (notably newlines) before interpolating untrusted
 *  input — a gene symbol or custom query — into a log line. */
function safeLog(value: string): string {
  return value.replace(/[\r\n]+/g, " ");
}

/**
 * Replace the membership of `cacheKey` with exactly `paperIds`.
 *
 * Called only after the new rows are fully inserted (see the sync loop), never
 * before: replacing first and then dying mid-loop used to destroy the previous good
 * set and leave a partial cache with no sync record, so every GET re-synced until a
 * run finally completed. Memberships for this key that the fresh sweep no longer
 * matched are dropped, and abstract rows left with no membership at all are deleted.
 * A paper still referenced by another query (or another gene) keeps its row.
 */
function replaceLiteratureMembership(cacheKey: string, paperIds: string[]): void {
  const db = getDb();
  const keep = new Set(paperIds);

  // One transaction: a crash between the membership deletes and the orphan delete below would
  // leave abstract rows with no membership, which the next startup's backfill gives to the default key.
  inWriteTransaction(db, () => {
    const existing = db
      .prepare("SELECT paper_id FROM literature_query_members WHERE cache_key = ?")
      .all(cacheKey) as Array<{ paper_id: string }>;

    const deleteMember = db.prepare("DELETE FROM literature_query_members WHERE cache_key = ? AND paper_id = ?");
    for (const row of existing) {
      if (!keep.has(row.paper_id)) {
        deleteMember.run(cacheKey, row.paper_id);
      }
    }

    db.prepare("DELETE FROM literature_abstracts WHERE id NOT IN (SELECT paper_id FROM literature_query_members)").run();
  });
}

export function resetDbForTesting(): void {
  dbInstance = null;
  inFlightSyncs.clear();
  inFlightSearches.clear();
  pmcCircuit.recordSuccess();
}

/** Closes the literature RAG SQLite handle during server shutdown. */
export function closeLiteratureDb(): void {
  try {
    dbInstance?.close();
  } catch (_) {}
  dbInstance = null;
}

/**
 * Typed-array → BLOB.
 *
 * `Float32Array.prototype.buffer` is the *whole* ArrayBuffer, not this view's slice:
 * a `new Float32Array(768)` happens to span its buffer today, but any pooled or
 * subarray'ed vector would serialize a window starting at the pool's origin, storing
 * bytes that do not correspond to the vector. byteOffset/byteLength keeps them equal.
 */
function vectorToBuffer(vector: Float32Array): Buffer {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
}

// Math utility to calculate Cosine Similarity
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  let dotProduct = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dotProduct += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
}

// In-flight sync de-duplication map with per-waiter abort tracking so one cancelled
// request never aborts a shared background sync for other active callers.
interface InFlightSyncEntry {
  promise: Promise<number>;
  attachSignal: (signal?: AbortSignal) => Promise<number>;
}
const inFlightSyncs = new Map<string, InFlightSyncEntry>();

// In-flight live search de-duplication map so concurrent callers (e.g. LiteratureView and
// AI summary selection opening together) share one upstream request per (gene, query).
interface InFlightSearchEntry {
  promise: Promise<LiteratureSearchResult>;
  attachSignal: (signal?: AbortSignal) => Promise<LiteratureSearchResult>;
}
const inFlightSearches = new Map<string, InFlightSearchEntry>();

// Shared by every request to Europe PMC: 5 failures in a row open it for about 60 s, then one trial runs.
const pmcCircuit = new CircuitBreaker(5, 60_000);

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isRetryablePmcError(err: unknown, status?: number): boolean {
  if (isEgressRefusal(err)) return false;
  const effectiveStatus = status ?? (err as { statusCode?: unknown } | null | undefined)?.statusCode;
  if (typeof effectiveStatus === "number") {
    return effectiveStatus >= 500;
  }
  if (err instanceof SyntaxError) return true;
  const message = err instanceof Error ? err.message : String(err ?? "");
  if (/circuit breaker is OPEN|every curated PMID|exceeds one page|\b429\b/i.test(message)) {
    return false;
  }
  const name = (err as { name?: string } | null | undefined)?.name;
  if (name === "AbortError" || name === "TimeoutError") return false;
  if (/Europe PMC API request failed:\s*4\d\d\b/.test(message)) return false;
  return true;
}

/** Throws while the breaker refuses requests. Returning takes the trial, so call it once per operation. */
function checkPmcCircuit(): void {
  if (!pmcCircuit.canExecute()) {
    throw new Error("Europe PMC API circuit breaker is OPEN. Requests blocked temporarily.");
  }
}

/** Nothing was sent, so this must not count as a failure: that would restart the cooldown or end the running trial. */
function isPmcCircuitRefusal(err: unknown): boolean {
  return err instanceof Error && err.message.includes("circuit breaker is OPEN");
}

// Dynamic embedding query using Google Gen AI SDK
export async function getEmbedding(
  text: string,
  customApiKey?: string,
  signal?: AbortSignal,
  taskType: "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY" = "RETRIEVAL_DOCUMENT"
): Promise<Float32Array> {
  if (signal?.aborted) {
    throw new Error("Aborted");
  }
  const ai = getGeminiClient(customApiKey);

  const embedPromise = ai.models.embedContent({
    model: "gemini-embedding-001",
    contents: text,
    config: {
      taskType,
      outputDimensionality: 768,
      abortSignal: signal,
    }
  });
  // Prevent unhandled rejection if the SDK rejects after Promise.race has already timed out or aborted.
  embedPromise.catch(() => {});

  const timeoutMs = 15000;
  let timeoutId: any;
  let onAbortListener: any;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(new Error("Embedding request timed out"));
    }, timeoutMs);

    if (signal) {
      onAbortListener = () => {
        reject(new Error("Aborted"));
      };
      signal.addEventListener("abort", onAbortListener);
    }
  });

  try {
    const response = (await Promise.race([embedPromise, timeoutPromise])) as any;
    // @google/genai returns `embeddings[]`; accept the legacy singular shape too
    // so existing cached/test adapters remain compatible.
    const values = response?.embeddings?.[0]?.values ?? response?.embedding?.values;
    if (Array.isArray(values) && values.length > 0) {
      return new Float32Array(values);
    }
    throw new Error("Failed to generate text embedding: values missing from API response.");
  } finally {
    clearTimeout(timeoutId);
    if (signal && onAbortListener) {
      signal.removeEventListener("abort", onAbortListener);
    }
  }
}

const EMBED_BATCH_MAX = 100;
const EMBED_FALLBACK_CONCURRENCY = 8;

function isPermanentEmbedAuthOrConfigError(err: unknown): boolean {
  const status = (err as { status?: number; statusCode?: number } | null | undefined)?.status
    ?? (err as { status?: number; statusCode?: number } | null | undefined)?.statusCode;
  if (status === 401 || status === 403) return true;
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /GEMINI_API_KEY.*(?:required|placeholder)|API[_ ]KEY[_ ]INVALID|invalid api key|permission[_ ]denied/i.test(msg);
}

function isBatchItemFallbackError(err: unknown): boolean {
  const status = (err as { status?: number; statusCode?: number } | null | undefined)?.status
    ?? (err as { status?: number; statusCode?: number } | null | undefined)?.statusCode;
  if (status === 400) return true;
  if (typeof status === "number" && (status === 429 || status >= 500)) return false;
  const msg = err instanceof Error ? err.message : String(err ?? "");
  if (/429|rate limit|quota|resource_exhausted|timed out|timeout|5\d\d|unavailable|econn|fetch failed/i.test(msg)) {
    return false;
  }
  return /batch embedding (count mismatch|values missing)|invalid[_ ]argument|\b400\b/i.test(msg);
}

async function getEmbeddingsBatch(
  texts: string[],
  customApiKey?: string,
  signal?: AbortSignal,
  taskType: "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY" = "RETRIEVAL_DOCUMENT"
): Promise<Float32Array[]> {
  if (signal?.aborted) throw new Error("Aborted");
  if (texts.length === 0) return [];
  const ai = getGeminiClient(customApiKey);
  const out: Float32Array[] = [];
  for (let start = 0; start < texts.length; start += EMBED_BATCH_MAX) {
    if (signal?.aborted) throw new Error("Aborted");
    const chunk = texts.slice(start, start + EMBED_BATCH_MAX);
    const embedPromise = ai.models.embedContent({
      model: "gemini-embedding-001",
      contents: chunk,
      config: { taskType, outputDimensionality: 768, abortSignal: signal },
    });
    // Prevent unhandled rejection if the SDK rejects after Promise.race has already timed out or aborted.
    embedPromise.catch(() => {});

    const timeoutMs = 15000;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let onAbortListener: (() => void) | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error("Embedding request timed out")), timeoutMs);
      if (signal) {
        onAbortListener = () => reject(new Error("Aborted"));
        signal.addEventListener("abort", onAbortListener);
      }
    });

    try {
      const response = (await Promise.race([embedPromise, timeoutPromise])) as any;
      const list = response?.embeddings;
      if (!Array.isArray(list) || list.length !== chunk.length) {
        throw new Error("Batch embedding count mismatch");
      }
      for (const item of list) {
        if (!Array.isArray(item?.values) || item.values.length === 0) {
          throw new Error("Batch embedding values missing");
        }
        out.push(new Float32Array(item.values));
      }
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      if (signal && onAbortListener) signal.removeEventListener("abort", onAbortListener);
    }
  }
  return out;
}

function insertCitationsBatch(
  items: Array<{ citation: NormalizedCitation; buffer: Buffer; hasEmbedding: boolean }>,
  gene: string,
  cacheKey: string
): number {
  if (items.length === 0) return 0;
  const db = getDb();
  const now = Date.now();
  try {
    inWriteTransaction(db, () => {
      const upsertAbs = db.prepare(
        `INSERT INTO literature_abstracts
           (id, gene, title, abstract, authors, journal, year, url, publication_types, mesh_headings, author_keywords, embedding, has_embedding, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           gene = excluded.gene,
           title = excluded.title,
           abstract = excluded.abstract,
           authors = excluded.authors,
           journal = excluded.journal,
           year = excluded.year,
           url = excluded.url,
           publication_types = excluded.publication_types,
           mesh_headings = excluded.mesh_headings,
           author_keywords = excluded.author_keywords,
           embedding = CASE WHEN excluded.has_embedding = 1 THEN excluded.embedding ELSE literature_abstracts.embedding END,
           has_embedding = CASE WHEN excluded.has_embedding = 1 THEN 1 ELSE literature_abstracts.has_embedding END,
           created_at = excluded.created_at`
      );
      const upsertMember = db.prepare(
        `INSERT OR REPLACE INTO literature_query_members (cache_key, paper_id, added_at) VALUES (?, ?, ?)`
      );
      for (const { citation, buffer, hasEmbedding } of items) {
        upsertAbs.run(
          citation.id,
          gene,
          citation.title,
          citation.abstract,
          citation.authors,
          citation.journal,
          citation.year,
          citation.url,
          citation.publicationTypes ? JSON.stringify(citation.publicationTypes) : null,
          citation.meshHeadings ? JSON.stringify(citation.meshHeadings) : null,
          citation.authorKeywords ? JSON.stringify(citation.authorKeywords) : null,
          buffer,
          hasEmbedding ? 1 : 0,
          now
        );
        upsertMember.run(cacheKey, citation.id, now);
      }
    });
    return items.length;
  } catch {
    // Fall back row-by-row so one bad row never drops the other valid papers in the batch.
    let saved = 0;
    for (const { citation, buffer, hasEmbedding } of items) {
      try {
        insertCitation(citation, gene, cacheKey, buffer, hasEmbedding);
        saved++;
      } catch (dbErr: any) {
        console.warn(`[RAG Warning] Failed to insert paper for PMID ${citation.id}:`, dbErr.message);
      }
    }
    return saved;
  }
}

// Helper to format PubMed/MeSH queries for Europe PMC Lucene/REST syntax
export function formatQueryForEuropePmc(query: string | undefined, gene: string): string {
  if (!query || !query.trim()) {
    return `${gene} AND (mutation OR variant OR functional OR "pathogenic")`;
  }
  const stripped = query
    .replace(/\[Gene\]/gi, "")
    .replace(/\[All\s+Fields\]/gi, "")
    .replace(/\[Title\/Abstract\]/gi, "")
    .replace(/\[TIAB\]/gi, "")
    .replace(/\[Mesh\]/gi, "")
    .trim();

  // A custom query used to *replace* the gene clause outright. The results were still
  // stored under the gene's bucket, so a bare `cancer` query filed unrelated papers as
  // this gene's literature. Scope the free-text terms to the gene instead.
  if (!stripped) return `${gene} AND (mutation OR variant OR functional OR "pathogenic")`;
  // Whole-word match, not substring: a plain `includes(gene)` check treated the token
  // `FACE` as containing gene `ACE` and silently skipped scoping, filing unscoped
  // papers under the gene's bucket. Symbols like `HLA-B` are matched as whole words too
  // (`HLA-B27` does not count as a mention of `HLA-B` and stays scoped).
  const escapedGene = gene.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`\\b${escapedGene}\\b`, "i").test(stripped)) return stripped;
  return `(${stripped}) AND ${gene}`;
}

/**
 * Europe PMC's `id` field carries PPR/PMC accessions for records that have no PubMed ID,
 * so the record must say which identifier it actually holds: `source` drives
 * `buildPaperUrl`, which picks each record's canonical page — PubMed, PMC, or Europe PMC
 * for preprints — instead of a dead `pubmed.ncbi.nlm.nih.gov/<id>/` deep link.
 */
export interface PmcPaper {
  pmid?: string;
  id?: string;
  source?: string;
  doi?: string;
  title?: string;
  abstractText?: string;
  synopsis?: string;
  authorString?: string;
  journalInfo?: { journal?: { title?: string } };
  journalTitle?: string;
  pubYear?: string;
  firstPublicationDate?: string;
  pubTypeList?: { pubType?: PmcMetadataValue } | PmcMetadataValue;
  meshHeadingList?: { meshHeading?: PmcMetadataValue } | PmcMetadataValue;
  keywordList?: { keyword?: PmcMetadataValue } | PmcMetadataValue;
}

type PmcMetadataItem = string | { descriptorName?: string; text?: string; "#text"?: string };
type PmcMetadataValue = PmcMetadataItem | PmcMetadataItem[];

export interface NormalizedCitation {
  id: string;
  title: string;
  abstract: string;
  authors: string;
  journal: string;
  year: number | null;
  url: string;
  publicationTypes?: string[];
  meshHeadings?: string[];
  authorKeywords?: string[];
}

function normalizeYear(paper: PmcPaper): number | null {
  const raw = paper.pubYear ?? (paper.firstPublicationDate ? paper.firstPublicationDate.slice(0, 4) : undefined);
  if (!raw) return null;
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function metadataList(value: unknown, property: string): string[] {
  const raw = Array.isArray(value)
    ? value
    : value && typeof value === "object" && property in value
      ? (value as Record<string, unknown>)[property]
      : [];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const asText = (item: unknown): string | null => {
    if (typeof item === "string") return item;
    if (!item || typeof item !== "object") return null;
    const entry = item as Record<string, unknown>;
    return [entry.descriptorName, entry.text, entry["#text"]].find((candidate): candidate is string => typeof candidate === "string") ?? null;
  };
  return [...new Set(list.map(asText).filter((item): item is string => item !== null).map(item => cleanLiteratureText(item).trim()).filter(Boolean))];
}

/**
 * Strip publisher markup from a title or abstract.
 *
 * Europe PMC copies inline markup from the publishers in two forms: raw tags (`<i>`)
 * and entity-encoded tags (`&lt;i&gt;`). The list view renders text nodes, so both must
 * end up as plain text. Decode *first*, then strip: the old order stripped tags before
 * decoding, so an entity-encoded `<i>` decoded into a raw tag that nothing removed and
 * titles rendered on screen as literal `&lt;i&gt;In Vivo&lt;/i&gt;`. `&amp;` decodes last
 * so an intentionally escaped entity (`ATP &amp;amp; …`) survives one level rather than
 * collapsing to `&`. Headings become paragraph breaks; `<br>` becomes a newline.
 */
export function cleanLiteratureText(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?(h4|h3|h2|h1)>/gi, "\n\n")
    // Tag-shaped only: `<` + optional `/` + a letter. A decoded bare `<` from prose like
    // `p < 0.05` must not start a match that runs to the next `>` and eats everything
    // between — that silently deleted abstract text on entity-decoded input.
    .replace(/<\/?[a-zA-Z][^>]*>/g, "")
    .replace(/&amp;/gi, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Canonical link for a record. Registered PMIDs and PMC accessions get their own stable
 * PubMed/PMC path; anything else falls back to a Europe PMC search for the identifier.
 */
export function buildPaperUrl(pmid: string, paper: PmcPaper): string {
  const source = (paper.source || "").toUpperCase();
  if (source === "PPR") return `https://europepmc.org/article/PPR/${encodeURIComponent(pmid)}`;
  if (source === "PMC" || /^PMC\d+$/i.test(pmid)) return `https://www.ncbi.nlm.nih.gov/pmc/articles/${pmid}/`;
  if (/^\d+$/.test(pmid)) return `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`;
  return `https://europepmc.org/search?query=${encodeURIComponent(pmid)}`;
}

/**
 * Map one Europe PMC record to the citation shape the API returns, or `null` when the
 * record has no usable identity. Records without an abstract are now *kept*: dropping
 * them silently made the returned count disagree with Europe PMC's own hit count, and a
 * title-only citation is still a legitimate reference. Titles, authors, and journal are
 * run through the same cleaning — titles regularly carry the same entity-encoded markup
 * as abstracts, and un-decoded `&lt;i&gt;` was rendering literally in the list view.
 */
function toCitation(paper: PmcPaper): NormalizedCitation | null {
  const pmid = paper.pmid || paper.id;
  if (!pmid) return null;

  const publicationTypes = metadataList(paper.pubTypeList, "pubType");
  const meshHeadings = metadataList(paper.meshHeadingList, "meshHeading");
  const authorKeywords = metadataList(paper.keywordList, "keyword");
  return {
    id: pmid,
    title: cleanLiteratureText(paper.title || "") || "Untitled Publication",
    abstract: cleanLiteratureText(paper.abstractText || paper.synopsis || ""),
    authors:
      cleanLiteratureText(paper.authorString || "").replace(/\s+/g, " ").trim() ||
      "Unknown Authors",
    journal:
      cleanLiteratureText(paper.journalInfo?.journal?.title || paper.journalTitle || "")
        .replace(/\s+/g, " ")
        .trim() || "Unknown Journal",
    year: normalizeYear(paper),
    url: buildPaperUrl(pmid, paper),
    ...(publicationTypes.length ? { publicationTypes } : {}),
    ...(meshHeadings.length ? { meshHeadings } : {}),
    ...(authorKeywords.length ? { authorKeywords } : {}),
  };
}

function mapPapers(results: PmcPaper[]): { citations: NormalizedCitation[]; skipped: number } {
  const citations: NormalizedCitation[] = [];
  let skipped = 0;
  for (const paper of results) {
    const citation = toCitation(paper);
    if (citation) citations.push(citation);
    else skipped++;
  }
  return { citations, skipped };
}

function insertCitation(citation: NormalizedCitation, gene: string, cacheKey: string, embedding: Buffer, hasEmbedding: boolean): void {
  const db = getDb();
  const now = Date.now();

  // The abstract row is keyed by PMID alone, so a paper shared by several queries is
  // stored once. `INSERT OR REPLACE` would drop a previously-good embedding when a later
  // sync fails to embed, so keep the existing row's embedding when this one has none.
  // The row insert and its membership insert are one transaction (see inWriteTransaction), so
  // a crash between them cannot strand a membership-less row for the startup backfill
  // to mis-attribute to the default key.
  inWriteTransaction(db, () => {
    db.prepare(
      `INSERT INTO literature_abstracts
         (id, gene, title, abstract, authors, journal, year, url, publication_types, mesh_headings, author_keywords, embedding, has_embedding, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         gene = excluded.gene,
         title = excluded.title,
         abstract = excluded.abstract,
         authors = excluded.authors,
         journal = excluded.journal,
         year = excluded.year,
         url = excluded.url,
         publication_types = excluded.publication_types,
         mesh_headings = excluded.mesh_headings,
         author_keywords = excluded.author_keywords,
         embedding = CASE WHEN excluded.has_embedding = 1 THEN excluded.embedding ELSE literature_abstracts.embedding END,
         has_embedding = CASE WHEN excluded.has_embedding = 1 THEN 1 ELSE literature_abstracts.has_embedding END,
         created_at = excluded.created_at`
    ).run(
      citation.id,
      gene,
      citation.title,
      citation.abstract,
      citation.authors,
      citation.journal,
      citation.year,
      citation.url,
      citation.publicationTypes ? JSON.stringify(citation.publicationTypes) : null,
      citation.meshHeadings ? JSON.stringify(citation.meshHeadings) : null,
      citation.authorKeywords ? JSON.stringify(citation.authorKeywords) : null,
      embedding,
      hasEmbedding ? 1 : 0,
      now
    );

    db.prepare(
      `INSERT OR REPLACE INTO literature_query_members (cache_key, paper_id, added_at) VALUES (?, ?, ?)`
    ).run(cacheKey, citation.id, now);
  });
}

/** Europe PMC returns one page per request; this is that page's size. The UI reports the
 *  true hit count so a shorter list is explained rather than looking like a bug. */
export const EUROPE_PMC_PAGE_SIZE = 25;
export const EUROPE_PMC_PAGE_TIMEOUT_MS = 15_000;
export { EUROPE_PMC_SEARCH_TIMEOUT_MS };
export const EUROPE_PMC_HYDRATE_TIMEOUT_MS = 15_000;

/** One explicit page; never replaces the cached first-page membership or its provenance. */
export async function fetchLiteraturePage(gene: string, query: string | undefined, cursor: string, signal?: AbortSignal): Promise<{ citations: NormalizedCitation[]; hitCount: number | null; nextCursor: string | null }> {
  checkPmcCircuit();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), EUROPE_PMC_PAGE_TIMEOUT_MS);
  const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]);
  try {
    const params = new URLSearchParams({ query: formatQueryForEuropePmc(query, gene), format: "json", resultType: "core", pageSize: String(EUROPE_PMC_PAGE_SIZE), cursorMark: cursor });
    const res = await governedFetch(`https://www.ebi.ac.uk/europepmc/webservices/rest/search?${params}`, {
      signal: combined,
      headers: { Accept: "application/json" },
    });
    if (!res.ok) throw new Error(`Europe PMC API request failed: ${res.status}`);
    const data = await res.json();
    const records = data.resultList?.result ?? [];
    const { citations } = mapPapers(records);
    pmcCircuit.recordSuccess();
    return { citations, hitCount: typeof data.hitCount === "number" ? data.hitCount : null,
      nextCursor: records.length >= EUROPE_PMC_PAGE_SIZE && typeof data.nextCursorMark === "string" && data.nextCursorMark !== cursor ? data.nextCursorMark : null };
  } catch (err) { if (!signal?.aborted && !isEgressRefusal(err)) pmcCircuit.recordFailure(); throw err; }
  finally { clearTimeout(timer); }
}

/** Hydrate verified provider PMIDs directly, without a gene filter or search-cache membership. */
export async function fetchCitationsByPmids(pmids: readonly string[], signal?: AbortSignal): Promise<CitationRow[]> {
  const ids = [...new Set(pmids.filter(id => /^\d+$/.test(id)))];
  if (ids.length === 0) return [];
  if (ids.length > EUROPE_PMC_PAGE_SIZE) throw new Error("Curated PMID hydration exceeds one page");
  const query = `(${ids.map(id => `EXT_ID:${id}`).join(" OR ")}) AND SRC:MED`;
  checkPmcCircuit();
  const timeoutController = new AbortController();
  const deadlineAt = Date.now() + EUROPE_PMC_HYDRATE_TIMEOUT_MS;
  const timer = setTimeout(
    () => timeoutController.abort(new DOMException("Curated PMID hydration timed out", "TimeoutError")),
    EUROPE_PMC_HYDRATE_TIMEOUT_MS
  );
  const combinedSignal = AbortSignal.any([timeoutController.signal, ...(signal ? [signal] : [])]);
  const url = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(query)}&format=json&resultType=core&pageSize=${EUROPE_PMC_PAGE_SIZE}`;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await governedFetch(url, {
          headers: { Accept: "application/json" },
          signal: combinedSignal,
          deadlineAt,
        });
        if (!response.ok) {
          const err = new Error(`Europe PMC API request failed: ${response.status}`);
          (err as { statusCode?: number }).statusCode = response.status;
          throw err;
        }
        const data = await response.json();
        if (combinedSignal.aborted) throw combinedSignal.reason ?? new DOMException("Aborted", "AbortError");
        const { citations } = mapPapers(data.resultList?.result ?? []);
        const expected = new Set(ids);
        const exact = citations.filter(c => expected.has(c.id));
        pmcCircuit.recordSuccess(); // the service answered, even when a PMID is missing from the answer
        if (exact.length !== ids.length) throw new Error("Europe PMC did not return every curated PMID");
        return exact;
      } catch (error) {
        if (
          attempt === 0 &&
          !combinedSignal.aborted &&
          isRetryablePmcError(error) &&
          deadlineAt - Date.now() >= 3_000
        ) {
          await abortableDelay(250, combinedSignal);
          continue;
        }
        throw error;
      }
    }
    throw new Error("Europe PMC curated PMID hydration failed");
  } catch (error) {
    const isSemantic = error instanceof Error && error.message.includes("every curated PMID");
    if (!signal?.aborted && !isEgressRefusal(error) && !isSemantic) pmcCircuit.recordFailure();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// Fetch papers from Europe PMC Search JSON API
export async function syncLiteratureForGene(
  gene: string,
  customApiKey?: string,
  signal?: AbortSignal,
  customQuery?: string
): Promise<number> {
  if (signal?.aborted) {
    return 0;
  }

  const cleanGene = gene.trim().toUpperCase();
  const cacheKey = literatureCacheKey(cleanGene, customQuery);

  if (inFlightSyncs.has(cacheKey)) {
    console.log(`[RAG] Reusing in-flight literature sync for key: ${cacheKey}`);
    return inFlightSyncs.get(cacheKey)!.attachSignal(signal);
  }

  // Set a timeout of 30 seconds for the entire sync process
  const timeoutController = new AbortController();
  const syncTimeoutId = setTimeout(() => timeoutController.abort(), 30000);
  let activeWaiters = 0;

  const syncPromise = (async () => {
    const formattedQuery = formatQueryForEuropePmc(customQuery, cleanGene);
    console.log(`[RAG] Querying Europe PMC literature for: ${safeLog(formattedQuery)}...`);

    const url = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(formattedQuery)}&format=json&resultType=core&pageSize=${EUROPE_PMC_PAGE_SIZE}`;

    try {
      checkPmcCircuit();

      const fetchController = new AbortController();
      const fetchTimeoutId = setTimeout(() => fetchController.abort(), 15000);
      const cleanupAbort = () => fetchController.abort();

      timeoutController.signal.addEventListener("abort", cleanupAbort);

      let res: Response;
      try {
        res = await governedFetch(url, {
          headers: { "Accept": "application/json", "User-Agent": UPSTREAM_USER_AGENT },
          signal: fetchController.signal
        });
      } finally {
        clearTimeout(fetchTimeoutId);
        timeoutController.signal.removeEventListener("abort", cleanupAbort);
      }

      if (!res.ok) {
        throw new Error(`Europe PMC API request failed: ${res.statusText}`);
      }

      const data = await res.json();
      pmcCircuit.recordSuccess();

      const results: PmcPaper[] = data.resultList?.result || [];
      const { citations, skipped } = mapPapers(results);
      const hitCount = typeof data.hitCount === "number" ? data.hitCount : null;

      if (skipped > 0) {
        console.warn(`[RAG] Skipped ${skipped}/${results.length} Europe PMC records with no identifier for ${cleanGene}.`);
      }

      // Membership is replaced only after the new rows are all inserted (below), not
      // before: replacing first and then timing out mid-loop destroyed the previous good
      // set and left a partial cache. An aborted run now leaves the old set intact (plus
      // whatever prefix of the new set landed), the sync record stays unwritten, and the
      // next request retries instead of serving the partial set as complete.
      if (citations.length === 0) {
        console.log(`[RAG] No articles found on Europe PMC for gene: ${safeLog(cleanGene)}`);
        // An empty result is still a completed sweep: recording it stops every later
        // request from re-querying a gene that genuinely has no literature.
        replaceLiteratureMembership(cacheKey, []);
        const sweptAt = Date.now();
        recordLiteratureSync(cacheKey, formattedQuery, hitCount, typeof data.nextCursorMark === "string" && citations.length < (hitCount ?? 0) ? data.nextCursorMark : null, sweptAt, sweptAt);
        return 0;
      }

      console.log(`[RAG] Found ${citations.length} papers for ${safeLog(cleanGene)}. Embedding and storing...`);

      const textsToEmbed = citations.map((citation) => `Title: ${citation.title}\nAbstract: ${citation.abstract}`);
      const prepared: Array<{ citation: NormalizedCitation; buffer: Buffer; hasEmbedding: boolean }> = new Array(citations.length);
      let abortedDuringEmbed = false;
      let transientBatchEmbedFailed = false;

      if (timeoutController.signal.aborted) {
        console.warn(`[RAG Warning] Literature sync timed out or aborted.`);
        abortedDuringEmbed = true;
      } else {
        try {
          const embeddings = await getEmbeddingsBatch(textsToEmbed, customApiKey, timeoutController.signal);
          for (let i = 0; i < citations.length; i++) {
            prepared[i] = { citation: citations[i], buffer: vectorToBuffer(embeddings[i]), hasEmbedding: true };
          }
        } catch (batchErr: any) {
          if (timeoutController.signal.aborted || batchErr?.message === "Aborted") {
            console.warn(`[RAG Warning] Literature sync timed out or aborted while embedding batch for ${safeLog(cleanGene)}.`);
            abortedDuringEmbed = true;
          } else if (!isBatchItemFallbackError(batchErr)) {
            transientBatchEmbedFailed = !isPermanentEmbedAuthOrConfigError(batchErr);
            console.warn(`[RAG Warning] Batch embedding failed for ${safeLog(cleanGene)} (${batchErr?.message ?? batchErr}); storing zero vectors.`);
            const zero = vectorToBuffer(new Float32Array(768));
            for (let i = 0; i < citations.length; i++) {
              prepared[i] = { citation: citations[i], buffer: zero, hasEmbedding: false };
            }
          } else {
            console.warn(`[RAG Warning] Batch embedding rejected (${batchErr?.message ?? batchErr}); falling back per item.`);
            let nextIdx = 0;
            const workers = Array.from({ length: Math.min(EMBED_FALLBACK_CONCURRENCY, citations.length) }, async () => {
              while (!abortedDuringEmbed && nextIdx < citations.length) {
                if (timeoutController.signal.aborted) {
                  abortedDuringEmbed = true;
                  return;
                }
                const i = nextIdx++;
                const citation = citations[i];
                try {
                  const embedding = await getEmbedding(textsToEmbed[i], customApiKey, timeoutController.signal);
                  prepared[i] = { citation, buffer: vectorToBuffer(embedding), hasEmbedding: true };
                } catch (embedErr: any) {
                  if (timeoutController.signal.aborted || embedErr?.message === "Aborted") {
                    console.warn(`[RAG Warning] Literature sync timed out or aborted while embedding PMID ${citation.id}.`);
                    abortedDuringEmbed = true;
                    return;
                  }
                  console.warn(`[RAG Warning] Failed to embed abstract for PMID ${citation.id}:`, embedErr.message);
                  prepared[i] = { citation, buffer: vectorToBuffer(new Float32Array(768)), hasEmbedding: false };
                }
              }
            });
            await Promise.all(workers);
          }
        }
      }

      const ready = abortedDuringEmbed || timeoutController.signal.aborted
        ? prepared.filter((item): item is { citation: NormalizedCitation; buffer: Buffer; hasEmbedding: boolean } => Boolean(item))
        : prepared;
      const embeddedCount = ready.filter((item) => item.hasEmbedding).length;
      const successCount = ready.length > 0 ? insertCitationsBatch(ready, cleanGene, cacheKey) : 0;

      // Only a completed sweep may claim the set as fresh: an interrupted sync must not
      // suppress the retry that would fill in the rows it never reached. Membership is
      // pruned here — after every row landed — so the set tracks the live query instead
      // of accumulating every paper ever matched, without risking a partial overwrite.
      if (!timeoutController.signal.aborted) {
        replaceLiteratureMembership(cacheKey, citations.map((citation) => citation.id));
        const nextCursor = typeof data.nextCursorMark === "string" && citations.length < (hitCount ?? 0) ? data.nextCursorMark : null;
        // Transient batch-embed outage (429/5xx/timeout): keep fetched citations for browsing,
        // but stamp synced_at and embedded_at 60s before TTL expiry so a later retry re-runs embedding.
        const syncedAt = citations.length > 0 && embeddedCount === 0 && transientBatchEmbedFailed
          ? Date.now() - LITERATURE_CACHE_TTL_MS + 60_000
          : Date.now();
        recordLiteratureSync(cacheKey, formattedQuery, hitCount, nextCursor, syncedAt, syncedAt);
      }

      console.log(`[RAG] Successfully synced and embedded ${successCount}/${citations.length} papers for ${safeLog(cleanGene)}`);
      return successCount;
    } catch (err: any) {
      if (err.message && err.message.includes("Europe PMC API") && !isPmcCircuitRefusal(err)) {
        pmcCircuit.recordFailure();
      }
      console.warn(`[RAG Warning] Gene literature sync failed for ${safeLog(cleanGene)}:`, err.message || err);
      return 0;
    } finally {
      clearTimeout(syncTimeoutId);
    }
  })();

  const attachSignal = (waiterSignal?: AbortSignal): Promise<number> => {
    if (!waiterSignal) {
      activeWaiters++;
      return syncPromise.then((count) => {
        activeWaiters = Math.max(0, activeWaiters - 1);
        return count;
      });
    }
    if (waiterSignal.aborted) {
      return Promise.resolve(0);
    }
    activeWaiters++;
    return new Promise<number>((resolve) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        waiterSignal.removeEventListener("abort", onAbort);
        activeWaiters = Math.max(0, activeWaiters - 1);
        if (activeWaiters === 0) {
          releaseSync();
          timeoutController.abort();
        }
        resolve(0);
      };
      waiterSignal.addEventListener("abort", onAbort, { once: true });
      syncPromise.then(
        (count) => {
          if (settled) return;
          settled = true;
          waiterSignal.removeEventListener("abort", onAbort);
          activeWaiters = Math.max(0, activeWaiters - 1);
          resolve(count);
        },
        () => {
          if (settled) return;
          settled = true;
          waiterSignal.removeEventListener("abort", onAbort);
          activeWaiters = Math.max(0, activeWaiters - 1);
          resolve(0);
        }
      );
    });
  };

  const entry = { promise: syncPromise, attachSignal };
  inFlightSyncs.set(cacheKey, entry);

  // Cleanup map when completed.
  //
  // Must be `.then(onFulfilled, onRejected)` and NOT `.finally(...)`: `.finally()` returns a
  // *derived* promise that rejects whenever `syncPromise` rejects, and nothing handles that
  // derived promise — which is an unhandled rejection, and Node 22 terminates the process on
  // those. That is how an aborted literature sync used to take the whole server down mid-request.
  function releaseSync() {
    if (inFlightSyncs.get(cacheKey) === entry) {
      inFlightSyncs.delete(cacheKey);
    }
  }
  syncPromise.then(releaseSync, releaseSync);

  return attachSignal(signal);
}

// Main RAG Retrieval logic
export interface LiteratureCitation {
  id: string;
  title: string;
  abstract: string;
  authors: string;
  journal: string;
  year: number | null;
  url: string | null;
  publicationTypes?: string[];
  meshHeadings?: string[];
  authorKeywords?: string[];
  similarity: number;
}

/** A citation as returned to list UIs: no embedding, no similarity. */
export type CitationRow = Omit<LiteratureCitation, "similarity">;

interface AbstractRow {
  id: string;
  title: string;
  abstract: string;
  authors: string | null;
  journal: string | null;
  year: number | null;
  url: string | null;
  publication_types: string | null;
  mesh_headings: string | null;
  author_keywords: string | null;
}

function parseMetadataColumn(value: string | null): string[] | undefined {
  if (!value) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every(item => typeof item === "string") ? parsed : undefined;
  } catch (_) {
    return undefined;
  }
}

function rowToCitation(row: AbstractRow): CitationRow {
  const publicationTypes = parseMetadataColumn(row.publication_types);
  const meshHeadings = parseMetadataColumn(row.mesh_headings);
  const authorKeywords = parseMetadataColumn(row.author_keywords);
  return {
    id: row.id,
    title: row.title,
    abstract: row.abstract,
    authors: row.authors || "Unknown Authors",
    journal: row.journal || "Unknown Journal",
    year: row.year,
    url: row.url,
    ...(publicationTypes ? { publicationTypes } : {}),
    ...(meshHeadings ? { meshHeadings } : {}),
    ...(authorKeywords ? { authorKeywords } : {}),
  };
}

/**
 * Rebuild a Float32Array from a SQLite BLOB.
 *
 * The driver hands back a Uint8Array that may be a view onto a larger pooled
 * ArrayBuffer, so `row.embedding.buffer` is not necessarily this row's bytes.
 * Respecting byteOffset/byteLength is what makes the reconstructed vector the stored one.
 */
function bufferToVector(blob: Uint8Array): Float32Array {
  return new Float32Array(blob.buffer, blob.byteOffset, Math.floor(blob.byteLength / 4));
}

export async function retrieveRelevantLiterature(
  gene: string,
  query: string,
  customApiKey?: string,
  signal?: AbortSignal,
  limit = 5,
  options?: { throwOnEmbedError?: boolean }
): Promise<LiteratureCitation[]> {
  const db = getDb();
  const cleanGene = gene.trim().toUpperCase();
  const cacheKey = literatureCacheKey(cleanGene);

  // 1. Refresh whenever the gene's default set was never embedded (missing, only browsed, or an
  // interrupted sync) or was embedded longer ago than the TTL. An empty embedding sync records its
  // completion too, so a gene with no papers is not queried again.
  if (isLiteratureEmbeddingStale(cacheKey)) {
    console.log(`[RAG] Embeddings missing or stale for gene ${cleanGene}. Triggering sync...`);
    await syncLiteratureForGene(cleanGene, customApiKey, signal).catch(() => {});
  }

  if (signal?.aborted) {
    if (options?.throwOnEmbedError) {
      throw signal.reason ?? new DOMException("Aborted", "AbortError");
    }
    return [];
  }

  // 2. Load cached literature that belongs to this gene's default set.
  // Keep the SELECT column list in sync with the cast below: node:sqlite returns
  // untyped rows, so a dropped/renamed column would silently widen to `unknown`.
  const rows = db
    .prepare(
      `SELECT a.id, a.title, a.abstract, a.authors, a.journal, a.year, a.url, a.publication_types, a.mesh_headings, a.author_keywords, a.embedding, a.has_embedding
         FROM literature_abstracts a
         JOIN literature_query_members m ON m.paper_id = a.id
        WHERE m.cache_key = ?`
    )
    .all(cacheKey) as unknown as Array<AbstractRow & { embedding: Uint8Array; has_embedding: number }>;

  if (rows.length === 0 || !rows.some(row => row.has_embedding)) {
    return [];
  }

  try {
    // 3. Embed the search query
    const queryVector = await getEmbedding(query, customApiKey, signal, "RETRIEVAL_QUERY");

    // 4. Compute cosine similarity in memory
    const citations: LiteratureCitation[] = [];
    for (const row of rows) {
      if (signal?.aborted) {
        if (options?.throwOnEmbedError) {
          throw signal.reason ?? new DOMException("Aborted", "AbortError");
        }
        return [];
      }
      // Rows whose embedding call failed hold a zero vector. cosineSimilarity would
      // report 0 for them, which is indistinguishable from a genuine non-match, so they
      // are excluded from ranking rather than returned as the weakest hits.
      if (!row.has_embedding) continue;

      const similarity = cosineSimilarity(queryVector, bufferToVector(row.embedding));
      citations.push({ ...rowToCitation(row), similarity });
    }

    // 5. Sort by relevance descending and return top 5
    return citations
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, limit);
  } catch (err: any) {
    console.error(`[RAG Error] Retrieval failed for query on gene ${cleanGene}:`, err?.message ?? err);
    if (options?.throwOnEmbedError) throw err;
    return [];
  }
}

/**
 * Raw cached citations for a gene, newest first.
 *
 * When `customQuery` is given the rows for that query's own cache key are returned, so a
 * search shows its own result set instead of whatever the gene's default set contains.
 */
export async function getGeneCitations(
  gene: string,
  signal?: AbortSignal,
  customQuery?: string
): Promise<CitationRow[]> {
  const db = getDb();
  const cleanGene = gene.trim().toUpperCase();
  const cacheKey = literatureCacheKey(cleanGene, customQuery);

  const countRow = db
    .prepare("SELECT COUNT(*) as count FROM literature_query_members WHERE cache_key = ?")
    .get(cacheKey) as { count: number } | undefined;
  const count = countRow ? countRow.count : 0;

  // Pre-warm in the background: the caller gets an empty page immediately and the next
  // request is served from cache. Gated on staleness as well as emptiness — `count === 0`
  // stays true forever for a gene whose sweep recorded zero hits (membership is empty by
  // definition), and the ungated version fired a Europe PMC sync on *every* request for
  // such genes. A fresh empty sync is a real answer; only a miss or an aged entry re-syncs.
  if (count === 0 && isLiteratureCacheStale(cacheKey)) {
    syncLiteratureForGene(cleanGene, undefined, signal, customQuery).catch(() => {});
    return [];
  }

  // Keep the SELECT column list in sync with the AbstractRow cast below.
  const rows = db
    .prepare(
      `SELECT a.id, a.title, a.abstract, a.authors, a.journal, a.year, a.url, a.publication_types, a.mesh_headings, a.author_keywords
         FROM literature_abstracts a
         JOIN literature_query_members m ON m.paper_id = a.id
        WHERE m.cache_key = ?
        ORDER BY a.year IS NULL, a.year DESC, a.title ASC`
    )
    .all(cacheKey) as unknown as AbstractRow[];

  return rows.map(rowToCitation);
}

/** Result of a custom-query search. `degraded` marks an upstream-failure fallback whose
 *  rows came from the gene's cached default set rather than this query's own sweep — the
 *  count, cursor and sync time are null in that case instead of pairing this key's values with
 *  a different set's citations (which would make the UI's "showing X of Y" lie). */
export interface LiteratureSearchResult {
  citations: CitationRow[];
  degraded: boolean;
  hitCount: number | null;
  nextCursor: string | null;
  syncedAt: number | null;
}

function degradedResult(citations: CitationRow[] = []): LiteratureSearchResult {
  return { citations, degraded: true, hitCount: null, nextCursor: null, syncedAt: null };
}

/**
 * The stored set for `cacheKey` with the metadata of the sweep that wrote it.
 *
 * One statement reads both, so another search cannot replace the set between the list and its
 * count. The LEFT JOINs keep the sync row when the set is empty.
 */
function readLiteratureSet(cacheKey: string): LiteratureSearchResult {
  // Keep the SELECT column list in sync with the cast below.
  const rows = getDb()
    .prepare(
      `SELECT s.hit_count, s.next_cursor, s.synced_at, a.id, a.title, a.abstract, a.authors, a.journal, a.year, a.url, a.publication_types, a.mesh_headings, a.author_keywords
         FROM literature_syncs s
         LEFT JOIN literature_query_members m ON m.cache_key = s.cache_key
         LEFT JOIN literature_abstracts a ON a.id = m.paper_id
        WHERE s.cache_key = ?
        ORDER BY a.year IS NULL, a.year DESC, a.title ASC`
    )
    .all(cacheKey) as unknown as Array<
      { hit_count: number | null; next_cursor: string | null; synced_at: number } & (AbstractRow | { id: null })
    >;
  const sync = rows[0];
  return {
    citations: rows.flatMap(row => (row.id === null ? [] : [rowToCitation(row)])),
    degraded: false,
    hitCount: sync?.hit_count ?? null,
    nextCursor: sync?.next_cursor ?? null,
    syncedAt: sync?.synced_at ?? null,
  };
}

// Live remote search function for custom queries from the Literature Inspector / Search edit
export async function searchGeneLiterature(
  gene: string,
  customApiKey?: string,
  signal?: AbortSignal,
  customQuery?: string,
  force = false
): Promise<LiteratureSearchResult> {
  const cleanGene = gene.trim().toUpperCase();
  const formattedQuery = formatQueryForEuropePmc(customQuery, cleanGene);
  const cacheKey = literatureCacheKey(cleanGene, customQuery);

  // Searches run on Enter/apply, not per keystroke, so the common path is: a fresh
  // cached set is served without going upstream (re-running the same query is instant),
  // and only an expired or never-fetched query reaches Europe PMC. `force` — the Sync
  // button — bypasses this and re-queries even a fresh entry.
  if (!force && !isLiteratureCacheStale(cacheKey)) {
    // A fresh, empty set is a real answer ("no matches"), not a cache miss.
    return readLiteratureSet(cacheKey);
  }

  if (signal?.aborted) {
    return degradedResult();
  }

  if (!force && inFlightSearches.has(cacheKey)) {
    return inFlightSearches.get(cacheKey)!.attachSignal(signal);
  }

  // A live search is a completed sweep of its own query, so it writes the same cache the
  // list reads. Rows are inserted first and membership is pruned after (same ordering as
  // the sync loop above), so a mid-store failure cannot strand a partial overwrite; the
  // rows are stored with a zero embedding marked unscorable. `syncLiteratureForGene`
  // (which embeds properly) is what later upgrades them.
  const storeResults = (citations: NormalizedCitation[], hitCount: number | null, nextCursor: string | null): void => {
    const zeroVector = vectorToBuffer(new Float32Array(768));
    for (const citation of citations) {
      try {
        insertCitation(citation, cleanGene, cacheKey, zeroVector, false);
      } catch (_) {
        // A single failed row must not discard the rest of the result set.
      }
    }
    replaceLiteratureMembership(cacheKey, citations.map((citation) => citation.id));
    recordLiteratureSync(cacheKey, formattedQuery, hitCount, nextCursor);
  };

  // Shared per-search upstream attempt with a 25 s ceiling (live FGFR3 gene queries measured
  // ~22.5 s) and one quick retry on transient 5xx / HTML error pages / transport drops. Waiters
  // attach per-caller signals so one caller detaching (e.g. a shorter summary deadline) never
  // aborts the fetch for another active caller such as the Literature tab.
  const startedAt = Date.now();
  const upstreamController = new AbortController();
  const deadlineAt = startedAt + EUROPE_PMC_SEARCH_TIMEOUT_MS;
  const liveTimeoutId = setTimeout(
    () => upstreamController.abort(new DOMException("Europe PMC search timed out", "TimeoutError")),
    EUROPE_PMC_SEARCH_TIMEOUT_MS
  );
  let activeWaiters = 0;
  let callerCancelled = false;

  const searchPromise: Promise<LiteratureSearchResult> = (async () => {
    let lastStatus: number | undefined;
    let succeeded = false;
    try {
      checkPmcCircuit();
      const url = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(formattedQuery)}&format=json&resultType=core&pageSize=${EUROPE_PMC_PAGE_SIZE}`;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (upstreamController.signal.aborted) break;
        try {
          const res = await governedFetch(url, {
            headers: { Accept: "application/json" },
            signal: upstreamController.signal,
            deadlineAt,
          });
          if (!res.ok) {
            lastStatus = res.status;
            const err = new Error(`Europe PMC API request failed: ${res.status} ${res.statusText}`);
            (err as { statusCode?: number }).statusCode = res.status;
            if (
              attempt === 0 &&
              !upstreamController.signal.aborted &&
              isRetryablePmcError(err, res.status) &&
              deadlineAt - Date.now() >= 4_000
            ) {
              await abortableDelay(250, upstreamController.signal);
              continue;
            }
            throw err;
          }

          const data = await res.json();
          if (callerCancelled) {
            return degradedResult();
          }
          pmcCircuit.recordSuccess();
          const { citations } = mapPapers(data.resultList?.result || []);
          const hitCount = typeof data.hitCount === "number" ? data.hitCount : null;
          // A successful query with no matches is a real answer; recording it caches the
          // empty set so it is not re-queried the next time the same search is executed.
          storeResults(citations, hitCount, typeof data.nextCursorMark === "string" && citations.length < (hitCount ?? 0) ? data.nextCursorMark : null);
          succeeded = true;
          break;
        } catch (attemptErr: any) {
          if (
            attempt === 0 &&
            !upstreamController.signal.aborted &&
            isRetryablePmcError(attemptErr) &&
            deadlineAt - Date.now() >= 4_000
          ) {
            await abortableDelay(250, upstreamController.signal);
            continue;
          }
          throw attemptErr;
        }
      }
    } catch (err: any) {
      if (callerCancelled) {
        return degradedResult();
      }
      const isTimedOut =
        upstreamController.signal.aborted &&
        (upstreamController.signal.reason as { name?: string } | undefined)?.name === "TimeoutError";
      if (!isEgressRefusal(err) && !isPmcCircuitRefusal(err) && (!upstreamController.signal.aborted || isTimedOut)) {
        pmcCircuit.recordFailure();
      }
      console.warn(
        `[RAG Warning] Live Europe PMC search failed for "${safeLog(formattedQuery)}" (${Date.now() - startedAt}ms${lastStatus ? `, HTTP ${lastStatus}` : ""}):`,
        err?.message || err
      );
    } finally {
      clearTimeout(liveTimeoutId);
    }

    if (callerCancelled) {
      return degradedResult();
    }

    if (succeeded) {
      // Return the canonical cache read, not the raw upstream page: the cached SELECT
      // orders by year (nulls last) while Europe PMC's page order is upstream-defined,
      // and serving upstream order here but cached order on re-render flipped the top-8
      // between the first and every later render of the same query. No `await` separates this
      // read from `storeResults`, so a second forced search cannot store its own set in between.
      return readLiteratureSet(cacheKey);
    }

    // Fallback (degraded): the upstream call failed, so search the cached abstracts for
    // this gene. These rows are NOT this query's own result set, which is exactly what
    // `degraded` tells the route so it does not report a mismatched hit count.
    if (customQuery && customQuery.trim()) {
      const rawTerms = customQuery
        .replace(/\[.*?\]/g, " ")
        .replace(/\b(AND|OR|NOT)\b/gi, " ")
        .replace(/[()",]/g, " ")
        .split(/\s+/)
        .map(t => t.trim().toLowerCase())
        .filter(t => t.length > 2 && t !== cleanGene.toLowerCase());

      if (rawTerms.length > 0) {
        const cached = await getGeneCitations(cleanGene, upstreamController.signal);
        const matched = cached.filter((row) => {
          const text = `${row.title} ${row.abstract}`.toLowerCase();
          return rawTerms.every(t => text.includes(t));
        });
        if (matched.length > 0) {
          return degradedResult(matched);
        }
      }
    }

    return degradedResult(await getGeneCitations(cleanGene, upstreamController.signal));
  })();

  function releaseSearch() {
    if (inFlightSearches.get(cacheKey) === entry) {
      inFlightSearches.delete(cacheKey);
    }
  }

  const attachSignal = (waiterSignal?: AbortSignal): Promise<LiteratureSearchResult> => {
    if (!waiterSignal) {
      activeWaiters++;
      return searchPromise.then(
        (res) => {
          activeWaiters = Math.max(0, activeWaiters - 1);
          return res;
        },
        (err) => {
          activeWaiters = Math.max(0, activeWaiters - 1);
          throw err;
        }
      );
    }
    if (waiterSignal.aborted) {
      return Promise.resolve(degradedResult());
    }
    activeWaiters++;
    return new Promise<LiteratureSearchResult>((resolve) => {
      let waiterSettled = false;
      const onAbort = () => {
        if (waiterSettled) return;
        waiterSettled = true;
        waiterSignal.removeEventListener("abort", onAbort);
        activeWaiters = Math.max(0, activeWaiters - 1);
        if (activeWaiters === 0) {
          callerCancelled = true;
          releaseSearch();
          upstreamController.abort(waiterSignal.reason ?? new DOMException("Aborted", "AbortError"));
        }
        resolve(degradedResult());
      };
      waiterSignal.addEventListener("abort", onAbort, { once: true });
      searchPromise.then(
        (res) => {
          if (waiterSettled) return;
          waiterSettled = true;
          waiterSignal.removeEventListener("abort", onAbort);
          activeWaiters = Math.max(0, activeWaiters - 1);
          resolve(res);
        },
        () => {
          if (waiterSettled) return;
          waiterSettled = true;
          waiterSignal.removeEventListener("abort", onAbort);
          activeWaiters = Math.max(0, activeWaiters - 1);
          resolve(degradedResult());
        }
      );
    });
  };

  const entry: InFlightSearchEntry = { promise: searchPromise, attachSignal };
  // The newest search is the one a later caller should join, forced or not. An older search that
  // finishes after this one does not remove it: `releaseSearch` only deletes its own entry.
  inFlightSearches.set(cacheKey, entry);
  searchPromise.then(releaseSearch, releaseSearch);

  return attachSignal(signal);
}
