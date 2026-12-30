import { DatabaseSync } from 'node:sqlite';
import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import { LRUCache } from 'lru-cache';
import { z } from 'zod';
import { developmentalGroupSchema, developmentalCountsSchema, developmentalExpressionResponseSchema, type DevelopmentalExpressionResponse } from '../../../src/shared/developmentalExpression.ts';
import { contextProvenanceSchema } from '../../../src/shared/diseaseFrame.ts';
import { defaultCacheRegistry } from '../infra/cache.ts';
export const dgtexManifestSchema = z.object({
  schemaVersion: z.literal(1), geneCount: z.number().int().positive(), coverage: z.array(developmentalGroupSchema),
  counts: developmentalCountsSchema, reference: z.literal('GENCODE v47 / GRCh38'),
  statistic: z.literal('median of within-donor median TPM'), provenance: contextProvenanceSchema,
  files: z.array(z.object({ kind: z.string(), url: z.string().url(), sha256: z.string().regex(/^[a-f0-9]{64}$/) })),
}).superRefine((m, ctx) => {
  const identities = m.coverage.map(g => `${g.tissueId}|${g.tissue}|${g.cohortId}`);
  if (new Set(identities).size !== identities.length || m.coverage.reduce((n, g) => n + g.sampleCount, 0) !== m.counts.includedSamples
    || m.counts.includedSamples + m.counts.excludedSamples + m.counts.wgsSamples !== m.counts.metadataSamples
    || m.counts.includedDonors > m.counts.metadataDonors || m.coverage.some(g => g.donorCount > m.counts.includedDonors)
    || m.files.length !== 4 || new Set(m.files.map(f => f.kind)).size !== 4
    || ['samples', 'subjects', 'dictionary', 'tpm'].some(kind => !m.files.some(f => f.kind === kind)))
    ctx.addIssue({ code: 'custom', message: 'Incomplete or inconsistent developmental manifest' });
});
type DgtexManifest = z.infer<typeof dgtexManifestSchema>;
type EmptyResponseBase = { gene: string; gencodeId: null; observations: []; counts: null; provenance: null };
const SQLITE_HEADER_BYTES = 100;
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'utf8');
const mediansSchema = z.array(z.number().finite().nonnegative());
const results = new LRUCache<string, DevelopmentalExpressionResponse>({ max: 500, ttl: 24 * 60 * 60 * 1000 });
let manifestCache: { stamp: string; manifest: DgtexManifest } | null = null;
const flights = new Map<string, Promise<DevelopmentalExpressionResponse>>();
let clearEpoch = 0;

export function clearDgtexCaches(): void {
  clearEpoch += 1;
  manifestCache = null;
  results.clear();
  flights.clear();
}

defaultCacheRegistry.registerCache('dgtexGeneCache', results, { ttlDesc: '24h' });
defaultCacheRegistry.onClear(clearDgtexCaches);

function cloneResponse(response: DevelopmentalExpressionResponse): DevelopmentalExpressionResponse {
  return {
    ...response,
    observations: response.observations.map((obs) => ({ ...obs })),
    counts: response.counts ? { ...response.counts } : null,
    provenance: response.provenance ? { ...response.provenance } : null,
  };
}

function errorResponse(empty: EmptyResponseBase, target: string, error: unknown): DevelopmentalExpressionResponse {
  const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
  return {
    ...empty,
    status: missing ? 'not-installed' : 'error',
    message: missing
      ? `No dGTEx V1 snapshot was found at ${target}. Configure DGTEX_CONTEXT_PATH to point to the snapshot.`
      : 'The dGTEx snapshot could not be read or resolved unambiguously.',
  };
}

async function hasSidecar(sidecarPath: string): Promise<boolean> {
  try {
    await stat(sidecarPath);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

async function readSnapshotStamp(target: string): Promise<string | null> {
  const fh = await open(target, 'r');
  let rawStamp: string | null = null;
  try {
    const st = await fh.stat({ bigint: true });
    const buf = Buffer.allocUnsafe(SQLITE_HEADER_BYTES);
    let bytesRead = 0;
    while (bytesRead < SQLITE_HEADER_BYTES) {
      const chunk = await fh.read(buf, bytesRead, SQLITE_HEADER_BYTES - bytesRead, bytesRead);
      if (chunk.bytesRead === 0) break;
      bytesRead += chunk.bytesRead;
    }
    if (bytesRead === SQLITE_HEADER_BYTES && buf.subarray(0, 16).equals(SQLITE_MAGIC)) {
      const changeCounter = buf.readUInt32BE(24);
      const versionValidFor = buf.readUInt32BE(92);
      rawStamp = `${target}|${String(st.dev)}|${String(st.ino)}|${String(st.size)}|${String(st.mtimeNs)}|${String(st.ctimeNs)}|${String(st.birthtimeNs)}|${String(changeCounter)}:${String(versionValidFor)}`;
    }
  } finally {
    await fh.close();
  }
  if (rawStamp === null) return null;
  const [hasWal, hasJournal] = await Promise.all([hasSidecar(`${target}-wal`), hasSidecar(`${target}-journal`)]);
  if (hasWal || hasJournal) return null;
  return rawStamp;
}

async function querySnapshot(
  target: string,
  gene: string,
  empty: EmptyResponseBase,
  stampBefore: string | null,
  epoch: number,
  cacheKey: string | null,
): Promise<DevelopmentalExpressionResponse> {
  let db: DatabaseSync | null = null;
  let manifest: DgtexManifest | null = stampBefore !== null && manifestCache?.stamp === stampBefore ? manifestCache.manifest : null;
  let response: DevelopmentalExpressionResponse;
  try {
    // Short-lived read handle permits explicit operator replacement on Windows.
    db = new DatabaseSync(target, { readOnly: true });
    if (manifest === null) {
      const metadata = db.prepare('SELECT json FROM metadata WHERE id=1').get() as { json: string } | undefined;
      const parsed = dgtexManifestSchema.parse(JSON.parse(metadata?.json ?? 'null'));
      const count = db.prepare('SELECT COUNT(*) AS n FROM genes').get() as { n: number };
      if (count.n !== parsed.geneCount) throw new Error('Developmental gene count mismatch');
      manifest = parsed;
    }
    const rows = db.prepare('SELECT id, medians FROM genes WHERE symbol=? LIMIT 2').all(gene) as { id: string; medians: string }[];
    if (rows.length > 1) throw new Error('Ambiguous gene symbol in GENCODE v47');
    if (!rows.length) {
      response = {
        ...empty,
        status: 'not-found',
        counts: manifest.counts,
        provenance: manifest.provenance,
        message: 'No exact gene symbol in this GENCODE v47 snapshot; no absence-of-expression claim.',
      };
    } else {
      if (!/^ENSG\d{11}\.\d+$/.test(rows[0].id)) throw new Error('Invalid reference gene');
      const values = mediansSchema.parse(JSON.parse(rows[0].medians));
      if (values.length !== manifest.coverage.length) throw new Error('Incomplete gene coverage');
      response = developmentalExpressionResponseSchema.parse({
        gene,
        status: 'ready',
        gencodeId: rows[0].id,
        observations: manifest.coverage.map((group, i) => ({ ...group, value: values[i], unit: 'TPM' })),
        counts: manifest.counts,
        provenance: manifest.provenance,
        message: null,
      });
    }
  } catch (error) {
    return errorResponse(empty, target, error);
  } finally {
    db?.close();
  }
  if (stampBefore !== null && cacheKey !== null && manifest !== null) {
    let stampAfter: string | null;
    try {
      stampAfter = await readSnapshotStamp(target);
    } catch {
      stampAfter = null;
    }
    if (epoch === clearEpoch && stampAfter === stampBefore) {
      manifestCache = { stamp: stampBefore, manifest };
      if (response.status === 'ready' || response.status === 'not-found') {
        results.set(cacheKey, response);
      }
    }
  }
  return response;
}

export async function loadDevelopmentalExpression(gene: string): Promise<DevelopmentalExpressionResponse> {
  const empty: EmptyResponseBase = { gene, gencodeId: null, observations: [], counts: null, provenance: null };
  const target = path.resolve(process.env.DGTEX_CONTEXT_PATH ?? 'data/dgtex-context.sqlite');
  let stampBefore: string | null;
  try {
    stampBefore = await readSnapshotStamp(target);
  } catch (error) {
    return errorResponse(empty, target, error);
  }
  if (stampBefore === null) {
    return cloneResponse(await querySnapshot(target, gene, empty, null, clearEpoch, null));
  }
  const key = `${stampBefore}\u0000${gene}`;
  const hit = results.get(key);
  if (hit) return cloneResponse(hit);
  const existing = flights.get(key);
  if (existing) return cloneResponse(await existing);
  const epoch = clearEpoch;
  let flight!: Promise<DevelopmentalExpressionResponse>;
  flight = Promise.resolve()
    .then(() => {
      const innerHit = epoch === clearEpoch ? results.get(key) : undefined;
      if (innerHit) return innerHit;
      return querySnapshot(target, gene, empty, stampBefore, epoch, key);
    })
    .finally(() => {
      if (flights.get(key) === flight) flights.delete(key);
    });
  flights.set(key, flight);
  return cloneResponse(await flight);
}
