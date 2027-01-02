import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildG2pSnapshot, g2pSnapshotReadErrors, g2pSnapshotSchema, loadMechanismContext } from './g2p';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { scopeMechanismRecords } from '../../../src/shared/mechanismContext';
const provenance = { source: 'G2P', url: 'https://www.ebi.ac.uk/gene2phenotype/', licence: 'EBI Terms', release: null, retrievedAt: '2026-10-06', sha256: 'a'.repeat(64) };
const header = 'g2p id,gene symbol,hgnc id,disease name,disease MONDO,allelic requirement,cross cutting modifier,confidence,molecular mechanism,molecular mechanism support,molecular mechanism categorisation,molecular mechanism evidence,variant consequence,variant types,publications,date of last review\n';
const row = (id: string, mondo = 'MONDO:0000001', allele = 'monoallelic_autosomal', modifier = '') => `${id},TEST,1,Example,${mondo},${allele},${modifier},strong,gain of function,inferred,,,altered gene product,,123; 456,2026-01-01\n`;
describe('G2P record scope and import integrity', () => {
  afterEach(() => vi.restoreAllMocks());
  it('treats prototype member names as absent genes rather than source records', async () => {
    const previous = process.env.G2P_CONTEXT_PATH;
    const directory = await mkdtemp(path.join(tmpdir(), 'mse-g2p-audit-'));
    try {
      const file = path.join(directory, 'snapshot.json'); process.env.G2P_CONTEXT_PATH = file;
      await writeFile(file, JSON.stringify(buildG2pSnapshot(header + row('G2P1'), provenance)));
      for (const gene of ['constructor', 'toString', 'valueOf']) expect((await loadMechanismContext(gene)).records).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.G2P_CONTEXT_PATH; else process.env.G2P_CONTEXT_PATH = previous;
      await rm(directory, { recursive: true, force: true });
    }
  });
  it('rejects a corrupt gene index, duplicate records and inaccurate counts in an installed snapshot', () => {
    const snapshot = buildG2pSnapshot('\uFEFF' + header + row('G2P1'), provenance);
    expect(() => g2pSnapshotSchema.parse({ ...snapshot, genes: { OTHER: snapshot.genes.TEST } })).toThrow('index');
    expect(() => g2pSnapshotSchema.parse({ ...snapshot, rowCount: 2 })).toThrow('count');
    expect(() => g2pSnapshotSchema.parse({ ...snapshot, rowCount: 2, genes: { TEST: [...snapshot.genes.TEST, ...snapshot.genes.TEST] } })).toThrow('identity');
  });
  it('keeps inferred support, source dates, publications and unresolved allelic scope', () => {
    const data = buildG2pSnapshot(header + row('G2P1') + row('G2P2', 'MONDO:0000001', 'biallelic_autosomal') + row('G2P3', 'MONDO:0000002') + row('G2P4', 'MONDO:0000001', 'monoallelic_autosomal', 'imprinted'), provenance);
    expect(data.genes.TEST[0]).toMatchObject({ support: 'inferred', reviewedAt: '2026-01-01', publications: ['123','456'] });
    const scope = scopeMechanismRecords(data.genes.TEST, { geneId: 'HGNC:1', diseaseId: 'MONDO:0000001', inheritance: { id: 'HP:0000006' } });
    expect(scope.matching.map(r => r.id)).toEqual(['G2P1','G2P4']);
    expect(scope.matching[1].modifier).toBe('imprinted');
    expect(scope.unresolvedScope.map(r => r.id)).toEqual(['G2P2']); expect(scope.otherDiseaseCount).toBe(1);
    expect(scopeMechanismRecords(data.genes.TEST, { geneId: 'HGNC:2', diseaseId: 'MONDO:0000001', inheritance: { id: 'HP:0000006' } }).matching).toEqual([]);
    expect(scopeMechanismRecords(data.genes.TEST, { geneId: 'HGNC:1', diseaseId: 'MONDO:0000001', inheritance: { id: 'unsupported' } }).matching).toEqual([]);
  });
  it('rejects schema drift, malformed IDs, truncated rows and duplicated records', () => {
    expect(() => buildG2pSnapshot('gene symbol\nTEST', provenance)).toThrow('schema changed');
    expect(() => buildG2pSnapshot(header + 'G2P1,TEST', provenance)).toThrow('column count');
    expect(() => buildG2pSnapshot(header + row('G2P1') + row('G2P1'), provenance)).toThrow('Duplicate');
    expect(() => buildG2pSnapshot(header + row('G2P1', 'disease label'), provenance)).toThrow();
  });
  it('coalesces concurrent cold snapshot reads and parses across distinct genes', async () => {
    const previous = process.env.G2P_CONTEXT_PATH;
    const directory = await mkdtemp(path.join(tmpdir(), 'mse-g2p-singleflight-'));
    try {
      const file = path.join(directory, 'snapshot.json');
      process.env.G2P_CONTEXT_PATH = file;
      const snapshot = buildG2pSnapshot(header + row('G2P1'), provenance);
      await writeFile(file, JSON.stringify(snapshot));
      const parseSpy = vi.spyOn(g2pSnapshotSchema, 'parse');
      const [testRes, other1Res, other2Res, protoRes] = await Promise.all([
        loadMechanismContext('TEST'),
        loadMechanismContext('OTHER1'),
        loadMechanismContext('OTHER2'),
        loadMechanismContext('constructor'),
      ]);
      expect(parseSpy.mock.calls.length).toBe(1);
      expect(testRes.status).toBe('ready');
      expect(testRes.records.map((r) => r.id)).toEqual(['G2P1']);
      expect(other1Res).toMatchObject({ status: 'ready', records: [] });
      expect(other2Res).toMatchObject({ status: 'ready', records: [] });
      expect(protoRes).toMatchObject({ status: 'ready', records: [] });
    } finally {
      if (previous === undefined) delete process.env.G2P_CONTEXT_PATH;
      else process.env.G2P_CONTEXT_PATH = previous;
      await rm(directory, { recursive: true, force: true });
    }
  });
  it('invalidates cache on snapshot rewrite and recovers after corrupt snapshots without sticking in flights', async () => {
    const previous = process.env.G2P_CONTEXT_PATH;
    const directory = await mkdtemp(path.join(tmpdir(), 'mse-g2p-invalidation-'));
    try {
      const file = path.join(directory, 'snapshot.json');
      process.env.G2P_CONTEXT_PATH = file;
      const oneRow = buildG2pSnapshot(header + row('G2P1'), provenance);
      const twoRows = buildG2pSnapshot(header + row('G2P1') + row('G2P2', 'MONDO:0000002'), provenance);
      const threeRows = buildG2pSnapshot(
        header + row('G2P1') + row('G2P2', 'MONDO:0000002') + row('G2P3', 'MONDO:0000003'),
        provenance,
      );

      await writeFile(file, JSON.stringify(oneRow));
      const parseSpy = vi.spyOn(g2pSnapshotSchema, 'parse');

      const initial = await loadMechanismContext('TEST');
      expect(initial.status).toBe('ready');
      expect(initial.records.map((r) => r.id)).toEqual(['G2P1']);
      expect(parseSpy.mock.calls.length).toBe(1);

      await loadMechanismContext('TEST');
      expect(parseSpy.mock.calls.length).toBe(1);

      await writeFile(file, JSON.stringify(twoRows));
      const [updatedA, updatedB] = await Promise.all([
        loadMechanismContext('TEST'),
        loadMechanismContext('OTHER'),
      ]);
      expect(parseSpy.mock.calls.length).toBe(2);
      expect(updatedA.status).toBe('ready');
      expect(updatedA.records.map((r) => r.id)).toEqual(['G2P1', 'G2P2']);
      expect(updatedB).toMatchObject({ status: 'ready', records: [] });

      await writeFile(file, '{corrupt-json');
      const badJson = await loadMechanismContext('TEST');
      expect(badJson.status).toBe('error');
      expect(parseSpy.mock.calls.length).toBe(2);

      await writeFile(file, JSON.stringify({ ...oneRow, rowCount: 999 }));
      const badSchemaFirst = await loadMechanismContext('TEST');
      expect(badSchemaFirst.status).toBe('error');
      expect(parseSpy.mock.calls.length).toBe(3);

      const badSchemaRetry = await loadMechanismContext('TEST');
      expect(badSchemaRetry.status).toBe('error');
      expect(parseSpy.mock.calls.length).toBe(4);

      await writeFile(file, JSON.stringify(threeRows));
      const [recoveredA, recoveredB] = await Promise.all([
        loadMechanismContext('TEST'),
        loadMechanismContext('OTHER'),
      ]);
      expect(recoveredA.status).toBe('ready');
      expect(recoveredA.records.map((r) => r.id)).toEqual(['G2P1', 'G2P2', 'G2P3']);
      expect(recoveredB).toMatchObject({ status: 'ready', records: [] });
      expect(parseSpy.mock.calls.length).toBe(5);
    } finally {
      if (previous === undefined) delete process.env.G2P_CONTEXT_PATH;
      else process.env.G2P_CONTEXT_PATH = previous;
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('unreadable G2P snapshot', () => {
  const previous = process.env.G2P_CONTEXT_PATH;
  let directory = '';
  let file = '';
  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'mse-g2p-corrupt-'));
    file = path.join(directory, 'snapshot.json');
    process.env.G2P_CONTEXT_PATH = file;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    if (previous === undefined) delete process.env.G2P_CONTEXT_PATH; else process.env.G2P_CONTEXT_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  });

  it('logs and counts invalid JSON and an invalid schema, but not a missing file or a good read', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const before = g2pSnapshotReadErrors();
    expect((await loadMechanismContext('TEST')).status).toBe('not-installed');
    expect(g2pSnapshotReadErrors(), 'a missing file is not a corrupt one').toBe(before);
    expect(errorLog).not.toHaveBeenCalled();

    await writeFile(file, '{"schemaVersion":1,');
    expect((await loadMechanismContext('TEST')).status).toBe('error');
    await writeFile(file, '{"invalid":true}');
    expect((await loadMechanismContext('TEST')).status).toBe('error');
    expect(g2pSnapshotReadErrors()).toBe(before + 2);
    expect(errorLog).toHaveBeenCalledTimes(2);
    expect(String(errorLog.mock.calls[0][0])).toContain('[G2P snapshot]');
    expect(String(errorLog.mock.calls[0][0])).toContain(file);

    await writeFile(file, JSON.stringify(buildG2pSnapshot(header + row('G2P1'), provenance)));
    expect((await loadMechanismContext('TEST')).status).toBe('ready');
    expect(g2pSnapshotReadErrors()).toBe(before + 2);
  });
});
