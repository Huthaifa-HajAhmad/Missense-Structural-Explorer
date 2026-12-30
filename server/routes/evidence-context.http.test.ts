import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { apiRouter } from '../routes';
import { loadGeneDiseaseContext } from '../services/evidence-context/store';
import { fetchAdultExpression } from '../services/evidence-context/gtex';
import { loadDevelopmentalExpression } from '../services/evidence-context/dgtex';
import { loadHpa } from '../services/evidence-context/hpa';
import { clearModelPhenotypesCache, loadModelPhenotypes } from '../services/evidence-context/modelPhenotypes';
import { loadHpoAnnotation } from '../services/evidence-context/hpo';
import { loadAlignment } from '../services/evidence-context/alignment';
import { loadPext } from '../services/evidence-context/pext';
import { loadModelOrganisms } from '../services/evidence-context/modelOrganisms';
import { loadDosageContext } from '../services/evidence-context/clingenDosage';
import { loadHotspotContext } from '../services/evidence-context/hotspots';
import { hotspotContextSchema } from '../../src/shared/hotspotEvidence';
vi.mock('../services/evidence-context/store', () => ({ loadGeneDiseaseContext: vi.fn(async (gene: string) => ({ gene, status: 'not-installed', frames: [], provenance: null, message: 'Missing snapshot' })) }));
vi.mock('../services/evidence-context/g2p', () => ({ loadMechanismContext: vi.fn(async () => ({ status: 'not-installed', records: [], provenance: null, message: 'Missing snapshot' })) }));
vi.mock('../services/evidence-context/gtex', () => ({ fetchAdultExpression: vi.fn(async (gene: string) => ({ gene, status: 'not-found', tissues: [], provenance: null, message: null })) }));
vi.mock('../services/evidence-context/dgtex', () => ({ loadDevelopmentalExpression: vi.fn(async (gene: string) => ({ gene, status: 'not-installed', observations: [], provenance: null, message: 'Missing snapshot' })) }));
vi.mock('../services/evidence-context/modelOrganisms', () => ({
  loadModelOrganisms: vi.fn(async (gene: string) => ({ gene, status: 'ready', hgncId: null, orthologs: [], impc: null, provenance: [], message: null })),
  loadOrthologCore: vi.fn(async (gene: string) => ({
    status: 'ready',
    hgncId: `HGNC:${gene}`,
    orthologs: [{ id: `MGI:${gene}`, symbol: `m_${gene}`, taxonId: 'NCBITaxon:10090', species: 'Mouse', bestForward: true, bestReverse: true, confidence: 'high', methodCount: 2 }],
    raws: { hgnc: '{}', alliance: '{}', url: 'https://www.alliancegenome.org/api/gene/HGNC:1/orthologs' },
  })),
}));
vi.mock('../services/evidence-context/hpa', () => ({ loadHpa: vi.fn(async (gene: string) => ({ gene, status: 'not-found' })) }));
const hotspotBody = vi.hoisted(() => (gene: string) => ({
  gene, status: 'ready', uniprotId: 'P49802', transcript: null,
  clinvarSource: 'ClinVar germline classifications via the gnomAD browser API (GRCh38)',
  numbering: { status: 'unchecked', checked: 0, mismatches: 0 },
  distribution: { status: 'unavailable', reason: 'ClinVar or gnomAD could not be read.', plp: [], blb: [], gnomad: [], length: null },
  cspec: { status: 'none', reason: 'The registry answered and no specification lists this gene.', sourceUrl: 'https://cspec.genome.network/cspec/ui/svi/', retrievedAt: '2026-10-29T00:00:00.000Z', specs: [] },
  perPublished: { status: 'none', reason: null, regions: [] },
  perRerun: { status: 'unavailable', reason: 'ClinVar or gnomAD could not be read.', length: 0, windows: 0, patientResidues: 0, populationResidues: 0, regions: [], best: null },
  regional: { status: 'unavailable', reason: 'The regional constraint context could not be read.', regions: [] },
  spatial: { status: 'no-model', reason: 'No UniProt accession, so no model was read.', model: null, structureResidues: 0, confidentResidues: 0, pathogenicResidues: 0, neutralResidues: 0, permutations: 0, univariate: null, bivariate: null, thresholdA: null, selfCheck: null, scores: [], trace: null },
  errors: [],
}));
vi.mock('../services/evidence-context/hotspots', () => ({ loadHotspotContext: vi.fn(async (gene: string) => hotspotBody(gene)), isHotspotContextCached: vi.fn(() => false) }));
vi.mock('../services/evidence-context/modelPhenotypes', () => ({ loadModelPhenotypes: vi.fn(async (gene: string) => ({ gene, status: 'not-found', species: [] })), clearModelPhenotypesCache: vi.fn() }));
vi.mock('../services/evidence-context/hpo', () => ({ loadHpoAnnotation: vi.fn(async (gene: string) => ({ gene, status: 'not-found', terms: [] })) }));
vi.mock('../services/evidence-context/alignment', () => ({ loadAlignment: vi.fn(async (gene: string) => ({ gene, status: 'not-found', homologies: [] })) }));
vi.mock('../services/evidence-context/pext', () => ({ loadPext: vi.fn(async (gene: string) => ({ gene, status: 'no-pext', regions: [] })) }));
vi.mock('../services/evidence-context/clingenDosage', () => ({ loadDosageContext: vi.fn(async (gene: string) => ({ gene, status: 'not-found', record: null, provenance: null, message: null })) }));

describe('public reference evidence through the API router', () => {
  let server: Server; let base: string;
  const prior = process.env.APP_API_TOKEN; const token = 'context-http-test-token-fixed-32-chars';
  beforeAll(async () => {
    process.env.APP_API_TOKEN = token;
    const app = express(); app.use('/api/v1', apiRouter);
    await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/evidence-context`; resolve(); }); });
  });
  afterAll(async () => {
    if (prior === undefined) delete process.env.APP_API_TOKEN; else process.env.APP_API_TOKEN = prior;
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const request = (suffix: string, authenticated = true) => fetch(base + suffix, { headers: authenticated ? { Authorization: `Bearer ${token}` } : {} });
  it('serves every reference sources without an API token or Gemini key', async () => {
    for (const suffix of ['/RGS9', '/RGS9/expression', '/RGS9/development', '/RGS9/dosage', '/RGS9/models', '/RGS9/alignment', '/RGS9/pext', '/RGS9/hpo?disease=OMIM:1', '/RGS9/phenotypes', '/RGS9/hpa', '/RGS9/hotspots?uniprot=P49802']) expect((await request(suffix, false)).status).toBe(200);
    expect(loadGeneDiseaseContext).toHaveBeenCalledWith('RGS9');
    expect(loadDosageContext).toHaveBeenCalledWith('RGS9');
    expect(loadModelOrganisms).toHaveBeenCalledWith('RGS9'); expect(loadAlignment).toHaveBeenCalledWith('RGS9'); expect(loadPext).toHaveBeenCalledWith('RGS9'); expect(loadHpoAnnotation).toHaveBeenCalledWith('RGS9', 'OMIM:1'); expect(loadModelPhenotypes).toHaveBeenCalledWith('RGS9'); expect(loadHpa).toHaveBeenCalledWith('RGS9');
    expect(fetchAdultExpression).toHaveBeenCalledWith('RGS9');
    expect(loadDevelopmentalExpression).toHaveBeenCalledWith('RGS9');
    vi.clearAllMocks();
  });
  it('keeps writes and unrelated context paths authenticated', async () => {
    expect((await fetch(base + '/RGS9', { method: 'POST' })).status).toBe(401);
    expect((await request('/RGS9/private', false)).status).toBe(401);
  });
  it('rejects malformed symbols before source retrieval', async () => {
    expect((await request('/bad%20symbol', false)).status).toBe(400);
    expect(loadGeneDiseaseContext).not.toHaveBeenCalled();
  });
  it('retains distinct unavailable states and passes the exact symbol to each adapter', async () => {
    const validity = await request('/TEST'); expect(validity.status).toBe(200);
    expect(await validity.json()).toMatchObject({ gene: 'TEST', status: 'not-installed', mechanismContext: { status: 'not-installed' } });
    expect(await (await request('/TEST/expression')).json()).toMatchObject({ gene: 'TEST', status: 'not-found' });
    expect(await (await request('/TEST/development')).json()).toMatchObject({ gene: 'TEST', status: 'not-installed' });
    expect(loadGeneDiseaseContext).toHaveBeenCalledWith('TEST'); expect(fetchAdultExpression).toHaveBeenCalledWith('TEST'); expect(loadDevelopmentalExpression).toHaveBeenCalledWith('TEST');
  });
  it('serves a hotspot payload that parses against the client schema', async () => {
    const body = await (await request('/RGS9/hotspots?uniprot=P49802', false)).json();
    expect(() => hotspotContextSchema.parse(body)).not.toThrow();
    expect(body).toMatchObject({ gene: 'RGS9', status: 'ready', spatial: { status: 'no-model' } });
  });
  it('answers 502 rather than ending the process when a source throws', async () => {
    vi.mocked(loadHotspotContext).mockRejectedValueOnce(new Error('the bundled table is missing'));
    const res = await request('/RGS9/hotspots', false);
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: { code: 'CONTEXT_UNAVAILABLE' } });
  });
});

describe('modelPhenotypes single-flight and cache clearEpoch', () => {
  const sssom = [
    'subject_id\tpredicate_id\tobject_id',
    'UPHENO:0000001\tsemapv:crossSpeciesExactMatch\tMP:0000001',
    'UPHENO:0000001\tsemapv:crossSpeciesExactMatch\tHP:0000505',
  ].join('\n');
  const phenotypePayload = (id: string) => new Response(JSON.stringify({
    total: 1,
    results: [{ phenotypeStatement: `abnormal ${id}`, primaryAnnotations: [{ uniqueId: `${id}|has_phenotype|abnormal ${id}|MP:0000001|AGRKB:1` }] }],
  }));
  const releasePayload = () => new Response(JSON.stringify({ releaseVersion: '9.1.0', releaseDate: '2026-09-02T04:59:38.733+00:00' }));

  afterEach(async () => {
    vi.unstubAllGlobals();
    clearModelPhenotypesCache();
    const actual = await vi.importActual<typeof import('../services/evidence-context/modelPhenotypes')>('../services/evidence-context/modelPhenotypes');
    if (typeof actual.clearModelPhenotypesCache === 'function') actual.clearModelPhenotypesCache();
  });

  it('coalesces concurrent cold uPheno fetches across genes and serves warm repeats from cache', async () => {
    const actual = await vi.importActual<typeof import('../services/evidence-context/modelPhenotypes')>('../services/evidence-context/modelPhenotypes');
    expect(typeof actual.clearModelPhenotypesCache).toBe('function');
    actual.clearModelPhenotypesCache();

    let resolveUpheno!: (res: Response) => void;
    const fetchMock = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.includes('raw.githubusercontent.com')) return new Promise<Response>(resolve => { resolveUpheno = resolve; });
      if (url.includes('releaseInfo')) return Promise.resolve(releasePayload());
      return Promise.resolve(phenotypePayload(url.includes('GENE_A') ? 'MGI:GENE_A' : 'MGI:GENE_B'));
    });
    vi.stubGlobal('fetch', fetchMock);

    const pA = actual.loadModelPhenotypes('GENE_A');
    const pB = actual.loadModelPhenotypes('GENE_B');
    await vi.waitFor(() => expect(resolveUpheno).toBeTypeOf('function'));
    resolveUpheno(new Response(sssom));

    const [resA, resB] = await Promise.all([pA, pB]);
    expect(resA.mapping).toBe('available');
    expect(resB.mapping).toBe('available');
    expect(resA.species[0].phenotypes[0].humanTerms).toEqual(['HP:0000505']);
    expect(resB.species[0].phenotypes[0].humanTerms).toEqual(['HP:0000505']);
    expect(fetchMock.mock.calls.filter(c => String(c[0]).includes('raw.githubusercontent.com'))).toHaveLength(1);
    const callsBeforeWarm = fetchMock.mock.calls.length;

    const warmA = await actual.loadModelPhenotypes('GENE_A');
    expect(warmA).toBe(resA);
    expect(fetchMock.mock.calls.length).toBe(callsBeforeWarm);
  });

  it('prevents stale repopulation of uphenoCache and gene cache when cleared mid-flight', async () => {
    const actual = await vi.importActual<typeof import('../services/evidence-context/modelPhenotypes')>('../services/evidence-context/modelPhenotypes');
    expect(typeof actual.clearModelPhenotypesCache).toBe('function');
    actual.clearModelPhenotypesCache();

    let resolveFirstUpheno!: (res: Response) => void;
    let uphenoCalls = 0;
    const fetchMock = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.includes('raw.githubusercontent.com')) {
        uphenoCalls++;
        if (uphenoCalls === 1) return new Promise<Response>(resolve => { resolveFirstUpheno = resolve; });
        return Promise.resolve(new Response(sssom));
      }
      if (url.includes('releaseInfo')) return Promise.resolve(releasePayload());
      return Promise.resolve(phenotypePayload(url.includes('GENE_A') ? 'MGI:GENE_A' : 'MGI:GENE_B'));
    });
    vi.stubGlobal('fetch', fetchMock);

    const inflightA = actual.loadModelPhenotypes('GENE_A');
    await vi.waitFor(() => expect(resolveFirstUpheno).toBeTypeOf('function'));
    actual.clearModelPhenotypesCache();
    resolveFirstUpheno(new Response(sssom));
    await inflightA;

    const countGithub = () => fetchMock.mock.calls.filter(c => String(c[0]).includes('raw.githubusercontent.com')).length;
    const countPhenoA = () => fetchMock.mock.calls.filter(c => String(c[0]).includes('MGI%3AGENE_A/phenotypes')).length;
    expect(countGithub()).toBe(1);
    expect(countPhenoA()).toBe(1);

    await actual.loadModelPhenotypes('GENE_B');
    expect(countGithub()).toBe(2);

    await actual.loadModelPhenotypes('GENE_A');
    expect(countPhenoA()).toBe(2);
  });
});
