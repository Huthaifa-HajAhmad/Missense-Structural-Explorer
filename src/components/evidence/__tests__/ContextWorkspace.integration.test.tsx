// @vitest-environment jsdom
import { act, fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { contextWorkspaceFixture } from '../../../test/contextWorkspaceFixture';
import { useVariantAnalysisStore as store } from '../../../stores/useVariantAnalysisStore';
import { EvidenceWorkspaceProvider } from '../EvidenceWorkspace';
import { GeneDiseaseTab } from '../GeneDiseaseTab';
import { ExpressionModelsTab } from '../ExpressionModelsTab';
import { SpeciesModelsTab } from '../SpeciesModelsTab';
import { EvidenceContextRail } from '../../inspector/EvidenceContextRail';
import type { AnalysisResult } from '../../../types';
import type { TabComponentProps } from '../types';
const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../../apiClient', () => ({ useApiClient: () => ({ fetchWithAuth }) }));

function Harness({ result }: { result: AnalysisResult }) {
  const [tab, setTab] = useState('gene-disease');
  const props = { analysisState: { result, isLoading: false, error: null } } as TabComponentProps;
  return <EvidenceWorkspaceProvider result={result}><button onClick={() => setTab('gene-disease')}>Go gene</button><button onClick={() => setTab('expression-models')}>Go expression</button><button onClick={() => setTab('species-models')}>Go species</button>
    {tab === 'gene-disease' ? <GeneDiseaseTab {...props} /> : tab === 'expression-models' ? <ExpressionModelsTab {...props} /> : <SpeciesModelsTab {...props} />}
    <EvidenceContextRail analysisResult={result} expression={tab === 'expression-models'} species={tab === 'species-models'} />
  </EvidenceWorkspaceProvider>;
}
beforeEach(() => { fetchWithAuth.mockReset(); sessionStorage.clear(); const f = contextWorkspaceFixture(); store.setState({ ...f.state, gene: 'SOD1', variant: f.result.metadata!.variant }); });

describe('production context tabs and linked inspectors', () => {
  it('renders the Gene–disease assertion matrix without suspending or loading EvidenceComparison until Expression opens', async () => {
    const { container } = render(<Harness result={contextWorkspaceFixture().result} />);
    expect(screen.getByRole('region', { name: 'Submitted validity assertion matrix' })).toBeInTheDocument();
    expect(container.querySelector('[data-comparison-suspending]')).toBeNull();
    expect(container.querySelector('.evw-comparison')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Go expression' }));
    expect(container.querySelector('[data-comparison-suspending]')).toHaveTextContent('Loading comparison…');
    expect(await screen.findByRole('img', { name: /Adult tissue expression/ }, { timeout: 8000 })).toBeInTheDocument();
    expect(container.querySelector('[data-comparison-suspending]')).toBeNull();
  });
  it('keeps the rail reading in the unit of the open expression sub-tab', () => {
    const f = contextWorkspaceFixture();
    f.result.predictorData = { ...f.result.predictorData, gnomadVariantId: '21-150-A-G', gnomadVariantAssembly: 'GRCh38' } as AnalysisResult['predictorData'];
    store.setState({ extraContexts: { ...store.getState().extraContexts, 'pext:SOD1': { status: 'ready', data: {
      gene: 'SOD1', status: 'ready', geneId: 'G', chrom: '21', flags: [], provenance: null, message: null,
      regions: [{ start: 100, stop: 200, mean: 0.75, tissues: [] }],
    } } } });
    render(<Harness result={f.result} />);
    fireEvent.click(screen.getByRole('button', { name: 'Go expression' }));
    for (const tab of ['Protein measurements', 'Expression at variant']) {
      fireEvent.click(screen.getByRole('tab', { name: tab }));
      const trace = screen.getByTestId('context-trace');
      expect(trace).not.toHaveTextContent('TPM');
      expect(trace).toHaveTextContent(tab === 'Protein measurements' ? /protein/i : /Coding region 1 of 1 .* pext 0\.75/);
    }
    expect(screen.queryByText(/Public age cohorts are independent of disease onset/)).not.toBeInTheDocument();
  });
  it('shows the disease before review systems in both context summaries', () => {
    render(<Harness result={contextWorkspaceFixture().result} />);
    for (const tab of ['Go expression', 'Go species']) {
      fireEvent.click(screen.getByRole('button', { name: tab }));
      const summary = screen.getByText('Review context').closest('summary')!;
      const disease = summary.querySelector('.xp-review-disease, .sm-review-disease');
      const systems = [...summary.querySelectorAll('span')].find(s => s.textContent?.match(/systems/));
      expect(disease, `${tab}: summary must carry a disease span`).not.toBeNull();
      expect(systems, `${tab}: summary must carry a systems span`).toBeTruthy();
      // Reading order: the disease span precedes the systems span in the DOM,
      // and its text comes first — not just "child 1 is not systems".
      expect(disease!.compareDocumentPosition(systems!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(summary.textContent!.indexOf(disease!.textContent!)).toBeLessThan(summary.textContent!.indexOf(systems!.textContent!));
    }
  });
  it('gives unique expression and species content its own topic without duplicating measurements', () => {
    store.setState({ extraContexts: { ...store.getState().extraContexts, 'pext:SOD1': { status: 'ready', data: { gene: 'SOD1', status: 'ready', geneId: 'ENSG1', chrom: '21', flags: [], provenance: null, message: null, regions: [{ start: 100, stop: 200, mean: 0.5, tissues: [] }] } } } });
    render(<Harness result={contextWorkspaceFixture().result} />);
    fireEvent.click(screen.getByRole('button', { name: 'Go expression' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Sampling & coverage' }));
    expect(screen.getByRole('columnheader', { name: 'RNA samples' })).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Median TPM' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Human Protein Atlas (RNA)' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Protein measurements' }));
    expect(screen.getByRole('heading', { name: 'Human Protein Atlas (RNA)' })).toBeInTheDocument();
    expect(within(screen.getByTestId('expression-models-screen')).getByText('Review context')).toBeVisible();
    expect(screen.queryByRole('columnheader', { name: 'RNA samples' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Expression at variant' }));
    expect(screen.getByRole('heading', { name: 'Base-level pext' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Human Protein Atlas (RNA)' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('expression-finding')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Coding expression map' })).toBeVisible();
    expect(screen.getByLabelText('Mean pext shading scale from zero to one')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Go species' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Protein alignments' }));
    expect(screen.getByRole('heading', { name: 'Residue in orthologs' })).toBeInTheDocument();
    const speciesScreen = screen.getByTestId('species-models-screen');
    // No review choice changes the alignment view, so it carries no review context.
    expect(within(speciesScreen).queryByText('Review context')).not.toBeInTheDocument();
    expect(within(speciesScreen).queryByText('How to read this evidence')).not.toBeInTheDocument();
    expect(within(speciesScreen).queryByText(/species with returned records/)).not.toBeInTheDocument();
    expect(within(screen.getByRole('tabpanel')).getByTestId('residue-alignment-card')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Curated model phenotypes' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Phenotype annotations' }));
    expect(screen.getByRole('heading', { name: 'Curated model phenotypes' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Residue in orthologs' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Go expression' }));
    expect(screen.getByRole('tab', { name: 'Expression at variant' })).toHaveAttribute('aria-selected', 'true');
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });
  it('exposes and edits the system scope that orders pext tissues without leaving the view', () => {
    const f = contextWorkspaceFixture();
    const result = { ...f.result, predictorData: { ...f.result.predictorData, gnomadVariantId: '21-150-A-T', gnomadVariantAssembly: 'GRCh38' as const } } as AnalysisResult;
    store.setState({ extraContexts: { ...store.getState().extraContexts, 'pext:SOD1': { status: 'ready', data: { gene: 'SOD1', status: 'ready', geneId: 'ENSG1', chrom: '21', flags: [], provenance: null, message: null, regions: [{ start: 100, stop: 200, mean: 0.5, tissues: [{ tissue: 'brain_cortex', value: 0.2 }, { tissue: 'kidney_cortex', value: 0.4 }] }] } } } });
    render(<Harness result={result} />);
    fireEvent.click(screen.getByRole('button', { name: 'Go expression' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Expression at variant' }));
    // The shortcut lives in the review row itself, not in a second row under it.
    const reviewRow = screen.getByText('Review context').closest('.xp-review')!;
    expect(within(reviewRow as HTMLElement).getByText('Your choices, not patient findings')).toBeVisible();
    expect(within(reviewRow as HTMLElement).getByRole('button', { name: 'Change review systems' })).toBeVisible();
    expect(screen.queryByText(/Related tissues are listed first/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Change review systems' }));
    const systems = screen.getByRole('group', { name: 'Body systems' });
    expect(systems.contains(document.activeElement)).toBe(true);
    fireEvent.click(within(systems).getByRole('button', { name: 'Renal' }));
    expect(screen.getByRole('rowheader', { name: 'Kidney cortex' })).toBeVisible();
    expect(screen.getByRole('tab', { name: 'Expression at variant' })).toHaveAttribute('aria-selected', 'true');
  });
  it('counts review systems in the collapsed review summary and keeps the source summary inside the panel', () => {
    const f = contextWorkspaceFixture('Dense expression'); store.setState(f.state);
    render(<Harness result={f.result} />);
    fireEvent.click(screen.getByRole('button', { name: 'Go expression' }));
    const summary = within(screen.getByTestId('expression-models-screen')).getByText('Review context').closest('summary')!;
    expect(summary).toHaveTextContent('All systems');
    const systems = screen.getByRole('group', { name: 'Body systems' });
    act(() => { fireEvent.click(within(systems).getByRole('button', { name: 'Renal' })); });
    expect(summary).toHaveTextContent('1 system');
    expect(summary).not.toHaveTextContent('1 systems');
    act(() => { fireEvent.click(within(systems).getByRole('button', { name: 'Hepatic' })); });
    expect(summary).toHaveTextContent('2 systems');
    // The tab's answer opens the Tissue explorer, first in the panel, and is stated once: not again under Sampling & coverage.
    const panel = document.getElementById('evidence-expression-models-panel-comparison')!;
    expect(panel.firstElementChild).toBe(within(panel).getByTestId('expression-finding'));
    expect(screen.queryByText(/Linear TPM scale/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Sampling & coverage' }));
    expect(screen.queryByTestId('expression-finding')).not.toBeInTheDocument();
  });
  it('names the annotation transcript from the first non-blank source', () => {
    const f = contextWorkspaceFixture();
    const result = { ...f.result, transcriptId: '  ', predictorData: { ...f.result.predictorData, transcriptId: 'NM_000454.5', gnomadVariantId: '21-150-A-T', gnomadVariantAssembly: 'GRCh38' as const } } as AnalysisResult;
    store.setState({ extraContexts: { ...store.getState().extraContexts, 'pext:SOD1': { status: 'ready', data: { gene: 'SOD1', status: 'ready', geneId: 'ENSG1', chrom: '21', flags: [], provenance: null, message: null, regions: [{ start: 100, stop: 200, mean: 0.5, tissues: [] }] } } } });
    render(<Harness result={result} />);
    fireEvent.click(screen.getByRole('button', { name: 'Go expression' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Expression at variant' }));
    expect(screen.getByText('NM_000454.5')).toBeVisible();
    expect(screen.getByText(/does not show the exons or the expression of/)).toBeVisible();
  });
  it('expands every chart record and recovers a pin beyond the initial twenty', async () => {
    const f = contextWorkspaceFixture('Dense expression'); store.setState(f.state);
    render(<Harness result={f.result} />);
    fireEvent.click(screen.getByRole('button', { name: 'Go expression' }));
    const chart = await screen.findByRole('img', { name: /Adult tissue expression/ }, { timeout: 8000 });
    expect(chart).not.toHaveTextContent('Illustrative tissue 54');
    act(() => { fireEvent.click(screen.getByRole('button', { name: 'Show all 54 records' })); });
    expect(chart).toHaveTextContent('Illustrative tissue 54');
    act(() => { fireEvent.click(screen.getByRole('tab', { name: 'Sampling & coverage' })); });
    act(() => { fireEvent.click(screen.getByRole('button', { name: 'Illustrative tissue 54' })); });
    act(() => { fireEvent.click(screen.getByRole('button', { name: 'Show first 20' })); });
    act(() => { fireEvent.click(screen.getByRole('tab', { name: 'Tissue explorer' })); });
    act(() => { fireEvent.click(screen.getByRole('button', { name: 'Show pinned record' })); });
    expect(screen.getByRole('button', { name: 'Illustrative tissue 54' })).toHaveFocus();
    expect(screen.getByRole('region', { name: 'Selected evidence reading' })).toHaveTextContent('Illustrative tissue 54');
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });
  it('opens system choices explicitly and does not trap the view when its last selected system is removed', async () => {
    const f = contextWorkspaceFixture('Dense expression'); store.setState(f.state);
    render(<Harness result={f.result} />);
    fireEvent.click(screen.getByRole('button', { name: 'Go expression' }));
    const filter = screen.getByRole('checkbox', { name: 'Selected systems only' });
    expect(filter).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Choose systems' }));
    const systems = screen.getByRole('group', { name: 'Body systems' });
    expect(systems.contains(document.activeElement)).toBe(true);
    expect(systems.closest('details')).toHaveAttribute('open');
    expect(screen.getByRole('combobox', { name: 'Disease onset' })).toBeVisible();
    const choice = within(systems).getAllByRole('button')[0];
    act(() => { fireEvent.click(choice); });
    act(() => { fireEvent.click(filter); });
    act(() => { fireEvent.click(choice); });
    expect(filter).toBeDisabled();
    expect(filter).not.toBeChecked();
    await screen.findByRole('img', { name: /Adult tissue expression/ }, { timeout: 8000 });
    expect(screen.getByText('20 of 54 records shown.')).toBeInTheDocument();
  });
  it('uses pediatric availability in the finding and rail without empty exploration controls', async () => {
    const f = contextWorkspaceFixture('Pediatric unavailable'); store.setState(f.state);
    fetchWithAuth.mockResolvedValue({ ok: true, json: async () => f.state.developmentalContexts!.SOD1.data });
    render(<Harness result={f.result} />);
    fireEvent.click(screen.getByRole('button', { name: 'Go expression' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Pediatric RNA' }));
    await waitFor(() => expect(screen.getByTestId('expression-finding')).toHaveTextContent('Pediatric measurements are not available here'));
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Sampled age cohort' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Linear TPM scale/)).not.toBeInTheDocument();
    // The trace is shown flat in the rail, not behind a fold.
    expect(screen.queryByText('Review context and reading')).not.toBeInTheDocument();
    // The ACMG boundary is stated once, as the trace's last step; the method notes are flat too.
    expect(screen.getAllByText('No ACMG criterion is added or changed.')).toHaveLength(1);
    expect(screen.queryByText('How the reading is made')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('context-trace')).toHaveTextContent('Pediatric measurements are not available here'));
    expect(screen.getByTestId('context-trace')).not.toHaveTextContent('Highest in');
  });
  it('opens the matching view from a species coverage count, filtered to that species, keeping one-to-many records', () => {
    render(<Harness result={contextWorkspaceFixture().result} />);
    fireEvent.click(screen.getByRole('button', { name: 'Go species' }));
    // The overview holds the coverage chart only; the records live in the source views, not twice.
    expect(screen.queryByRole('region', { name: 'Explore source readings' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Zebrafish: 2 Alliance orthologs' }));
    expect(screen.getByRole('tab', { name: 'Orthology & screens' })).toHaveAttribute('aria-selected', 'true');
    const card = within(screen.getByTestId('model-organisms-card'));
    expect(card.getByRole('searchbox')).toHaveValue('NCBITaxon:7955');
    const pins = within(card.getByRole('region', { name: 'Orthologs in model organisms' })).getAllByRole('button');
    expect(pins.map(b => b.textContent)).toEqual(['sod1a', 'sod1b']);
    fireEvent.click(pins[0]);
    const pinned = screen.getByRole('region', { name: 'Selected evidence reading' }).textContent;
    expect(pinned).toContain('ZFIN:1');
    fireEvent.click(screen.getByRole('tab', { name: 'Species explorer' }));
    fireEvent.click(screen.getByRole('button', { name: 'Mouse: 1 Ensembl alignment' }));
    expect(screen.getByRole('tab', { name: 'Protein alignments' })).toHaveAttribute('aria-selected', 'true');
    expect(within(screen.getByRole('region', { name: 'Residue aligned in each ortholog' })).getAllByRole('row')).toHaveLength(2);
    expect(screen.getByRole('region', { name: 'Selected evidence reading' }).textContent).toBe(pinned);
  });
  it('pins an adult tissue with the real chart keyboard interaction and preserves its exact zero in records', async () => {
    render(<Harness result={contextWorkspaceFixture().result} />);
    fireEvent.click(screen.getByRole('button', { name: 'Go expression' }));
    // The chart is a lazy chunk; a 1s default findByRole expires under full-suite CPU load.
    const chart = await screen.findByRole('img', { name: /Adult tissue expression/ }, { timeout: 8000 });
    fireEvent.focus(chart); fireEvent.keyDown(chart, { key: 'Home' }); fireEvent.keyDown(chart, { key: 'Enter' });
    await waitFor(() => expect(within(screen.getByRole('region', { name: 'Selected evidence reading' })).getByRole('button', { name: 'Clear pin' })).toBeInTheDocument());
    // The pinned record is named, not just "a pinned record": substring assertions once passed while the wrong row was pinned.
    expect(within(screen.getByRole('region', { name: 'Selected evidence reading' })).getByRole('heading', { level: 3 })).toHaveTextContent(/Skeletal/i);
    fireEvent.click(screen.getByRole('tab', { name: 'Sampling & coverage' }));
    fireEvent.click(screen.getByRole('button', { name: 'Skeletal muscle' }));
    const inspector = within(screen.getByRole('region', { name: 'Selected evidence reading' }));
    expect(inspector.getByRole('heading', { level: 3 })).toHaveTextContent('Skeletal muscle');
    expect(inspector.getByText('Median TPM (exact)').parentElement).toHaveTextContent(/^Median TPM \(exact\)0$/);
  });
  it('pins an assertion from the matrix and source records, and restores it across navigation', () => {
    const f = contextWorkspaceFixture(); render(<Harness result={f.result} />);
    const matrix = screen.getByRole('region', { name: 'Submitted validity assertion matrix' });
    const columnHeaders = within(matrix).getAllByRole('columnheader').map(h => h.textContent);
    expect(columnHeaders).toEqual(['Submitter', 'Strong', 'Limited', 'Disputed Evidence', 'Evaluated']);
    fireEvent.click(screen.getByRole('button', { name: 'Panel C: Disputed Evidence' }));
    const inspector = () => within(screen.getByRole('region', { name: 'Selected evidence reading' }));
    expect(inspector().getByRole('heading', { name: 'Panel C' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Records' }));
    fireEvent.click(screen.getByRole('button', { name: 'Panel A' }));
    expect(inspector().getByRole('heading', { name: 'Panel A' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Go expression' }));
    fireEvent.click(screen.getByRole('button', { name: 'Go gene' }));
    expect(screen.getByRole('button', { name: 'Records' })).toHaveAttribute('aria-pressed', 'true');
    expect(inspector().getByRole('heading', { name: 'Panel A' })).toBeInTheDocument();
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });
  it('filters tissue records without losing a pin, retains the cohort on navigation, and clears for a new variant', () => {
    const f = contextWorkspaceFixture(); const rendered = render(<Harness result={f.result} />);
    fireEvent.click(screen.getByRole('button', { name: 'Go expression' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Sampling & coverage' }));
    fireEvent.click(screen.getByRole('button', { name: 'Skeletal muscle' }));
    const inspector = within(screen.getByRole('region', { name: 'Selected evidence reading' }));
    expect(inspector.getByRole('heading', { level: 3 })).toHaveTextContent('Skeletal muscle');
    expect(inspector.getByText('Median TPM (exact)').parentElement).toHaveTextContent(/^Median TPM \(exact\)0$/);
    // Search and filters belong to the Tissue explorer; Sampling & coverage follows them.
    fireEvent.click(screen.getByRole('tab', { name: 'Tissue explorer' }));
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Liver' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Sampling & coverage' }));
    expect(screen.getByText(/pinned record is outside this view/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Tissue explorer' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Pediatric RNA' }));
    // The source switch and its filters share one row above the records panel.
    const explorer = () => within(screen.getByRole('region', { name: 'Explore source readings' }));
    const cohort = explorer().getByRole('combobox', { name: 'Sampled age cohort' });
    fireEvent.change(cohort, { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Go species' }));
    fireEvent.click(screen.getByRole('button', { name: 'Go expression' }));
    expect(explorer().getByRole('combobox', { name: 'Sampled age cohort' })).toHaveValue('1');
    const next = contextWorkspaceFixture('New variant'); store.setState(next.state); rendered.rerender(<Harness result={next.result} />);
    expect(screen.getByRole('tab', { name: 'Adult RNA' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('region', { name: 'Selected evidence reading' })).toHaveTextContent('Select a point or source record');
  });
  it('keeps animal source provenance in Species, shows partial annotations, and pins the mapped residue', () => {
    render(<Harness result={contextWorkspaceFixture().result} />);
    fireEvent.click(screen.getByRole('button', { name: 'Go species' }));
    expect(screen.getByText(/no resolved term, so this count is partial/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Protein alignments' }));
    const table = within(screen.getByRole('region', { name: 'Residue aligned in each ortholog' }));
    fireEvent.click(table.getByRole('button', { name: 'Mouse' }));
    expect(screen.getByRole('region', { name: 'Selected evidence reading' })).toHaveTextContent('Q3');
    const sources = within(screen.getByTestId('context-sources'));
    expect(sources.getByText('Ensembl protein alignment')).toBeInTheDocument();
    expect(sources.queryByText('GTEx adult tissues')).not.toBeInTheDocument();
  });
  it('searches, narrows to disease overlap and pins a curated phenotype in its own view', () => {
    render(<Harness result={contextWorkspaceFixture().result} />);
    fireEvent.click(screen.getByRole('button', { name: 'Go species' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Phenotype annotations' }));
    const card = within(screen.getByTestId('model-phenotypes-card'));
    fireEvent.click(card.getByRole('checkbox', { name: 'Disease overlap only' }));
    // Orthologs with no matching phenotype leave the narrowed list; the matching one stays.
    expect(card.queryByText('sod1a')).toBeNull();
    fireEvent.click(card.getByRole('button', { name: 'Illustrative abnormal motor response' }));
    expect(screen.getByRole('region', { name: 'Selected evidence reading' })).toHaveTextContent('MP:0000001');
    fireEvent.click(card.getByRole('checkbox', { name: 'Disease overlap only' }));
    fireEvent.change(card.getByRole('searchbox'), { target: { value: 'zebrafish' } });
    expect(card.queryByText('Illustrative abnormal motor response')).toBeNull();
    expect(card.getByText('sod1a')).toBeInTheDocument();
  });
});

describe('gene-disease review states', () => {
  it('keeps dosage loading, failure, retry and verified absence in sync without blocking disease review', async () => {
    const f = contextWorkspaceFixture();
    f.disease.frames = f.disease.frames.slice(0, 1);
    for (const selection of Object.values(f.state.phenotypeSelections!)) selection.diseaseKey = null;
    f.state.dosageContexts = {};
    store.setState(f.state);
    let finish!: (value: unknown) => void;
    fetchWithAuth.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    render(<Harness result={f.result} />);
    const dosage = () => within(screen.getByTestId('dosage-card'));
    const source = () => within(screen.getByTestId('context-sources')).getByText('ClinGen dosage').closest('details')!;
    expect(dosage().getByRole('status')).toHaveTextContent('Running');
    expect(source()).toHaveTextContent('Running');
    expect(source()).not.toHaveTextContent('No result');
    fireEvent.click(screen.getByRole('button', { name: 'Review this disease' }));
    expect(screen.getByRole('region', { name: 'Submitted validity assertion matrix' })).toBeInTheDocument();
    await act(async () => finish({ ok: true, json: async () => ({ gene: 'SOD1', status: 'error', record: null, provenance: null, message: 'ClinGen dosage request timed out.' }) }));
    expect(source()).toHaveTextContent('Provider error');
    fireEvent.click(screen.getByRole('tab', { name: 'Dosage' }));
    expect(dosage().getByRole('status')).toHaveTextContent('timed out');
    fireEvent.click(dosage().getByRole('button', { name: 'Try again' }));
    expect(dosage().getByRole('status')).toHaveTextContent('Running');
    expect(source()).toHaveTextContent('Running');
    expect(dosage().queryByRole('button')).not.toBeInTheDocument();
    await act(async () => finish({ ok: true, json: async () => ({ gene: 'SOD1', status: 'not-found', record: null,
      provenance: { ...f.disease.provenance!, source: 'ClinGen dosage sensitivity' },
      message: 'No curation for SOD1 in the complete source table. This does not mean copy-number changes are tolerated.' }) }));
    expect(dosage().getByRole('status')).toHaveTextContent('No result');
    expect(dosage().getByText(/Source table retrieved/)).toBeInTheDocument();
    expect(source()).toHaveTextContent('No result');
    expect(source()).not.toHaveTextContent('Provider error');
    expect(dosage().queryByRole('button')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Validity' }));
    expect(screen.getByRole('region', { name: 'Submitted validity assertion matrix' })).toBeInTheDocument();
    expect(fetchWithAuth).toHaveBeenCalledTimes(2);
  });
  it('keeps category and presentation independent and scopes each finding to its evidence', () => {
    render(<Harness result={contextWorkspaceFixture('Differing assertions').result} />);
    const tabs = screen.getByRole('tablist', { name: 'Gene–disease evidence' });
    expect(within(tabs).getAllByRole('tab').map(t => t.firstChild?.textContent)).toEqual(['Validity', 'Dosage', 'Mechanism', 'Variant context']);
    fireEvent.click(screen.getByRole('button', { name: 'Records' }));
    expect(screen.getByRole('tab', { name: 'Validity' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByTestId('dosage-card')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Dosage' }));
    expect(screen.queryByTestId('gene-disease-finding')).not.toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Validity presentation' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Mechanism' }));
    expect(screen.getByRole('heading', { name: 'Disease mechanism' })).toBeInTheDocument();
    expect(screen.queryByTestId('dosage-card')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Variant context' }));
    expect(screen.getByTestId('variant-locus-card')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Validity' }));
    expect(screen.getByRole('button', { name: 'Records' })).toHaveAttribute('aria-pressed', 'true');
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });
  it('names the single disease before explicit selection, preserving gene-level dosage', () => {
    const f = contextWorkspaceFixture();
    f.disease.frames = f.disease.frames.slice(0, 1);
    for (const selection of Object.values(f.state.phenotypeSelections!)) selection.diseaseKey = null;
    store.setState(f.state);
    render(<Harness result={f.result} />);
    const choice = within(screen.getByRole('region', { name: 'Disease context' }));
    expect(choice.getByRole('heading', { name: f.disease.frames[0].label })).toBeInTheDocument();
    expect(choice.getByText(/Autosomal dominant/)).toBeInTheDocument();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    expect(screen.getByTestId('dosage-card')).toBeInTheDocument();
    fireEvent.click(choice.getByRole('button', { name: 'Review this disease' }));
    expect(screen.getByRole('tab', { name: 'Validity' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('combobox', { name: 'Review SOD1 for' })).toHaveTextContent(f.disease.frames[0].label);
    expect(screen.getByRole('tab', { name: 'Validity' })).toHaveFocus();
    fireEvent.click(screen.getByRole('tab', { name: 'Variant context' }));
    fireEvent.click(screen.getByRole('combobox', { name: 'Review SOD1 for' }));
    fireEvent.click(screen.getByRole('option', { name: 'Choose a disease and inheritance' }));
    fireEvent.click(screen.getByRole('button', { name: 'Review this disease' }));
    expect(screen.getByRole('tab', { name: 'Validity' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Validity' })).toHaveFocus();
  });
  it('offers one source entry per provider and pins a submitter idempotently', () => {
    render(<Harness result={contextWorkspaceFixture().result} />);
    const sources = within(screen.getByTestId('context-sources'));
    for (const name of ['GenCC validity', 'Gene2Phenotype mechanism', 'ClinGen dosage']) {
      expect(sources.getAllByText(name)).toHaveLength(1);
    }
    expect(sources.queryByText('Read')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Review overview' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Panel A' }));
    fireEvent.click(screen.getByRole('button', { name: 'Panel A' }));
    expect(screen.getByRole('button', { name: 'Panel A' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Panel A' }).closest('tr')).toHaveAttribute('data-selected', 'true');
    expect(screen.queryByRole('heading', { name: 'Review overview' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear pin' }));
    expect(screen.getByRole('heading', { name: 'Review overview' })).toBeInTheDocument();
  });
  it('keeps a pin in the inspector on the other Gene–disease sections without a notice about it', () => {
    render(<Harness result={contextWorkspaceFixture().result} />);
    fireEvent.click(screen.getByRole('button', { name: 'Panel C: Disputed Evidence' }));
    for (const name of ['Dosage', 'Mechanism', 'Variant context']) {
      fireEvent.click(screen.getByRole('tab', { name }));
      expect(screen.queryByText(/remains pinned/)).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Show pinned record' })).not.toBeInTheDocument();
      expect(screen.getByRole('region', { name: 'Selected evidence reading' })).toHaveTextContent('Panel C');
    }
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });
  it('puts a dot on the Dosage tab only when ClinGen scored the gene', () => {
    // Default fixture: no dosage record. Nothing to point to.
    const none = render(<Harness result={contextWorkspaceFixture().result} />);
    expect(screen.getByRole('tab', { name: 'Dosage' })).not.toHaveAttribute('data-marked');
    none.unmount();
    // Scored (haploinsufficiency 3): the Dosage tab says so while another section is open.
    const f = contextWorkspaceFixture('Differing assertions'); store.setState(f.state);
    render(<Harness result={f.result} />);
    expect(screen.getByRole('tab', { name: 'Validity' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Dosage' })).toHaveAccessibleDescription('Holds a finding this view does not show. ClinGen scored this gene’s dosage sensitivity');
    expect(screen.getByRole('tab', { name: 'Dosage' }).querySelector('.workspace-tabs__mark')).not.toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Dosage' }));
    expect(screen.getByRole('tab', { name: 'Dosage' }).querySelector('.workspace-tabs__mark')).toBeNull();
  });
  it('offers disease selection without empty search or record instructions', () => {
    const f = contextWorkspaceFixture();
    for (const selection of Object.values(f.state.phenotypeSelections!)) selection.diseaseKey = null;
    store.setState(f.state);
    render(<Harness result={f.result} />);
    expect(screen.getByRole('combobox', { name: 'Review SOD1 for' })).toHaveTextContent('Choose a disease and inheritance');
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
    expect(screen.queryByText(/records shown/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Tab to a record/)).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Submitted validity assertion matrix' })).not.toBeInTheDocument();
  });
  it('keeps classification reference collapsed and persists explicitly expanded reference material', () => {
    render(<Harness result={contextWorkspaceFixture().result} />);
    expect(screen.queryByRole('group', { name: 'GenCC validity classes' })).not.toBeInTheDocument();
    const trace = screen.getByText('Reference & methods', { selector: 'summary' }).closest('details')!;
    trace.open = true; fireEvent(trace, new Event('toggle'));
    expect(screen.getByRole('group', { name: 'GenCC validity classes' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Go expression' }));
    fireEvent.click(screen.getByRole('button', { name: 'Go gene' }));
    expect(screen.getByRole('group', { name: 'GenCC validity classes' })).toBeInTheDocument();
  });
  it('lists the gene’s curated diseases before any disease is picked', () => {
    const f = contextWorkspaceFixture();
    store.setState({ ...f.state, phenotypeSelections: {} });
    render(<Harness result={f.result} />);
    const list = screen.getByRole('table', { name: 'Diseases curated for SOD1' });
    expect(within(list).getAllByRole('row')).toHaveLength(3);
    expect(within(list).getByRole('cell', { name: 'Strong, Limited, Disputed Evidence' })).toBeInTheDocument();
    // The picker still narrows the tab: choosing a disease opens its validity section.
    fireEvent.click(screen.getByRole('combobox', { name: 'Review SOD1 for' }));
    fireEvent.click(screen.getByRole('option', { name: /Autosomal dominant/ }));
    expect(screen.queryByRole('table', { name: 'Diseases curated for SOD1' })).not.toBeInTheDocument();
    expect(screen.getByTestId('gene-disease-finding')).toBeInTheDocument();
  });
  it('gives Sampling & coverage no controls of its own, so it follows the Tissue explorer selection', () => {
    const f = contextWorkspaceFixture('Dense expression'); store.setState(f.state);
    render(<Harness result={f.result} />);
    fireEvent.click(screen.getByRole('button', { name: 'Go expression' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Sampling & coverage' }));
    const expressionScreen = within(screen.getByTestId('expression-models-screen'));
    expect(expressionScreen.getByRole('columnheader', { name: 'RNA samples' })).toBeInTheDocument();
    expect(expressionScreen.queryByRole('searchbox')).not.toBeInTheDocument();
    expect(expressionScreen.queryByRole('checkbox', { name: 'Selected systems only' })).not.toBeInTheDocument();
    expect(expressionScreen.queryByRole('tablist', { name: 'Evidence sources' })).not.toBeInTheDocument();
  });
  it('names pediatric rows by their age band and states the age caveat once on the screen', async () => {
    const f = contextWorkspaceFixture(); store.setState(f.state);
    render(<Harness result={f.result} />);
    fireEvent.click(screen.getByRole('button', { name: 'Go expression' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Pediatric RNA' }));
    const expressionScreen = within(screen.getByTestId('expression-models-screen'));
    expect(await expressionScreen.findByText(/Brain · Infant \(0 to 2 years\)/, { exact: false }, { timeout: 10000 })).toBeInTheDocument();
    expect(expressionScreen.queryByText(/· cohort \d/)).not.toBeInTheDocument();
    expect(expressionScreen.getAllByText(/independent of disease onset|not disease onset/)).toHaveLength(1);
  });
});
