import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearModelPhenotypesCache, loadModelPhenotypes } from './modelPhenotypes';
import { loadModelOrganisms } from './modelOrganisms';
import { loadHpa, resetHpaAndHgncCachesForTests } from './hpa';
import { buildUphenoIndex, matchedNames, splitByDiseaseMatch } from '../../../src/shared/modelPhenotypes';
import { parseHpaMeasures } from '../../../src/shared/hpa';
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetHpaAndHgncCachesForTests();
});

const SSSOM = ['#comment', 'subject_id\tpredicate_id\tobject_id\tmapping_justification',
  'UPHENO:1\tsemapv:crossSpeciesExactMatch\tMP:0001\tx', 'UPHENO:1\tsemapv:crossSpeciesExactMatch\tHP:0000505\tx', 'UPHENO:1\tsemapv:crossSpeciesExactMatch\tZP:0009\tx',
  'UPHENO:2\tsemapv:closeMatch\tMP:0002\tx', 'UPHENO:2\tsemapv:crossSpeciesExactMatch\tHP:0000002\tx'].join('\n');

describe('uPheno matching', () => {
  it('links terms that share an UPHENO id and ignores non-exact predicates', () => {
    const index = buildUphenoIndex(SSSOM);
    expect(index.humanTerms('MP:0001')).toEqual(['HP:0000505']); expect(index.humanTerms('ZP:0009')).toEqual(['HP:0000505']);
    expect(index.humanTerms('MP:0002')).toEqual([]); expect(index.humanTerms('MP:9999')).toEqual([]);
  });
  it('puts phenotypes matching the chosen disease first and names the human term', () => {
    const terms = new Map([['HP:0000505', 'Visual impairment']]);
    const rows = [{ termId: 'MP:1', statement: 'a', annotations: 1, models: 1, humanTerms: ['HP:0000505'] }, { termId: 'MP:2', statement: 'b', annotations: 1, models: 1, humanTerms: [] }];
    const split = splitByDiseaseMatch(rows, terms);
    expect(split.matched.map(r => r.termId)).toEqual(['MP:1']); expect(split.other).toHaveLength(1);
    expect(matchedNames(rows[0], terms)).toEqual(['Visual impairment']);
  });
});

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const orthologRow = (id: string, symbol: string, taxon: string, name: string, subject = 'HGNC:1') => ({ stringencyFilter: 'stringent', geneToGeneOrthologyGenerated: {
  subjectGene: { primaryExternalId: subject }, objectGene: { primaryExternalId: id, geneSymbol: { displayText: symbol }, taxon: { curie: taxon, name } }, isBestScore: { name: 'Yes' }, isBestScoreReverse: { name: 'Yes' }, predictionMethodsMatched: [{}] } });
describe('model phenotype adapter', () => {
  const stub = (zebrafish: () => Response) => vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
    const url = String(input);
    if (url.includes('genenames')) return json({ response: { numFound: 1, docs: [{ hgnc_id: 'HGNC:1', symbol: decodeURIComponent(url.split('/').pop()!), status: 'Approved' }] } });
    if (url.includes('/orthologs')) return json({ total: 2, results: [orthologRow('MGI:1', 'Gx', 'NCBITaxon:10090', 'Mus musculus'), orthologRow('ZFIN:1', 'gx', 'NCBITaxon:7955', 'Danio rerio')] });
    if (url.includes('mousephenotype')) return json({ response: { numFound: 0, docs: [] } });
    if (url.includes('githubusercontent')) return new Response(SSSOM);
    if (url.includes('MGI%3A1')) return json({ total: 1, results: [{ phenotypeStatement: 'abnormal eye physiology', primaryAnnotations: [{ uniqueId: 'MGI:3040300|has_phenotype|abnormal eye physiology|MP:0001|AGRKB:1' }, { uniqueId: 'MGI:3040301|has_phenotype|abnormal eye physiology|MP:0001|AGRKB:2' }] }] });
    return zebrafish();
  }));
  it('reads allele-level terms, counts annotations and models, and attaches human matches', async () => {
    stub(() => json({ total: 0, returnedRecords: 0 }));
    const r = await loadModelPhenotypes('MPH1');
    expect(r.mapping).toBe('available');
    expect(r.species.find(s => s.symbol === 'Gx')!.phenotypes).toEqual([{ termId: 'MP:0001', statement: 'abnormal eye physiology', annotations: 2, models: 2, humanTerms: ['HP:0000505'] }]);
    expect(r.species.find(s => s.symbol === 'gx')).toMatchObject({ status: 'ready', total: 0, phenotypes: [] });
  });
  it('marks an ortholog as unreadable on an incomplete page, never as having no phenotype, and does not cache it', async () => {
    stub(() => json({ total: 3, results: [] }));
    const r = await loadModelPhenotypes('MPH2');
    expect(r.species.find(s => s.symbol === 'gx')).toMatchObject({ status: 'error', total: 0 });
    expect(r.species.find(s => s.symbol === 'Gx')!.status).toBe('ready');
  });
});

describe('HPA adapter', () => {
  const hpa = { Gene: 'HPA1', Ensembl: 'ENSG00000108370', Evidence: 'Evidence at protein level', 'RNA tissue specificity': 'Tissue enriched', 'RNA tissue distribution': 'Detected in many',
    'RNA tissue specific nTPM': { brain: '62.9' }, 'RNA single cell type specificity': 'Group enriched', 'RNA single cell type specific nCPM': { 'Rod photoreceptor cells': '906.3', Broken: 'n/a' },
    Antibody: ['HPA013550'], 'Reliability (IH)': 'Enhanced', 'Reliability (IF)': null };
  const stub = (body: unknown, status = 200) => vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => String(input).includes('genenames')
    ? json({ response: { docs: [{ symbol: decodeURIComponent(String(input).split('/').pop()!), status: 'Approved', ensembl_gene_id: 'ENSG00000108370' }] } }) : json(body, status)));
  it('parses string measures, drops unparsable ones and keeps zero distinct from unlisted', async () => {
    stub(hpa); const r = await loadHpa('HPA1');
    expect(r.cells!.enrichedCells).toEqual([{ name: 'Rod photoreceptor cells', value: 906.3 }]);
    expect(r.rna!.enrichedTissues).toEqual([{ name: 'brain', value: 62.9 }]);
    expect(parseHpaMeasures({ a: '0', b: 'x' })).toEqual([{ name: 'a', value: 0 }]);
  });
  it('rejects a mismatched gene, maps 404 to not-found and failure to error', async () => {
    stub({ ...hpa, Gene: 'OTHER' }); expect((await loadHpa('HPA4')).status).toBe('error');
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => String(input).includes('genenames')
      ? json({ response: { docs: [{ symbol: 'HPA2', status: 'Approved', ensembl_gene_id: 'ENSG00000108371' }] } }) : json({}, 404)));
    expect((await loadHpa('HPA2')).status).toBe('not-found');
    vi.stubGlobal('fetch', vi.fn(async () => json({}, 503))); expect((await loadHpa('HPA3')).status).toBe('error');
  });
});

describe('model phenotypes do not wait for the IMPC screen', () => {
  it('lists phenotypes while the IMPC query is still unanswered', async () => {
    let releaseImpc: () => void = () => {};
    const impcGate = new Promise<void>(resolve => { releaseImpc = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('genenames')) return json({ response: { numFound: 1, docs: [{ hgnc_id: 'HGNC:1', symbol: 'MPHIMPC', status: 'Approved' }] } });
      if (url.includes('/orthologs')) return json({ total: 1, results: [orthologRow('MGI:1', 'Gx', 'NCBITaxon:10090', 'Mus musculus')] });
      // IMPC hangs until released: phenotypes used to sit behind it.
      if (url.includes('mousephenotype') || url.includes('impc')) { await impcGate; return json({ response: { numFound: 0, docs: [] } }); }
      if (url.includes('githubusercontent')) return new Response(SSSOM);
      return json({ total: 0, results: [] });
    }));
    const organisms = loadModelOrganisms('MPHIMPC');
    const phenotypes = await loadModelPhenotypes('MPHIMPC');
    expect(phenotypes.status).toBe('ready');
    expect(phenotypes.species.map(s => s.symbol)).toEqual(['Gx']);
    releaseImpc();
    expect((await organisms).status).toBe('ready');
  });
});

describe('shared HGNC symbol cache and single-flight coalescing', () => {
  const sha256 = async (text: string) => {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  };

  const makeSharedFixtures = (gene: string) => {
    const hgncRaw = JSON.stringify({
      response: {
        numFound: 1,
        docs: [{ hgnc_id: 'HGNC:11998', symbol: gene, status: 'Approved', ensembl_gene_id: 'ENSG00000141510' }],
      },
    });
    const allianceRaw = JSON.stringify({
      total: 1,
      results: [orthologRow('MGI:98834', 'Trp53', 'NCBITaxon:10090', 'Mus musculus', 'HGNC:11998')],
    });
    const impcRaw = JSON.stringify({
      response: {
        numFound: 1,
        docs: [{
          mgi_accession_id: 'MGI:98834',
          marker_symbol: 'Trp53',
          phenotyping_data_available: true,
          significant_top_level_mp_terms: ['tumorigenesis'],
          not_significant_top_level_mp_terms: [],
        }],
      },
    });
    const hpaRaw = JSON.stringify({
      Gene: gene,
      Ensembl: 'ENSG00000141510',
      Evidence: 'Evidence at protein level',
      'RNA tissue specificity': 'Low tissue specificity',
      'RNA tissue specific nTPM': { brain: '12.4' },
      'RNA single cell type specific nCPM': {},
    });
    return { hgncRaw, allianceRaw, impcRaw, hpaRaw };
  };

  const stubShared = (
    gene: string,
    fixtures: ReturnType<typeof makeSharedFixtures>,
    onHgnc?: (attempt: number) => Promise<Response>,
  ) => {
    let hgncAttempts = 0;
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes(`rest.genenames.org/fetch/symbol/${gene}`)) {
        hgncAttempts++;
        if (onHgnc) return onHgnc(hgncAttempts);
        return new Response(fixtures.hgncRaw, { status: 200 });
      }
      if (url.includes('releaseInfo')) {
        return json({ releaseVersion: '9.1.0', releaseDate: '2026-09-02T04:59:38.733+00:00' });
      }
      if (url.includes('/orthologs')) return new Response(fixtures.allianceRaw, { status: 200 });
      if (url.includes('mousephenotype') || url.includes('/mi/impc/')) {
        return new Response(fixtures.impcRaw, { status: 200 });
      }
      if (url.includes('proteinatlas.org/ENSG00000141510.json')) {
        return new Response(fixtures.hpaRaw, { status: 200 });
      }
      if (url.includes('githubusercontent')) return new Response(SSSOM);
      if (url.includes('MGI%3A98834')) {
        return json({
          total: 1,
          results: [{
            phenotypeStatement: 'abnormal eye physiology',
            primaryAnnotations: [{ uniqueId: 'MGI:3040300|has_phenotype|abnormal eye physiology|MP:0001|AGRKB:1' }],
          }],
        });
      }
      return json({ total: 0, results: [] });
    });
    vi.stubGlobal('fetch', fetchMock);
    const hgncCalls = () => fetchMock.mock.calls.filter(c => String(c[0]).includes(`rest.genenames.org/fetch/symbol/${gene}`)).length;
    const hpaCalls = () => fetchMock.mock.calls.filter(c => String(c[0]).includes('proteinatlas.org/ENSG00000141510.json')).length;
    return { fetchMock, hgncCalls, hpaCalls };
  };

  it('coalesces concurrent HGNC reads across HPA, model organisms, and model phenotypes into one GET and preserves SHA-256 provenance', async () => {
    const fixtures = makeSharedFixtures('SHARED1');
    const { hgncCalls } = stubShared('SHARED1', fixtures, async () => {
      await new Promise(resolve => setTimeout(resolve, 15));
      return new Response(fixtures.hgncRaw, { status: 200 });
    });

    const [hpaRes, orgRes, phenoRes] = await Promise.all([
      loadHpa('SHARED1'),
      loadModelOrganisms('SHARED1'),
      loadModelPhenotypes('SHARED1'),
    ]);

    expect(hgncCalls()).toBe(1);
    expect(hpaRes.status).toBe('ready');
    expect(orgRes.status).toBe('ready');
    expect(phenoRes.status).toBe('ready');
    expect(orgRes.provenance[0]?.sha256).toBe(await sha256(`${fixtures.hgncRaw}\n${fixtures.allianceRaw}`));
    expect(orgRes.provenance[1]?.sha256).toBe(await sha256(fixtures.impcRaw));
  });

  it('reuses the 24h HGNC cache sequentially from HPA to model organisms', async () => {
    const fixtures = makeSharedFixtures('SHARED2');
    const { hgncCalls } = stubShared('SHARED2', fixtures);

    const hpaRes = await loadHpa('SHARED2');
    const orgRes = await loadModelOrganisms('SHARED2');

    expect(hpaRes.status).toBe('ready');
    expect(orgRes.status).toBe('ready');
    expect(orgRes.provenance[0]?.sha256).toBe(await sha256(`${fixtures.hgncRaw}\n${fixtures.allianceRaw}`));
    expect(hgncCalls()).toBe(1);
  });

  it('reuses the 24h HGNC cache sequentially from model organisms to HPA', async () => {
    const fixtures = makeSharedFixtures('SHARED3');
    const { hgncCalls } = stubShared('SHARED3', fixtures);

    const orgRes = await loadModelOrganisms('SHARED3');
    const hpaRes = await loadHpa('SHARED3');

    expect(orgRes.status).toBe('ready');
    expect(hpaRes.status).toBe('ready');
    expect(orgRes.provenance[0]?.sha256).toBe(await sha256(`${fixtures.hgncRaw}\n${fixtures.allianceRaw}`));
    expect(hgncCalls()).toBe(1);
  });

  it('does not cache an HGNC 503 response and retries on the next call', async () => {
    const fixtures = makeSharedFixtures('SHARED_ERR1');
    const { hgncCalls } = stubShared('SHARED_ERR1', fixtures, async (attempt) =>
      attempt === 1 ? new Response('unavailable', { status: 503 }) : new Response(fixtures.hgncRaw, { status: 200 }));

    expect((await loadHpa('SHARED_ERR1')).status).toBe('error');
    expect((await loadHpa('SHARED_ERR1')).status).toBe('ready');
    expect(hgncCalls()).toBe(2);
  });

  it('does not cache invalid HGNC JSON and retries on the next call', async () => {
    const fixtures = makeSharedFixtures('SHARED_ERR2');
    const { hgncCalls } = stubShared('SHARED_ERR2', fixtures, async (attempt) =>
      attempt === 1 ? new Response('{invalid', { status: 200 }) : new Response(fixtures.hgncRaw, { status: 200 }));

    expect((await loadModelOrganisms('SHARED_ERR2')).status).toBe('error');
    expect((await loadModelOrganisms('SHARED_ERR2')).status).toBe('ready');
    expect(hgncCalls()).toBe(2);
  });

  it('clears cached HGNC and HPA entries when resetHpaAndHgncCachesForTests is called', async () => {
    const fixtures = makeSharedFixtures('SHARED_CLR1');
    const { hgncCalls, hpaCalls } = stubShared('SHARED_CLR1', fixtures);

    expect((await loadHpa('SHARED_CLR1')).status).toBe('ready');
    expect((await loadHpa('SHARED_CLR1')).status).toBe('ready');
    expect(hgncCalls()).toBe(1);
    expect(hpaCalls()).toBe(1);

    resetHpaAndHgncCachesForTests();

    expect((await loadHpa('SHARED_CLR1')).status).toBe('ready');
    expect(hgncCalls()).toBe(2);
    expect(hpaCalls()).toBe(2);
  });

  it('epoch-fences an in-flight HGNC read started before resetHpaAndHgncCachesForTests', async () => {
    const fixtures = makeSharedFixtures('SHARED_EPOCH1');
    let markEntered: () => void = () => {};
    let releaseHgnc: () => void = () => {};
    const entered = new Promise<void>(resolve => { markEntered = resolve; });
    const gate = new Promise<void>(resolve => { releaseHgnc = resolve; });

    const { hgncCalls } = stubShared('SHARED_EPOCH1', fixtures, async (attempt) => {
      if (attempt === 1) {
        markEntered();
        await gate;
      }
      return new Response(fixtures.hgncRaw, { status: 200 });
    });

    const inflight = loadHpa('SHARED_EPOCH1');
    await entered;
    resetHpaAndHgncCachesForTests();
    releaseHgnc();

    expect((await inflight).status).toBe('ready');
    expect((await loadModelOrganisms('SHARED_EPOCH1')).status).toBe('ready');
    expect((await loadHpa('SHARED_EPOCH1')).status).toBe('ready');
    expect(hgncCalls()).toBe(2);
  });
});

describe('upstream failures are logged with their tab, provider and gene', () => {
  const warnSpy = () => vi.spyOn(console, 'warn').mockImplementation(() => {});
  const logged = (warn: ReturnType<typeof warnSpy>) => warn.mock.calls
    .filter(c => c[0] === 'evidence_context_upstream_error_total').map(c => c[1]);
  const hgncDoc = (gene: string) => json({ response: { docs: [{ hgnc_id: 'HGNC:1', symbol: gene, status: 'Approved', ensembl_gene_id: 'ENSG00000108370' }] } });
  const stub = (gene: string, fail: (url: string) => Response | undefined) => vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
    const url = String(input);
    const failed = fail(url);
    if (failed) return failed;
    if (url.includes('genenames')) return hgncDoc(gene);
    if (url.includes('/orthologs')) return json({ total: 1, results: [orthologRow('MGI:1', 'Gx', 'NCBITaxon:10090', 'Mus musculus')] });
    if (url.includes('githubusercontent')) return new Response(SSSOM);
    return json({ total: 0, results: [] });
  }));

  it('names the ortholog provider when one phenotype page cannot be read', async () => {
    const warn = warnSpy();
    stub('LOG1', url => url.includes('/phenotypes') ? json({}, 503) : undefined);
    await loadModelPhenotypes('LOG1');
    expect(logged(warn)).toEqual([{ tab: 'phenotypes', provider: 'alliance', gene: 'LOG1', error: 'HTTP 503' }]);
  });
  it('names uPheno when the cross-species table cannot be read', async () => {
    const warn = warnSpy();
    clearModelPhenotypesCache();
    stub('LOG2', url => url.includes('githubusercontent') ? new Response('', { status: 502 }) : undefined);
    expect((await loadModelPhenotypes('LOG2')).mapping).toBe('unavailable');
    expect(logged(warn)).toContainEqual({ tab: 'phenotypes', provider: 'upheno', gene: 'LOG2', error: 'HTTP 502' });
  });
  it('logs a failed ortholog list', async () => {
    const warn = warnSpy();
    stub('LOG3', url => url.includes('/orthologs') ? json({}, 503) : undefined);
    expect((await loadModelPhenotypes('LOG3')).status).toBe('error');
    expect(logged(warn)).toContainEqual({ tab: 'phenotypes', provider: 'hgnc-alliance', gene: 'LOG3', error: 'HTTP 503' });
  });
  it.each([
    { gene: 'LOG4', failing: 'genenames', provider: 'hgnc', error: 'HGNC HTTP 503' },
    { gene: 'LOG5', failing: 'proteinatlas', provider: 'human-protein-atlas', error: 'HTTP 503' },
  ])('tells the HPA tab apart by provider when $failing fails', async ({ gene, failing, provider, error }) => {
    const warn = warnSpy();
    stub(gene, url => url.includes(failing) ? json({}, 503) : undefined);
    expect((await loadHpa(gene)).status).toBe('error');
    expect(logged(warn)).toEqual([{ tab: 'hpa', provider, gene, error }]);
  });
  it('does not log a caller abort as an upstream failure', async () => {
    const warn = warnSpy();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new DOMException('Aborted', 'AbortError'); }));
    expect((await loadHpa('LOG6')).status).toBe('error');
    expect(logged(warn)).toEqual([]);
  });
});
