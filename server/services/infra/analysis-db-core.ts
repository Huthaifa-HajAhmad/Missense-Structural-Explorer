import { CONSTRAINT_RELEASE } from "../../../src/shared/constraintSource.ts";
import { DatabaseSync } from "node:sqlite";
import { stmtFor } from "./sqlite-statements.ts";
import path from "path";
import fs from "fs";
import { CACHE_SCHEMA_VERSION } from "./cache-keys.ts";
import { CONFIG } from "../../config.ts";

export interface StoredVariantAnalysis {
  id: number;
  gene: string;
  variant: string;
  uniprotId: string;
  pos: number;
  wildType: string;
  mutant: string;
  acmgWeighting: string;
  alleleKey: string;
  acmgVerdict: string | null;
  payload: any;
  modelVersions: any;
  createdAt: string;
  updatedAt: string;
}

export type StoredVariantAnalysisSummary = Omit<StoredVariantAnalysis, "payload" | "modelVersions">;

/** A saved analysis whose evidence is older than this is not served any more. */
const ANALYSIS_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export interface AnalysisCacheOptions {
  /** Maximum age of cache in milliseconds (default: 30 days = 30 * 24 * 60 * 60 * 1000) */
  maxAgeMs?: number;
  /** Required pipeline engine version in model_versions_json */
  requiredVersion?: string;
  /** If true, bypass cache and return null */
  forceRefresh?: boolean;
  /** Persistent DNA/coding allele discriminator for variant_analyses_v2 (#367); defaults to "". */
  alleleKey?: string;
}

const dbInstances = new Map<string, DatabaseSync>();

export function getOrCreateSqliteDb(dbPath?: string): DatabaseSync {
  const targetPath = dbPath || process.env.ANALYSIS_DB_PATH || path.join(process.cwd(), "data", "analyses.sqlite");
  if (dbInstances.has(targetPath) && targetPath !== ":memory:") {
    return dbInstances.get(targetPath)!;
  }

  if (targetPath !== ":memory:") {
    const dir = path.dirname(targetPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  const db = new DatabaseSync(targetPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
  } catch (_) {}
  try {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16384;");
  } catch (_) {}

  try {
    initDatabaseSchema(db);
  } catch (err) {
    db.close();
    throw err;
  }

  if (targetPath !== ":memory:") {
    dbInstances.set(targetPath, db);
  }
  return db;
}

export function closeSqliteDb(dbPath?: string): void {
  const targetPath = dbPath || process.env.ANALYSIS_DB_PATH || path.join(process.cwd(), "data", "analyses.sqlite");
  if (dbInstances.has(targetPath)) {
    try {
      dbInstances.get(targetPath)?.close();
    } catch (_) {}
    dbInstances.delete(targetPath);
  }
}

export function initDatabaseSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS variant_analyses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      gene TEXT NOT NULL,
      variant TEXT NOT NULL,
      uniprot_id TEXT NOT NULL,
      pos INTEGER NOT NULL,
      wild_type TEXT NOT NULL,
      mutant TEXT NOT NULL,
      acmg_weighting TEXT NOT NULL DEFAULT 'standard',
      acmg_verdict TEXT,
      payload_json TEXT NOT NULL,
      model_versions_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(gene, variant, acmg_weighting)
    );

    CREATE INDEX IF NOT EXISTS idx_variant_analyses_lookup ON variant_analyses(gene, variant, acmg_weighting);
    CREATE INDEX IF NOT EXISTS idx_variant_analyses_uniprot_pos ON variant_analyses(uniprot_id, pos);
    CREATE INDEX IF NOT EXISTS idx_variant_analyses_created ON variant_analyses(created_at DESC);

    CREATE TABLE IF NOT EXISTS variant_analyses_v2 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      gene TEXT NOT NULL,
      variant TEXT NOT NULL,
      uniprot_id TEXT NOT NULL,
      pos INTEGER NOT NULL,
      wild_type TEXT NOT NULL,
      mutant TEXT NOT NULL,
      acmg_weighting TEXT NOT NULL DEFAULT 'standard',
      allele_key TEXT NOT NULL DEFAULT '',
      acmg_verdict TEXT,
      payload_json TEXT NOT NULL,
      model_versions_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(gene, variant, acmg_weighting, allele_key)
    );

    CREATE INDEX IF NOT EXISTS idx_variant_analyses_v2_lookup ON variant_analyses_v2(gene, variant, acmg_weighting, allele_key);
    CREATE INDEX IF NOT EXISTS idx_variant_analyses_v2_uniprot_pos ON variant_analyses_v2(uniprot_id, pos);
    CREATE INDEX IF NOT EXISTS idx_variant_analyses_v2_updated ON variant_analyses_v2(updated_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS external_cache (
      cache_key TEXT PRIMARY KEY,
      data_json TEXT NOT NULL,
      etag TEXT,
      source TEXT NOT NULL,
      fetched_at TEXT NOT NULL,
      expires_at TEXT,
      schema_version TEXT DEFAULT '${CACHE_SCHEMA_VERSION}'
    );

    CREATE INDEX IF NOT EXISTS idx_external_cache_expires ON external_cache(expires_at);
  `);

  try {
    const columns = db.prepare("PRAGMA table_info(variant_analyses)").all() as any[];
    const hasWeighting = columns.some(c => c.name === "acmg_weighting");
    if (!hasWeighting && columns.length > 0) {
      db.exec("ALTER TABLE variant_analyses ADD COLUMN acmg_weighting TEXT NOT NULL DEFAULT 'standard';");
    }
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_variant_analyses_unique ON variant_analyses(gene, variant, acmg_weighting);");
  } catch (_) {}

  try {
    const extColumns = db.prepare("PRAGMA table_info(external_cache)").all() as any[];
    const hasSchemaVer = extColumns.some(c => c.name === "schema_version");
    if (!hasSchemaVer && extColumns.length > 0) {
      db.exec(`ALTER TABLE external_cache ADD COLUMN schema_version TEXT DEFAULT '${CACHE_SCHEMA_VERSION}';`);
    }
    db.exec("CREATE INDEX IF NOT EXISTS idx_external_cache_schema ON external_cache(schema_version);");
  } catch (_) {}
}

export interface SaveVariantAnalysisParams {
  gene: string;
  variant: string;
  uniprotId: string;
  pos: number;
  wildType: string;
  mutant: string;
  acmgWeighting?: string;
  alleleKey?: string;
  acmgVerdict?: string | null;
  payload: any;
  modelVersions?: any;
  /**
   * Set when the payload was built on a saved row without asking the sources again: that row's
   * `updated_at`. The write keeps this date, because `updated_at` says how old the EVIDENCE is and the
   * 30-day limit is measured from it. It is dropped when a newer analysis has replaced the row meanwhile.
   */
  refinesRowAt?: string;
}

/**
 * How recently a structural save must have landed for a core save to count as racing it: the longest a
 * core run may take, plus the structural stage's burial refresh. An older row belongs to an earlier run,
 * and a new core save replaces it whole.
 */
const STRUCTURAL_RACE_WINDOW_MS = CONFIG.timeouts.coreAnalysisMs + CONFIG.timeouts.structuralTailMs;

/**
 * The payload to store when the row already exists. One run saves its row twice, without waiting: the
 * core save, and the structural save, which holds the same evidence plus `_internal.structuralIdentity`
 * and, when the core run found no accessibility value (`rsa`), a burial reading of its own. When the core
 * save lands second, those two fields are carried over, if both saves record the same identity. The first
 * condition also skips a stored payload that is not valid JSON, which `json_extract` would refuse.
 * Parameters: `refinesRowAt`, then the oldest `updated_at` that still counts as the same run.
 */
const PAYLOAD_KEEPING_RACED_STRUCTURAL_SAVE = `CASE
        WHEN ? IS NOT NULL OR variant_analyses_v2.updated_at < ? OR NOT json_valid(variant_analyses_v2.payload_json)
          THEN excluded.payload_json
        WHEN json_extract(excluded.payload_json, '$._internal.structuralIdentity') IS NULL
          AND json_extract(variant_analyses_v2.payload_json, '$._internal.structuralIdentity.scienceHash')
            = json_extract(excluded.payload_json, '$._internal.coreIdentity.scienceHash')
          AND json_extract(variant_analyses_v2.payload_json, '$._internal.structuralIdentity.capabilityHash')
            = json_extract(excluded.payload_json, '$._internal.coreIdentity.capabilityHash')
          THEN json_set(excluded.payload_json,
            '$._internal.structuralIdentity', json(variant_analyses_v2.payload_json -> '$._internal.structuralIdentity'),
            '$.disruptionPredictor', json(CASE
              WHEN json_extract(excluded.payload_json, '$.disruptionPredictor.rsa') IS NULL
                AND json_extract(variant_analyses_v2.payload_json, '$.disruptionPredictor.rsa') IS NOT NULL
                THEN variant_analyses_v2.payload_json -> '$.disruptionPredictor'
              ELSE excluded.payload_json -> '$.disruptionPredictor'
            END))
        ELSE excluded.payload_json
      END`;

export function executeSaveVariantAnalysis(db: DatabaseSync, params: SaveVariantAnalysisParams): StoredVariantAnalysis {
  const now = new Date().toISOString();
  const geneNorm = params.gene.trim().toUpperCase();
  const variantNorm = params.variant.trim();
  const weightingNorm = params.acmgWeighting || "standard";
  const alleleKeyNorm = (params.alleleKey ?? "").trim();
  const payloadJson = JSON.stringify(params.payload);
  const modelVersionsJson = params.modelVersions ? JSON.stringify(params.modelVersions) : null;

  const stmt = stmtFor(db, `
    INSERT INTO variant_analyses_v2 (
      gene, variant, uniprot_id, pos, wild_type, mutant, acmg_weighting, allele_key, acmg_verdict,
      payload_json, model_versions_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(gene, variant, acmg_weighting, allele_key) DO UPDATE SET
      uniprot_id = excluded.uniprot_id,
      pos = excluded.pos,
      wild_type = excluded.wild_type,
      mutant = excluded.mutant,
      acmg_verdict = excluded.acmg_verdict,
      payload_json = ${PAYLOAD_KEEPING_RACED_STRUCTURAL_SAVE},
      model_versions_json = excluded.model_versions_json,
      updated_at = excluded.updated_at
    WHERE ? IS NULL OR variant_analyses_v2.updated_at = ?
    RETURNING id, created_at, updated_at;
  `);

  const result = stmt.get(
    geneNorm,
    variantNorm,
    params.uniprotId,
    params.pos,
    params.wildType,
    params.mutant,
    weightingNorm,
    alleleKeyNorm,
    params.acmgVerdict || null,
    payloadJson,
    modelVersionsJson,
    now,
    params.refinesRowAt ?? now,
    params.refinesRowAt ?? null,
    new Date(Date.now() - STRUCTURAL_RACE_WINDOW_MS).toISOString(),
    params.refinesRowAt ?? null,
    params.refinesRowAt ?? null
  ) as any;

  if (result) {
    stmtFor(
      db,
      "DELETE FROM variant_analyses WHERE gene = ? AND variant = ? AND acmg_weighting = ?;"
    ).run(geneNorm, variantNorm, weightingNorm);
  }

  return {
    id: Number(result?.id ?? 0),
    gene: geneNorm,
    variant: variantNorm,
    uniprotId: params.uniprotId,
    pos: params.pos,
    wildType: params.wildType,
    mutant: params.mutant,
    acmgWeighting: weightingNorm,
    alleleKey: alleleKeyNorm,
    acmgVerdict: params.acmgVerdict || null,
    payload: params.payload,
    modelVersions: params.modelVersions || null,
    createdAt: result?.created_at || now,
    updatedAt: result?.updated_at || now
  };
}

export function executeGetVariantAnalysis(
  db: DatabaseSync,
  gene: string,
  variant: string,
  acmgWeighting: string = "standard",
  options?: AnalysisCacheOptions
): StoredVariantAnalysis | null {
  if (options?.forceRefresh) {
    return null;
  }

  const geneNorm = gene.trim().toUpperCase();
  const variantNorm = variant.trim();
  const weightingNorm = acmgWeighting || "standard";
  const alleleKeyNorm = (options?.alleleKey ?? "").trim();

  const stmt = stmtFor(db, `
    SELECT id, gene, variant, uniprot_id, pos, wild_type, mutant, acmg_weighting, allele_key,
           acmg_verdict, payload_json, model_versions_json, created_at, updated_at
    FROM variant_analyses_v2
    WHERE gene = ? AND variant = ? AND acmg_weighting = ? AND allele_key = ?;
  `);

  const row = stmt.get(geneNorm, variantNorm, weightingNorm, alleleKeyNorm) as any;
  if (!row) return null;

  const maxAge = options?.maxAgeMs ?? ANALYSIS_MAX_AGE_MS;
  const updatedTime = new Date(row.updated_at).getTime();
  if (!isNaN(updatedTime) && (Date.now() - updatedTime) > maxAge) {
    return null;
  }

  let parsedModelVersions: any = null;
  if (row.model_versions_json) {
    try {
      parsedModelVersions = JSON.parse(row.model_versions_json);
    } catch (_) {}
  }

  if (options?.requiredVersion && parsedModelVersions?.version !== options.requiredVersion) {
    return null;
  }

  let parsedPayload: any = null;
  try {
    parsedPayload = JSON.parse(row.payload_json);
  } catch (_) {
    return null;
  }

  // Retire persisted engine conclusions made from rounded v2 or unverified regional data.
  if (parsedPayload && Object.hasOwn(parsedPayload, "gnomadConstraint") && parsedModelVersions?.constraintRelease !== CONSTRAINT_RELEASE) return null;
  // A row written before PP2 was recalibrated carries no `pp2Code` key at all: its verdict replays a rule
  // the engine no longer applies, and only the Predictors rail would flag the staleness. Recompute it.
  if (parsedPayload?.gnomadConstraint && !Object.hasOwn(parsedPayload.gnomadConstraint, "pp2Code")) return null;

  return {
    id: Number(row.id),
    gene: row.gene,
    variant: row.variant,
    uniprotId: row.uniprot_id,
    pos: Number(row.pos),
    wildType: row.wild_type,
    mutant: row.mutant,
    acmgWeighting: row.acmg_weighting || "standard",
    alleleKey: row.allele_key ?? "",
    acmgVerdict: row.acmg_verdict,
    payload: parsedPayload,
    modelVersions: parsedModelVersions,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function executeListRecentAnalyses(
  db: DatabaseSync,
  limit = 50,
  offset = 0,
  includePayload = false
): (StoredVariantAnalysis | StoredVariantAnalysisSummary)[] {
  if (!includePayload) {
    const stmt = db.prepare(`
      SELECT id, gene, variant, uniprot_id, pos, wild_type, mutant, acmg_weighting, allele_key,
             acmg_verdict, created_at, updated_at
      FROM variant_analyses_v2
      ORDER BY updated_at DESC, id DESC
      LIMIT ? OFFSET ?;
    `);

    const rows = stmt.all(limit, offset) as any[];
    return rows.map(row => ({
      id: Number(row.id),
      gene: row.gene,
      variant: row.variant,
      uniprotId: row.uniprot_id,
      pos: Number(row.pos),
      wildType: row.wild_type,
      mutant: row.mutant,
      acmgWeighting: row.acmg_weighting || "standard",
      alleleKey: row.allele_key ?? "",
      acmgVerdict: row.acmg_verdict,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
  }

  const stmt = db.prepare(`
    SELECT id, gene, variant, uniprot_id, pos, wild_type, mutant, acmg_weighting, allele_key,
           acmg_verdict, payload_json, model_versions_json, created_at, updated_at
    FROM variant_analyses_v2
    ORDER BY updated_at DESC, id DESC
    LIMIT ? OFFSET ?;
  `);

  const rows = stmt.all(limit, offset) as any[];
  return rows.map(row => {
    let payload: any = null;
    let modelVersions: any = null;
    try {
      if (row.payload_json) {
        payload = JSON.parse(row.payload_json);
      }
    } catch {
      payload = null;
    }
    try {
      if (row.model_versions_json) {
        modelVersions = JSON.parse(row.model_versions_json);
      }
    } catch {
      modelVersions = null;
    }

    return {
      id: Number(row.id),
      gene: row.gene,
      variant: row.variant,
      uniprotId: row.uniprot_id,
      pos: Number(row.pos),
      wildType: row.wild_type,
      mutant: row.mutant,
      acmgWeighting: row.acmg_weighting || "standard",
      alleleKey: row.allele_key ?? "",
      acmgVerdict: row.acmg_verdict,
      payload,
      modelVersions,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  });
}

export function executeSaveExternalCache(
  db: DatabaseSync,
  cacheKey: string,
  data: any,
  source: string,
  ttlSeconds?: number,
  etag?: string,
  schemaVersion = CACHE_SCHEMA_VERSION
): void {
  const now = new Date();
  const fetchedAt = now.toISOString();
  const expiresAt = ttlSeconds ? new Date(now.getTime() + ttlSeconds * 1000).toISOString() : null;
  const dataJson = JSON.stringify(data);

  const stmt = stmtFor(db, `
    INSERT INTO external_cache (cache_key, data_json, etag, source, fetched_at, expires_at, schema_version)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(cache_key) DO UPDATE SET
      data_json = excluded.data_json,
      etag = excluded.etag,
      source = excluded.source,
      fetched_at = excluded.fetched_at,
      expires_at = excluded.expires_at,
      schema_version = excluded.schema_version;
  `);

  stmt.run(cacheKey, dataJson, etag || null, source, fetchedAt, expiresAt, schemaVersion);
}

/**
 * How long an expired `external_cache` row is kept after it expires. Reads ignore it unless they ask
 * for expired rows: the only such reader is the stale-on-rate-limit path (`cache-registry.ts`, WP-I2),
 * which serves it, flagged with its age, when the provider is limiting requests and nothing fresher
 * exists.
 */
export const EXPIRED_CACHE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export interface ExternalCacheRow<T = any> {
  data: T;
  source: string;
  fetchedAt: string;
  etag: string | null;
  /** ISO instant the row stops being fresh; null when it never expires. */
  expiresAt: string | null;
}

export function executeGetExternalCache<T = any>(
  db: DatabaseSync,
  cacheKey: string,
  includeExpired = false
): ExternalCacheRow<T> | null {
  const now = new Date().toISOString();
  const stmt = stmtFor(db, `
    SELECT data_json, etag, source, fetched_at, expires_at
    FROM external_cache
    WHERE cache_key = ? AND (? OR expires_at IS NULL OR expires_at > ?);
  `);

  const row = stmt.get(cacheKey, includeExpired ? 1 : 0, now) as any;
  if (!row) return null;

  try {
    return {
      data: JSON.parse(row.data_json),
      source: row.source,
      fetchedAt: row.fetched_at,
      etag: row.etag || null,
      expiresAt: row.expires_at ?? null
    };
  } catch {
    return null;
  }
}

export function executePurgeExpiredExternalCache(db: DatabaseSync, now = Date.now()): number {
  // Rows expired less than EXPIRED_CACHE_RETENTION_MS ago are kept for the stale-on-rate-limit read.
  const cutoff = new Date(now - EXPIRED_CACHE_RETENTION_MS).toISOString();
  const info = db.prepare("DELETE FROM external_cache WHERE expires_at IS NOT NULL AND expires_at < ?;").run(cutoff);
  return Number(info?.changes ?? 0);
}

export function executePurgeOutdatedSchemaExternalCache(db: DatabaseSync, currentVersion = CACHE_SCHEMA_VERSION): number {
  const info = db.prepare("DELETE FROM external_cache WHERE schema_version IS NULL OR schema_version != ?;").run(currentVersion);
  return Number(info?.changes ?? 0);
}

/** Deletes analyses that expired longer ago than expired cache rows are kept. No reader can be served one. */
function executePurgeExpiredVariantAnalyses(db: DatabaseSync, now = Date.now()): number {
  const cutoff = new Date(now - ANALYSIS_MAX_AGE_MS - EXPIRED_CACHE_RETENTION_MS).toISOString();
  const v2Deleted = Number(db.prepare("DELETE FROM variant_analyses_v2 WHERE updated_at < ?;").run(cutoff).changes);
  const v1Deleted = Number(db.prepare("DELETE FROM variant_analyses WHERE updated_at < ?;").run(cutoff).changes);
  return v2Deleted + v1Deleted;
}

const STALE_PURGE_BATCH_SIZE = 1000;

export function executePurgeStaleVariantAnalyses(db: DatabaseSync): number {
  try {
    executePurgeExpiredVariantAnalyses(db);
    const selectBatch = db.prepare(
      "SELECT id, payload_json FROM variant_analyses_v2 WHERE id > ? ORDER BY id ASC LIMIT 1000"
    );

    let cursorId = 0;
    let totalDeleted = 0;

    while (true) {
      const rows = selectBatch.all(cursorId) as Array<{ id: number | bigint; payload_json: string }>;
      if (rows.length === 0) break;

      cursorId = Number(rows[rows.length - 1].id);

      const toDelete: number[] = [];
      for (const row of rows) {
        try {
          const payload = JSON.parse(row.payload_json);
          if (
            !payload ||
            (typeof payload === "object" && Object.keys(payload).length === 0) ||
            (payload.error && !payload.ruleBasedInsights && !payload.clinvar)
          ) {
            toDelete.push(Number(row.id));
          }
        } catch {
          toDelete.push(Number(row.id));
        }
      }

      if (toDelete.length > 0) {
        const placeholders = toDelete.map(() => "?").join(",");
        const info = db.prepare(`DELETE FROM variant_analyses_v2 WHERE id IN (${placeholders});`).run(...toDelete);
        totalDeleted += Number(info?.changes ?? 0);
      }

      if (rows.length < STALE_PURGE_BATCH_SIZE) break;
    }

    return totalDeleted;
  } catch {
    return 0;
  }
}
