import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { installOnce } from './snapshotInstall.ts';
import path from 'node:path';
import { z } from 'zod';
import { contextProvenanceSchema, mechanismContextSchema, type ContextProvenance } from '../../../src/shared/diseaseFrame.ts';
import { mechanismRecordSchema, type MechanismRecord } from '../../../src/shared/mechanismContext.ts';
import { parseCsv } from './gencc.ts';
import { governedFetch } from "../infra/http-client.ts";
export const G2P_DOWNLOAD_URL = 'https://www.ebi.ac.uk/gene2phenotype/api/panel/all/download/';
export const g2pSnapshotSchema = z.object({ schemaVersion: z.literal(1), provenance: contextProvenanceSchema,
  rowCount: z.number().int().positive(), genes: z.record(z.string(), z.array(mechanismRecordSchema)) }).superRefine((snapshot, ctx) => {
  const ids = new Set<string>(); let count = 0;
  for (const [gene, records] of Object.entries(snapshot.genes)) for (const record of records) {
    if (record.gene !== gene || ids.has(record.id)) ctx.addIssue({ code: 'custom', message: 'G2P gene index or record identity mismatch' });
    ids.add(record.id); count++;
  }
  if (count !== snapshot.rowCount) ctx.addIssue({ code: 'custom', message: 'G2P record count mismatch' });
});
export function buildG2pSnapshot(csv: string, provenance: ContextProvenance) {
  const [header, ...rows] = parseCsv(csv.replace(/^\uFEFF/, ''));
  const required = ['g2p id', 'gene symbol', 'hgnc id', 'disease name', 'disease MONDO', 'allelic requirement', 'cross cutting modifier', 'confidence',
    'molecular mechanism', 'molecular mechanism support', 'molecular mechanism categorisation', 'molecular mechanism evidence',
    'variant consequence', 'variant types', 'publications', 'date of last review'];
  if (!header || required.some(k => !header.includes(k)) || new Set(header).size !== header.length) throw new Error('G2P CSV schema changed');
  const genes: Record<string, MechanismRecord[]> = Object.create(null); const ids = new Set<string>();
  for (const row of rows) {
    if (row.length !== header.length) throw new Error('G2P column count mismatch');
    const r = Object.fromEntries(header.map((key, i) => [key, row[i].trim()]));
    if (ids.has(r['g2p id'])) throw new Error('Duplicate G2P record'); ids.add(r['g2p id']);
    const record = mechanismRecordSchema.parse({ id: r['g2p id'], geneId: `HGNC:${r['hgnc id']}`, gene: r['gene symbol'],
      diseaseId: r['disease MONDO'] || null, diseaseLabel: r['disease name'], allelicRequirement: r['allelic requirement'],
      modifier: r['cross cutting modifier'], confidence: r.confidence, mechanism: r['molecular mechanism'], support: r['molecular mechanism support'],
      categorisation: r['molecular mechanism categorisation'], evidence: r['molecular mechanism evidence'], consequence: r['variant consequence'],
      variantTypes: r['variant types'], publications: r.publications.split(';').map(v => v.trim()).filter(Boolean), reviewedAt: r['date of last review'] || null });
    (genes[record.gene] ??= []).push(record);
  }
  return g2pSnapshotSchema.parse({ schemaVersion: 1, rowCount: rows.length, genes, provenance });
}
export async function downloadG2pSnapshot() {
  const response = await governedFetch(G2P_DOWNLOAD_URL, { signal: AbortSignal.timeout(60000) });
  if (!response.ok) throw new Error(`G2P HTTP ${response.status}`);
  return g2pSnapshotFromPayload(await response.text(), 'download');
}
export function g2pSnapshotFromPayload(csv: string, basis: 'download' | 'local-import') {
  return buildG2pSnapshot(csv, { source: 'Gene2Phenotype', url: G2P_DOWNLOAD_URL,
    licence: 'EMBL-EBI Terms of Use; source attribution requested', release: null,
    retrievedAt: new Date().toISOString(), timestampBasis: basis, sha256: createHash('sha256').update(csv).digest('hex') });
}
let cached: { path: string; mtime: number; size: number; data: z.infer<typeof g2pSnapshotSchema> } | null = null;
const flights = new Map<string, Promise<z.infer<typeof g2pSnapshotSchema>>>();
/** Reads of an installed snapshot that failed since start. A missing file is not counted. */
let readErrors = 0;
export function g2pSnapshotReadErrors(): number { return readErrors; }
export async function loadMechanismContext(gene: string): Promise<z.infer<typeof mechanismContextSchema>> {
  const target = path.resolve(process.env.G2P_CONTEXT_PATH ?? 'data/g2p-context.json');
  try {
    const info = await stat(target).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' || !await installOnce(target, downloadG2pSnapshot)) throw error;
      return stat(target);
    });
    let data = cached?.data;
    if (!cached || cached.path !== target || cached.mtime !== info.mtimeMs || cached.size !== info.size) {
      const key = `${target}|${info.mtimeMs}|${info.size}`;
      let flight = flights.get(key);
      if (!flight) {
        const task = readFile(target, 'utf8').then(raw => {
          const parsed = g2pSnapshotSchema.parse(JSON.parse(raw));
          cached = { path: target, mtime: info.mtimeMs, size: info.size, data: parsed };
          return parsed;
        }).finally(() => {
          if (flights.get(key) === task) flights.delete(key);
        });
        flight = task;
        flights.set(key, task);
      }
      data = await flight;
    }
    return { status: 'ready', records: Object.hasOwn(data!.genes, gene) ? data!.genes[gene] : [], provenance: data!.provenance, message: null };
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    if (!missing) {
      readErrors++;
      // Cut short: one validation error can list every bad record in the file.
      console.error(`[G2P snapshot] ${target} could not be read or validated: ${String((error as Error).message).slice(0, 500)}`);
    }
    return { status: missing ? 'not-installed' : 'error', records: [], provenance: null, message: missing
      ? 'A G2P snapshot is not installed.' : 'The G2P snapshot could not be read or validated.' };
  }
}
