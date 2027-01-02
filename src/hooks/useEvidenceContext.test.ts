// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useEvidenceContext } from './useEvidenceContext';
import { extraContextKey } from '../shared/evidenceKeys';
import { useVariantAnalysisStore } from '../stores/useVariantAnalysisStore';
const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../apiClient', () => ({ useApiClient: () => ({ fetchWithAuth }) }));
vi.mock('../stores/useVariantAnalysisStore', async () => {
  const { create } = await import('zustand');
  const { createEvidenceContextSlice } = await import('../stores/slices/evidenceContextSlice');
  return { useVariantAnalysisStore: create((set: any, get: any, api: any) => ({ ...createEvidenceContextSlice(set, get, api), gene: '', variant: '' })) };
});
const result = (gene: string) => ({ metadata: { gene, uniprotId: 'P1', variant: 'p.Ala1Val' } }) as any;
const data = (gene: string) => ({ gene, status: 'ready', frames: [], provenance: null, message: null });
beforeEach(() => {
  fetchWithAuth.mockReset(); sessionStorage.clear();
  useVariantAnalysisStore.setState({ diseaseContexts: {}, expressionContexts: {}, developmentalContexts: {}, dosageContexts: {}, modelContexts: {}, extraContexts: {}, phenotypeSelections: {} });
});
describe('authenticated context loading and gene isolation', () => {
  it('tab entry keeps cached failures visible until an explicit retry', async () => {
    const failed = { status: 'error', data: null, error: 'Request limit reached' } as const;
    useVariantAnalysisStore.setState({ diseaseContexts: { UROD: failed }, dosageContexts: { UROD: failed }, modelContexts: { UROD: failed }, extraContexts: {
      [extraContextKey('alignment', 'UROD')]: failed, [extraContextKey('phenotypes', 'UROD')]: failed
    } });
    fetchWithAuth.mockImplementation(() => new Promise(() => {}));
    const first = renderHook(() => useEvidenceContext(result('UROD'), { dosage: true, models: true, recoverCached: false }));
    expect(fetchWithAuth).not.toHaveBeenCalled();
    first.unmount();
    const second = renderHook(() => useEvidenceContext(result('UROD'), { dosage: true, models: true, recoverCached: false }));
    expect(fetchWithAuth).not.toHaveBeenCalled();
    act(() => { void second.result.current.retryDisease(); });
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    expect(fetchWithAuth.mock.calls[0][0]).toBe('/api/v1/evidence-context/UROD');
  });

  it('keeps failed dosage distinct from a complete negative lookup and coalesces manual retries', async () => {
    useVariantAnalysisStore.setState({ diseaseContexts: { NAE1: { status: 'ready', data: data('NAE1') as any } } });
    fetchWithAuth.mockResolvedValueOnce({ ok: true, json: async () => ({ gene: 'NAE1', status: 'error', record: null, provenance: null, message: 'ClinGen dosage request timed out.' }) });
    const hook = renderHook(() => useEvidenceContext(result('NAE1'), { dosage: true }));
    await waitFor(() => expect(hook.result.current.dosageLoad?.status).toBe('error'));
    expect(hook.result.current.dosageLoad?.data?.message).toContain('timed out');
    let finish!: (value: unknown) => void;
    fetchWithAuth.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    let retry!: Promise<void>;
    act(() => { retry = hook.result.current.retryDosage(); void hook.result.current.retryDosage(); });
    expect(hook.result.current.dosageLoad?.status).toBe('loading');
    expect(fetchWithAuth).toHaveBeenCalledTimes(2);
    await act(async () => {
      finish({ ok: true, json: async () => ({ gene: 'NAE1', status: 'not-found', record: null, provenance: null, message: 'No curation in the complete table.' }) });
      await retry;
    });
    expect(hook.result.current.dosageLoad).toMatchObject({ status: 'ready', data: { status: 'not-found' } });
    expect(hook.result.current.dosageLoad?.error).toBeUndefined();
  });
  it('rejects a malformed dosage success instead of exposing it as an empty result', async () => {
    useVariantAnalysisStore.setState({ diseaseContexts: { NAE1: { status: 'ready', data: data('NAE1') as any } } });
    fetchWithAuth.mockResolvedValue({ ok: true, json: async () => ({ gene: 'NAE1', status: 'ready', record: null, provenance: null, message: null }) });
    const hook = renderHook(() => useEvidenceContext(result('NAE1'), { dosage: true }));
    await waitFor(() => expect(hook.result.current.dosageLoad?.status).toBe('error'));
    expect(hook.result.current.dosageLoad?.data).toBeNull();
    expect(hook.result.current.dosageLoad?.error).toContain('could not be validated');
  });
  it('loads human sources without animal requests, and joins cached requests when the tab remounts', async () => {
    fetchWithAuth.mockImplementation(() => new Promise(() => {}));
    const first = renderHook(() => useEvidenceContext(result('A'), { expression: true, models: false }));
    await waitFor(() => expect(fetchWithAuth.mock.calls).toHaveLength(5));
    const urls = fetchWithAuth.mock.calls.map(c => c[0]);
    expect(urls).toContain('/api/v1/evidence-context/A/development');
    expect(urls.some(u => /models|phenotypes|alignment/.test(u))).toBe(false);
    first.unmount();
    renderHook(() => useEvidenceContext(result('A'), { expression: true, models: false }));
    expect(fetchWithAuth).toHaveBeenCalledTimes(5);
  });
  it('re-reads a failed background alignment once, then leaves further attempts to the explicit retry', async () => {
    const failed = { status: 'error', data: null, error: 'Timed out' } as const;
    const alignmentCalls = () => fetchWithAuth.mock.calls.filter(c => c[0].endsWith('/alignment'));
    useVariantAnalysisStore.setState({ extraContexts: { [extraContextKey('alignment', 'RETRY1')]: failed } });
    fetchWithAuth.mockImplementation(() => new Promise(() => {}));
    const first = renderHook(() => useEvidenceContext(result('RETRY1'), { models: true }));
    expect(alignmentCalls()).toHaveLength(1);
    first.unmount();
    useVariantAnalysisStore.setState({ extraContexts: { [extraContextKey('alignment', 'RETRY1')]: failed } });
    const second = renderHook(() => useEvidenceContext(result('RETRY1'), { models: true }));
    expect(alignmentCalls()).toHaveLength(1);
    act(() => { void second.result.current.retryAlignment(); });
    expect(alignmentCalls()).toHaveLength(2);
  });
  it('loads animal sources without starting human expression providers', async () => {
    fetchWithAuth.mockImplementation(() => new Promise(() => {}));
    renderHook(() => useEvidenceContext(result('A'), { models: true }));
    await waitFor(() => expect(fetchWithAuth.mock.calls).toHaveLength(4));
    const urls = fetchWithAuth.mock.calls.map(c => c[0]);
    expect(urls).toContain('/api/v1/evidence-context/A/models');
    expect(urls.some(u => /expression|development|hpa|pext/.test(u))).toBe(false);
  });
  it.each([[401, 'Access denied'], [429, 'Request limit reached'], [503, 'HTTP 503']])('reports HTTP %s without blaming the evidence provider', async (status, message) => {
    fetchWithAuth.mockResolvedValue({ ok: false, status });
    const hook = renderHook(() => useEvidenceContext(result('RGS9')));
    await waitFor(() => expect(hook.result.current.diseaseLoad?.status).toBe('error'));
    expect(hook.result.current.diseaseLoad?.error).toContain(message);
  });
  it('discloses a refined transcript identity and retains the original choices without silently assigning them to another reference', async () => {
    fetchWithAuth.mockResolvedValue({ ok: true, json: async () => data('A') });
    const hook = renderHook(({ transcript }) => useEvidenceContext({ ...result('A'), transcriptId: transcript }), { initialProps: { transcript: undefined as string | undefined } });
    await waitFor(() => expect(hook.result.current.diseaseLoad?.status).toBe('ready'));
    const originalKey = hook.result.current.key;
    act(() => hook.result.current.setSelection({ ...hook.result.current.selection, systems: ['hearing'] }));
    hook.rerender({ transcript: 'ENST00000000001.2' });
    await waitFor(() => expect(hook.result.current.identityChanged).toBe(true));
    expect(hook.result.current.selection.systems).toEqual([]);
    expect(useVariantAnalysisStore.getState().phenotypeSelections[originalKey].systems).toEqual(['hearing']);
    act(() => hook.result.current.setSelection({ ...hook.result.current.selection, systems: ['hearing'] }));
    expect(hook.result.current.identityChanged).toBe(false);
  });
  it('does not claim the reference changed when the transcript simply arrives and nothing was chosen', async () => {
    fetchWithAuth.mockResolvedValue({ ok: true, json: async () => data('A') });
    const hook = renderHook(({ transcript }) => useEvidenceContext({ ...result('A'), transcriptId: transcript }), { initialProps: { transcript: undefined as string | undefined } });
    await waitFor(() => expect(hook.result.current.diseaseLoad?.status).toBe('ready'));
    hook.rerender({ transcript: 'ENST00000000001.2' });
    await act(async () => {});
    expect(hook.result.current.identityChanged).toBe(false);
  });
  it('keeps a late response for the previous gene out of the current gene frame', async () => {
    let resolveA!: (value: unknown) => void;
    fetchWithAuth.mockImplementation((url: string) => url.endsWith('/A') ? new Promise(resolve => { resolveA = resolve; }) : Promise.resolve({ ok: true, json: async () => data('B') }));
    const hook = renderHook(({ gene }) => useEvidenceContext(result(gene)), { initialProps: { gene: 'A' } });
    hook.rerender({ gene: 'B' });
    await waitFor(() => expect(hook.result.current.diseaseLoad?.data?.gene).toBe('B'));
    await act(async () => resolveA({ ok: true, json: async () => data('A') }));
    expect(hook.result.current.diseaseLoad?.data?.gene).toBe('B');
    expect(useVariantAnalysisStore.getState().diseaseContexts.A.data?.gene).toBe('A');
  });
  it('rejects a response for another gene and allows an explicit retry', async () => {
    fetchWithAuth.mockResolvedValueOnce({ ok: true, json: async () => data('OTHER') });
    const hook = renderHook(() => useEvidenceContext(result('A')));
    await waitFor(() => expect(hook.result.current.diseaseLoad?.status).toBe('error'));
    expect(hook.result.current.diseaseLoad?.data).toBeNull();
    fetchWithAuth.mockResolvedValueOnce({ ok: true, json: async () => data('A') });
    await act(async () => hook.result.current.retryDisease());
    expect(hook.result.current.diseaseLoad?.data?.gene).toBe('A');
  });
  it('re-asks on mount when the cached answer was "not installed", so a snapshot installed mid-session appears', async () => {
    useVariantAnalysisStore.setState({ diseaseContexts: { A: { status: 'ready', data: { ...data('A'), status: 'not-installed' } as any } } });
    fetchWithAuth.mockResolvedValue({ ok: true, json: async () => data('A') });
    const hook = renderHook(() => useEvidenceContext(result('A')));
    await waitFor(() => expect(hook.result.current.diseaseLoad?.data?.status).toBe('ready'));
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
  });
  it('ignores DOM click event arguments passed by button onClick handlers to retry callbacks', async () => {
    const failed = { status: 'error', data: null, error: 'Timed out' } as const;
    useVariantAnalysisStore.setState({
      diseaseContexts: { A: failed },
      dosageContexts: { A: failed },
      extraContexts: { [extraContextKey('alignment', 'A')]: failed },
    });
    fetchWithAuth.mockResolvedValue({ ok: true, json: async () => data('A') });
    const hook = renderHook(() => useEvidenceContext(result('A'), { recoverCached: false }));
    const clickEvent = { type: 'click', preventDefault: vi.fn() };
    await act(async () => {
      await (hook.result.current.retryDisease as unknown as (e: unknown) => Promise<void>)(clickEvent);
      void (hook.result.current.retryDosage as unknown as (e: unknown) => Promise<void>)(clickEvent);
      void (hook.result.current.retryAlignment as unknown as (e: unknown) => Promise<void>)(clickEvent);
    });
    for (const [, init] of fetchWithAuth.mock.calls) {
      expect(init).not.toHaveProperty('signal');
    }
  });
});

describe('degraded model phenotypes are re-read once per visit', () => {
  const slot = (gene: string) => extraContextKey('phenotypes', gene);
  const phenotypes = (gene: string, over: Record<string, unknown> = {}) => ({ gene, status: 'ready', species: [], mapping: 'available', provenance: [], message: null, ...over });
  const unreadable = { taxonId: 'NCBITaxon:7955', species: 'Danio rerio', orthologId: 'ZFIN:1', symbol: 'gx', status: 'error', total: 0, phenotypes: [] };
  const cached = (gene: string, over: Record<string, unknown>) => ({ status: 'ready', data: phenotypes(gene, over) }) as any;
  const calls = () => fetchWithAuth.mock.calls.filter(c => c[0].endsWith('/phenotypes'));
  const answerDegraded = () => fetchWithAuth.mockImplementation((url: string) => url.endsWith('/phenotypes')
    ? Promise.resolve({ ok: true, json: async () => phenotypes(url.split('/')[4], { mapping: 'unavailable' }) })
    : new Promise(() => {}));
  const mount = (gene: string, recoverCached = true) => renderHook(
    (props: { gene: string; hotspots: boolean }) => useEvidenceContext(result(props.gene), { models: true, recoverCached, hotspots: props.hotspots }),
    { initialProps: { gene, hotspots: false } },
  );
  const settled = (gene: string) => waitFor(() => expect(useVariantAnalysisStore.getState().extraContexts[slot(gene)]?.status).toBe('ready'));

  it.each([
    { label: 'the uPheno table was unavailable', over: { mapping: 'unavailable' } },
    { label: 'one species could not be read', over: { species: [unreadable] } },
  ])('retries when $label, once for each visit', async ({ over }) => {
    useVariantAnalysisStore.setState({ extraContexts: { [slot('DEG')]: cached('DEG', over) } });
    answerDegraded();
    const first = mount('DEG');
    expect(calls()).toHaveLength(1);
    await settled('DEG');
    first.rerender({ gene: 'DEG', hotspots: true });
    expect(calls()).toHaveLength(1);
    first.unmount();
    mount('DEG');
    expect(calls()).toHaveLength(2);
  });
  it('keeps the degraded answer on a tab visit that only joins the prefetch', () => {
    useVariantAnalysisStore.setState({ extraContexts: { [slot('DEG')]: cached('DEG', { mapping: 'unavailable' }) } });
    answerDegraded();
    mount('DEG', false);
    expect(calls()).toHaveLength(0);
  });
  it.each([
    { label: 'a complete answer', over: {} },
    { label: 'a gene the provider does not know', over: { status: 'not-found', mapping: 'unavailable' } },
  ])('does not retry $label', ({ over }) => {
    useVariantAnalysisStore.setState({ extraContexts: { [slot('DEG')]: cached('DEG', over) } });
    answerDegraded();
    mount('DEG');
    expect(calls()).toHaveLength(0);
  });
  it('allows another automatic retry after an explicit retry', async () => {
    useVariantAnalysisStore.setState({ extraContexts: { [slot('DEG')]: cached('DEG', { mapping: 'unavailable' }) } });
    answerDegraded();
    const hook = mount('DEG');
    await settled('DEG');
    await act(async () => hook.result.current.retryPhenotypes());
    expect(calls()).toHaveLength(2);
    hook.rerender({ gene: 'DEG', hotspots: true });
    expect(calls()).toHaveLength(3);
    await settled('DEG');
  });
  it('allows another automatic retry after the gene changed', async () => {
    useVariantAnalysisStore.setState({ extraContexts: { [slot('DEG')]: cached('DEG', { mapping: 'unavailable' }), [slot('OTHER')]: cached('OTHER', {}) } });
    answerDegraded();
    const hook = mount('DEG');
    await settled('DEG');
    hook.rerender({ gene: 'OTHER', hotspots: false });
    hook.rerender({ gene: 'DEG', hotspots: false });
    expect(calls()).toHaveLength(2);
    await settled('DEG');
  });
});
