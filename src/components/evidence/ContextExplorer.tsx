import React, { Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { contextPage, type ContextReading, type ContextTab } from '../../shared/contextWorkspace';
import { useEvidenceWorkspace } from './EvidenceWorkspace';
import { DGTEX_COHORTS } from '../../shared/developmentalExpression';
import { AssertionMatrix } from './ContextFigures';
import { WorkspaceTabs } from '../ui/WorkspaceTabs';
import { ExpressionRecords } from './expression/ExpressionRecords';
import { validityOrder } from '../../shared/validityClasses';
import { lazyWithRetry } from '../../lib/utils';
import { ErrorBoundary } from '../ErrorBoundary';

const EvidenceComparisonLazy = lazyWithRetry(() => import('./EvidenceComparison'), 'EvidenceComparison');

/** Page size for source records and the expression chart alike; one number, three captions. */
const CX_PAGE_LIMIT = 20;

/** Species & models lists its records in its own views (search and pins included), not here. */
type ExplorerTab = Exclude<ContextTab, 'species-models'>;
const TAB_CONFIG: Record<ExplorerTab, {
  hideControlsWhenEmpty: boolean;
  canRevealPin: boolean;
  searchPlaceholder: string;
  /** The count caption sits beside a leading toolbar control instead of after the filters. */
  captionBeforeControls?: boolean;
  /** The source switch opens the search row instead of taking a row of its own above it. */
  sourcesInToolbar?: boolean;
}> = {
  'gene-disease': {
    hideControlsWhenEmpty: true,
    canRevealPin: true,
    searchPlaceholder: 'Submitter or assertion',
    captionBeforeControls: true,
  },
  'expression-models': {
    hideControlsWhenEmpty: true,
    canRevealPin: true,
    searchPlaceholder: 'Tissue or cohort',
    sourcesInToolbar: true,
  },
};

export function ContextGuide({ children }: { children: React.ReactNode }) {
  return <details className="cx-guide"><summary>How to read this evidence</summary><div>{children}</div></details>;
}

/** Dense secondary tables mount only on demand; the open state survives tab navigation. */
export function ContextDisclosure({ tab, id, title, children }: { tab: ContextTab; id: string; title: string; children: React.ReactNode }) {
  const w = useEvidenceWorkspace(tab);
  const key = `detail:${id}`;
  const open = !w.enabled || w.expanded.includes(key);
  return <details className="ctx-details" open={open} onToggle={e => {
    if (w.enabled && e.currentTarget.open !== open) w.toggleGroup(key);
  }}><summary>{title}</summary>{open && children}</details>;
}

/** Both representations select the same record keys. Bounds are presentation only;
 * searching resets the visible page but never changes the quantitative source domain. */
export function ContextExplorer({ tab, rows, groups, empty, hasReviewSystems = true, onChooseSystems, toolbarStart }: {
  toolbarStart?: React.ReactNode;
  tab: ExplorerTab; rows: ContextReading[]; groups: { id: string; label: string }[]; empty?: React.ReactNode; hasReviewSystems?: boolean; onChooseSystems?: () => void;
}) {
  const w = useEvidenceWorkspace(tab);
  const config = TAB_CONFIG[tab];
  const explorerRef = useRef<HTMLElement>(null);
  const [revealRequested, setRevealRequested] = useState(false);
  const expression = tab === 'expression-models';
  const relevantOnly = w.relevantOnly && (!expression || hasReviewSystems);
  const group = groups.some(g => g.id === w.section) ? w.section : groups[0].id;
  const all = w.expanded.includes(`all:${group}:${w.query}:${w.cohort}:${w.relevantOnly}`);
  const page = useMemo(() => contextPage(rows, { group, query: w.query, cohort: group === 'developmental' ? w.cohort : 'all',
    relevantOnly, limit: all ? Number.MAX_SAFE_INTEGER : CX_PAGE_LIMIT }), [rows, group, w.query, w.cohort, relevantOnly, all]);
  const selected = rows.find(r => r.key === w.selected);
  const levels = useMemo(() => [...new Set(rows.filter(r => r.group === 'validity').map(r => r.valueText))].sort((a, b) => validityOrder(a) - validityOrder(b)), [rows]);
  useEffect(() => {
    if ('vi' in globalThis || typeof window === 'undefined') return;
    const preload = () => {
      void import('./EvidenceComparison').catch(() => {});
    };
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(preload);
      return () => {
        window.cancelIdleCallback?.(id);
      };
    }
    const timer = window.setTimeout(preload, 150);
    return () => {
      window.clearTimeout(timer);
    };
  }, []);

  useLayoutEffect(() => {
    if (!revealRequested) return;
    const target = explorerRef.current?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]');
    if (target) { target.focus(); target.scrollIntoView?.({ block: 'nearest' }); }
    setRevealRequested(false);
  }, [revealRequested]);
  const chart = useMemo(() => {
    const maximum = page.max || 1;
    const ticks = [0, maximum / 4, maximum / 2, maximum * .75, maximum];
    return { rows: page.rows.map(r => ({ ...r, name: r.group === 'developmental' ? `${r.name} · ${DGTEX_COHORTS[r.cohort as keyof typeof DGTEX_COHORTS]}` : r.name })), domain: [0, maximum] as [number, number], ticks,
      tickLabels: ticks.map(t => t === 0 ? '0' : t < .001 ? t.toExponential(1) : String(Number(t.toPrecision(3)))),
      axisLabel: 'Median gene expression (TPM)', summary: 'Descriptive RNA abundance. No expression or pathogenicity threshold is applied.',
      unplottedHeading: 'Not plotted',
      unplottedBody: 'These tissues have no returned gene median. Missing measurements are not zero.',
      emptyCopy: 'No returned tissue values can plot on this axis. Select a tissue to inspect its sampling context.' };
  }, [page]);
  // The Sampling & coverage view has no controls of its own: it follows the source, search and filters chosen on Tissue explorer.
  const followsSelection = expression && w.enabled && !w.comparison;
  const caption = (!config.hideControlsWhenEmpty || page.sourceCount > 0) && <p className="cx-caption" role="status">{page.rows.length} of {page.sourceCount} records shown{page.total !== page.sourceCount ? `; ${page.total} match the filters` : ''}.</p>;
  const sources = groups.length > 1 && !followsSelection && <WorkspaceTabs variant="secondary" id={`${tab}-sources`} label="Evidence sources" tabs={groups} value={group} onChange={section => w.setOptions({ section, query: '', relevantOnly: false })} />;
  const inToolbar = !!config.sourcesInToolbar;
  const toolbar = <div className="cx-record-toolbar">
      {inToolbar && sources}
      {toolbarStart}
      {config.captionBeforeControls && caption}
      {(!config.hideControlsWhenEmpty || page.sourceCount > 0) && !followsSelection && <div className="cx-controls">
        <label>Search records<input type="search" value={w.query} placeholder={config.searchPlaceholder} onChange={e => w.setOptions({ query: e.target.value })} /></label>
        {group === 'developmental' && <label>Sampled age cohort<select value={w.cohort} onChange={e => w.setOptions({ cohort: e.target.value })}><option value="all">All public age cohorts</option>{Object.entries(DGTEX_COHORTS).map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label>}
        {expression && <label className="cx-check"><input type="checkbox" disabled={expression && !hasReviewSystems} checked={relevantOnly} onChange={e => w.setOptions({ relevantOnly: e.target.checked })} />Selected systems only</label>}
        {expression && !hasReviewSystems && onChooseSystems && <button type="button" className="viz-action" onClick={onChooseSystems}>Choose systems</button>}
      </div>}
      {page.total > CX_PAGE_LIMIT && <button type="button" className="viz-action" onClick={() => w.toggleGroup(`all:${group}:${w.query}:${w.cohort}:${w.relevantOnly}`)}>{all ? `Show first ${CX_PAGE_LIMIT}` : `Show all ${page.total} records`}</button>}
      {!config.captionBeforeControls && caption}
      </div>;
  return <section ref={explorerRef} className="cx-explorer" aria-label="Explore source readings">
    {!inToolbar && sources}
    {inToolbar && toolbar}
    <div role={sources ? 'tabpanel' : undefined} id={`${tab}-sources-panel-${group}`} aria-labelledby={sources ? `${tab}-sources-tab-${group}` : undefined}>
      {!inToolbar && toolbar}
      {followsSelection && <p className="cx-caption">Source: {groups.find(g => g.id === group)?.label}, as chosen on Tissue explorer.</p>}
      {group === 'developmental' && page.sourceCount > 0 && <p className="cx-caption">Sampled age is independent of disease onset. Cohorts are descriptive, not a developmental trajectory.</p>}
      {selected && !page.rows.some(r => r.key === selected.key) && <p className="cx-notice">The pinned record is outside this view. Its details remain in the inspector. {config.canRevealPin && <button type="button" className="viz-action" onClick={() => {
        setRevealRequested(true);
        if (expression) w.setView('records');
        w.setOptions({ section: selected.group, query: '', cohort: 'all', relevantOnly: false });
        // Reveal every returned row in that source, including pins beyond the initial bound.
        const expansion = `all:${selected.group}::all:false`;
        if (!w.expanded.includes(expansion)) w.toggleGroup(expansion);
      }}>Show pinned record</button>}</p>}
      {!page.rows.length ? <div className="cx-empty">{page.sourceCount ? 'No records match these display filters. Clear the search or filters to see the source readings.' : empty === null ? null : empty ?? 'No returned readings in this source view. Check the source status below.'}</div>
        : <div className="cx-records" data-testid="context-records">
          {/* Gene–disease renders this only in its comparison view, so its records are always the matrix. */}
          {!expression ? <AssertionMatrix rows={page.rows} levels={levels} selected={w.selected} onSelect={key => w.select(key)} />
          : w.comparison ? (
            <ErrorBoundary
              name="Comparison Chart"
              fallback={
                <div
                  role="alert"
                  className="rounded-2xl border border-cs-border bg-cs-surface px-5 py-4 text-xs text-cs-text-secondary"
                >
                  Comparison figure could not load. Source readings remain available above.
                </div>
              }
            >
              <Suspense fallback={<div role="status" data-comparison-suspending className="text-xs text-cs-text-muted py-4">Loading comparison…</div>}>
                <EvidenceComparisonLazy tab={tab} model={chart} title={group === 'adult' ? 'Adult tissue expression' : 'Pediatric tissue and age cohorts'} description="Compare measured medians within one source. Pin a tissue to inspect the exact value and sampling context." />
              </Suspense>
            </ErrorBoundary>
          )
          : <ExpressionRecords rows={page.rows} selected={w.selected} samplingOnly={w.enabled} />}
        </div>}
    </div>
  </section>;
}
