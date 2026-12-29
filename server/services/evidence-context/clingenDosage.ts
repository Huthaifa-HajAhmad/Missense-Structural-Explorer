import { createHash } from 'node:crypto';
import { z } from 'zod';
import { LRUCache } from 'lru-cache';
import { DOSAGE_SOURCE_URL, dosageResponseSchema, parseDosageScore, type DosageCode, type DosageResponse, type DosageScore } from '../../../src/shared/dosageSensitivity.ts';
import { defaultCacheRegistry } from "../infra/cache.ts";
import { fetchWithRetry } from "../infra/http-client.ts";

/**
 * The ClinGen dosage API ignores `search` and returns every gene (~2,200 rows, ~2 MB), so the table
 * is fetched once, cached for a day and filtered by EXACT symbol. Nothing is name-matched.
 */
const rowSchema = z.object({
  symbol: z.string(), hgnc_id: z.string().nullable().optional(), location: z.string().nullable().optional(),
  haplo_assertion: z.unknown(), triplo_assertion: z.unknown(),
  haplo_disease: z.string().nullable().optional(), haplo_mondo: z.string().nullable().optional(), haplo_disease_id: z.string().nullable().optional(), triplo_disease_id: z.string().nullable().optional(), haplo_history: z.string().nullable().optional(),
  triplo_disease: z.string().nullable().optional(), triplo_mondo: z.string().nullable().optional(), triplo_history: z.string().nullable().optional(),
  rawdate: z.string().nullable().optional(),
});
const tableSchema = z.object({ total: z.number().int(), rows: z.array(rowSchema) });
interface CompactDosageEntry {
  readonly geneId: string | null;
  readonly location: string | null;
  readonly haploState: DosageScore['state'];
  readonly haploScore: DosageCode | null;
  readonly haploDisease: string | null;
  readonly haploDiseaseId: string | null;
  readonly haploHistory: string | null;
  readonly triploState: DosageScore['state'];
  readonly triploScore: DosageCode | null;
  readonly triploDisease: string | null;
  readonly triploDiseaseId: string | null;
  readonly triploHistory: string | null;
  readonly evaluatedAt: string | null;
}
type Table = {
  readonly bySymbol: ReadonlyMap<string, CompactDosageEntry | 'ambiguous'>;
  readonly sha256: string;
  readonly retrievedAt: string;
};
const cache = new LRUCache<string, Table>({ max: 1, ttl: 24 * 60 * 60 * 1000 });
let flight: Promise<Table> | null = null;
let clearEpoch = 0;

defaultCacheRegistry.registerCache("clingenDosageCache", cache, { ttlDesc: "24h" });
defaultCacheRegistry.onClear(() => {
  clearEpoch += 1;
  cache.clear();
  flight = null;
});

class DosageTableError extends Error {}
class DosageHttpError extends Error {
  constructor(public status: number) { super(`ClinGen dosage HTTP ${status}`); }
}

/** A failed lookup must never masquerade as an uncurated gene. Keep diagnostics useful without
 * exposing response bodies or parser internals to the reader. */
function failureMessage(error: unknown): string {
  if (error instanceof DosageTableError) return error.message;
  if (error instanceof z.ZodError || error instanceof SyntaxError) return 'ClinGen returned an invalid dosage table. Curation availability could not be checked.';
  if (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name)) return 'The ClinGen dosage request timed out. Curation availability could not be checked.';
  const status = error instanceof DosageHttpError ? error.status : (error as { statusCode?: number } | null)?.statusCode;
  if (status && status >= 400) return `ClinGen dosage request failed (HTTP ${status}). Curation availability could not be checked.`;
  return 'The ClinGen dosage service could not be reached. Curation availability could not be checked.';
}

function buildTable(rows: z.infer<typeof rowSchema>[], sha256: string, retrievedAt: string): Table {
  const bySymbol = new Map<string, CompactDosageEntry | 'ambiguous'>();
  for (const row of rows) {
    const symbol = row.symbol;
    if (bySymbol.has(symbol)) {
      bySymbol.set(symbol, 'ambiguous');
      continue;
    }
    const haplo = parseDosageScore(row.haplo_assertion);
    const triplo = parseDosageScore(row.triplo_assertion);
    const haploId = row.haplo_mondo ?? row.haplo_disease_id;
    const triploId = row.triplo_mondo ?? row.triplo_disease_id;
    bySymbol.set(symbol, {
      geneId: row.hgnc_id ?? null,
      location: row.location ?? null,
      haploState: haplo.state,
      haploScore: haplo.state === 'scored' ? haplo.code : null,
      haploDisease: row.haplo_disease || null,
      haploDiseaseId: haploId && /^MONDO:\d+$/.test(haploId) ? haploId : null,
      haploHistory: row.haplo_history || null,
      triploState: triplo.state,
      triploScore: triplo.state === 'scored' ? triplo.code : null,
      triploDisease: row.triplo_disease || null,
      triploDiseaseId: triploId && /^MONDO:\d+$/.test(triploId) ? triploId : null,
      triploHistory: row.triplo_history || null,
      evaluatedAt: row.rawdate?.slice(0, 10) ?? null,
    });
  }
  return { bySymbol, sha256, retrievedAt };
}

async function loadTable(): Promise<Table> {
  const hit = cache.get('table');
  if (hit !== undefined) return hit;
  if (!flight) {
    const epoch = clearEpoch;
    const pending = (async () => {
      // At most two attempts within one 30s budget, below the client's 40s deadline. The shared
      // client honours rate limits/refusals; invalid or incomplete bodies are never retried here.
      const response = await fetchWithRetry(DOSAGE_SOURCE_URL, {
        headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(30000),
        timeout: 12000, deadlineAt: Date.now() + 30000,
      }, 2, 500);
      if (!response.ok) throw new DosageHttpError(response.status);
      const raw = await response.text();
      const table = tableSchema.parse(JSON.parse(raw));
      if (!table.rows.length || table.rows.length !== table.total) throw new DosageTableError('ClinGen returned an incomplete dosage table. Curation availability could not be checked.');
      const value = buildTable(table.rows, createHash('sha256').update(raw).digest('hex'), new Date().toISOString());
      if (epoch === clearEpoch) cache.set('table', value);
      return value;
    })().finally(() => {
      if (flight === pending) flight = null;
    });
    flight = pending;
  }
  return flight;
}

/** Synchronous read of ClinGen haploinsufficiency score from the already-cached dosage table (never triggers network I/O). */
export function getCachedDosageHaploScore(gene: string): number | null {
  const table = cache.get('table');
  if (!table) return null;
  const entry = table.bySymbol.get(gene);
  if (!entry || entry === 'ambiguous') return null;
  return entry.haploScore;
}

export async function loadDosageContext(gene: string): Promise<DosageResponse> {
  try {
    const table = await loadTable();
    const provenance = { source: 'ClinGen dosage sensitivity', url: DOSAGE_SOURCE_URL, licence: 'ClinGen terms of use; attribution requested',
      release: null, retrievedAt: table.retrievedAt, sha256: table.sha256, timestampBasis: 'download' as const };
    const entry = table.bySymbol.get(gene);
    if (!entry) return dosageResponseSchema.parse({ gene, status: 'not-found', record: null, provenance,
      message: `No result. No ClinGen dosage curation is listed for ${gene} in the complete source table. This does not mean copy-number changes are tolerated.` });
    if (entry === 'ambiguous' || !entry.geneId || !/^HGNC:\d+$/.test(entry.geneId)) {
      throw new DosageTableError('ClinGen returned an ambiguous or invalid gene identifier for this symbol. Curation availability could not be checked.');
    }
    return dosageResponseSchema.parse({ gene, status: 'ready', provenance, message: null, record: {
      symbol: gene, geneId: entry.geneId, location: entry.location,
      haploinsufficiency: { state: entry.haploState, code: entry.haploScore, disease: entry.haploDisease, diseaseId: entry.haploDiseaseId, history: entry.haploHistory },
      triplosensitivity: { state: entry.triploState, code: entry.triploScore, disease: entry.triploDisease, diseaseId: entry.triploDiseaseId, history: entry.triploHistory },
      evaluatedAt: entry.evaluatedAt, reportUrl: `https://search.clinicalgenome.org/kb/gene-dosage/${entry.geneId}` } });
  } catch (error) { return { gene, status: 'error', record: null, provenance: null, message: failureMessage(error) }; }
}
