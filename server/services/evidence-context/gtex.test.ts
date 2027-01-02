import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearGtexCaches, fetchAdultExpression } from './gtex';
afterEach(() => {
  clearGtexCaches();
  vi.unstubAllGlobals();
});
const response = (data: unknown[]) => ({ data, paging_info: { totalNumberOfItems: data.length, numberOfPages: data.length ? 1 : 0 } });
async function sha256Hex(parts: string[]): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(parts.join('\n')));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}
function mockProvider(gene: string, median = 0, mismatch = false, incomplete = false) {
  const fetch = vi.fn(async (input: URL) => {
    const url = input.toString();
    let body;
    if (url.includes('/reference/gene')) body = response([{ geneSymbol: gene, gencodeId: 'ENSG00000000001.2', gencodeVersion: 'v39', genomeBuild: 'GRCh38/hg38' }]);
    else if (url.includes('/medianGeneExpression')) body = response([{ geneSymbol: mismatch ? 'OTHER' : gene, gencodeId: 'ENSG00000000001.2', datasetId: 'gtex_v10', unit: 'TPM', median, tissueSiteDetailId: 'Liver' }]);
    else body = response([{ tissueSiteDetailId: 'Liver', tissueSiteDetail: 'Liver', datasetId: 'gtex_v10', ontologyId: 'UBERON:0002107', rnaSeqSampleSummary: { totalCount: 100 } }]);
    if (incomplete && url.includes('/medianGeneExpression')) body.paging_info.totalNumberOfItems = 2;
    return new Response(JSON.stringify(body), { status: 200 });
  });
  vi.stubGlobal('fetch', fetch); return fetch;
}
const twoTissueCatalog = [
  { tissueSiteDetailId: 'Liver', tissueSiteDetail: 'Liver', datasetId: 'gtex_v10', ontologyId: 'UBERON:0002107', samplingSite: 'Central lobe', rnaSeqSampleSummary: { totalCount: 100 } },
  { tissueSiteDetailId: 'Brain_Cortex', tissueSiteDetail: 'Brain - Cortex', datasetId: 'gtex_v10', ontologyId: 'UBERON:0001870', samplingSite: 'Right cerebral hemisphere', rnaSeqSampleSummary: { totalCount: 255 } },
];
describe('GTEx identity and completeness', () => {
  it('requests the v39 versioned identity, preserves measured zero and sample counts, and coalesces requests', async () => {
    const fetch = mockProvider('ZERO_TEST');
    const [result, simultaneous] = await Promise.all([fetchAdultExpression('ZERO_TEST'), fetchAdultExpression('ZERO_TEST')]);
    expect(result.status).toBe('ready'); expect(simultaneous).toEqual(result);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls[0][0].searchParams.get('gencodeVersion')).toBe('v39');
    expect(result.tissues[0]).toMatchObject({ value: 0, unit: 'TPM', sampleCount: 100 });
    expect(result.provenance?.sha256).toMatch(/^[a-f0-9]{64}$/);
  });
  it('rejects an expression response for the wrong gene', async () => {
    mockProvider('MISMATCH_TEST', 1, true); expect((await fetchAdultExpression('MISMATCH_TEST')).status).toBe('error');
  });
  it('logs an upstream failure with its tab, provider and gene, but not a caller abort', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockProvider('LOG_TEST', 1, true);
    await fetchAdultExpression('LOG_TEST');
    expect(warn.mock.calls).toEqual([['evidence_context_upstream_error_total', { tab: 'expression', provider: 'gtex', gene: 'LOG_TEST', error: 'GTEx identity mismatch' }]]);
    warn.mockClear();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new DOMException('Aborted', 'AbortError'); }));
    expect((await fetchAdultExpression('ABORT_TEST')).status).toBe('error');
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
  it('does not treat truncated pagination as coverage or expression absence', async () => {
    mockProvider('PAGE_TEST', 1, false, true); const result = await fetchAdultExpression('PAGE_TEST');
    expect(result.status).toBe('error'); expect(result.tissues).toEqual([]);
  });
  it('fetches tissueSiteDetail once across concurrent and sequential cold genes with exact sha256 provenance', async () => {
    const refRawByGene: Record<string, string> = {};
    const exprRawByGene: Record<string, string> = {};
    const tissueRaw = JSON.stringify(response(twoTissueCatalog));
    let tissueCalls = 0;
    const gencodeByGene: Record<string, string> = {
      GENE_A: 'ENSG00000000010.2',
      GENE_B: 'ENSG00000000011.2',
      GENE_C: 'ENSG00000000012.2',
      GENE_D: 'ENSG00000000013.2',
    };
    const geneByGencode = Object.fromEntries(Object.entries(gencodeByGene).map(([g, id]) => [id, g]));
    const fetch = vi.fn(async (input: URL) => {
      const url = input.toString();
      if (url.includes('/reference/gene')) {
        const gene = input.searchParams.get('geneId') ?? '';
        const raw = JSON.stringify(response([{ geneSymbol: gene, gencodeId: gencodeByGene[gene], gencodeVersion: 'v39', genomeBuild: 'GRCh38/hg38' }]));
        refRawByGene[gene] = raw;
        return new Response(raw, { status: 200 });
      }
      if (url.includes('/medianGeneExpression')) {
        const gencodeId = input.searchParams.get('gencodeId') ?? '';
        const gene = geneByGencode[gencodeId];
        const rows = gene === 'GENE_B'
          ? [{ geneSymbol: gene, gencodeId, datasetId: 'gtex_v10', unit: 'TPM', median: 4.5, tissueSiteDetailId: 'Liver' }]
          : [
              { geneSymbol: gene, gencodeId, datasetId: 'gtex_v10', unit: 'TPM', median: 2.25, tissueSiteDetailId: 'Liver' },
              { geneSymbol: gene, gencodeId, datasetId: 'gtex_v10', unit: 'TPM', median: 8.75, tissueSiteDetailId: 'Brain_Cortex' },
            ];
        const raw = JSON.stringify(response(rows));
        exprRawByGene[gene] = raw;
        return new Response(raw, { status: 200 });
      }
      tissueCalls += 1;
      await Promise.resolve();
      return new Response(tissueRaw, { status: 200 });
    });
    vi.stubGlobal('fetch', fetch);

    const [resC, resD] = await Promise.all([fetchAdultExpression('GENE_C'), fetchAdultExpression('GENE_D')]);
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(tissueCalls).toBe(1);

    const resA = await fetchAdultExpression('GENE_A');
    const resB = await fetchAdultExpression('GENE_B');
    expect(fetch).toHaveBeenCalledTimes(9);
    expect(tissueCalls).toBe(1);

    for (const [gene, result] of [['GENE_A', resA], ['GENE_B', resB], ['GENE_C', resC], ['GENE_D', resD]] as const) {
      expect(result.status).toBe('ready');
      expect(result.provenance?.sha256).toBe(await sha256Hex([refRawByGene[gene], exprRawByGene[gene], tissueRaw]));
    }
    expect(resB.tissues).toEqual([
      { id: 'Liver', label: 'Liver', ontologyId: 'UBERON:0002107', value: 4.5, unit: 'TPM', sampleCount: 100, samplingSite: 'Central lobe' },
      { id: 'Brain_Cortex', label: 'Brain - Cortex', ontologyId: 'UBERON:0001870', value: null, unit: 'TPM', sampleCount: 255, samplingSite: 'Right cerebral hemisphere' },
    ]);
  });
  it('does not cache failing or corrupt tissueSiteDetail responses and recovers on retry', async () => {
    let mode: 'http-error' | 'corrupt' | 'valid' = 'http-error';
    let tissueCalls = 0;
    const gencodeByGene: Record<string, string> = {
      FAIL_HTTP_GENE: 'ENSG00000000020.2',
      FAIL_CORRUPT_GENE: 'ENSG00000000021.2',
      RECOVER_GENE_1: 'ENSG00000000022.2',
      RECOVER_GENE_2: 'ENSG00000000023.2',
    };
    const geneByGencode = Object.fromEntries(Object.entries(gencodeByGene).map(([g, id]) => [id, g]));
    const fetch = vi.fn(async (input: URL) => {
      const url = input.toString();
      if (url.includes('/reference/gene')) {
        const gene = input.searchParams.get('geneId') ?? '';
        return new Response(JSON.stringify(response([{ geneSymbol: gene, gencodeId: gencodeByGene[gene], gencodeVersion: 'v39', genomeBuild: 'GRCh38/hg38' }])), { status: 200 });
      }
      if (url.includes('/medianGeneExpression')) {
        const gencodeId = input.searchParams.get('gencodeId') ?? '';
        const gene = geneByGencode[gencodeId];
        return new Response(JSON.stringify(response([{ geneSymbol: gene, gencodeId, datasetId: 'gtex_v10', unit: 'TPM', median: 1.5, tissueSiteDetailId: 'Liver' }])), { status: 200 });
      }
      tissueCalls += 1;
      if (mode === 'http-error') return new Response('unavailable', { status: 500 });
      if (mode === 'corrupt') {
        return new Response(JSON.stringify(response([{ ...twoTissueCatalog[0], datasetId: 'gtex_v8' }])), { status: 200 });
      }
      return new Response(JSON.stringify(response(twoTissueCatalog)), { status: 200 });
    });
    vi.stubGlobal('fetch', fetch);

    const httpFail = await fetchAdultExpression('FAIL_HTTP_GENE');
    expect(httpFail.status).toBe('error');
    expect(httpFail.tissues).toEqual([]);
    expect(httpFail.provenance).toBeNull();

    mode = 'corrupt';
    const corruptFail = await fetchAdultExpression('FAIL_CORRUPT_GENE');
    expect(corruptFail.status).toBe('error');
    expect(corruptFail.tissues).toEqual([]);
    expect(corruptFail.provenance).toBeNull();

    mode = 'valid';
    const recovered1 = await fetchAdultExpression('RECOVER_GENE_1');
    expect(recovered1.status).toBe('ready');
    expect(tissueCalls).toBe(3);

    const recovered2 = await fetchAdultExpression('RECOVER_GENE_2');
    expect(recovered2.status).toBe('ready');
    expect(tissueCalls).toBe(3);
  });
  it('rejects duplicate or unresolved expression tissues and clears cached catalog via clearGtexCaches', async () => {
    let tissueCalls = 0;
    const fetch = vi.fn(async (input: URL) => {
      const url = input.toString();
      if (url.includes('/reference/gene')) {
        const gene = input.searchParams.get('geneId') ?? '';
        return new Response(JSON.stringify(response([{ geneSymbol: gene, gencodeId: `ENSG_${gene}`, gencodeVersion: 'v39', genomeBuild: 'GRCh38/hg38' }])), { status: 200 });
      }
      if (url.includes('/medianGeneExpression')) {
        const gencodeId = input.searchParams.get('gencodeId') ?? '';
        const gene = gencodeId.replace('ENSG_', '');
        if (gene === 'DUP_TISSUE') {
          return new Response(JSON.stringify(response([
            { geneSymbol: gene, gencodeId, datasetId: 'gtex_v10', unit: 'TPM', median: 1, tissueSiteDetailId: 'Liver' },
            { geneSymbol: gene, gencodeId, datasetId: 'gtex_v10', unit: 'TPM', median: 2, tissueSiteDetailId: 'Liver' },
          ])), { status: 200 });
        }
        if (gene === 'UNKNOWN_TISSUE') {
          return new Response(JSON.stringify(response([
            { geneSymbol: gene, gencodeId, datasetId: 'gtex_v10', unit: 'TPM', median: 1, tissueSiteDetailId: 'Nonexistent_Tissue' },
          ])), { status: 200 });
        }
        return new Response(JSON.stringify(response([{ geneSymbol: gene, gencodeId, datasetId: 'gtex_v10', unit: 'TPM', median: 3, tissueSiteDetailId: 'Liver' }])), { status: 200 });
      }
      tissueCalls += 1;
      return new Response(JSON.stringify(response(twoTissueCatalog)), { status: 200 });
    });
    vi.stubGlobal('fetch', fetch);

    expect((await fetchAdultExpression('DUP_TISSUE')).status).toBe('error');
    expect((await fetchAdultExpression('UNKNOWN_TISSUE')).status).toBe('error');
    expect((await fetchAdultExpression('CLEAR_GENE_1')).status).toBe('ready');
    expect(tissueCalls).toBe(1);

    clearGtexCaches();
    expect((await fetchAdultExpression('CLEAR_GENE_2')).status).toBe('ready');
    expect(tissueCalls).toBe(2);
  });
});
