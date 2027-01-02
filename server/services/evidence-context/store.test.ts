import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadGeneDiseaseContext, buildColumnarGenccStore, genccSnapshotReadErrors } from './store';
import { buildGenccSnapshot, genccSnapshotSchema } from './gencc';

const previous = process.env.GENCC_CONTEXT_PATH;
const dirs: string[] = [];
afterEach(async () => {
  if (previous === undefined) delete process.env.GENCC_CONTEXT_PATH;
  else process.env.GENCC_CONTEXT_PATH = previous;
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});
async function target() {
  const dir = await mkdtemp(path.join(tmpdir(), 'mse-gencc-test-'));
  dirs.push(dir);
  return path.join(dir, 'snapshot.json');
}
describe('installed GenCC context', () => {
  it('distinguishes missing installation from corrupt data and recovers after installation', async () => {
    const file = await target();
    process.env.GENCC_CONTEXT_PATH = file;
    expect((await loadGeneDiseaseContext('TEST')).status).toBe('not-installed');
    await writeFile(file, '{"invalid":true}');
    expect((await loadGeneDiseaseContext('TEST')).status).toBe('error');
    const csv = 'uuid,gene_curie,gene_symbol,disease_curie,disease_title,moi_curie,moi_title,classification_title,submitter_title,submitter_curie,disease_original_curie,submitted_as_date,submitted_as_public_report_url\n1,HGNC:1,TEST,MONDO:0000001,Example,HP:0000006,Dominant,Strong,Submitter,GENCC:1,OMIM:123456,2026-01-01,\n';
    const snapshot = buildGenccSnapshot(csv, { source: 'GenCC', url: 'https://thegencc.org/download', licence: 'CC0', release: null, retrievedAt: '2026-10-06', sha256: 'a'.repeat(64) });
    await writeFile(file, JSON.stringify(snapshot));
    const [known, absent] = await Promise.all([loadGeneDiseaseContext('TEST'), loadGeneDiseaseContext('UNKNOWN')]);
    expect(known.status).toBe('ready');
    expect(known.frames).toHaveLength(1);
    expect(absent.status).toBe('ready');
    expect(absent.frames).toEqual([]);
    expect(absent.provenance).toEqual(snapshot.provenance);
    for (const gene of ['constructor', 'toString', 'valueOf']) expect((await loadGeneDiseaseContext(gene)).frames).toEqual([]);
  });

  it('matches genccSnapshotSchema rejection for malformed snapshots', () => {
    const csv = 'uuid,gene_curie,gene_symbol,disease_curie,disease_title,moi_curie,moi_title,classification_title,submitter_title,submitter_curie,disease_original_curie,submitted_as_date,submitted_as_public_report_url\n1,HGNC:1,TEST,MONDO:0000001,Example,HP:0000006,Dominant,Strong,Submitter,GENCC:1,OMIM:123456,2026-01-01,https://example.org/r\n';
    const snapshot = buildGenccSnapshot(csv, {
      source: 'GenCC',
      url: 'https://thegencc.org/download',
      licence: 'CC0',
      release: null,
      retrievedAt: '2026-10-06',
      sha256: 'a'.repeat(64),
    });
    const baseFrame = snapshot.genes.TEST[0];
    const baseAssertion = baseFrame.validity[0];
    const omitKey = (obj: Record<string, unknown>, key: string): Record<string, unknown> => {
      const copy: Record<string, unknown> = { ...obj };
      delete copy[key];
      return copy;
    };
    const withFrame = (frame: unknown, rowCount = snapshot.rowCount): string =>
      JSON.stringify({ ...snapshot, rowCount, genes: { TEST: [frame] } });

    const cases: Array<[string, string]> = [
      ['root null', 'null'],
      ['root array', '[]'],
      ['root string', '"str"'],
      ['root number', '123'],
      ['schemaVersion 2', JSON.stringify({ ...snapshot, schemaVersion: 2 })],
      ['schemaVersion string', JSON.stringify({ ...snapshot, schemaVersion: '1' })],
      ['schemaVersion omitted', JSON.stringify(omitKey(snapshot as unknown as Record<string, unknown>, 'schemaVersion'))],
      ['provenance bad url', JSON.stringify({ ...snapshot, provenance: { ...snapshot.provenance, url: 'not-a-url' } })],
      ['provenance bad sha256 chars', JSON.stringify({ ...snapshot, provenance: { ...snapshot.provenance, sha256: 'z'.repeat(64) } })],
      ['provenance short sha256', JSON.stringify({ ...snapshot, provenance: { ...snapshot.provenance, sha256: 'a'.repeat(63) } })],
      ['provenance release omitted', JSON.stringify({ ...snapshot, provenance: omitKey(snapshot.provenance as unknown as Record<string, unknown>, 'release') })],
      ['provenance timestampBasis null', JSON.stringify({ ...snapshot, provenance: { ...snapshot.provenance, timestampBasis: null } })],
      ['provenance timestampBasis bogus', JSON.stringify({ ...snapshot, provenance: { ...snapshot.provenance, timestampBasis: 'bogus' } })],
      ['provenance null', JSON.stringify({ ...snapshot, provenance: null })],
      ['rowCount 0', JSON.stringify({ ...snapshot, rowCount: 0 })],
      ['rowCount -1', JSON.stringify({ ...snapshot, rowCount: -1 })],
      ['rowCount 1.5', JSON.stringify({ ...snapshot, rowCount: 1.5 })],
      ['rowCount MAX_SAFE_INTEGER + 1', JSON.stringify({ ...snapshot, rowCount: Number.MAX_SAFE_INTEGER + 1 })],
      ['rowCount mismatch', JSON.stringify({ ...snapshot, rowCount: 2 })],
      ['genes null', JSON.stringify({ ...snapshot, genes: null })],
      ['genes array', JSON.stringify({ ...snapshot, genes: [] })],
      ['genes string', JSON.stringify({ ...snapshot, genes: 'bad' })],
      ['gene value non-array', JSON.stringify({ ...snapshot, genes: { TEST: {} } })],
      ['frame null', withFrame(null)],
      [
        '__proto__ key in genes',
        `{"schemaVersion":1,"provenance":${JSON.stringify(snapshot.provenance)},"rowCount":1,"genes":{"__proto__":[${JSON.stringify({ ...baseFrame, geneSymbol: '__proto__' })}]}}`,
      ],
      ['geneSymbol mismatch', JSON.stringify({ ...snapshot, genes: { OTHER: snapshot.genes.TEST } })],
      ['bad frame.key', withFrame({ ...baseFrame, key: 'HGNC:1|MONDO:0000001|WRONG' })],
      ['frame geneId non-string', withFrame({ ...baseFrame, geneId: 123 })],
      ['frame diseaseId null', withFrame({ ...baseFrame, diseaseId: null })],
      ['frame label boolean', withFrame({ ...baseFrame, label: false })],
      [
        'duplicate frame.key across genes',
        JSON.stringify({
          ...snapshot,
          rowCount: 2,
          genes: {
            GENE_A: [{ ...baseFrame, geneSymbol: 'GENE_A', validity: [{ ...baseAssertion, id: 'a1' }] }],
            GENE_B: [{ ...baseFrame, geneSymbol: 'GENE_B', validity: [{ ...baseAssertion, id: 'a2' }] }],
          },
        }),
      ],
      [
        'empty validity array with matching rowCount',
        JSON.stringify({
          ...snapshot,
          rowCount: 1,
          genes: {
            TEST: [
              baseFrame,
              { ...baseFrame, key: 'HGNC:1|MONDO:0000002|HP:0000006', diseaseId: 'MONDO:0000002', validity: [] },
            ],
          },
        }),
      ],
      [
        'duplicate assertion.id across genes',
        JSON.stringify({
          ...snapshot,
          rowCount: 2,
          genes: {
            GENE_A: [{ ...baseFrame, geneSymbol: 'GENE_A', geneId: 'HGNC:1', key: 'HGNC:1|MONDO:0000001|HP:0000006', validity: [{ ...baseAssertion, id: 'dup' }] }],
            GENE_B: [{ ...baseFrame, geneSymbol: 'GENE_B', geneId: 'HGNC:2', key: 'HGNC:2|MONDO:0000001|HP:0000006', validity: [{ ...baseAssertion, id: 'dup' }] }],
          },
        }),
      ],
      ['evaluatedAt omitted', withFrame({ ...baseFrame, validity: [omitKey(baseAssertion as unknown as Record<string, unknown>, 'evaluatedAt')] })],
      ['evaluatedAt number', withFrame({ ...baseFrame, validity: [{ ...baseAssertion, evaluatedAt: 123 }] })],
      ['reportUrl omitted', withFrame({ ...baseFrame, validity: [omitKey(baseAssertion as unknown as Record<string, unknown>, 'reportUrl')] })],
      ['reportUrl number', withFrame({ ...baseFrame, validity: [{ ...baseAssertion, reportUrl: 123 }] })],
      ['selectionSource null', withFrame({ ...baseFrame, selectionSource: null })],
      ['selectionSource bogus', withFrame({ ...baseFrame, selectionSource: 'Bogus' })],
      ['inheritance null', withFrame({ ...baseFrame, inheritance: null })],
      ['inheritance missing label', withFrame({ ...baseFrame, inheritance: { id: 'HP:0000006' } })],
      ['mechanisms null', withFrame({ ...baseFrame, mechanisms: null })],
      ['mechanisms invalid basis', withFrame({ ...baseFrame, mechanisms: [{ label: 'LoF', basis: 'invalid', source: 'G2P' }] })],
      ['mechanisms prototype basis', withFrame({ ...baseFrame, mechanisms: [{ label: 'LoF', basis: 'toString', source: 'G2P' }] })],
      ['mechanisms non-string label', withFrame({ ...baseFrame, mechanisms: [{ label: 123, basis: 'curated', source: 'G2P' }] })],
      ['suggestedSystems string', withFrame({ ...baseFrame, suggestedSystems: 'bad' })],
      ['suggestedSystems number element', withFrame({ ...baseFrame, suggestedSystems: [123] })],
      ['xrefs string', withFrame({ ...baseFrame, xrefs: 'bad' })],
      ['xrefs null element', withFrame({ ...baseFrame, xrefs: [null] })],
    ];

    for (const [label, raw] of cases) {
      expect(() => genccSnapshotSchema.parse(JSON.parse(raw)), `zod: ${label}`).toThrow();
      expect(() => buildColumnarGenccStore(raw), `columnar: ${label}`).toThrow();
    }
  });

  it('preserves positive parity, uses Uint32Array layout, and isolates reconstructed objects', async () => {
    const provenance = {
      source: 'GenCC',
      url: '  https://thegencc.org/download  ',
      licence: 'CC0',
      release: 'Export of 2026-10-06',
      retrievedAt: '2026-10-06T00:00:00.000Z',
      sha256: 'b'.repeat(64),
      timestampBasis: 'local-import',
      extraProv: 'strip-me',
    };
    const multiFrames = [
      {
        key: 'HGNC:100|MONDO:0000001|HP:0000006',
        geneId: 'HGNC:100',
        geneSymbol: 'MULTI',
        diseaseId: 'MONDO:0000001',
        label: 'Disease One',
        xrefs: ['OMIM:100', 'Orphanet:200'],
        inheritance: { id: 'HP:0000006', label: 'Autosomal dominant', extraInh: 1 },
        validity: [
          {
            id: 'val-1',
            level: 'Definitive',
            submitter: 'ClinGen',
            submitterId: 'GENCC:1',
            evaluatedAt: '2026-01-01',
            reportUrl: 'https://example.org/1',
            extraVal: 1,
          },
          {
            id: 'val-2',
            level: 'Moderate',
            submitter: 'G2P',
            submitterId: 'GENCC:2',
            evaluatedAt: null,
            reportUrl: null,
          },
        ],
        mechanisms: [
          { label: 'Loss of function', basis: 'curated', source: 'G2P', extraMech: 1 },
          { label: 'Gain of function', basis: 'inferred', source: 'G2P' },
        ],
        suggestedSystems: ['nervous system', 'cardiac'],
        extraFrame: 1,
      },
      {
        key: 'HGNC:101|MONDO:0000002|HP:0000007',
        geneId: 'HGNC:101',
        geneSymbol: 'MULTI',
        diseaseId: 'MONDO:0000002',
        label: 'Disease Two',
        xrefs: [],
        inheritance: { id: 'HP:0000007', label: 'Autosomal recessive' },
        selectionSource: 'GenCC',
        validity: [
          {
            id: 'val-3',
            level: 'Strong',
            submitter: 'ClinGen',
            submitterId: 'GENCC:1',
            evaluatedAt: '2026-02-02',
            reportUrl: null,
          },
        ],
        mechanisms: [
          { label: 'Dominant negative', basis: 'predicted', source: 'Model' },
          { label: 'Undetermined', basis: 'unknown', source: 'Other' },
        ],
        suggestedSystems: [],
      },
      {
        key: 'HGNC:101|MONDO:0000003|HP:0000006',
        geneId: 'HGNC:101',
        geneSymbol: 'MULTI',
        diseaseId: 'MONDO:0000003',
        label: 'Disease Three',
        xrefs: [],
        inheritance: { id: 'HP:0000006', label: 'Autosomal dominant' },
        selectionSource: 'Gene2Phenotype',
        validity: [
          {
            id: 'val-4',
            level: 'Limited',
            submitter: 'Ambry',
            submitterId: 'GENCC:3',
            evaluatedAt: null,
            reportUrl: 'https://example.org/4',
          },
        ],
        mechanisms: [],
        suggestedSystems: [],
      },
    ];
    const raw = `{"schemaVersion":1,"extraRoot":true,"provenance":${JSON.stringify(provenance)},"rowCount":4,"genes":{"__proto__":"ignored-by-zod-record","EMPTY_GENE":[],"MULTI":${JSON.stringify(multiFrames)}}}`;

    const expected = genccSnapshotSchema.parse(JSON.parse(raw));
    const store = buildColumnarGenccStore(raw);

    expect(store.geneRanges).toBeInstanceOf(Map);
    expect(store.frameGeneId).toBeInstanceOf(Uint32Array);
    expect(store.frameXrefStart).toBeInstanceOf(Uint32Array);
    expect(store.frameValStart).toBeInstanceOf(Uint32Array);
    expect(store.frameInhId).toBeInstanceOf(Uint32Array);
    expect(store.frameInhLabel).toBeInstanceOf(Uint32Array);
    expect(store.valLevel).toBeInstanceOf(Uint32Array);
    expect(store.valSub).toBeInstanceOf(Uint32Array);
    expect(store.valSubId).toBeInstanceOf(Uint32Array);
    expect(store.frameSelSource).toBeInstanceOf(Uint8Array);

    const file = await target();
    await writeFile(file, raw);
    delete process.env.GENCC_CONTEXT_PATH;

    const multi = await loadGeneDiseaseContext('MULTI', { targetPath: file, installIfMissing: false });
    const empty = await loadGeneDiseaseContext('EMPTY_GENE', { targetPath: file, installIfMissing: false });
    const proto = await loadGeneDiseaseContext('__proto__', { targetPath: file, installIfMissing: false });

    expect(multi.status).toBe('ready');
    expect(multi.provenance).toStrictEqual(expected.provenance);
    expect(multi.provenance?.url).toBe('https://thegencc.org/download');
    expect(multi.frames).toStrictEqual(expected.genes.MULTI);
    expect(multi.frames.map(f => Object.keys(f))).toStrictEqual(expected.genes.MULTI.map(f => Object.keys(f)));
    expect(empty.status).toBe('ready');
    expect(empty.frames).toStrictEqual([]);
    expect(proto.status).toBe('ready');
    expect(proto.frames).toStrictEqual([]);

    // Mutate every returned nested structure and confirm subsequent reads stay isolated.
    multi.provenance!.source = 'HACK';
    multi.frames[0].label = 'HACK';
    multi.frames[0].xrefs.push('HACK');
    multi.frames[0].inheritance.label = 'HACK';
    multi.frames[0].validity[0].level = 'HACK';
    multi.frames[0].validity.pop();
    multi.frames[0].mechanisms[0].label = 'HACK';
    multi.frames[0].mechanisms.pop();
    multi.frames[0].suggestedSystems.push('HACK');
    multi.frames.pop();

    const again = await loadGeneDiseaseContext('MULTI', { targetPath: file, installIfMissing: false });
    expect(again.status).toBe('ready');
    expect(again.provenance).toStrictEqual(expected.provenance);
    expect(again.frames).toStrictEqual(expected.genes.MULTI);
  });
});

describe('unreadable GenCC snapshot', () => {
  const csv = 'uuid,gene_curie,gene_symbol,disease_curie,disease_title,moi_curie,moi_title,classification_title,submitter_title,submitter_curie,disease_original_curie,submitted_as_date,submitted_as_public_report_url\n1,HGNC:1,TEST,MONDO:0000001,Example,HP:0000006,Dominant,Strong,Submitter,GENCC:1,OMIM:123456,2026-01-01,\n';
  const snapshot = () => JSON.stringify(buildGenccSnapshot(csv, { source: 'GenCC', url: 'https://thegencc.org/download', licence: 'CC0', release: null, retrievedAt: '2026-10-06', sha256: 'a'.repeat(64) }));

  it('logs and counts invalid JSON and an invalid schema, but not a missing file or a good read', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const file = await target();
      const before = genccSnapshotReadErrors();
      await loadGeneDiseaseContext('TEST', { targetPath: file });
      expect(genccSnapshotReadErrors(), 'a missing file is not a corrupt one').toBe(before);
      expect(errorLog).not.toHaveBeenCalled();

      await writeFile(file, '{"schemaVersion":1,');
      await loadGeneDiseaseContext('TEST', { targetPath: file });
      await writeFile(file, '{"invalid":true}');
      await loadGeneDiseaseContext('TEST', { targetPath: file });
      expect(genccSnapshotReadErrors()).toBe(before + 2);
      expect(errorLog).toHaveBeenCalledTimes(2);
      expect(String(errorLog.mock.calls[0][0])).toContain('[GenCC snapshot]');
      expect(String(errorLog.mock.calls[0][0])).toContain(file);

      await writeFile(file, snapshot());
      expect((await loadGeneDiseaseContext('TEST', { targetPath: file })).status).toBe('ready');
      expect(genccSnapshotReadErrors()).toBe(before + 2);
    } finally {
      errorLog.mockRestore();
    }
  });
});
