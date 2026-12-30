import React, { Suspense, useState, useMemo, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { AlertTriangle, Database } from "lucide-react";
import { lazyWithRetry } from "../lib/utils";
import { evidenceTab, isEvidenceTabId } from "../shared/evidenceTabs";
import { ErrorBoundary } from "./ErrorBoundary";
import { EvidenceDashboardCardProps, TabType, normalizeEvidenceTab } from "./evidence/types";
import { ClinicalTab } from "./evidence/ClinicalTab";
import { PredictorsTab } from "./evidence/PredictorsTab";
import { MetricExplanationModal } from "./evidence/MetricExplanationModal";
import { ResearchGuideButton } from './knowledge/ResearchGuideButton';

const loadGeneDiseaseTab = () =>
  import("./evidence/GeneDiseaseTab").then((m) => ({ default: m.GeneDiseaseTab }));
const loadSpeciesModelsTab = () =>
  import("./evidence/SpeciesModelsTab").then((m) => ({ default: m.SpeciesModelsTab }));
const loadExpressionModelsTab = () =>
  import("./evidence/ExpressionModelsTab").then((m) => ({ default: m.ExpressionModelsTab }));
const loadSplicingTab = () =>
  import("./evidence/SplicingTab").then((m) => ({ default: m.SplicingTab }));
const loadStructureTab = () =>
  import("./evidence/StructureTab").then((m) => ({ default: m.StructureTab }));
const loadInterfacesTab = () =>
  import("./evidence/InterfacesTab").then((m) => ({ default: m.InterfacesTab }));
const loadFunctionTab = () =>
  import("./evidence/FunctionInteractionsTabs").then((m) => ({ default: m.FunctionTab }));
const loadAlphaGenomeTab = () =>
  import("./evidence/AlphaGenomeTab").then((m) => ({ default: m.AlphaGenomeTab }));

const LAZY_EVIDENCE_TAB_LOADERS: ReadonlyArray<() => Promise<unknown>> = [
  loadGeneDiseaseTab,
  loadSpeciesModelsTab,
  loadExpressionModelsTab,
  loadSplicingTab,
  loadStructureTab,
  loadInterfacesTab,
  loadFunctionTab,
  loadAlphaGenomeTab,
];

const GeneDiseaseTab = lazyWithRetry(loadGeneDiseaseTab, "GeneDiseaseTab");
const SpeciesModelsTab = lazyWithRetry(loadSpeciesModelsTab, "SpeciesModelsTab");
const ExpressionModelsTab = lazyWithRetry(loadExpressionModelsTab, "ExpressionModelsTab");
const SplicingTab = lazyWithRetry(loadSplicingTab, "SplicingTab");
const StructureTab = lazyWithRetry(loadStructureTab, "StructureTab");
const InterfacesTab = lazyWithRetry(loadInterfacesTab, "InterfacesTab");
const FunctionTab = lazyWithRetry(loadFunctionTab, "FunctionTab");
const AlphaGenomeTab = lazyWithRetry(loadAlphaGenomeTab, "AlphaGenomeTab");

/** evidence-workspace.css stacks the guide button above the title at this viewport width and below. */
const GUIDE_STACKED_BELOW = 650;
/** Panel width under which a button that shares the title row keeps only its icon. */
const GUIDE_ICON_ONLY_BELOW = 900;

function EvidenceDashboardCard(props: EvidenceDashboardCardProps) {
  const {
    isDark,
    classCard,
    classCardHeader,
    classCardTitle,
    classBorderSec,
    classTextBody,
    classTextMute,
    analysisState,
    activeTab: activeTabProp,
    onTabChange,
    isBiophysicalLoading,
    foldingDdG,
    foldingStatus,
    foldingEnergetics,
    computedPocket,
    isPocketLoading,
    pocketError,
    isFolding,
    foldingError,
    structuralDiff,
    metrics,
    onOpenSettings,
    onRetryStructural,
    onRetryPocket,
    onSelectResidue,
    onNavigateToView
  } = props;

  const [localActiveTab, setLocalActiveTab] = useState<TabType>("clinical");
  const requestedTab = activeTabProp ? normalizeEvidenceTab(activeTabProp) : localActiveTab;
  const activeTab = (isEvidenceTabId(requestedTab) ? requestedTab : "clinical") as TabType;
  const activeTabInfo = evidenceTab(activeTab);
  const setActiveTab = useCallback((tab: string) => {
    if (onTabChange) {
      onTabChange(tab);
    } else {
      setLocalActiveTab(tab as TabType);
    }
  }, [onTabChange]);
  const [selectedMetric, setSelectedMetric] = useState<string | null>(null);

  useEffect(() => {
    if ("vi" in globalThis || typeof window === "undefined") return;
    const warm = () => {
      void Promise.allSettled(LAZY_EVIDENCE_TAB_LOADERS.map((load) => load()));
    };
    const win = window as Window & {
      requestIdleCallback?: (callback: () => void) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    if (typeof win.requestIdleCallback === "function") {
      const idleId = win.requestIdleCallback(warm);
      return () => {
        win.cancelIdleCallback?.(idleId);
      };
    }
    const timerId = window.setTimeout(warm, 150);
    return () => window.clearTimeout(timerId);
  }, []);

  const result = analysisState.result;

  /**
   * MUST be called before any conditional return.
   *
   * This was previously declared after the `if (!result)` guard, so the component ran
   * 4 hooks when there was no result and 5 once one arrived. React rejects that with
   * "Rendered more hooks than during the previous render", which the surrounding
   * ErrorBoundary surfaced as a generic "Component Render Failed" card — reachable
   * simply by submitting a query while the evidence view showed its empty state.
   */
  const tabProps = useMemo(() => ({
    isDark,
    classCard,
    classCardHeader,
    classCardTitle,
    classBorderSec,
    classTextBody,
    classTextMute,
    analysisState,
    activeTab,
    onTabChange: setActiveTab,
    isBiophysicalLoading,
    foldingDdG,
    foldingStatus,
    foldingEnergetics,
    computedPocket,
    isPocketLoading,
    pocketError,
    isFolding,
    foldingError,
    structuralDiff,
    metrics,
    onOpenSettings,
    onRetryStructural,
    onRetryPocket,
    onSelectResidue,
    onNavigateToView,
    setSelectedMetric
  }), [
    isDark,
    classCard,
    classCardHeader,
    classCardTitle,
    classBorderSec,
    classTextBody,
    classTextMute,
    analysisState,
    activeTab,
    setActiveTab,
    isBiophysicalLoading,
    foldingDdG,
    foldingStatus,
    foldingEnergetics,
    computedPocket,
    isPocketLoading,
    pocketError,
    isFolding,
    foldingError,
    structuralDiff,
    metrics,
    onOpenSettings,
    onRetryStructural,
    onRetryPocket,
    onSelectResidue,
    onNavigateToView,
    setSelectedMetric
  ]);

  /*
   * The guide button sits in the title row's right-hand column, and each Evidence header gives that room up
   * (evidence-workspace.css). Its width follows the tab's own label, so it is measured on the button and handed
   * to the box that holds it as `--rgd-action-width`, not assumed.
   */
  const actionRef = useRef<HTMLDivElement>(null);
  /*
   * Where the title row is shared with the button (wider than the stacked layout's 650px breakpoint), a narrow
   * panel gives the title less room than its label costs, so the button keeps only its icon. The stacked layout
   * has a row of its own and keeps the label.
   */
  const [compactGuide, setCompactGuide] = useState(false);
  useLayoutEffect(() => {
    const action = actionRef.current;
    const host = action?.parentElement;
    if (!action || !host || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      host.style.setProperty("--rgd-action-width", `${action.offsetWidth}px`);
      const sharesTitleRow = typeof window.matchMedia !== "function" || window.matchMedia(`(min-width: ${GUIDE_STACKED_BELOW + 1}px)`).matches;
      setCompactGuide(sharesTitleRow && host.clientWidth < GUIDE_ICON_ONLY_BELOW);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(action);
    observer.observe(host);
    return () => observer.disconnect();
  }, [result, activeTab]);

  /*
   * The loading and no-result states. They used to print hard-coded progress chips ("Coordinates",
   * "Clinical & Frequencies", "Biophysics") that were never read from the pipeline, in Tailwind
   * palette colours with emoji and pulse loaders, and the no-result state said "Evidence Dashboard
   * Ready · Submit a variant query" even when it was reached because the last query FAILED (the idle
   * empty state in AppViews handles the never-queried case). Both now state only what is known.
   */
  if (!result) {
    if (analysisState.isLoading) {
      return (
        <div className={`${classCard} overflow-hidden flex flex-col`} id="evidence-dashboard-card" aria-busy="true">
          <div className="p-6 flex-1 flex flex-col gap-5 overflow-y-auto">
            <div role="status" className="pop-callout" data-tone="neutral">
              <Database className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>
                Loading evidence. Each tab fills in as its own sources answer; the sidebar marks the tabs still loading.
              </span>
            </div>
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,16rem),1fr))] gap-4" aria-hidden="true">
              {[1, 2, 3].map(i => (
                <div key={i} className="p-4 rounded-xl border border-cs-border bg-cs-surface">
                  <div className="h-2 w-24 rounded mb-4 bg-cs-surface-2" />
                  <div className="space-y-2">
                    <div className="h-7 rounded bg-cs-surface-2" />
                    <div className="h-3 w-3/4 rounded bg-cs-surface-2" />
                    <div className="h-3 w-1/2 rounded bg-cs-surface-2" />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      );
    }

    return (
      <div className={`${classCard} overflow-hidden flex flex-col`} id="evidence-dashboard-card">
        <div className="p-5 flex-1 flex flex-col justify-center text-center py-12">
          <Database className="w-10 h-10 mx-auto stroke-[1.5] mb-2 text-cs-text-muted" aria-hidden="true" />
          <p className="card-title">No evidence to show</p>
          <p className="text-xs max-w-sm mx-auto mt-2 leading-relaxed text-cs-text-secondary">
            {analysisState.error
              ? "The last query did not return an analysis. Run it again, or start a new one from Variant query."
              : "Run a variant query to load the evidence."}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className={`${classCard} overflow-hidden flex flex-col`} id="evidence-dashboard-card">
      {result.isDemoData && (
        <p role="note" className="pop-callout mx-5 mt-4" data-tone="warning">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>Demo data: an example preset, not a live analysis.</span>
        </p>
      )}

      <div className="p-5 flex-1 text-xs overflow-y-auto">
        <div className="rgd-context-action" ref={actionRef}>
          <ResearchGuideButton
            topic={activeTabInfo.guide}
            label={`About ${activeTabInfo.guideTitle}`}
            iconOnly={compactGuide}
          />
        </div>
        {activeTab === "clinical" && <ClinicalTab {...tabProps} />}
        {activeTab === "predictors" && <PredictorsTab {...tabProps} />}
        <ErrorBoundary key={activeTab} name={activeTabInfo.label}>
          <Suspense
            fallback={
              <div role="status" aria-busy="true" className="py-6 text-xs text-cs-text-muted">
                Loading {activeTabInfo.label}…
              </div>
            }
          >
            {activeTab === "gene-disease" && <GeneDiseaseTab {...tabProps} />}
            {activeTab === "expression-models" && <ExpressionModelsTab {...tabProps} />}
            {activeTab === "species-models" && <SpeciesModelsTab {...tabProps} />}
            {activeTab === "alphagenome" && <AlphaGenomeTab {...tabProps} />}
            {activeTab === "structure" && <StructureTab {...tabProps} />}
            {activeTab === "function" && <FunctionTab {...tabProps} />}
            {activeTab === "interfaces" && <InterfacesTab {...tabProps} />}
            {activeTab === "splicing" && <SplicingTab {...tabProps} />}
          </Suspense>
        </ErrorBoundary>

        <MetricExplanationModal
          selectedMetric={selectedMetric}
          setSelectedMetric={setSelectedMetric}
        />
      </div>
    </div>
  );
}

export default React.memo(EvidenceDashboardCard);
