import { createHash } from 'node:crypto';
import { z } from 'zod';
import { LRUCache } from 'lru-cache';
import { hpaResponseSchema, parseHpaMeasures, type HpaResponse } from '../../../src/shared/hpa.ts';
import { defaultCacheRegistry } from "../infra/cache-registry.ts";
import { governedFetch, isCallerAbort } from "../infra/http-client.ts";

const HGNC_URL = 'https://rest.genenames.org/fetch/symbol/';
const hgncSchema = z.object({
  response: z.object({
    numFound: z.number().optional(),
    docs: z.array(
      z.object({
        hgnc_id: z.string().regex(/^HGNC:\d+$/).optional(),
        symbol: z.string(),
        status: z.string(),
        ensembl_gene_id: z.string().regex(/^ENSG\d{11}$/).optional(),
      }),
    ),
  }),
});
type HgncDoc = z.infer<typeof hgncSchema>['response']['docs'][number];
type HgncResult = { raw: string; docs: HgncDoc[]; doc: HgncDoc | undefined };
const str = z.string().nullable().optional();
const hpaSchema = z.object({
  Gene: z.string(), Ensembl: z.string(), Evidence: str,
  'RNA tissue specificity': str, 'RNA tissue distribution': str, 'RNA tissue specific nTPM': z.unknown(),
  'RNA single cell type specificity': str, 'RNA single cell type distribution': str, 'RNA single cell type specific nCPM': z.unknown(),
  'Protein tissue specificity': str, Antibody: z.array(z.string()).nullable().optional(),
  'Reliability (IH)': str, 'Reliability (IF)': str,
}).passthrough();
const cache = new LRUCache<string, HpaResponse>({ max: 500, ttl: 24 * 60 * 60 * 1000 });
const flights = new Map<string, Promise<HpaResponse>>();
const hgncCache = new LRUCache<string, { raw: string; docs: HgncDoc[] }>({ max: 500, ttl: 24 * 60 * 60 * 1000 });
const hgncFlights = new Map<string, Promise<{ raw: string; docs: HgncDoc[] }>>();
let clearEpoch = 0;

export function resetHpaAndHgncCachesForTests(): void {
  clearEpoch++;
  cache.clear();
  flights.clear();
  hgncCache.clear();
  hgncFlights.clear();
}

defaultCacheRegistry.onClear(resetHpaAndHgncCachesForTests);

const empty = (gene: string, status: HpaResponse['status'], message: string): HpaResponse => ({ gene, status, ensemblId: null, rna: null, cells: null, protein: null, provenance: null, message });

export async function loadHgncSymbol(gene: string, baseUrl = HGNC_URL): Promise<HgncResult> {
  const toResult = ({ raw, docs }: { raw: string; docs: HgncDoc[] }): HgncResult => ({
    raw,
    docs,
    // Exact approved symbol only; the Ensembl/HGNC id then keys downstream lookups, so a synonym can never select a different gene.
    doc: docs.find(d => d.symbol === gene && d.status === 'Approved'),
  });
  const hit = hgncCache.get(gene);
  if (hit) return toResult(hit);
  let task = hgncFlights.get(gene);
  if (!task) {
    const epoch = clearEpoch;
    const started: Promise<{ raw: string; docs: HgncDoc[] }> = (async () => {
      const response = await governedFetch(baseUrl + encodeURIComponent(gene), {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(20000),
      });
      if (!response.ok) throw new Error(`HGNC HTTP ${response.status}`);
      const raw = await response.text();
      const { docs } = hgncSchema.parse(JSON.parse(raw)).response;
      const entry = { raw, docs };
      if (epoch === clearEpoch && docs.some(d => Boolean(d.hgnc_id && d.ensembl_gene_id))) hgncCache.set(gene, entry);
      return entry;
    })().finally(() => {
      if (hgncFlights.get(gene) === started) hgncFlights.delete(gene);
    });
    hgncFlights.set(gene, started);
    task = started;
  }
  return toResult(await task);
}

export async function loadHpa(gene: string): Promise<HpaResponse> {
  const hit = cache.get(gene); if (hit) return hit;
  const running = flights.get(gene); if (running) return running;
  const epoch = clearEpoch;
  const task: Promise<HpaResponse> = (async (): Promise<HpaResponse> => {
    let provider = 'hgnc';
    try {
      const hgnc = await loadHgncSymbol(gene, HGNC_URL);
      const doc = hgnc.doc;
      if (!doc?.ensembl_gene_id) return empty(gene, 'not-found', 'No approved HGNC gene with an Ensembl identifier for this exact symbol.');
      provider = 'human-protein-atlas';
      const url = `https://www.proteinatlas.org/${doc.ensembl_gene_id}.json`;
      const response = await governedFetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
      if (response.status === 404) return empty(gene, 'not-found', 'The Human Protein Atlas has no entry for this gene.');
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const raw = await response.text(); const j = hpaSchema.parse(JSON.parse(raw));
      if (j.Gene !== gene || j.Ensembl !== doc.ensembl_gene_id) throw new Error('HPA identity mismatch');
      const result = hpaResponseSchema.parse({ gene, status: 'ready', ensemblId: j.Ensembl,
        rna: { specificity: j['RNA tissue specificity'] ?? null, distribution: j['RNA tissue distribution'] ?? null, enrichedTissues: parseHpaMeasures(j['RNA tissue specific nTPM']) },
        cells: { specificity: j['RNA single cell type specificity'] ?? null, distribution: j['RNA single cell type distribution'] ?? null, enrichedCells: parseHpaMeasures(j['RNA single cell type specific nCPM']) },
        protein: { evidence: j.Evidence ?? null, tissueSpecificity: j['Protein tissue specificity'] ?? null, antibodies: j.Antibody ?? [], reliabilityIhc: j['Reliability (IH)'] ?? null, reliabilityIf: j['Reliability (IF)'] ?? null },
        provenance: { source: 'Human Protein Atlas', url, licence: 'CC BY-SA 4.0', release: null, retrievedAt: new Date().toISOString(), sha256: createHash('sha256').update(raw).digest('hex'), timestampBasis: 'download' }, message: null });
      if (epoch === clearEpoch) cache.set(gene, result);
      return result;
    } catch (err) {
      if (!isCallerAbort(err)) console.warn('evidence_context_upstream_error_total', { tab: 'hpa', provider, gene, error: err instanceof Error ? err.message : String(err) });
      return empty(gene, 'error', 'The Human Protein Atlas did not return a complete, valid gene summary.');
    }
  })().finally(() => { if (flights.get(gene) === task) flights.delete(gene); });
  flights.set(gene, task); return task;
}
