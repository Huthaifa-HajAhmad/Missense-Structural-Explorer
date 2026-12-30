import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rename, rm, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { clearDgtexCaches, loadDevelopmentalExpression } from './dgtex';
const previous = process.env.DGTEX_CONTEXT_PATH; const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  clearDgtexCaches();
  if (previous === undefined) delete process.env.DGTEX_CONTEXT_PATH; else process.env.DGTEX_CONTEXT_PATH = previous;
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});
async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), 'mse-dgtex-test-')); dirs.push(dir);
  const target = path.join(dir, 'snapshot.sqlite'); process.env.DGTEX_CONTEXT_PATH = target; return target;
}
function install(target: string, medians = '[0]', extraGenes: Array<[string, string, string]> = []) {
  const db = new DatabaseSync(target);
  db.exec('CREATE TABLE genes (id TEXT, symbol TEXT, medians TEXT); CREATE TABLE metadata (id INTEGER, json TEXT)');
  const insertGene = db.prepare('INSERT INTO genes VALUES (?, ?, ?)');
  insertGene.run('ENSG00000000001.1', 'TEST', medians);
  for (const [id, symbol, values] of extraGenes) insertGene.run(id, symbol, values);
  db.prepare('INSERT INTO metadata VALUES (1, ?)').run(JSON.stringify({ schemaVersion: 1, geneCount: 1 + extraGenes.length,
    reference: 'GENCODE v47 / GRCh38', statistic: 'median of within-donor median TPM',
    files: ['samples', 'subjects', 'dictionary', 'tpm'].map(kind => ({ kind, url: 'https://gtexportal.org/', sha256: 'a'.repeat(64) })),
    counts: { metadataSamples: 3, includedSamples: 1, excludedSamples: 1, wgsSamples: 1, includedDonors: 1, metadataDonors: 2 },
    coverage: [{ tissueId: 'UBERON:0002107', tissue: 'Liver', cohortId: '1', cohort: 'Infant (0 to 2 years)', sampleCount: 1, donorCount: 1 }],
    provenance: { source: 'dGTEx', url: 'https://gtexportal.org/', licence: 'Portal terms', release: 'V1', retrievedAt: '2026-10-06', sha256: 'a'.repeat(64) } }));
  db.close();
}
function getProtoMethod<K extends 'prepare' | 'close'>(name: K): DatabaseSync[K] {
  return Object.getOwnPropertyDescriptor(DatabaseSync.prototype, name)!.value as DatabaseSync[K];
}
function spySqlite() {
  const queries: string[] = [];
  const origPrepare = getProtoMethod('prepare');
  const prepareSpy = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
    queries.push(sql);
    return origPrepare.call(this, sql);
  });
  const closeSpy = vi.spyOn(DatabaseSync.prototype, 'close');
  return { queries, prepareSpy, closeSpy };
}
describe('developmental snapshot availability and identity', () => {
  it('rejects a snapshot whose stored gene count contradicts the manifest', async () => {
    const target = await fixture(); install(target);
    const db = new DatabaseSync(target); db.exec('DELETE FROM genes'); db.close();
    expect((await loadDevelopmentalExpression('TEST')).status).toBe('error');
  });
  it('distinguishes missing and corrupt installation from no gene and measured zero', async () => {
    const target = await fixture();
    const missing = await loadDevelopmentalExpression('TEST');
    expect(missing.status).toBe('not-installed');
    expect(missing.message).toContain(target);
    expect(missing.message).toContain('DGTEX_CONTEXT_PATH');
    await writeFile(target, 'corrupt'); expect((await loadDevelopmentalExpression('TEST')).status).toBe('error');
    await rm(target); install(target);
    const result = await loadDevelopmentalExpression('TEST');
    expect(result.status).toBe('ready'); expect(result.observations[0].value).toBe(0);
    expect(result.observations[0].cohort).toBe('Infant (0 to 2 years)');
    expect((await loadDevelopmentalExpression('UNKNOWN')).status).toBe('not-found');
  });
  it('rejects incomplete values and ambiguous symbols rather than choosing a reference', async () => {
    const target = await fixture(); install(target, '[]');
    expect((await loadDevelopmentalExpression('TEST')).status).toBe('error');
    const db = new DatabaseSync(target); db.prepare('INSERT INTO genes VALUES (?, ?, ?)').run('ENSG00000000002.1', 'TEST', '[1]'); db.close();
    expect((await loadDevelopmentalExpression('TEST')).status).toBe('error');
  });
});
describe('developmental snapshot manifest/gene cache and guardrails', () => {
  it('serves repeat ready and not-found reads from cache as cloned responses with zero opens', async () => {
    const target = await fixture(); install(target, '[3]');
    const firstReady = await loadDevelopmentalExpression('TEST');
    const firstMissing = await loadDevelopmentalExpression('UNKNOWN');
    const { closeSpy, queries } = spySqlite();
    const secondReady = await loadDevelopmentalExpression('TEST');
    const secondMissing = await loadDevelopmentalExpression('UNKNOWN');
    expect(closeSpy).toHaveBeenCalledTimes(0);
    expect(queries).toEqual([]);
    expect(secondReady).toEqual(firstReady);
    expect(secondReady).not.toBe(firstReady);
    expect(secondReady.observations).not.toBe(firstReady.observations);
    expect(secondReady.observations[0]).not.toBe(firstReady.observations[0]);
    expect(secondReady.counts).not.toBe(firstReady.counts);
    expect(secondReady.provenance).not.toBe(firstReady.provenance);
    expect(secondMissing).toEqual(firstMissing);
    expect(secondMissing).not.toBe(firstMissing);
    expect(secondMissing.counts).not.toBe(firstMissing.counts);
    expect(secondMissing.provenance).not.toBe(firstMissing.provenance);
  });
  it('runs only the symbol query for distinct genes after initial manifest reconciliation', async () => {
    const target = await fixture();
    install(target, '[1]', [['ENSG00000000002.1', 'OTHER', '[2]']]);
    const cold = spySqlite();
    expect((await loadDevelopmentalExpression('TEST')).observations[0].value).toBe(1);
    expect(cold.closeSpy).toHaveBeenCalledTimes(1);
    expect(cold.queries).toEqual([
      'SELECT json FROM metadata WHERE id=1',
      'SELECT COUNT(*) AS n FROM genes',
      'SELECT id, medians FROM genes WHERE symbol=? LIMIT 2',
    ]);
    cold.prepareSpy.mockRestore();
    cold.closeSpy.mockRestore();
    const warm = spySqlite();
    expect((await loadDevelopmentalExpression('OTHER')).observations[0].value).toBe(2);
    expect(warm.closeSpy).toHaveBeenCalledTimes(1);
    expect(warm.queries).toEqual(['SELECT id, medians FROM genes WHERE symbol=? LIMIT 2']);
  });
  it('coalesces concurrent reads for the same gene into one DatabaseSync open', async () => {
    const target = await fixture(); install(target, '[4]');
    const { closeSpy } = spySqlite();
    const responses = await Promise.all(Array.from({ length: 6 }, () => loadDevelopmentalExpression('TEST')));
    expect(closeSpy).toHaveBeenCalledTimes(1);
    for (let i = 0; i < responses.length; i += 1) {
      expect(responses[i].status).toBe('ready');
      expect(responses[i].observations[0].value).toBe(4);
      if (i > 0) expect(responses[i]).not.toBe(responses[0]);
    }
  });
  it('invalidates on same-ms same-size rollback-journal UPDATE via SQLite header change counter', async () => {
    const target = await fixture(); install(target, '[1]');
    const fixedTime = new Date('2026-10-06T12:00:00.000Z');
    await utimes(target, fixedTime, fixedTime);
    expect((await loadDevelopmentalExpression('TEST')).observations[0].value).toBe(1);
    const hitSpy = spySqlite();
    expect((await loadDevelopmentalExpression('TEST')).observations[0].value).toBe(1);
    expect(hitSpy.closeSpy).toHaveBeenCalledTimes(0);
    hitSpy.prepareSpy.mockRestore();
    hitSpy.closeSpy.mockRestore();
    const db = new DatabaseSync(target);
    db.exec("UPDATE genes SET medians = '[9]' WHERE symbol = 'TEST'");
    db.close();
    await utimes(target, fixedTime, fixedTime);
    expect((await loadDevelopmentalExpression('TEST')).observations[0].value).toBe(9);
  });
  it('invalidates on atomic rename with preserved mtime and identical header counter', async () => {
    const target = await fixture(); install(target, '[1]');
    const fixedTime = new Date('2026-10-06T12:00:00.000Z');
    await utimes(target, fixedTime, fixedTime);
    expect((await loadDevelopmentalExpression('TEST')).observations[0].value).toBe(1);
    const hitSpy = spySqlite();
    expect((await loadDevelopmentalExpression('TEST')).observations[0].value).toBe(1);
    expect(hitSpy.closeSpy).toHaveBeenCalledTimes(0);
    hitSpy.prepareSpy.mockRestore();
    hitSpy.closeSpy.mockRestore();
    const staged = `${target}.next`;
    install(staged, '[8]');
    await utimes(staged, fixedTime, fixedTime);
    await rename(staged, target);
    expect((await loadDevelopmentalExpression('TEST')).observations[0].value).toBe(8);
  });
  it('bypasses cache reads and writes while -wal or -journal sidecars exist', async () => {
    const target = await fixture();
    install(target, '[1]', [
      ['ENSG00000000002.1', 'OTHER', '[2]'],
      ['ENSG00000000003.1', 'THIRD', '[3]'],
    ]);
    expect((await loadDevelopmentalExpression('TEST')).observations[0].value).toBe(1);
    await writeFile(`${target}-wal`, '');
    let spy = spySqlite();
    expect((await loadDevelopmentalExpression('TEST')).observations[0].value).toBe(1);
    expect(spy.closeSpy).toHaveBeenCalledTimes(1);
    expect(spy.queries).toHaveLength(3);
    expect((await loadDevelopmentalExpression('OTHER')).observations[0].value).toBe(2);
    expect(spy.closeSpy).toHaveBeenCalledTimes(2);
    spy.prepareSpy.mockRestore();
    spy.closeSpy.mockRestore();
    await rm(`${target}-wal`);
    spy = spySqlite();
    expect((await loadDevelopmentalExpression('OTHER')).observations[0].value).toBe(2);
    expect(spy.closeSpy).toHaveBeenCalledTimes(1);
    expect(spy.queries).toEqual(['SELECT id, medians FROM genes WHERE symbol=? LIMIT 2']);
    spy.prepareSpy.mockRestore();
    spy.closeSpy.mockRestore();
    await writeFile(`${target}-journal`, '');
    spy = spySqlite();
    expect((await loadDevelopmentalExpression('TEST')).observations[0].value).toBe(1);
    expect(spy.closeSpy).toHaveBeenCalledTimes(1);
    expect(spy.queries).toHaveLength(3);
    expect((await loadDevelopmentalExpression('THIRD')).observations[0].value).toBe(3);
    expect(spy.closeSpy).toHaveBeenCalledTimes(2);
    spy.prepareSpy.mockRestore();
    spy.closeSpy.mockRestore();
    await rm(`${target}-journal`);
    spy = spySqlite();
    expect((await loadDevelopmentalExpression('THIRD')).observations[0].value).toBe(3);
    expect(spy.closeSpy).toHaveBeenCalledTimes(1);
    expect(spy.queries).toEqual(['SELECT id, medians FROM genes WHERE symbol=? LIMIT 2']);
  });
  it('skips populating caches when a TOCTOU mutation appears before post-query re-stamp', async () => {
    const target = await fixture(); install(target, '[5]');
    const origClose = getProtoMethod('close');
    let injected = false;
    const closeSpy = vi.spyOn(DatabaseSync.prototype, 'close').mockImplementation(function (this: DatabaseSync) {
      origClose.call(this);
      if (!injected) {
        injected = true;
        const sidecar = new DatabaseSync(`${target}-wal`);
        origClose.call(sidecar);
      }
    });
    expect((await loadDevelopmentalExpression('TEST')).observations[0].value).toBe(5);
    expect(injected).toBe(true);
    closeSpy.mockRestore();
    await rm(`${target}-wal`);
    const afterSpy = spySqlite();
    expect((await loadDevelopmentalExpression('TEST')).observations[0].value).toBe(5);
    expect(afterSpy.closeSpy).toHaveBeenCalledTimes(1);
    expect(afterSpy.queries).toHaveLength(3);
  });
  it('never caches not-installed or error responses', async () => {
    const target = await fixture();
    expect((await loadDevelopmentalExpression('TEST')).status).toBe('not-installed');
    install(target, '[]');
    const spy = spySqlite();
    expect((await loadDevelopmentalExpression('TEST')).status).toBe('error');
    expect((await loadDevelopmentalExpression('TEST')).status).toBe('error');
    expect(spy.closeSpy).toHaveBeenCalledTimes(2);
    spy.prepareSpy.mockRestore();
    spy.closeSpy.mockRestore();
    await rm(target);
    install(target, '[7]');
    expect((await loadDevelopmentalExpression('TEST')).observations[0].value).toBe(7);
  });
  it('isolates cached entries from caller mutation of observations, counts, and provenance', async () => {
    const target = await fixture(); install(target, '[6]');
    const ready = await loadDevelopmentalExpression('TEST');
    ready.observations[0].value = 999;
    ready.observations[0].tissue = 'Corrupted';
    ready.observations.push({ ...ready.observations[0] });
    ready.counts!.includedSamples = 999;
    ready.provenance!.source = 'tampered';
    const missing = await loadDevelopmentalExpression('UNKNOWN');
    missing.counts!.includedSamples = 888;
    missing.provenance!.source = 'tampered-missing';
    const { closeSpy } = spySqlite();
    const readyAgain = await loadDevelopmentalExpression('TEST');
    const missingAgain = await loadDevelopmentalExpression('UNKNOWN');
    expect(closeSpy).toHaveBeenCalledTimes(0);
    expect(readyAgain.observations).toHaveLength(1);
    expect(readyAgain.observations[0].value).toBe(6);
    expect(readyAgain.observations[0].tissue).toBe('Liver');
    expect(readyAgain.counts?.includedSamples).toBe(1);
    expect(readyAgain.provenance?.source).toBe('dGTEx');
    expect(missingAgain.counts?.includedSamples).toBe(1);
    expect(missingAgain.provenance?.source).toBe('dGTEx');
  });
  it('clears caches via clearDgtexCaches and guards against stale in-flight fills with clearEpoch', async () => {
    const target = await fixture(); install(target, '[10]');
    expect((await loadDevelopmentalExpression('TEST')).observations[0].value).toBe(10);
    clearDgtexCaches();
    let spy = spySqlite();
    expect((await loadDevelopmentalExpression('TEST')).observations[0].value).toBe(10);
    expect(spy.closeSpy).toHaveBeenCalledTimes(1);
    expect(spy.queries).toHaveLength(3);
    spy.prepareSpy.mockRestore();
    spy.closeSpy.mockRestore();
    clearDgtexCaches();
    const origClose = getProtoMethod('close');
    let clearedMidFlight = false;
    const closeSpy = vi.spyOn(DatabaseSync.prototype, 'close').mockImplementation(function (this: DatabaseSync) {
      origClose.call(this);
      if (!clearedMidFlight) {
        clearedMidFlight = true;
        clearDgtexCaches();
      }
    });
    expect((await loadDevelopmentalExpression('TEST')).observations[0].value).toBe(10);
    expect(clearedMidFlight).toBe(true);
    closeSpy.mockRestore();
    spy = spySqlite();
    expect((await loadDevelopmentalExpression('TEST')).observations[0].value).toBe(10);
    expect(spy.closeSpy).toHaveBeenCalledTimes(1);
    expect(spy.queries).toHaveLength(3);
  });
});
