// @vitest-environment jsdom
import { useState, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import AppViews from '../AppViews';
import type { MasterView } from '../MasterSidebar';
import { SettingsProvider, useSettings } from '../../context/SettingsContext';
import { useVariantAnalysisStore as store } from '../../stores/useVariantAnalysisStore';
import { landscapeKey } from '../../shared/landscapeEvidence';
import { SOD1_LANDSCAPE_CONTEXT } from '../../shared/__tests__/fixtures/sod1Landscape';

vi.mock('../../hooks/useProteinSequence', () => ({ useProteinSequence: () => ({ sequence: 'MAAAAVAAAA', isLoading: false, error: null }) }));
vi.mock('../LiteratureView', () => ({ default: () => null }));
vi.mock('../telemetry/LiveTelemetryPanel', () => ({ default: () => null }));
vi.mock('../MolstarViewer', () => ({ default: (props: { onResidueClick: (position: number) => void; onReturnToVariant?: () => void; view: unknown }) => <div data-testid="canvas-instance">
  <button onClick={() => props.onResidueClick(8)}>Pick structure residue 8</button>
  <button onClick={() => props.onResidueClick(5)}>Pick structure residue 5</button>
  <button onClick={() => props.onReturnToVariant?.()}>Return to variant</button>
</div> }));
const mockAccountStore = vi.hoisted(() => {
  let userId: string | null = null;
  const listeners = new Set<() => void>();
  return {
    getUserId: () => userId,
    setUserId: (next: string | null) => {
      userId = next;
      listeners.forEach((l) => l());
    },
    subscribe: (cb: () => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
});
vi.mock('../../context/AccountContext', () => ({
  useOptionalAccount: () => {
    const id = useSyncExternalStore(mockAccountStore.subscribe, mockAccountStore.getUserId);
    return id ? ({ user: { id } } as any) : null;
  },
}));
let latestFetchWithAuth: ((url: string, options?: RequestInit) => Promise<Response>) | null = null;
vi.mock('../../apiClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../apiClient')>();
  return {
    ...actual,
    useApiClient: () => {
      const client = actual.useApiClient();
      latestFetchWithAuth = client.fetchWithAuth;
      return client;
    },
  };
});
let latestUpdateSetting: ReturnType<typeof useSettings>['updateSetting'] | null = null;
function SettingsBridge() {
  latestUpdateSetting = useSettings().updateSetting;
  return null;
}

afterEach(() => {
  cleanup();
  latestUpdateSetting = null;
  latestFetchWithAuth = null;
  mockAccountStore.setUserId(null);
  sessionStorage.clear();
  localStorage.clear();
  vi.restoreAllMocks();
});

function Workspace({ initialView = 'landscape' }: { initialView?: MasterView }) {
  const [view, setView] = useState<MasterView>(initialView);
  const [mode, setMode] = useState<'mean' | 'max'>('mean');
  const [width, setWidth] = useState(31);
  return <SettingsProvider><SettingsBridge /><button onClick={() => setView('landscape')}>Sidebar: Landscape</button><AppViews masterView={view} setMasterView={setView} pushErrorEntry={vi.fn()} setIsSettingsOpen={vi.fn()}
    activeEvidenceTab="population" setActiveEvidenceTab={vi.fn()} metricMode={mode} setMetricMode={setMode} windowSize={width} setWindowSize={setWidth}
    classCardTitle="" classCardHeader="" classBorderSec="" classTextBody="" classTextMute="" /></SettingsProvider>;
}

const key = landscapeKey('TEST', 'p.Ala5Val', 'FIXTURE');
const seed = () => store.setState({ gene: 'TEST', variant: 'p.Ala5Val', uniprotId: 'FIXTURE', selectedResidueIndex: 5, hoveredResidueIndex: null,
  landscapeSelection: { key, kind: 'substitution', pos: 5, alt: 'V' },
  landscapeOverview: { key, status: 'ready', error: null, data: { positions: [], context: SOD1_LANDSCAPE_CONTEXT } as any },
  analysisState: { isLoading: false, error: null, result: { metadata: { residueIndex: 5, wildType: 'Ala', mutant: 'Val' }, landscapeData: [] } } as any,
  pdbText: null, customPdbUrl: null, viewMode: 'wildtype',
});
beforeEach(seed);

it('keeps the 3D canvas unmounted when visiting an empty workspace and returning to Search', async () => {
  store.setState({ analysisState: { result: null, isLoading: false, error: null }, gene: '', variant: '', uniprotId: '' });
  const ui = render(<Workspace initialView="structure_alphafold" />);
  expect(ui.getByRole('heading', { name: 'No analysis loaded' })).toBeInTheDocument();
  expect(ui.queryByTestId('canvas-instance')).toBeNull();
  await act(async () => fireEvent.click(ui.getByRole('button', { name: 'Analyse a variant' })));
  expect(ui.getByRole('heading', { name: 'Analyse a missense' })).toBeInTheDocument();
  expect(ui.queryByTestId('canvas-instance')).toBeNull();
});

it('links Energetics records to the inspector, retains plot controls, and resets selection for a new query', async () => {
  store.setState({ foldingEnergetics: { foldx: 2, foldxMean: 2, thermompnn: 0.5 } as any, foldingStatus: 'success', thermompnnStatus: 'done' });
  const ui = render(<Workspace initialView="energetics" />);
  // The comparison is a lazy import; under a loaded full-suite worker it needs more than the default second.
  await ui.findByRole('img', { name: /^Stability estimates by method/ }, { timeout: 10000 });
  fireEvent.change(ui.getByRole('combobox', { name: 'Order' }), { target: { value: 'value' } });
  fireEvent.click(ui.getByRole('checkbox', { name: 'Local guides' }));
  fireEvent.click(ui.getByRole('tab', { name: 'Engine records' }));
  fireEvent.click(ui.getByRole('button', { name: 'ThermoMPNN' }));
  expect(ui.getByRole('heading', { name: 'ThermoMPNN' })).toBeInTheDocument();
  expect(store.getState().selectedResidueIndex).toBe(5);
  expect(store.getState().analysisState.result?.metadata?.residueIndex).toBe(5);
  fireEvent.click(ui.getByRole('tab', { name: 'Comparison' }));
  expect(await ui.findByRole('combobox', { name: 'Order' }, { timeout: 10000 })).toHaveValue('value');
  expect(ui.getByRole('checkbox', { name: 'Local guides' })).toBeChecked();
  act(() => store.setState({ variant: 'p.Ala6Val' }));
  expect(ui.getByRole('heading', { name: 'Explore an estimate' })).toBeInTheDocument();
  expect(await ui.findByRole('combobox', { name: 'Order' }, { timeout: 10000 })).toHaveValue('method');
});

async function openStructure(ui: ReturnType<typeof render>) {
  fireEvent.click(ui.getByRole('tab', { name: 'Focus residue' }));
  fireEvent.click(ui.getByRole('button', { name: 'Inspect in 3D' }));
  // MolstarViewer is lazy-loaded; under a loaded full-suite worker it needs more than 1s.
  return ui.findByTestId('canvas-instance', undefined, { timeout: 6000 });
}

it('defers the canvas, then keeps its identity and the Landscape tab across navigation', async () => {
  const ui = render(<Workspace />);
  expect(ui.queryByTestId('canvas-instance')).toBeNull();
  const canvas = await openStructure(ui);
  fireEvent.click(ui.getByRole('button', { name: 'Sidebar: Landscape' }));
  expect(ui.getByRole('tab', { name: 'Focus residue' }).getAttribute('aria-selected')).toBe('true');
  expect(ui.getByTestId('canvas-instance')).toBe(canvas);
  fireEvent.click(ui.getByRole('button', { name: 'Inspect in 3D' }));
  // The 3D view has one model; no ESMFold tab is offered.
  expect(ui.queryByRole('tab', { name: 'ESMFold' })).toBeNull();
  expect(ui.getByTestId('canvas-instance')).toBe(canvas);
});

it('selects a picked residue without moving the queried variant', async () => {
  const ui = render(<Workspace />);
  await openStructure(ui);
  fireEvent.click(ui.getByRole('button', { name: 'Pick structure residue 8' }));
  expect(store.getState().selectedResidueIndex).toBe(8);
  expect(store.getState().landscapeSelection).toEqual({ key, kind: 'residue', pos: 8 });
  expect(store.getState().analysisState.result?.metadata?.residueIndex).toBe(5);
});

it('keeps a same-position substitution selection intact and clears a stale nucleotide selection', async () => {
  store.setState({ selectedGenomicVariant: { id: 'stale' } as any });
  const ui = render(<Workspace />);
  await openStructure(ui);
  fireEvent.click(ui.getByRole('button', { name: 'Pick structure residue 5' }));
  expect(store.getState().landscapeSelection).toEqual({ key, kind: 'substitution', pos: 5, alt: 'V' });
  fireEvent.click(ui.getByRole('button', { name: 'Pick structure residue 8' }));
  expect(store.getState().selectedGenomicVariant).toBeNull();
});

it('clears transient hover when the pointer leaves the structure workspace', async () => {
  const ui = render(<Workspace />);
  const canvas = await openStructure(ui);
  store.setState({ hoveredResidueIndex: 8 });
  fireEvent.mouseLeave(canvas.closest('.structure-main')!);
  expect(store.getState().hoveredResidueIndex).toBeNull();
});

it('returns to the queried substitution from the canvas and keeps keyboard focus on the page', async () => {
  const ui = render(<Workspace />);
  await openStructure(ui);
  fireEvent.click(ui.getByRole('button', { name: 'Pick structure residue 8' }));
  await waitFor(() => expect((document.activeElement as HTMLElement).dataset.workspaceFocus).toBe('structure'));
  fireEvent.click(ui.getByRole('button', { name: 'Return to variant' }));
  await waitFor(() => expect(store.getState().selectedResidueIndex).toBe(5));
  expect(store.getState().landscapeSelection).toEqual({ key, kind: 'substitution', pos: 5, alt: 'Val' });
});

function jsonResponse(payload: unknown, init: { status?: number; statusText?: string } = {}) {
  const status = init.status ?? 200;
  return new Response(JSON.stringify(payload), {
    status,
    statusText: init.statusText ?? (status >= 400 ? 'Error' : 'OK'),
    headers: { 'content-type': 'application/json' },
  });
}

function makeLiveRegionPayload(body: Record<string, any>, phred = 24) {
  const pos = typeof body.start === 'number' && typeof body.end === 'number'
    ? Math.floor((body.start + body.end) / 2)
    : 1000;
  return {
    status: 'live',
    chrom: String(body.chrom ?? 'chr1'),
    start: body.start ?? pos - 45,
    end: body.end ?? pos + 45,
    strand: body.strand ?? '+',
    positions: [
      {
        pos,
        ref: 'G',
        isExonic: true,
        codonIndex: 5,
        codonPosition: 2,
        variants: {
          A: { alt: 'A', phred, acmgStrength: 'PP3_Supporting' },
          C: { alt: 'C', phred: 10, acmgStrength: 'indeterminate' },
          T: { alt: 'T', phred, acmgStrength: 'PP3_Supporting' },
        },
        meanPhred: phred,
        maxPhred: phred,
      },
    ],
  };
}

interface RecordedRegionCall {
  body: Record<string, any>;
  signal: AbortSignal | undefined;
}

function stubRegionFetch(
  handler: (body: Record<string, any>, signal: AbortSignal | undefined, callIndex: number) => Promise<Response>,
) {
  const calls: RecordedRegionCall[] = [];
  const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/api/v1/alphagenome/region-saturation')) {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const signal = init?.signal ?? undefined;
      const idx = calls.length;
      calls.push({ body, signal });
      return handler(body, signal, idx);
    }
    return jsonResponse({});
  });
  vi.stubGlobal('fetch', fetchSpy);
  return { calls, fetchSpy };
}

function seedRegionResult(overrides: {
  pipelineStages?: Record<string, string>;
  gnomadVariantId?: string;
  /** The build of `gnomadVariantId`. Region queries are sent for GRCh38 only. */
  gnomadVariantAssembly?: 'GRCh37' | 'GRCh38' | null;
  pipelineContext?: Record<string, string>;
  conservationData?: Record<string, unknown> | null;
  isLoading?: boolean;
}) {
  store.setState({
    gene: 'TEST',
    variant: 'p.Ala5Val',
    uniprotId: 'FIXTURE',
    selectedResidueIndex: 5,
    hoveredResidueIndex: null,
    landscapeSelection: { key, kind: 'substitution', pos: 5, alt: 'V' },
    landscapeOverview: { key, status: 'ready', error: null, data: { positions: [], context: SOD1_LANDSCAPE_CONTEXT } as any },
    analysisState: {
      isLoading: overrides.isLoading ?? false,
      error: null,
      result: {
        metadata: {
          gene: 'TEST',
          variant: 'p.Ala5Val',
          uniprotId: 'FIXTURE',
          residueIndex: 5,
          wildType: 'Ala',
          mutant: 'Val',
          ...(overrides.pipelineStages ? { pipelineStages: overrides.pipelineStages } : {}),
          ...(overrides.pipelineContext ? { pipelineContext: overrides.pipelineContext } : {}),
        },
        predictorData: overrides.gnomadVariantId
          ? { gnomadVariantId: overrides.gnomadVariantId, gnomadVariantAssembly: overrides.gnomadVariantAssembly === undefined ? 'GRCh38' : overrides.gnomadVariantAssembly }
          : undefined,
        conservationData: overrides.conservationData ?? null,
        landscapeData: [],
      },
    } as any,
  });
}

it('holds region-saturation POST while core is running, then fires once with exon bounds and never strands on error or complete', async () => {
  const { calls } = stubRegionFetch(async (body) => jsonResponse(makeLiveRegionPayload(body)));
  seedRegionResult({
    isLoading: false,
    pipelineStages: { core: 'running' },
    gnomadVariantId: '1-1000-A-G',
    conservationData: null,
  });

  render(<Workspace initialView="landscape" />);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
  expect(calls).toHaveLength(0);

  act(() => {
    seedRegionResult({
      isLoading: false,
      pipelineStages: { core: 'complete' },
      gnomadVariantId: '1-1000-A-G',
      conservationData: {
        spliceProximity: { chrom: '1', genomicPos: 1000, exonStart: 920, exonEnd: 1080, exonNumber: 2, strand: '+' },
      },
    });
  });
  await waitFor(() => expect(calls).toHaveLength(1));
  expect(calls[0].body).toMatchObject({ chrom: '1', start: 905, end: 1095, exonNumber: 2 });

  act(() => {
    seedRegionResult({
      isLoading: false,
      pipelineStages: { core: 'error' },
      gnomadVariantId: '2-2000-C-T',
      conservationData: null,
    });
  });
  await waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[1].body).toMatchObject({ chrom: '2', start: 1955, end: 2045 });

  act(() => {
    seedRegionResult({
      isLoading: false,
      pipelineStages: { core: 'complete' },
      gnomadVariantId: '3-3000-G-A',
      conservationData: null,
    });
  });
  await waitFor(() => expect(calls).toHaveLength(3));
  expect(calls[2].body).toMatchObject({ chrom: '3', start: 2955, end: 3045 });
});

it('never sends a coordinate to the GRCh38 region route unless its build is GRCh38', async () => {
  const { calls } = stubRegionFetch(async (body) => jsonResponse(makeLiveRegionPayload(body)));
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  const context = { uniprotId: 'FIXTURE', genomicCoordinates: '8-8000-A-G' };

  // The GRCh37 lift failed: the run still holds the coordinate the reader typed, on its own build.
  seedRegionResult({ pipelineStages: { core: 'complete' }, gnomadVariantId: '8-8000-A-G', gnomadVariantAssembly: 'GRCh37', pipelineContext: { ...context, assembly: 'GRCh37' } });
  render(<Workspace initialView="landscape" />);
  await settle();
  // No build recorded: unknown is not GRCh38.
  act(() => seedRegionResult({ pipelineStages: { core: 'complete' }, gnomadVariantId: '8-8000-A-G', gnomadVariantAssembly: null }));
  await settle();
  // No predictor locus either, only the submitted GRCh37 pair.
  act(() => seedRegionResult({ pipelineStages: { core: 'complete' }, pipelineContext: { ...context, assembly: 'GRCh37' } }));
  await settle();
  expect(calls).toHaveLength(0);

  // A verified lift gives the run a GRCh38 pair, and that pair is the one sent.
  act(() => seedRegionResult({ pipelineStages: { core: 'complete' },
    pipelineContext: { ...context, assembly: 'GRCh37', resolvedAssembly: 'GRCh38', liftedGenomicCoordinates: '8-9000-A-G' } }));
  await waitFor(() => expect(calls).toHaveLength(1));
  expect(calls[0].body).toMatchObject({ chrom: '8', start: 8955, end: 9045 });
});

it('sends no region query for a genomic search typed in GRCh37 notation', async () => {
  const { calls } = stubRegionFetch(async (body) => jsonResponse(makeLiveRegionPayload(body)));
  seedRegionResult({ pipelineStages: { core: 'complete' } });
  store.setState({ variant: '8-8000-A-G' });
  render(<Workspace initialView="landscape" />);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  expect(calls).toHaveLength(0);
});

it('aborts in-flight region request on rapid variant switch without error state, and caches up to 24 LRU entries', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { calls } = stubRegionFetch((body, signal) => {
    if (body.start === 955 && body.end === 1045) {
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        }, { once: true });
      });
    }
    return Promise.resolve(jsonResponse(makeLiveRegionPayload(body)));
  });

  seedRegionResult({ pipelineStages: { core: 'complete' }, gnomadVariantId: '1-1000-A-G', conservationData: null });
  const ui = render(<Workspace initialView="landscape" />);
  fireEvent.click(ui.getByRole('tab', { name: 'Nucleotide map' }));

  await waitFor(() => expect(calls).toHaveLength(1));
  expect(calls[0].signal).toBeInstanceOf(AbortSignal);
  expect(calls[0].signal?.aborted).toBe(false);

  act(() => {
    seedRegionResult({ pipelineStages: { core: 'complete' }, gnomadVariantId: '1-2000-C-T', conservationData: null });
  });
  await waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[0].signal?.aborted).toBe(true);
  await ui.findByLabelText(/chr1:2000 G>T/);
  expect(ui.queryByRole('alert')).toBeNull();

  // Populate 1-3000-G-A, then revisit 1-2000-C-T to hit cache and bump LRU recency ahead of 1-3000-G-A.
  act(() => {
    seedRegionResult({ pipelineStages: { core: 'complete' }, gnomadVariantId: '1-3000-G-A', conservationData: null });
  });
  await waitFor(() => expect(calls).toHaveLength(3));
  await ui.findByLabelText(/chr1:3000 G>A/);

  act(() => {
    seedRegionResult({ pipelineStages: { core: 'complete' }, gnomadVariantId: '1-2000-C-T', conservationData: null });
  });
  await ui.findByLabelText(/chr1:2000 G>T/);
  expect(calls).toHaveLength(3);

  // Add 23 more distinct live entries (pos 4000..26000) so total live inserts = 25, evicting oldest 1-3000-G-A.
  for (let i = 0; i < 23; i++) {
    const pos = 4000 + i * 1000;
    const expectedCalls = 4 + i;
    act(() => {
      seedRegionResult({ pipelineStages: { core: 'complete' }, gnomadVariantId: `1-${pos}-C-T`, conservationData: null });
    });
    await waitFor(() => expect(calls).toHaveLength(expectedCalls));
  }
  expect(calls).toHaveLength(26);

  // 1-2000-C-T was bumped and stays warm (0 new POSTs).
  act(() => {
    seedRegionResult({ pipelineStages: { core: 'complete' }, gnomadVariantId: '1-2000-C-T', conservationData: null });
  });
  await ui.findByLabelText(/chr1:2000 G>T/);
  expect(calls).toHaveLength(26);

  // 1-3000-G-A was evicted at capacity 24 (1 new POST).
  act(() => {
    seedRegionResult({ pipelineStages: { core: 'complete' }, gnomadVariantId: '1-3000-G-A', conservationData: null });
  });
  await waitFor(() => expect(calls).toHaveLength(27));
});

it('skips caching standby unavailable responses, caches not-indexed, refetches on alphagenomeApiKey change, and bypasses cache once on reload()', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  let mode6000: '503' | 'v1' | 'v2' = '503';
  const { calls } = stubRegionFetch(async (body) => {
    if (body.chrom === '4') {
      return jsonResponse({
        status: 'unavailable',
        chrom: 'chr4',
        start: body.start,
        end: body.end,
        positions: [],
        message: 'AlphaGenome is not set up. Add the access key in Settings → Connections, then re-evaluate.',
      });
    }
    if (body.chrom === '7') {
      return jsonResponse({
        status: 'unavailable',
        chrom: 'chr7',
        start: body.start,
        end: body.end,
        positions: [],
        message: 'Region not indexed in AlphaGenome Atlas.',
      });
    }
    if (body.chrom === '6') {
      if (mode6000 === '503') return jsonResponse({ error: 'down' }, { status: 422, statusText: 'Unprocessable Entity' });
      return jsonResponse(makeLiveRegionPayload(body, mode6000 === 'v1' ? 15 : 35));
    }
    return jsonResponse(makeLiveRegionPayload(body, 22));
  });

  // Standby unavailable response must NOT be cached.
  seedRegionResult({ pipelineStages: { core: 'complete' }, gnomadVariantId: '4-4000-A-G', conservationData: null });
  const ui1 = render(<Workspace initialView="landscape" />);
  fireEvent.click(ui1.getByRole('tab', { name: 'Nucleotide map' }));
  await waitFor(() => expect(calls).toHaveLength(1));

  act(() => {
    seedRegionResult({ pipelineStages: { core: 'complete' }, gnomadVariantId: '5-5000-C-T', conservationData: null });
  });
  await waitFor(() => expect(calls).toHaveLength(2));
  await ui1.findByLabelText(/chr5:5000 G>T/);

  act(() => {
    seedRegionResult({ pipelineStages: { core: 'complete' }, gnomadVariantId: '4-4000-A-G', conservationData: null });
  });
  await waitFor(() => expect(calls).toHaveLength(3));

  // "not indexed" unavailable response IS cached.
  act(() => {
    seedRegionResult({ pipelineStages: { core: 'complete' }, gnomadVariantId: '7-7000-A-G', conservationData: null });
  });
  await waitFor(() => expect(calls).toHaveLength(4));
  act(() => {
    seedRegionResult({ pipelineStages: { core: 'complete' }, gnomadVariantId: '5-5000-C-T', conservationData: null });
  });
  await ui1.findByLabelText(/chr5:5000 G>T/);
  expect(calls).toHaveLength(4);
  act(() => {
    seedRegionResult({ pipelineStages: { core: 'complete' }, gnomadVariantId: '7-7000-A-G', conservationData: null });
  });
  await waitFor(() => expect(ui1.getByText(/Region not indexed/)).toBeInTheDocument());
  expect(calls).toHaveLength(4);

  // Changing alphagenomeApiKey in SettingsContext re-fetches immediately.
  act(() => {
    seedRegionResult({ pipelineStages: { core: 'complete' }, gnomadVariantId: '5-5000-C-T', conservationData: null });
  });
  await ui1.findByLabelText(/chr5:5000 G>T/);
  expect(calls).toHaveLength(4);
  act(() => {
    latestUpdateSetting!('alphagenomeApiKey', 'ag_live_key_12345');
  });
  await waitFor(() => expect(calls).toHaveLength(5));
  expect(calls[4].body).toMatchObject({ chrom: '5', start: 4955, end: 5045 });

  // reload() bypasses warm cache once and replaces the cached value without disabling future cache hits.
  act(() => {
    seedRegionResult({ pipelineStages: { core: 'complete' }, gnomadVariantId: '6-6000-G-T', conservationData: null });
  });
  await waitFor(() => expect(calls).toHaveLength(6));
  const retryButton = await ui1.findByRole('button', { name: 'Retry Query' });

  mode6000 = 'v1';
  const ui2 = render(<Workspace initialView="landscape" />);
  await waitFor(() => expect(calls).toHaveLength(7));
  ui2.unmount();

  mode6000 = 'v2';
  fireEvent.click(retryButton);
  await waitFor(() => expect(calls).toHaveLength(8));
  await ui1.findByLabelText(/chr6:6000 G>T · AVI Phred 35\.0/);

  act(() => {
    seedRegionResult({ pipelineStages: { core: 'complete' }, gnomadVariantId: '5-5000-C-T', conservationData: null });
  });
  await ui1.findByLabelText(/chr5:5000 G>T/);
  expect(calls).toHaveLength(8);
  act(() => {
    seedRegionResult({ pipelineStages: { core: 'complete' }, gnomadVariantId: '6-6000-G-T', conservationData: null });
  });
  await ui1.findByLabelText(/chr6:6000 G>T · AVI Phred 35\.0/);
  expect(calls).toHaveLength(8);
});

it('clears cached region responses, aborts in-flight requests, and blocks stale in-flight cache writes on auth lapse', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const calls: RecordedRegionCall[] = [];
  let chrom1Count = 0;
  let chrom2Count = 0;
  let resolveStaleChrom2: ((res: Response) => void) | null = null;

  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/api/v1/remote-submissions/lapsed-check')) {
      return jsonResponse({ error: 'Unauthorized' }, { status: 401, statusText: 'Unauthorized' });
    }
    if (url.includes('/api/v1/alphagenome/region-saturation')) {
      const body = JSON.parse(String(init?.body ?? '{}'));
      calls.push({ body, signal: init?.signal ?? undefined });
      if (body.chrom === '1') {
        chrom1Count += 1;
        return jsonResponse(makeLiveRegionPayload(body, chrom1Count === 1 ? 21 : 37));
      }
      if (body.chrom === '2') {
        chrom2Count += 1;
        if (chrom2Count === 1) {
          return new Promise<Response>((resolve) => {
            resolveStaleChrom2 = resolve;
          });
        }
        return jsonResponse(makeLiveRegionPayload(body, 42));
      }
    }
    return jsonResponse({});
  }));

  // Warm the cache for 1-1000-A-G.
  seedRegionResult({ pipelineStages: { core: 'complete' }, gnomadVariantId: '1-1000-A-G', conservationData: null });
  const ui = render(<Workspace initialView="landscape" />);
  fireEvent.click(ui.getByRole('tab', { name: 'Nucleotide map' }));
  await waitFor(() => expect(calls).toHaveLength(1));
  await ui.findByLabelText(/chr1:1000 G>T · AVI Phred 21\.0/);

  // Start an in-flight request for 2-2000-C-T that does not reject on abort.
  act(() => {
    seedRegionResult({ pipelineStages: { core: 'complete' }, gnomadVariantId: '2-2000-C-T', conservationData: null });
  });
  await waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[1].signal?.aborted).toBe(false);

  // Trigger a terminal 401 through fetchWithAuth (publishes auth lapse).
  await act(async () => {
    const res = await latestFetchWithAuth!('/api/v1/remote-submissions/lapsed-check');
    expect(res.status).toBe(401);
  });
  expect(calls[1].signal?.aborted).toBe(true);

  // Resolve the stale pre-lapse response with 200 OK; it must neither render nor repopulate cache.
  await act(async () => {
    resolveStaleChrom2!(jsonResponse(makeLiveRegionPayload(calls[1].body, 11)));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(ui.queryByLabelText(/AVI Phred 11\.0/)).toBeNull();

  // Cached 1-1000-A-G must have been cleared by the auth lapse (refetches Phred 37.0).
  act(() => {
    seedRegionResult({ pipelineStages: { core: 'complete' }, gnomadVariantId: '1-1000-A-G', conservationData: null });
  });
  await waitFor(() => expect(calls).toHaveLength(3));
  await ui.findByLabelText(/chr1:1000 G>T · AVI Phred 37\.0/);

  // 2-2000-C-T must also refetch (stale Phred 11.0 was fenced out of the cache).
  act(() => {
    seedRegionResult({ pipelineStages: { core: 'complete' }, gnomadVariantId: '2-2000-C-T', conservationData: null });
  });
  await waitFor(() => expect(calls).toHaveLength(4));
  await ui.findByLabelText(/chr2:2000 G>T · AVI Phred 42\.0/);
});

it('clears cached region responses and isolates credentials when account.user.id or appApiToken changes', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  mockAccountStore.setUserId('user-alpha');
  const { calls } = stubRegionFetch(async (body, _signal, callIndex) =>
    jsonResponse(makeLiveRegionPayload(body, 10 + (callIndex + 1) * 5)),
  );

  seedRegionResult({ pipelineStages: { core: 'complete' }, gnomadVariantId: '1-1000-A-G', conservationData: null });
  const ui = render(<Workspace initialView="landscape" />);
  fireEvent.click(ui.getByRole('tab', { name: 'Nucleotide map' }));
  await waitFor(() => expect(calls).toHaveLength(1));
  await ui.findByLabelText(/chr1:1000 G>T · AVI Phred 15\.0/);

  // Confirm cache warms normally within the same auth scope.
  act(() => {
    seedRegionResult({ pipelineStages: { core: 'complete' }, gnomadVariantId: '2-2000-C-T', conservationData: null });
  });
  await waitFor(() => expect(calls).toHaveLength(2));
  await ui.findByLabelText(/chr2:2000 G>T · AVI Phred 20\.0/);
  act(() => {
    seedRegionResult({ pipelineStages: { core: 'complete' }, gnomadVariantId: '1-1000-A-G', conservationData: null });
  });
  await ui.findByLabelText(/chr1:1000 G>T · AVI Phred 15\.0/);
  expect(calls).toHaveLength(2);

  // Switching account.user.id must clear cache and refetch instead of serving user-alpha's entry.
  act(() => {
    mockAccountStore.setUserId('user-beta');
  });
  await waitFor(() => expect(calls).toHaveLength(3));
  await ui.findByLabelText(/chr1:1000 G>T · AVI Phred 25\.0/);

  // Switching back to user-alpha must still refetch because the prior cache was cleared.
  act(() => {
    mockAccountStore.setUserId('user-alpha');
  });
  await waitFor(() => expect(calls).toHaveLength(4));
  await ui.findByLabelText(/chr1:1000 G>T · AVI Phred 30\.0/);

  // Changing appApiToken must clear cache and refetch across token transitions.
  act(() => {
    latestUpdateSetting!('appApiToken', 'token-one');
  });
  await waitFor(() => expect(calls).toHaveLength(5));
  await ui.findByLabelText(/chr1:1000 G>T · AVI Phred 35\.0/);

  act(() => {
    latestUpdateSetting!('appApiToken', 'token-two');
  });
  await waitFor(() => expect(calls).toHaveLength(6));
  await ui.findByLabelText(/chr1:1000 G>T · AVI Phred 40\.0/);

  act(() => {
    latestUpdateSetting!('appApiToken', 'token-one');
  });
  await waitFor(() => expect(calls).toHaveLength(7));
  await ui.findByLabelText(/chr1:1000 G>T · AVI Phred 45\.0/);
});
