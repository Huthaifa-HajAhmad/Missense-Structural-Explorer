import React, { useState, useEffect, useCallback, useMemo, Suspense } from "react";
import { BookOpen } from "lucide-react";
import { MasterView } from "./MasterSidebar";
import VariantSearchPanel from "./VariantSearchPanel";
import SequenceVisualizer from "./SequenceVisualizer";
import { WorkspaceLayout } from "./ui/WorkspaceLayout";
import { EvidenceWorkspaceProvider } from './evidence/EvidenceWorkspace';
import { WorkspaceSelection } from "./ui/WorkspaceSelection";
import { AnalysisEmptyState, emptyWorkspace } from "./ui/AnalysisEmptyState";
import { isEvidenceTabId } from "../shared/evidenceTabs";
import type { EnergyEngineId } from '../shared/engineStatus';
import { isStructureView, useStructureWorkspace } from "../lib/useStructureWorkspace";
import type { ResidueFocus } from "../shared/residueFocus";
import { landscapeKey } from "../shared/landscapeEvidence";
import { ErrorBoundary } from "./ErrorBoundary";
import type { LiteratureEvidence } from "../shared/literatureEvidence";
import { useVariantAnalysisStore } from "../stores/useVariantAnalysisStore";
import { useSettings } from "../context/SettingsContext";
import { useNarrativeResynthesis } from "../hooks/useNarrativeResynthesis";
import { lazyWithRetry } from "../lib/utils";
import { useReportDraftPersistence } from "./report/useReportDocument";

const MolstarViewerLazy = lazyWithRetry(() => import("./MolstarViewer"), "MolstarViewer");
const LiteratureViewLazy = lazyWithRetry(() => import("./LiteratureView"), "LiteratureView");
const DevConsolePanelLazy = lazyWithRetry(() => import("./DevConsolePanel"), "DevConsolePanel");
const AboutViewLazy = lazyWithRetry(() => import("./AboutView"), "AboutView");
let inspectorImport: Promise<typeof import("./inspector/ViewInspector")> | null = null;
const loadViewInspector = () =>
  (inspectorImport ??= import("./inspector/ViewInspector").catch((err) => {
    inspectorImport = null;
    throw err;
  }));
const waitForInspector = () => loadViewInspector().catch(() => null);

let evidenceDashboardImport: Promise<typeof import("./EvidenceDashboardCard")> | null = null;
const loadEvidenceDashboardCard = () =>
  (evidenceDashboardImport ??= import("./EvidenceDashboardCard").catch((err) => {
    evidenceDashboardImport = null;
    throw err;
  }));

const EvidenceDashboardCardLazy = lazyWithRetry(
  () => Promise.all([loadEvidenceDashboardCard(), waitForInspector()]).then(([m]) => m),
  "EvidenceDashboardCard",
);
const EnergeticsViewLazy = lazyWithRetry(
  () => Promise.all([import("./EnergeticsView"), waitForInspector()]).then(([m]) => m),
  "EnergeticsView",
);
const ClinicalInsightsCardLazy = lazyWithRetry(
  () => Promise.all([import("./ClinicalInsightsCard"), waitForInspector()]).then(([m]) => m),
  "ClinicalInsightsCard",
);
const ClinicalReportBarLazy = lazyWithRetry(
  () => Promise.all([import("./ClinicalReportBar"), waitForInspector()]).then(([m]) => m),
  "ClinicalReportBar",
);
const ViewInspectorLazy = lazyWithRetry(loadViewInspector, "ViewInspector");

const VIEW_SUSPENSE_FALLBACK = (
  // Tokens only: matches outer Suspense fallback without Tailwind palette colours.
  <div role="status" className="flex flex-col items-center justify-center h-full gap-3 bg-cs-surface">
    <span className="text-xs text-cs-text-muted">Loading view…</span>
  </div>
);

interface AppViewsProps {
  masterView: MasterView;
  setMasterView: (view: MasterView) => void;
  actions?: any;
  pushErrorEntry: (entry: any) => void;
  setIsSettingsOpen: (open: boolean) => void;
  activeEvidenceTab: string;
  setActiveEvidenceTab: (tab: string) => void;
  metricMode: "mean" | "max";
  setMetricMode: React.Dispatch<React.SetStateAction<"mean" | "max">>;
  windowSize: number;
  setWindowSize: (size: number) => void;
  classCardTitle: string;
  classCardHeader: string;
  classBorderSec: string;
  classTextBody: string;
  classTextMute: string;
  handleSearchSubmit?: (e: React.FormEvent) => void;
  handleSelectHistoryItem?: (item: any) => void;
  handleCopyReport?: () => Promise<void>;
  onOpenOnboarding?: () => void;
}

export function AppViews({
  masterView,
  setMasterView,
  actions,
  pushErrorEntry,
  setIsSettingsOpen,
  onOpenOnboarding,
  activeEvidenceTab,
  setActiveEvidenceTab,
  metricMode,
  setMetricMode,
  windowSize,
  setWindowSize,
  classCardTitle,
  classCardHeader,
  classBorderSec,
  classTextBody,
  classTextMute,
  handleSearchSubmit: propsHandleSearchSubmit,
  handleSelectHistoryItem: propsHandleSelectHistoryItem,
  handleCopyReport: propsHandleCopyReport
}: AppViewsProps) {
  const { isDark, settings } = useSettings();

  // Fine-grained Zustand store subscriptions
  const gene = useVariantAnalysisStore(s => s.gene);
  const variant = useVariantAnalysisStore(s => s.variant);
  const uniprotId = useVariantAnalysisStore(s => s.uniprotId);
  const selectedResidueIndex = useVariantAnalysisStore(s => s.selectedResidueIndex);
  const history = useVariantAnalysisStore(s => s.history);
  const analysisState = useVariantAnalysisStore(s => s.analysisState);
  const foldingDdG = useVariantAnalysisStore(s => s.foldingDdG);
  const foldingStatus = useVariantAnalysisStore(s => s.foldingStatus);
  const foldingEnergetics = useVariantAnalysisStore(s => s.foldingEnergetics);
  const thermompnnStatus = useVariantAnalysisStore(s => s.thermompnnStatus) as "pending" | "unavailable" | "done" | "error" | "busy" | null;
  const thermompnnError = useVariantAnalysisStore(s => s.thermompnnError);
  const computedPocket = useVariantAnalysisStore(s => s.computedPocket);
  const isPocketLoading = useVariantAnalysisStore(s => s.isPocketLoading);
  const pocketError = useVariantAnalysisStore(s => s.pocketError);
  const disruptionPredictor = useVariantAnalysisStore(s => s.disruptionPredictor);
  const isFolding = useVariantAnalysisStore(s => s.isFolding);
  const storeFoldingProgress = useVariantAnalysisStore(s => s.foldingProgress);
  const foldingError = useVariantAnalysisStore(s => s.foldingError);
  const structuralDiff = useVariantAnalysisStore(s => s.structuralDiff);
  const isBiophysicalLoading = useVariantAnalysisStore(s => s.isBiophysicalLoading);
  const isClinicalLoading = useVariantAnalysisStore(s => s.isClinicalLoading);
  const isNarrativeLoading = useVariantAnalysisStore(s => s.isNarrativeLoading);
  const copied = useVariantAnalysisStore(s => s.copied);
  const loadingStep = useVariantAnalysisStore(s => s.loadingStep);
  const pdbText = useVariantAnalysisStore(s => s.pdbText);
  const customPdbUrl = useVariantAnalysisStore(s => s.customPdbUrl);
  const foldxMetrics = useVariantAnalysisStore(s => s.foldxMetrics);

  const energyQueryKey = JSON.stringify([gene, variant, uniprotId]);
  const [energySelection, setEnergySelection] = useState<{ query: string; engine: EnergyEngineId | null } | null>(null);
  const selectedEnergyEngine = energySelection?.query === energyQueryKey ? energySelection.engine : null;
  const selectEnergyEngine = useCallback((engine: EnergyEngineId | null) => setEnergySelection({ query: energyQueryKey, engine }), [energyQueryKey]);
  // The author's Report draft follows the variant, so papers pinned on the Literature tab are kept.
  useReportDraftPersistence(gene, uniprotId, variant);

  const setSelectedResidueIndex = actions?.setSelectedResidueIndex ?? useVariantAnalysisStore.getState().setSelectedResidueIndex;
  const setViewMode = actions?.setViewMode ?? useVariantAnalysisStore.getState().setViewMode;
  const clearHistory = actions?.clearHistory ?? useVariantAnalysisStore.getState().clearHistory;
  const setCustomPdbUrl = actions?.setCustomPdbUrl ?? useVariantAnalysisStore.getState().setCustomPdbUrl;

  const handleSelectHistoryItem = propsHandleSelectHistoryItem || actions?.handleSelectHistoryItem;
  const handleSearchSubmit = propsHandleSearchSubmit || actions?.handleSearchSubmit;
  const handleCopyReport = propsHandleCopyReport || actions?.handleCopyReport;

  // The 3D workspace: what its canvas and rail draw. Its coordinates are read only once a 3D view has
  // been opened; `isStructureActive` covers the first render of that view, before the state below is set.
  const isStructureActive = isStructureView(masterView);
  const hasStructureContext = Boolean(analysisState.result || customPdbUrl || pdbText);
  const [hasEverMountedStructure, setHasEverMountedStructure] = useState(isStructureActive && hasStructureContext);
  useEffect(() => {
    if (isStructureActive && hasStructureContext && !hasEverMountedStructure) {
      setHasEverMountedStructure(true);
    }
  }, [isStructureActive, hasStructureContext, hasEverMountedStructure]);
  const structure = useStructureWorkspace(masterView, hasEverMountedStructure || isStructureActive);
  const variantPosition = analysisState.result?.metadata?.residueIndex ?? null;

  const [hasVisitedLandscape, setHasVisitedLandscape] = useState(() => masterView === "landscape");
  const [hasVisitedLiterature, setHasVisitedLiterature] = useState(() => masterView === "literature");
  useEffect(() => {
    if (masterView === "landscape" && !hasVisitedLandscape) setHasVisitedLandscape(true);
    if (masterView === "literature" && !hasVisitedLiterature) setHasVisitedLiterature(true);
  }, [masterView, hasVisitedLandscape, hasVisitedLiterature]);
  const landscapeMounted = hasVisitedLandscape || masterView === "landscape";
  const literatureMounted = hasVisitedLiterature || masterView === "literature";

  const [literatureSearchQuery, setLiteratureSearchQuery] = useState("");
  // The Literature view's evidence model — passed to the inspector so its search trace and the
  // citation export describe and serialise exactly what the user sees.
  const [literatureEvidence, setLiteratureEvidence] = useState<LiteratureEvidence | null>(null);
  // Bumped whenever the inspector applies a query: it tells LiteratureView to (re-)execute
  // even when the query text is unchanged, which a plain string prop cannot signal —
  // without this, re-applying after an error was a silent no-op behind a success toast.
  const [literatureSearchVersion, setLiteratureSearchVersion] = useState(0);
  // Stable identity: this is passed through memoised inspector panes, and an inline
  // lambda would defeat their memo on every parent render. The version bump is what
  // lets the inspector re-execute an unchanged query — LiteratureView's effect depends
  // on it, so retry-after-error and repeated applies are never a silent no-op.
  const handleLiteratureSearch = useCallback((q: string) => {
    setLiteratureSearchQuery(q);
    setLiteratureSearchVersion((v) => v + 1);
  }, []);
  useEffect(() => {
    if ("vi" in globalThis || typeof window === "undefined") return;
    const warm = () => {
      void loadEvidenceDashboardCard().catch(() => {});
      void loadViewInspector().catch(() => {});
    };
    if (typeof window.requestIdleCallback === "function") {
      const idleId = window.requestIdleCallback(warm);
      return () => {
        if (typeof window.cancelIdleCallback === "function") {
          window.cancelIdleCallback(idleId);
        }
      };
    }
    const timerId = window.setTimeout(warm, 150);
    return () => window.clearTimeout(timerId);
  }, []);

  const handleSearchSubmitAndOpen = useCallback((e: React.FormEvent) => {
    handleSearchSubmit(e);
  }, [handleSearchSubmit]);

  const handleSelectHistoryItemMemo = useCallback((item: any) => {
    handleSelectHistoryItem(item);
  }, [handleSelectHistoryItem]);

  const handleOpenSettingsMemo = useCallback(() => {
    setIsSettingsOpen(true);
  }, [setIsSettingsOpen]);

  const createErrorHandler = useCallback((boundaryName: string) => {
    return (error: Error, errorInfo: React.ErrorInfo) => {
      pushErrorEntry({
        level: "error",
        source: "component",
        message: `[ErrorBoundary: ${boundaryName}] ${error.message}`,
        detail: error.stack,
        meta: { componentStack: errorInfo.componentStack },
      });
    };
  }, [pushErrorEntry]);

  const handleSearchError = useMemo(() => createErrorHandler("Variant Search"), [createErrorHandler]);
  const handleEvidenceError = useMemo(() => createErrorHandler("Evidence Dashboard"), [createErrorHandler]);
  const handleEnergeticsError = useMemo(() => createErrorHandler("Energetics View"), [createErrorHandler]);
  const handleStructureError = useMemo(() => createErrorHandler("3D Structure"), [createErrorHandler]);
  const handleLandscapeError = useMemo(() => createErrorHandler("Sequence Landscape"), [createErrorHandler]);
  const handleInsightsError = useMemo(() => createErrorHandler("Variant Insights"), [createErrorHandler]);
  const handleReportError = useMemo(() => createErrorHandler("Clinical Report"), [createErrorHandler]);
  const handleLiteratureError = useMemo(() => createErrorHandler("Literature View"), [createErrorHandler]);
  const handleConsoleError = useMemo(() => createErrorHandler("Developer Console"), [createErrorHandler]);
  const handleInspectorError = useMemo(() => createErrorHandler("Inspector Rail"), [createErrorHandler]);

  // The queried residue as the pipeline resolved it; the Landscape target never follows the selection.
  const landscapeMetadata = analysisState.result?.metadata;
  const landscapeTarget = useMemo(
    () =>
      landscapeMetadata
        ? { pos: landscapeMetadata.residueIndex ?? null, wt: landscapeMetadata.wildType ?? null, mut: landscapeMetadata.mutant ?? null }
        : null,
    [landscapeMetadata?.residueIndex, landscapeMetadata?.wildType, landscapeMetadata?.mutant]
  );

  /**
   * A click selects a residue; it no longer rewrites `foldedResidueIndex`. That field is the position
   * FoldX mutated, and the superposition reads it: clicking residue 200 in the variant view used to
   * move the "variant site" — and every site measurement — to residue 200.
   */
  const handleResidueClickMemo = useCallback((idx: number | null) => {
    if (!idx) return;
    const store = useVariantAnalysisStore.getState();
    const key = landscapeKey(gene, variant, uniprotId);
    if (store.landscapeSelection?.pos !== idx || store.landscapeSelection.key !== key) {
      store.setLandscapeSelection({ key, kind: "residue", pos: idx });
      store.setSelectedGenomicVariant(null);
    }
    setSelectedResidueIndex(idx);
  }, [setSelectedResidueIndex, gene, variant, uniprotId]);

  /** An Evidence tab's "View in 3D": the same selection as a click, plus the residues it wants drawn with it. */
  const handleSelectResidueWithFocus = useCallback((idx: number, focus?: ResidueFocus | null) => {
    handleResidueClickMemo(idx);
    if (focus) useVariantAnalysisStore.getState().selectResidueWithFocus(idx, focus);
  }, [handleResidueClickMemo]);

  /** Returns to the queried substitution: same selection kind the Landscape's own "Query" buttons set. */
  const handleReturnToVariant = useCallback(() => {
    if (!variantPosition) return;
    const store = useVariantAnalysisStore.getState();
    store.setHoveredResidueIndex(null);
    const key = landscapeKey(gene, variant, uniprotId);
    store.setLandscapeSelection(
      landscapeTarget?.mut
        ? { key, kind: "substitution", pos: variantPosition, alt: landscapeTarget.mut }
        : { key, kind: "residue", pos: variantPosition },
    );
    store.setSelectedGenomicVariant(null);
    setSelectedResidueIndex(variantPosition);
  }, [variantPosition, landscapeTarget?.mut, setSelectedResidueIndex, gene, variant, uniprotId]);

  /** The clicked button lives in the pane that is about to be hidden; hand focus to the destination. */
  const navigateWorkspace = (view: MasterView) => {
    useVariantAnalysisStore.getState().setHoveredResidueIndex(null);
    setMasterView(view);
    window.requestAnimationFrame(() => document.querySelector<HTMLElement>(view === "landscape"
      ? '.landscape-main [role="tab"][aria-selected="true"]' : '[data-workspace-focus="structure"]')?.focus());
  };

  /**
   * Shared by the main Residue Shifts tab and the inspector's pocket narrative:
   * both surfaces offer the same retry, and both must target the same residue,
   * chain and UniProt accession the pipeline already used.
   */
  const handleRetryPocket = useCallback(() => {
    const resIdx = analysisState.result?.metadata?.residueIndex;
    const targetChain = (analysisState.result?.metadata as any)?.chain || "A";
    const targetUniprot = analysisState.result?.metadata?.uniprotId || uniprotId;
    if (resIdx && actions?.fetchPocketInfo) {
      actions.fetchPocketInfo(pdbText, targetChain, resIdx, targetUniprot);
    }
  }, [analysisState.result, uniprotId, actions, pdbText]);

  /**
   * One re-synthesis path for the whole app.
   *
   * The report view used to own the only implementation, so a reader who met a
   * degraded narrative in the Residue Shifts inspector could see that synthesis had
   * failed but had nothing to do about it. Both surfaces now call the same hook.
   */
  const { resynthesize: handleRetryNarrative } = useNarrativeResynthesis();

  const idleWorkspace = !analysisState.result && !analysisState.isLoading && !analysisState.error
    && !(isStructureActive && (customPdbUrl || pdbText))
    ? emptyWorkspace(masterView, activeEvidenceTab) : null;

  return (
    <main className="app-view flex-1 relative overflow-hidden transition-all duration-300">
      <Suspense fallback={
        // Tokens only: this fallback used Tailwind palette colours (slate/teal) and a spinner.
        <div role="status" className="flex flex-col items-center justify-center h-full gap-3 bg-cs-surface">
          <span className="text-xs text-cs-text-muted">Loading view…</span>
        </div>
      }>
        {idleWorkspace ? <AnalysisEmptyState workspace={idleWorkspace} onSearch={() => {
          setMasterView('search');
          requestAnimationFrame(() => document.querySelector<HTMLInputElement>('.qe__input')?.focus());
        }} /> : <EvidenceWorkspaceProvider result={analysisState.result}>
        <WorkspaceLayout kind={masterView === "insights" || masterView === "literature" ? "review" : masterView === "landscape" ? "landscape" : isStructureActive ? "structure" : masterView === "energetics" ? "energetics" : masterView === "report" ? "report" : masterView === 'evidence' && isEvidenceTabId(activeEvidenceTab) ? 'evidence' : undefined}>
          <div className="data-screen-primary">
            {/* VARIANT QUERY VIEW - high-density structured workspace */}
            {masterView === "search" && (
              <ErrorBoundary
                name="Variant Search"
                onError={handleSearchError}
              >
                <div
                  className="search-workspace"
                >
                  <div className="w-full" style={{ maxWidth: "var(--cs-search-max-width)" }}>
                    <VariantSearchPanel
                      analysisState={analysisState}
                      handleSearchSubmit={handleSearchSubmitAndOpen}
                      gene={gene}
                      variant={variant}
                      uniprotId={uniprotId}
                      history={history}
                      clearHistory={clearHistory}
                      handleSelectHistoryItem={handleSelectHistoryItemMemo}
                      onViewChange={setMasterView}
                    />
                  </div>
                </div>
              </ErrorBoundary>
            )}

            {/* EVIDENCE VIEW */}
            {masterView === "evidence" && (
              <ErrorBoundary
                name="Evidence Dashboard"
                onError={handleEvidenceError}
              >
                <Suspense fallback={VIEW_SUSPENSE_FALLBACK}>
                  <EvidenceDashboardCardLazy
                    isDark={isDark}
                    isBiophysicalLoading={isBiophysicalLoading}
                    classCard="h-full flex flex-col border-0 rounded-none shadow-none"
                    classCardHeader={classCardHeader}
                    classCardTitle={classCardTitle}
                    classBorderSec={classBorderSec}
                    classTextBody={classTextBody}
                    classTextMute={classTextMute}
                    analysisState={analysisState}
                    foldingDdG={foldingDdG}
                    foldingStatus={foldingStatus as "failed" | "success" | "unavailable" | null}
                    foldingEnergetics={foldingEnergetics}
                    computedPocket={computedPocket}
                    isPocketLoading={isPocketLoading}
                    pocketError={pocketError}
                    isFolding={isFolding}
                    foldingError={foldingError}
                    structuralDiff={structuralDiff}
                    activeTab={activeEvidenceTab}
                    onTabChange={setActiveEvidenceTab}
                    metrics={foldxMetrics}
                    onOpenSettings={handleOpenSettingsMemo}
                    onRetryStructural={actions?.retryStructuralAnalysis}
                    onRetryPocket={handleRetryPocket}
                    onSelectResidue={handleSelectResidueWithFocus}
                    onNavigateToView={navigateWorkspace}
                  />
                </Suspense>
              </ErrorBoundary>
            )}

            {/* ENERGETICS VIEW */}
            {masterView === "energetics" && (
              <ErrorBoundary
                name="Energetics View"
                onError={handleEnergeticsError}
              >
                <Suspense fallback={VIEW_SUSPENSE_FALLBACK}>
                  <EnergeticsViewLazy
                    key={energyQueryKey}
                    selectedEngine={selectedEnergyEngine}
                    onSelectEngine={selectEnergyEngine}
                    classCard="h-full flex flex-col border-0 rounded-none shadow-none"
                    analysisResult={analysisState.result}
                    foldingDdG={foldingDdG}
                    foldingStatus={foldingStatus as "failed" | "success" | "unavailable" | null}
                    foldingEnergetics={foldingEnergetics}
                    thermompnnStatus={thermompnnStatus}
                    thermompnnError={thermompnnError}
                    disruptionPredictor={disruptionPredictor}
                    isFolding={isFolding}
                    foldingProgress={storeFoldingProgress}
                    foldingError={foldingError}
                    structuralDiff={structuralDiff}
                    packingMetrics={foldxMetrics}
                  />
                </Suspense>
              </ErrorBoundary>
            )}

            {/* STRUCTURE VIEW — deferred mount on first open, then kept in DOM to preserve Molstar WebGL context */}
            <div
              className="structure-main h-full w-full flex flex-col min-h-0"
              onMouseLeave={() => useVariantAnalysisStore.getState().setHoveredResidueIndex(null)}
              style={{ display: isStructureActive ? "flex" : "none" }}
            >
              <header className="structure-workspace__header">
                <div className="structure-workspace__title-row">
                  <div className="workspace-heading"><h2 className="screen-title" tabIndex={-1} data-workspace-focus="structure">3D structure</h2><p>Inspect the selected residue in its structural context.</p></div>
                  <button type="button" className="rgd-trigger" aria-label="Guide: how to read this view" onClick={() => useVariantAnalysisStore.getState().setIsHowToInspectOpen(true)}>
                    <BookOpen size={16} aria-hidden="true" /><span>Guide</span>
                  </button>
                </div>
              </header>
              <div className="structure-workspace__canvas flex-1 min-h-0 relative">
                {hasEverMountedStructure && hasStructureContext && (
                  <ErrorBoundary
                    name="3D Structure"
                    onError={handleStructureError}
                  >
                    <Suspense fallback={
                      <div className="flex flex-col items-center justify-center h-full gap-3">
                        <div className="w-6 h-6 border-2 border-t-transparent rounded-full animate-spin" style={{ borderColor: "var(--cs-accent-clay)", borderTopColor: "transparent" }} />
                        <span className="text-xs font-mono" style={{ color: "var(--cs-text-muted)" }}>Loading 3D Viewer...</span>
                      </div>
                    }>
                      <MolstarViewerLazy
                        view={structure.view}
                        active={isStructureActive}
                        onResidueClick={handleResidueClickMemo}
                        onReturnToVariant={handleReturnToVariant}
                        onModeChange={setViewMode}
                        onOpenPocketTab={() => {
                          setActiveEvidenceTab("structure");
                          setMasterView("evidence");
                        }}
                        onRetryPocket={handleRetryPocket}
                        heightClass="h-full"
                      />
                    </Suspense>
                  </ErrorBoundary>
                )}
              </div>
            </div>

            {/* LANDSCAPE VIEW — deferred until first visit, then kept mounted to preserve canvas/WebGL state */}
            <div
              className="landscape-main flex flex-col h-full overflow-y-auto w-full"
              style={{ display: masterView === "landscape" ? "flex" : "none" }}
            >
              {landscapeMounted && (
                <>
                  <div className="landscape-workspace__selection">
                    <WorkspaceSelection position={selectedResidueIndex} variantPosition={variantPosition} destination="Inspect in 3D"
                      onNavigate={() => navigateWorkspace("structure_alphafold")}
                      onReset={handleReturnToVariant} />
                  </div>
                  <ErrorBoundary
                    name="Sequence Landscape"
                    onError={handleLandscapeError}
                  >
                    <SequenceVisualizer
                      uniprotId={uniprotId}
                      gene={gene}
                      variant={variant}
                      residueIndex={selectedResidueIndex}
                      targetResidue={landscapeTarget}
                      predictorData={analysisState.result?.predictorData}
                      conservationData={analysisState.result?.conservationData}
                      landscapeData={analysisState.result?.landscapeData}
                      landscapeMeta={analysisState.result?.landscapeMeta}
                      uniprotFeatures={analysisState.result?.uniprotFeatures?.features}
                      metricMode={metricMode}
                      setMetricMode={setMetricMode}
                      windowSize={windowSize}
                      setWindowSize={setWindowSize}
                      onResidueClick={handleResidueClickMemo}
                    />
                  </ErrorBoundary>
                </>
              )}
            </div>

            {/*
              INSIGHTS VIEW.

              `onNavigateToView` lets the card's condensed clinical summary send the reader to the
              Report, which owns the full narrative; without it the summary would have to either
              duplicate the narrative or cite a document the reader cannot reach from here.
            */}
            {masterView === "insights" && (
              <ErrorBoundary
                name="Variant Insights"
                onError={handleInsightsError}
              >
                <Suspense fallback={VIEW_SUSPENSE_FALLBACK}>
                  <ClinicalInsightsCardLazy
                    classCard="border-0 rounded-none shadow-none"
                    classCardHeader={classCardHeader}
                    classCardTitle={classCardTitle}
                    analysisState={analysisState}
                    handleCopyReport={handleCopyReport}
                    copied={copied}
                    gene={gene}
                    variant={variant}
                    uniprotId={uniprotId}
                    loadingStep={loadingStep}
                    foldingDdG={foldingDdG}
                    settings={settings}
                    isBiophysicalLoading={isBiophysicalLoading}
                    isClinicalLoading={isClinicalLoading}
                    isNarrativeLoading={isNarrativeLoading}
                    foldingEnergetics={foldingEnergetics}
                    disruptionPredictor={disruptionPredictor}
                    onNavigateToView={setMasterView}
                    onOpenEvidenceTab={(tab) => {
                      setActiveEvidenceTab(tab);
                      setMasterView("evidence");
                    }}
                  />
                </Suspense>
              </ErrorBoundary>
            )}

            {/* REPORT VIEW */}
            {masterView === "report" && (
              <ErrorBoundary
                name="Clinical Report"
                onError={handleReportError}
              >
                <Suspense fallback={VIEW_SUSPENSE_FALLBACK}>
                  <ClinicalReportBarLazy
                    analysisState={analysisState}
                    onNavigateToView={setMasterView}
                    onOpenEvidenceTab={(tab) => {
                      setActiveEvidenceTab(tab);
                      setMasterView("evidence");
                    }}
                  />
                </Suspense>
              </ErrorBoundary>
            )}

            {/* LITERATURE VIEW — deferred until first visit, then kept mounted to avoid re-fetch on tab switch */}
            <div
              className="h-full w-full flex flex-col min-h-0"
              style={{ display: masterView === "literature" ? "flex" : "none" }}
            >
              {literatureMounted && (
                <ErrorBoundary
                  name="Literature View"
                  onError={handleLiteratureError}
                >
                  <Suspense fallback={VIEW_SUSPENSE_FALLBACK}>
                    <LiteratureViewLazy
                      gene={gene}
                      variant={variant}
                      uniprotId={uniprotId ?? undefined}
                      verifiedAliases={analysisState.result?.literatureAliases}
                      searchQuery={literatureSearchQuery}
                      onSearchQueryChange={setLiteratureSearchQuery}
                      onEvidenceChange={setLiteratureEvidence}
                      searchVersion={literatureSearchVersion}
                    />
                  </Suspense>
                </ErrorBoundary>
              )}
            </div>

            {/* DEVELOPER CONSOLE VIEW */}
            {masterView === "console" && (
              <ErrorBoundary
                name="Developer Console"
                onError={handleConsoleError}
              >
                <Suspense fallback={VIEW_SUSPENSE_FALLBACK}>
                  <DevConsolePanelLazy />
                </Suspense>
              </ErrorBoundary>
            )}

            {/* ABOUT VIEW - static guide page; no inspector rail (like Variant query & Console) */}
            {masterView === "about" && (
              <ErrorBoundary
                name="About View"
                onError={createErrorHandler("About View")}
              >
                <Suspense fallback={VIEW_SUSPENSE_FALLBACK}>
                  <AboutViewLazy onOpenOnboarding={onOpenOnboarding} onNavigateToView={setMasterView} />
                </Suspense>
              </ErrorBoundary>
            )}
          </div>

          {/* DYNAMIC CONTEXT & PROVENANCE INSPECTOR (HIDDEN ON SEARCH, CONSOLE & ABOUT VIEWS) */}
          {masterView !== "search" && masterView !== "console" && masterView !== "about" && (
            <ErrorBoundary
              name="Inspector Rail"
              onError={handleInspectorError}
            >
              <Suspense fallback={null}>
                <ViewInspectorLazy
                  selectedEnergyEngine={selectedEnergyEngine}
                  activeView={masterView}
                  structureSelection={structure.railSelection}
                  onViewChange={setMasterView}
                  analysisResult={analysisState.result}
                  isFolding={isFolding}
                  foldingStatus={foldingStatus as any}
                  foldingError={foldingError}
                  foldingDdG={foldingDdG}
                  foldingEnergetics={foldingEnergetics}
                  isBiophysicalLoading={isBiophysicalLoading}
                  isNarrativeLoading={isNarrativeLoading}
                  gene={gene}
                  variant={variant}
                  uniprotId={uniprotId}
                  setCustomPdbUrl={setCustomPdbUrl}
                  thermompnnStatus={thermompnnStatus}
                  thermompnnError={thermompnnError}
                  disruptionPredictor={disruptionPredictor}
                  literatureSearchQuery={literatureSearchQuery}
                  onLiteratureSearch={handleLiteratureSearch}
                  literatureEvidence={literatureEvidence}
                  metricMode={metricMode}
                  setMetricMode={setMetricMode}
                  windowSize={windowSize}
                  setWindowSize={setWindowSize}
                  activeEvidenceTab={activeEvidenceTab}
                  onSelectResidueIndex={setSelectedResidueIndex}
                  computedPocket={computedPocket}
                  isPocketLoading={isPocketLoading}
                  pocketError={pocketError}
                  onRetryPocket={handleRetryPocket}
                  onRetryNarrative={handleRetryNarrative}
                  onReturnToVariant={handleReturnToVariant}
                  onSelectResidue={handleResidueClickMemo}
                />
              </Suspense>
            </ErrorBoundary>
          )}
        </WorkspaceLayout>
        </EvidenceWorkspaceProvider>}
      </Suspense>
    </main>
  );
}

export default React.memo(AppViews);
