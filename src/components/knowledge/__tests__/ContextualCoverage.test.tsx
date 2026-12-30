// @vitest-environment jsdom
import { beforeAll, afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import EvidenceDashboardCard from '../../EvidenceDashboardCard';
import { SettingsProvider } from '../../../context/SettingsContext';
import { EvidenceWorkspaceProvider } from '../../evidence/EvidenceWorkspace';
import { EVIDENCE_SUB_ITEMS } from '../../MasterSidebar';
import { EVIDENCE_GUIDES, resolveResearchGuide } from '../../../shared/researchGuides';
import { mechanismWorkspaceFixture } from '../../../test/mechanismWorkspaceFixture';

// The dashboard prefetches Evidence context with the real client; those reads outlive a test, fail in jsdom, and write
// the module-singleton store while the next test renders (a flaky 20 s timeout under full-suite load). A client
// whose requests never settle keeps every slot 'loading': nothing errors, so nothing re-reads. The function is
// hoisted so its identity is stable, which is what keeps the readers' effect from re-running.
const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn(() => new Promise<Response>(() => {})) }));
vi.mock('../../../apiClient', () => ({ useApiClient: () => ({ fetchWithAuth, apiClient: {} }), extractErrorMessage: async () => 'unavailable' }));

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
});
afterEach(cleanup);

describe('rendered contextual coverage', () => {
  it('renders population guidance safely for an unknown saved tab id', async () => {
    const result = mechanismWorkspaceFixture('SOD1');
    render(<SettingsProvider><EvidenceWorkspaceProvider result={result}>
      <EvidenceDashboardCard {...({ analysisState: { result, isLoading: false, error: null }, activeTab: 'unknown-saved-tab' } as any)} />
    </EvidenceWorkspaceProvider></SettingsProvider>);
    const title = resolveResearchGuide(EVIDENCE_GUIDES.clinical)!.title;
    fireEvent.click(screen.getByRole('button', { name: `About ${title}` }));
    expect(await screen.findByRole('dialog', { name: title })).toBeInTheDocument();
  });
  it.each(EVIDENCE_SUB_ITEMS)('$label exposes and opens its own explanation in the real dashboard', async ({ id }) => {
    const result = mechanismWorkspaceFixture('SOD1');
    const title = resolveResearchGuide(EVIDENCE_GUIDES[id])!.title;
    render(<SettingsProvider><EvidenceWorkspaceProvider result={result}>
      <EvidenceDashboardCard {...({ analysisState: { result, isLoading: false, error: null }, activeTab: id } as any)} />
    </EvidenceWorkspaceProvider></SettingsProvider>);
    const trigger = screen.getByRole('button', { name: `About ${title}` });
    fireEvent.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: title });
    expect(within(dialog).getByRole('heading', { name: 'What this cannot tell you' })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Return to workspace' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens every visible contextual and legacy predictor control from source records', async () => {
    const result = mechanismWorkspaceFixture('SOD1');
    const view = render(<SettingsProvider><EvidenceWorkspaceProvider result={result}>
      <EvidenceDashboardCard {...({ analysisState: { result, isLoading: false, error: null }, activeTab: 'predictors' } as any)} />
    </EvidenceWorkspaceProvider></SettingsProvider>);
    fireEvent.click(screen.getByRole('tab', { name: 'Native score scales' }));
    for (const toggle of view.container.querySelectorAll('.prd-group__toggle[aria-expanded="false"]')) fireEvent.click(toggle);
    const triggers = within(view.container).getAllByRole('button').filter(button => /^About /.test(button.getAttribute('aria-label') ?? button.textContent ?? ''));
    expect(triggers.length).toBeGreaterThan(10);
    for (const trigger of triggers) {
      fireEvent.click(trigger);
      const dialog = await screen.findByRole('dialog');
      expect(dialog.textContent).not.toContain('Explanation unavailable');
      fireEvent.click(screen.getByRole('button', { name: 'Close explanation' }));
    }
  });
});
