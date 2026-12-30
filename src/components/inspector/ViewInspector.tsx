import type { StructureSelection } from "../../shared/structureSelection";
import React, { Suspense, useState, useEffect, useCallback, useRef } from "react";
import {
  PanelRightClose,
  PanelRightOpen,
  SlidersHorizontal,
} from "lucide-react";
import { AnalysisResult, EnergeticsData, PocketResult } from "../../types";
import { MasterView } from "../MasterSidebar";
import { NAV_ICONS, SUB_NAV_ICONS, type NavIcon } from "../ui/navIcons";
import { revealInspectorSection, useInspectorFocus } from "../../lib/inspectorFocus";
import { lazyWithRetry } from "../../lib/utils";
import { ErrorBoundary } from "../ErrorBoundary";
import { useVariantAnalysisStore } from "../../stores/useVariantAnalysisStore";

import EvidenceInspector from "./EvidenceInspector";
import { findEvidenceTab } from "../../shared/evidenceTabs";
import { normalizeEvidenceTab } from "../evidence/types";
import EnergeticsInspector from "./EnergeticsInspector";
import type { EnergyEngineId } from '../../shared/engineStatus';
import InsightsInspector from "./InsightsInspector";
import LiteratureInspector from "./LiteratureInspector";
import type { LiteratureEvidence } from "../../shared/literatureEvidence";
import ReportInspector from "./ReportInspector";
import ConstraintInspector from "./ConstraintInspector";
import { constraintSourceLabel } from "../header/constraintMetrics";
import { focusConstraintChip } from "../header/constraintFocus";

const loadStructureInspector = () => import("./StructureInspector");
const loadLandscapeInspector = () => import("./LandscapeInspector");

const LAZY_VIEW_INSPECTOR_LOADERS: ReadonlyArray<() => Promise<unknown>> = [
  loadStructureInspector,
  loadLandscapeInspector,
];

const StructureInspector = lazyWithRetry(loadStructureInspector, "StructureInspector");
const LandscapeInspector = lazyWithRetry(loadLandscapeInspector, "LandscapeInspector");

const INSPECTOR_SUSPENSE_FALLBACK = (
  <div role="status" aria-busy="true" data-inspector-suspending className="py-4 text-xs text-cs-text-muted">
    Loading inspector…
  </div>
);

export interface ViewInspectorProps {
  selectedEnergyEngine?: EnergyEngineId | null;
  onClearEnergyEngine?: () => void;
  structureSelection?: StructureSelection;
  activeView: MasterView;
  onViewChange: (view: MasterView) => void;
  analysisResult: AnalysisResult | null;
  isFolding: boolean;
  foldingStatus?: "failed" | "success" | "unavailable" | null;
  foldingError?: string | null;
  foldingDdG?: number | null;
  foldingEnergetics?: EnergeticsData | null;
  isBiophysicalLoading: boolean;
  isNarrativeLoading?: boolean;
  gene: string;
  variant: string;
  uniprotId?: string;
  setCustomPdbUrl?: (url: string | null) => void;
  thermompnnStatus?: "pending" | "unavailable" | "done" | "error" | "busy" | null;
  thermompnnError?: string | null;
  disruptionPredictor?: { plddt?: number | null } | null;
  literatureSearchQuery?: string;
  onLiteratureSearch?: (query: string) => void;
  /** The Literature view's evidence model (filters applied): the rail traces and exports from it. */
  literatureEvidence?: LiteratureEvidence | null;
  metricMode?: "mean" | "max";
  setMetricMode?: (mode: "mean" | "max") => void;
  windowSize?: number;
  setWindowSize?: (size: number) => void;
  activeEvidenceTab?: string;
  onSelectResidueIndex?: (idx: number) => void;
  /** P2Rank output backing the Residue Shifts inspector's cavity narrative. */
  computedPocket?: PocketResult | null;
  isPocketLoading?: boolean;
  pocketError?: string | null;
  onRetryPocket?: () => void | Promise<void>;
  /** Re-runs AI narrative synthesis for the current variant. */
  onRetryNarrative?: () => void | Promise<void>;
  /** Returns selection to the queried substitution across both 3D and Landscape stores. */
  onReturnToVariant?: () => void;
  /** Selects a residue the way a click on the structure does (3D and Landscape together). */
  onSelectResidue?: (position: number) => void;
}

const VIEW_TITLES: Record<MasterView, { title: string; subtitle: string }> = {
  search: { title: "Variant Workspace", subtitle: "Query & History" },
  evidence: { title: "Evidence Lineage", subtitle: "Genomic & Database Provenance" },
  /*
   * Named for the view, not for a model: "AlphaFold Inspector · Full-Length 3D Model" stayed on screen
   * over a FoldX variant built on a crystal template. The rail itself names what is on the canvas.
   */
  structure: { title: "3D structure", subtitle: "Coordinates, comparison & provenance" },
  structure_alphafold: { title: "3D structure · AlphaFold2 view", subtitle: "AlphaFold model, FoldX variant" },
  /* Main renamed `energetics` and `landscape`; the 3D branch renamed the three structure entries.
     Each side's renames are kept. */
  energetics: { title: "Evidence Lineage", subtitle: "How the ΔΔG reading was reached" },
  landscape: { title: "Residue inspector", subtitle: "Selection, scores & provenance" },
  insights: { title: "How this verdict was made", subtitle: "The AI model and the rules used" },
  report: { title: "Report builder", subtitle: "Export, contents & review" },
  literature: { title: "Evidence Lineage", subtitle: "How this list was obtained" },
  console: { title: "Developer Console", subtitle: "Telemetry & Logs" },
  /* The inspector rail is hidden on the About view, but the record is exhaustive
     by type — a programmatic navigation must not render an undefined title. */
  about: { title: "Workspace Guide", subtitle: "Version & Data Sources" },
};

/**
 * The rail names the page the sidebar just marked, so it uses the same glyph: one view, one shape.
 * A lookalike lucide icon here put two near-identical-but-different glyphs for the same page a few
 * hundred pixels apart — and `Layers` for all three structure views, where the rail now shows the
 * cube, the atom and the brain the sidebar shows. `Record<MasterView, …>` keeps it exhaustive.
 */
const VIEW_ICONS: Record<MasterView, NavIcon> = {
  search: NAV_ICONS.query,
  evidence: NAV_ICONS.evidence,
  structure: NAV_ICONS.structure,
  structure_alphafold: SUB_NAV_ICONS.structure_alphafold,
  energetics: NAV_ICONS.energetics,
  landscape: NAV_ICONS.landscape,
  insights: NAV_ICONS.insights,
  report: NAV_ICONS.report,
  literature: NAV_ICONS.literature,
  console: NAV_ICONS.console,
  about: NAV_ICONS.about,
};

/** Panel width bounds. Previously duplicated as literals in the initializer and the drag. */
const INSPECTOR_MIN_WIDTH = 280;
const INSPECTOR_MAX_WIDTH = 540;

/** Reveal retries: short enough to feel instant, long enough to survive a commit. */
const MAX_REVEAL_ATTEMPTS = 6;
const MAX_REVEAL_TICKS = 400;
const REVEAL_RETRY_MS = 16;

export const ViewInspector: React.FC<ViewInspectorProps> = ({
  selectedEnergyEngine = null,
  onClearEnergyEngine,
  structureSelection,
  activeView,
  onViewChange,
  analysisResult,
  isFolding,
  foldingStatus = null,
  foldingError = null,
  foldingDdG = null,
  foldingEnergetics = null,
  isBiophysicalLoading,
  isNarrativeLoading = false,
  gene,
  variant,
  uniprotId = "",
  setCustomPdbUrl,
  thermompnnStatus = null,
  thermompnnError = null,
  disruptionPredictor = null,
  literatureSearchQuery = "",
  onLiteratureSearch,
  literatureEvidence = null,
  metricMode = "mean",
  setMetricMode,
  windowSize = 31,
  setWindowSize,
  activeEvidenceTab,
  onSelectResidueIndex,
  computedPocket = null,
  isPocketLoading = false,
  pocketError = null,
  onRetryPocket,
  onRetryNarrative,
  onReturnToVariant,
  onSelectResidue,
}) => {
  const [isCollapsed, setIsCollapsed] = useState<boolean>(() => {
    return localStorage.getItem("cs-inspector-collapsed") === "true";
  });

  useEffect(() => {
    if ("vi" in globalThis || typeof window === "undefined") return;
    const warm = () => {
      void Promise.allSettled(LAZY_VIEW_INSPECTOR_LOADERS.map((load) => load()));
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

  const isAnalysisLoading = useVariantAnalysisStore(s => s.analysisState.isLoading);

  /**
   * A gene-constraint reading sent here from the context strip borrows the rail from the page
   * (see ConstraintInspector). It is the reader's request, so a collapsed rail opens for it; and
   * it is about the page they were on, so moving to another page or evidence tab gives the rail back.
   */
  const constraintFocus = useVariantAnalysisStore(s => s.constraintFocus);
  const setConstraintFocus = useVariantAnalysisStore(s => s.setConstraintFocus);
  const navKey = `${activeView}|${activeEvidenceTab ?? ""}`;
  const lastNavKeyRef = useRef(navKey);
  useEffect(() => {
    if (lastNavKeyRef.current === navKey) return;
    lastNavKeyRef.current = navKey;
    if (useVariantAnalysisStore.getState().constraintFocus) setConstraintFocus(null);
  }, [navKey, setConstraintFocus]);

  const [inspectorWidth, setInspectorWidth] = useState<number>(() => {
    const saved = localStorage.getItem("cs-inspector-width");
    const parsed = saved ? parseInt(saved, 10) : 320;
    return isNaN(parsed) ? 320 : Math.max(INSPECTOR_MIN_WIDTH, Math.min(INSPECTOR_MAX_WIDTH, parsed));
  });

  /*
   * The width on screen, not the stored preference: container-width CSS can pin or cap the panel
   * (Landscape caps it at 42% and fixes it narrow in small containers), so the handle reports and
   * resizes from what the reader actually sees. The stored value only changes by what they do.
   */
  const asideRef = useRef<HTMLElement | null>(null);
  const [renderedWidth, setRenderedWidth] = useState<number | null>(null);
  useEffect(() => {
    const el = asideRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => setRenderedWidth(Math.round(el.getBoundingClientRect().width));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [isCollapsed]);
  const shownWidth = renderedWidth && renderedWidth > 0 ? renderedWidth : inspectorWidth;

  /** Clamped width setter shared by the mouse drag and the keyboard resize paths. */
  const applyWidth = useCallback((next: number) => {
    const clamped = Math.max(INSPECTOR_MIN_WIDTH, Math.min(INSPECTOR_MAX_WIDTH, next));
    setInspectorWidth(clamped);
    localStorage.setItem("cs-inspector-width", String(clamped));
  }, []);

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      if (isCollapsed) return;
      const startX = e.clientX;
      const startWidth = shownWidth;
      const handleMouseMove = (me: MouseEvent) => {
        // Dragging left (negative dx) increases inspector width on right panel
        applyWidth(startWidth - (me.clientX - startX));
      };
      const handleMouseUp = () => {
        document.removeEventListener("mousemove", handleMouseMove);
        document.removeEventListener("mouseup", handleMouseUp);
        document.body.style.cursor = "";
      };
      document.addEventListener("mousemove", handleMouseMove);
      document.addEventListener("mouseup", handleMouseUp);
      document.body.style.cursor = "col-resize";
    },
    [shownWidth, isCollapsed, applyWidth]
  );

  /**
   * Keyboard equivalent of the drag handle. The panel's narrow end degrades content
   * legibility, so resizing must not be mouse-only.
   */
  const handleSeparatorKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (isCollapsed) return;
      const step = e.shiftKey ? 40 : 10;
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        applyWidth(shownWidth + step); // left edge moves left => wider
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        applyWidth(shownWidth - step);
      } else if (e.key === "Home") {
        e.preventDefault();
        applyWidth(INSPECTOR_MIN_WIDTH);
      } else if (e.key === "End") {
        e.preventDefault();
        applyWidth(INSPECTOR_MAX_WIDTH);
      }
    },
    [shownWidth, isCollapsed, applyWidth]
  );

  const toggleCollapse = () => {
    setIsCollapsed(prev => {
      const next = !prev;
      localStorage.setItem("cs-inspector-collapsed", String(next));
      return next;
    });
  };

  /** Scroll container for the inspector body, used to reveal focused sections. */
  const bodyRef = useRef<HTMLDivElement>(null);
  /** Pending reveal retry, so it can be cancelled on unmount. */
  const revealTimerRef = useRef<number | null>(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (revealTimerRef.current !== null) {
        window.clearTimeout(revealTimerRef.current);
        revealTimerRef.current = null;
      }
    };
  }, []);

  /**
   * Reveal a section on request from a main-column surface.
   *
   * A collapsed inspector mounts its body only after the state update commits, so
   * the first lookup can legitimately miss and the reveal is retried on a short
   * timer. Three properties this needs and previously lacked:
   *
   *   - **Cancellable.** The pending retry is held in a ref and cleared on
   *     unmount, so it cannot move focus on behalf of a component that is gone.
   *   - **Reported.** Exhausting the attempts used to be silent: the button
   *     visibly did nothing and nothing was logged, so the failure was
   *     undiagnosable. It now warns in development.
   *   - **Frame-independent.** The first attempt runs synchronously, which is
   *     already sufficient on the click path (React flushes a discrete event
   *     before returning), so a reveal never depends on a frame callback.
   */
  const handleSectionFocusRequest = useCallback((sectionId: string) => {
    setIsCollapsed(prev => {
      if (!prev) return prev;
      localStorage.setItem("cs-inspector-collapsed", "false");
      return false;
    });

    if (revealTimerRef.current !== null) {
      window.clearTimeout(revealTimerRef.current);
      revealTimerRef.current = null;
    }

    let attempts = 0;
    let ticks = 0;
    const attemptReveal = () => {
      if (!isMountedRef.current) return;
      if (revealInspectorSection(sectionId, bodyRef.current)) return;
      ticks += 1;
      const isSuspending = Boolean(bodyRef.current?.querySelector("[data-inspector-suspending]"));
      if (!isSuspending) {
        attempts += 1;
      }
      if (attempts >= MAX_REVEAL_ATTEMPTS || ticks >= MAX_REVEAL_TICKS) {
        if (import.meta.env.DEV) {
          console.warn(
            `[Inspector] Section "${sectionId}" was requested but never appeared after ${attempts} attempts. ` +
              `Check that the active inspector pane renders that id.`
          );
        }
        return;
      }
      revealTimerRef.current = window.setTimeout(attemptReveal, REVEAL_RETRY_MS);
    };
    attemptReveal();
  }, []);

  useInspectorFocus(handleSectionFocusRequest);

  /**
   * The focus describes a reading of the current result; when the result is cleared (a re-run, a
   * reset) it must not wait and resurface on the next one.
   */
  const hasResult = analysisResult !== null;
  useEffect(() => {
    if (!hasResult && useVariantAnalysisStore.getState().constraintFocus) setConstraintFocus(null);
  }, [hasResult, setConstraintFocus]);

  useEffect(() => {
    if (!constraintFocus) return;
    setIsCollapsed(prev => {
      if (!prev) return prev;
      localStorage.setItem("cs-inspector-collapsed", "false");
      return false;
    });
  }, [constraintFocus]);

  const closeConstraint = useCallback(() => {
    const key = useVariantAnalysisStore.getState().constraintFocus;
    setConstraintFocus(null);
    if (key) focusConstraintChip(key);
  }, [setConstraintFocus]);

  const headerInfo = VIEW_TITLES[activeView] || {
    title: "Inspector Panel",
    subtitle: "Context & Controls",
  };

  /** Evidence tabs override the static subtitle with the active surface. */
  const evidenceSubtitle =
    activeView === "evidence"
      ? findEvidenceTab(normalizeEvidenceTab(activeEvidenceTab || ""))?.subtitle
      : undefined;
  // The FoldX template is named by its PDB entry when it is one, so the 3D rail does not call a crystal template "AlphaFold".
  const prov = foldingEnergetics?.structureProvenance;
  const foldxOnPdb =
    prov && prov.source !== "alphafold" && prov.pdbId
      ? `PDB ${prov.pdbId.toUpperCase()}${prov.chainId ? `:${prov.chainId}` : ""}`
      : null;
  const structureSubtitle = activeView === "structure_alphafold" && foldxOnPdb ? `AlphaFold model · FoldX variant on ${foldxOnPdb}` : headerInfo.subtitle;
  const headerSubtitle = evidenceSubtitle ?? structureSubtitle;
  const pageTitle = activeView === "evidence" && activeEvidenceTab === "gene-disease" ? "Evidence inspector" : headerInfo.title;
  /** While a constraint reading has the rail, the heading names it; Back names the page. */
  const showConstraint = constraintFocus !== null && analysisResult !== null;
  const headerTitle = showConstraint ? "Gene constraint" : pageTitle;
  const headerSubtitleShown = showConstraint ? `${constraintSourceLabel(analysisResult)} · gene-level context` : headerSubtitle;

  const Icon = VIEW_ICONS[activeView] ?? SlidersHorizontal;

  if (isCollapsed) {
    return (
      <aside
        className="w-10 flex-shrink-0 border-l border-cs-border bg-cs-surface flex flex-col items-center py-4 justify-between transition-all duration-200"
        data-workspace-inspector-rail
        aria-label="Collapsed Context Inspector"
      >
        <button
          type="button"
          onClick={toggleCollapse}
          className="p-2 rounded-lg hover:bg-cs-surface-2 text-cs-text-secondary hover:text-cs-accent-clay cursor-pointer transition-colors"
          title="Expand Context Inspector"
          aria-label="Expand Context Inspector"
        >
          <PanelRightOpen className="w-4 h-4" />
        </button>

        <div className="flex flex-col items-center gap-2 py-4">
          <Icon className="w-4 h-4 text-cs-text-muted" />
          <span
            className="inspector-rail-label text-[10px] font-mono uppercase tracking-widest text-cs-text-muted select-none"
          >
            {headerTitle}
          </span>
        </div>

        <div className="w-2 h-2 rounded-full bg-cs-border" />
      </aside>
    );
  }

  return (
    <aside
      ref={asideRef}
      className="relative flex-shrink-0 border-l border-cs-border bg-cs-surface flex flex-col h-full overflow-hidden transition-[width] duration-75"
      style={{ "--inspector-width": `${inspectorWidth}px` } as React.CSSProperties}
      data-workspace-inspector
      data-landscape={activeView === "landscape" || undefined}
      aria-label="Context & Provenance Inspector"
    >
      {/* ── Left-edge resize handle (mouse + keyboard) ── */}
      <div
        onMouseDown={handleMouseDown}
        onKeyDown={handleSeparatorKeyDown}
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize inspector panel"
        aria-valuenow={Math.max(INSPECTOR_MIN_WIDTH, Math.min(INSPECTOR_MAX_WIDTH, shownWidth))}
        aria-valuemin={INSPECTOR_MIN_WIDTH}
        aria-valuemax={INSPECTOR_MAX_WIDTH}
        tabIndex={0}
        className="absolute top-0 left-0 w-1.5 h-full transition-colors hover:bg-cs-border active:bg-cs-accent-clay/30 focus:bg-cs-accent-clay/40 focus:outline-none cursor-col-resize select-none"
        style={{ zIndex: 20 }}
        title="Drag to resize inspector panel (or focus and use arrow keys)"
      />

      {/* ── Inspector Header ── */}
      <div className="inspector-heading px-4 py-3.5 border-b border-cs-border-subtle flex items-center justify-between bg-cs-workbench-header-surface flex-shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <div className="inspector-heading__icon">
            <Icon className="w-4 h-4" />
          </div>
          <div className="flex flex-col min-w-0">
            <span className="font-semibold text-xs text-cs-text-primary truncate">
              {headerTitle}
            </span>
            <span className="text-[10px] text-cs-text-muted truncate font-sans">
              {headerSubtitleShown}
            </span>
          </div>
        </div>

        <button
          type="button"
          onClick={toggleCollapse}
          className="relative cs-tap-44 p-1.5 rounded-lg hover:bg-cs-bg-subtle text-cs-text-secondary hover:text-cs-accent-clay cursor-pointer transition-colors shrink-0"
          title="Collapse Inspector Panel"
          aria-label="Collapse Inspector Panel"
        >
          <PanelRightClose className="w-4 h-4" />
        </button>
      </div>

      {/* ── Dynamic Inspector Sub-view ── */}
      <div ref={bodyRef} className="inspector-body flex-1 overflow-y-auto px-4 pt-4 pb-20 space-y-4" data-inspector-mode={showConstraint ? "gene-constraint" : "page"} tabIndex={0} role="region" aria-label={headerTitle}>
        {showConstraint && (
          <ConstraintInspector
            analysisResult={analysisResult}
            gene={gene}
            variant={variant}
            uniprotId={uniprotId}
            focus={constraintFocus}
            returnLabel={pageTitle}
            onBack={closeConstraint}
          />
        )}

        {!showConstraint && (<>
        {(activeView === "structure" || activeView === "structure_alphafold") && (
          <ErrorBoundary key={activeView} name={headerInfo.title}>
            <Suspense fallback={INSPECTOR_SUSPENSE_FALLBACK}>
              <StructureInspector
                selection={structureSelection}
                setCustomPdbUrl={setCustomPdbUrl}
                onReturnToVariant={onReturnToVariant}
                onSelectResidue={onSelectResidue}
              />
            </Suspense>
          </ErrorBoundary>
        )}

        {activeView === "evidence" && (
          <EvidenceInspector
            analysisResult={analysisResult}
            activeEvidenceTab={activeEvidenceTab}
            isBiophysicalLoading={isBiophysicalLoading}
            computedPocket={computedPocket}
            isPocketLoading={isPocketLoading}
            pocketError={pocketError}
            isNarrativeLoading={isNarrativeLoading}
            onRetryPocket={onRetryPocket}
            onRetryNarrative={onRetryNarrative}
          />
        )}

        {activeView === "energetics" && (
          <EnergeticsInspector
            selectedEngine={selectedEnergyEngine}
            onClearEngine={onClearEnergyEngine}
            analysisResult={analysisResult}
            foldingEnergetics={foldingEnergetics}
            foldingStatus={foldingStatus}
            foldingError={foldingError}
            thermompnnStatus={thermompnnStatus}
            thermompnnError={thermompnnError}
            disruptionPredictor={disruptionPredictor}
            isFolding={isFolding}
            foldingDdG={foldingDdG}
          />
        )}

        {activeView === "landscape" && (
          <ErrorBoundary key={activeView} name={headerInfo.title}>
            <Suspense fallback={INSPECTOR_SUSPENSE_FALLBACK}>
              <LandscapeInspector
                analysisResult={analysisResult}
                metricMode={metricMode}
                setMetricMode={setMetricMode}
                windowSize={windowSize}
                setWindowSize={setWindowSize}
                onSelectResidueIndex={onSelectResidueIndex}
              />
            </Suspense>
          </ErrorBoundary>
        )}

        {activeView === "insights" && (
          <InsightsInspector
            analysisResult={analysisResult}
            isNarrativeLoading={isNarrativeLoading}
            foldingEnergetics={foldingEnergetics}
            foldingDdG={foldingDdG}
            isEvidenceLoading={isBiophysicalLoading || isAnalysisLoading}
          />
        )}

        {activeView === "literature" && (
          <LiteratureInspector
            gene={gene}
            variant={variant}
            searchQuery={literatureSearchQuery}
            onSearch={onLiteratureSearch}
            evidence={literatureEvidence}
          />
        )}

        {activeView === "report" && (
          <ReportInspector
            analysisResult={analysisResult}
            gene={gene}
            variant={variant}
            onRetryNarrative={onRetryNarrative}
            isNarrativeLoading={isNarrativeLoading}
            onNavigateToView={onViewChange}
          />
        )}
        </>)}
      </div>
    </aside>
  );
};

export default React.memo(ViewInspector);
