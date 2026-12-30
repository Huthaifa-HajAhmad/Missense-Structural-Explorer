import { afterEach, describe, expect, it, vi } from 'vitest';
const row = (symbol: string, extra = {}) => ({ symbol, hgnc_id: 'HGNC:1', location: '1p1', haplo_assertion: '30: Gene associated with autosomal recessive phenotype', triplo_assertion: -5, haplo_disease: 'D', haplo_mondo: 'MONDO:1', rawdate: '2026-08-11T12:15:51.000-0400', ...extra });
afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });
async function loadModule(rows: unknown[], total = rows.length, ok = true) {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok, status: ok ? 200 : 503, text: async () => JSON.stringify({ total, rows }) })));
  return import('./clingenDosage.ts');
}
async function load(rows: unknown[], total = rows.length, ok = true) {
  return (await loadModule(rows, total, ok)).loadDosageContext;
}
describe('ClinGen dosage adapter', () => {
  it('matches the exact symbol and normalises codes, dates and absent triplosensitivity', async () => {
    const r = await (await load([row('SOD1'), row('SOD10', { haplo_assertion: 3 })]))('SOD1');
    expect(r.status).toBe('ready'); expect(r.record?.haploinsufficiency).toMatchObject({ state: 'scored', code: 30, diseaseId: 'MONDO:1' });
    expect(r.record?.triplosensitivity.state).toBe('not-reported'); expect(r.record?.evaluatedAt).toBe('2026-08-11');
    expect(r.provenance?.sha256).toMatch(/^[a-f0-9]{64}$/);
  });
  it('reads the disease ID from either field name ClinGen uses', async () => {
    const r = await (await load([row('G', { haplo_mondo: undefined, haplo_disease_id: 'MONDO:7' })]))('G');
    expect(r.record?.haploinsufficiency.diseaseId).toBe('MONDO:7');
  });
  it('reports not-found for an unlisted gene without guessing aliases', async () => {
    expect((await (await load([row('SOD1')]))('sod1')).status).toBe('not-found');
  });
  it('fails closed on an incomplete table or HTTP error', async () => {
    expect((await (await load([row('A')], 5))('A')).status).toBe('error');
    expect((await (await load([row('A')], 1, false))('A')).status).toBe('error');
  });
  it('does not turn a matching row with a missing HGNC ID into a negative lookup', async () => {
    const r = await (await load([row('NAE1', { hgnc_id: '' })]))('NAE1');
    expect(r.status).toBe('error');
    expect(r.message).toContain('invalid gene identifier');
    expect(r.provenance).toBeNull();
  });
  it('rejects ambiguous duplicate symbol rows instead of taking the first assertion', async () => {
    const r = await (await load([row('NAE1'), row('NAE1', { hgnc_id: 'HGNC:2' })]))('NAE1');
    expect(r.status).toBe('error');
    expect(r.message).toContain('ambiguous');
  });
  it('shares one complete table across concurrent genes and subsequent negative lookups', async () => {
    const loader = await load([row('PTEN')]);
    const [positive, negative] = await Promise.all([loader('PTEN'), loader('NAE1')]);
    expect(positive.status).toBe('ready');
    expect(negative).toMatchObject({ status: 'not-found', record: null, provenance: { source: 'ClinGen dosage sensitivity' } });
    expect(negative.message).toContain('NAE1 in the complete source table');
    expect(negative.message).toMatch(/^No result\./);
    expect((await loader('NAE1')).provenance?.sha256).toBe(positive.provenance?.sha256);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('does not cache incomplete reads and reports the successful retry with provenance', async () => {
    const loader = await load([row('PTEN')], 2);
    expect((await loader('NAE1')).message).toContain('incomplete');
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ rows: [row('PTEN')], total: 1 })));
    const retried = await loader('NAE1');
    expect(retried.status).toBe('not-found');
    expect(retried.provenance?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('recovers one transient transport failure without requiring a manual retry', async () => {
    const loader = await load([row('PTEN')]);
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError('fetch failed'));
    expect((await loader('PTEN')).status).toBe('ready');
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it.each([
    [new DOMException('timeout', 'TimeoutError'), 'timed out'],
    [new TypeError('fetch failed'), 'could not be reached'],
    [new SyntaxError('bad JSON'), 'invalid dosage table'],
  ])('keeps transport and parsing diagnostics distinct', async (error, message) => {
    const loader = await load([row('PTEN')]);
    vi.mocked(fetch).mockRejectedValue(error);
    const failed = await loader('NAE1');
    expect(failed.status).toBe('error');
    expect(failed.message).toContain(message);
    expect(failed.message).not.toContain('No ClinGen dosage curation');
    expect(failed.provenance).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('returns cached haplo score for missing or malformed hgnc_id while loadDosageContext fails closed without poisoning neighbours', async () => {
    const mod = await loadModule([
      row('EMPTY_ID', { hgnc_id: '', haplo_assertion: 30 }),
      row('NULL_ID', { hgnc_id: null, haplo_assertion: 3 }),
      row('BAD_ID', { hgnc_id: '1100', haplo_assertion: 'Not yet evaluated' }),
      row('VALID', { hgnc_id: 'HGNC:99', haplo_assertion: 2 }),
    ]);
    expect(mod.getCachedDosageHaploScore('EMPTY_ID')).toBeNull();
    const expectedError = 'ClinGen returned an ambiguous or invalid gene identifier for this symbol. Curation availability could not be checked.';
    expect(await mod.loadDosageContext('EMPTY_ID')).toMatchObject({ status: 'error', message: expectedError, provenance: null });
    expect(mod.getCachedDosageHaploScore('EMPTY_ID')).toBe(30);
    expect(await mod.loadDosageContext('NULL_ID')).toMatchObject({ status: 'error', message: expectedError, provenance: null });
    expect(mod.getCachedDosageHaploScore('NULL_ID')).toBe(3);
    expect(await mod.loadDosageContext('BAD_ID')).toMatchObject({ status: 'error', message: expectedError, provenance: null });
    expect(mod.getCachedDosageHaploScore('BAD_ID')).toBeNull();
    expect(await mod.loadDosageContext('VALID')).toMatchObject({ status: 'ready', record: { symbol: 'VALID', geneId: 'HGNC:99' } });
    expect(mod.getCachedDosageHaploScore('VALID')).toBe(2);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('returns null from getCachedDosageHaploScore for duplicate symbols while leaving neighbours intact', async () => {
    const mod = await loadModule([
      row('DUP', { hgnc_id: 'HGNC:1', haplo_assertion: 3 }),
      row('DUP', { hgnc_id: 'HGNC:2', haplo_assertion: 3 }),
      row('OTHER', { hgnc_id: 'HGNC:3', haplo_assertion: 1 }),
    ]);
    expect(await mod.loadDosageContext('DUP')).toMatchObject({
      status: 'error',
      message: 'ClinGen returned an ambiguous or invalid gene identifier for this symbol. Curation availability could not be checked.',
    });
    expect(mod.getCachedDosageHaploScore('DUP')).toBeNull();
    expect(await mod.loadDosageContext('OTHER')).toMatchObject({ status: 'ready', record: { geneId: 'HGNC:3' } });
    expect(mod.getCachedDosageHaploScore('OTHER')).toBe(1);
  });
  it('enforces exact case-sensitivity and ignores Object.prototype keys in both lookups', async () => {
    const mod = await loadModule([row('SOD1', { haplo_assertion: 3 })]);
    expect(await mod.loadDosageContext('SOD1')).toMatchObject({ status: 'ready' });
    expect(mod.getCachedDosageHaploScore('SOD1')).toBe(3);
    expect(await mod.loadDosageContext('sod1')).toMatchObject({ status: 'not-found' });
    expect(mod.getCachedDosageHaploScore('sod1')).toBeNull();
    expect(await mod.loadDosageContext('constructor')).toMatchObject({ status: 'not-found' });
    expect(mod.getCachedDosageHaploScore('constructor')).toBeNull();
  });
  it('isolates returned records from caller mutation and preserves nullish vs truthy operator parity', async () => {
    const mod = await loadModule([
      row('EDGE', {
        location: '',
        haplo_disease: '',
        haplo_mondo: '',
        haplo_disease_id: 'MONDO:7',
        haplo_history: '',
        rawdate: null,
      }),
    ]);
    const first = await mod.loadDosageContext('EDGE');
    expect(first.record).toMatchObject({
      location: '',
      evaluatedAt: null,
      haploinsufficiency: { disease: null, diseaseId: null, history: null },
    });
    if (first.record) {
      first.record.symbol = 'MUTATED';
      first.record.haploinsufficiency.code = 0;
    }
    const second = await mod.loadDosageContext('EDGE');
    expect(second.record?.symbol).toBe('EDGE');
    expect(second.record?.haploinsufficiency.code).toBe(30);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
