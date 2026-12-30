import { EvidenceContextPrefetch } from "./components/evidence/EvidenceContextPrefetch";
import { useSidebarShortcut } from "./hooks/useSidebarShortcut";
import React, { useState, useEffect, useCallback, useRef, Suspense } from "react";
import { MotionConfig } from "motion/react";
import useVariantAnalysis from "./useVariantAnalysis";
import { useApiClient } from "./apiClient";
import { useSettings, type SettingsTabId } from "./context/SettingsContext";
import MasterSidebar, { MasterView, clampSidebarWidth } from "./components/MasterSidebar";
import HeaderBar from "./components/HeaderBar";
import VariantHeader from "./components/VariantHeader";
import AppViews from "./components/AppViews";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { normalizeEvidenceTab } from "./components/evidence/types";
import { useRetiredEvidenceTabRedirect } from "./hooks/useRetiredEvidenceTabRedirect";
import { ONBOARDING_STORAGE_KEY, type OnboardingPreset } from "./shared/benchmarkPresets";
import { lazyWithRetry } from "./lib/utils";
import NotificationToastContainer from "./components/NotificationToastContainer";
import { NewVersionBanner } from "./components/NewVersionBanner";
import { useAppStale } from "./hooks/useAppStale";
import { VariantAnalysisProvider } from "./context/VariantAnalysisContext";
import { useVariantAnalysisStore } from "./stores/useVariantAnalysisStore";
import { useDevConsoleActions, useDevConsoleUnreadCount } from "./context/DevConsoleContext";
import { useAppEffects } from "./hooks/useAppEffects";
import { useVariantUrlSync } from "./hooks/useVariantUrlSync";
import { useStaleDataNotice } from "./hooks/useStaleDataNotice";
import { useCredentialUseNotice } from "./hooks/useCredentialUseNotice";
import { invalidateCachedVariant } from "./services/pipeline/variantCache";
import { noteRerun } from "./api/rerunRequests";

let settingsDrawerImport: Promise<typeof import("./components/settings/SettingsDrawer")> | null = null;
const loadSettingsDrawer = () =>
  (settingsDrawerImport ??= import("./components/settings/SettingsDrawer").catch((err) => {
    settingsDrawerImport = null;
    throw err;
  }));

let commandPaletteImport: Promise<typeof import("./components/CommandPalette")> | null = null;
const loadCommandPalette = () =>
  (commandPaletteImport ??= import("./components/CommandPalette").catch((err) => {
    commandPaletteImport = null;
    throw err;
  }));

const loadOnboardingModal = () => import("./components/modals/OnboardingModal");
const loadHowToInspectModal = () => import("./components/modals/HowToInspectModal");

let SettingsDrawerLazy = lazyWithRetry(loadSettingsDrawer, "SettingsDrawer");
let CommandPaletteLazy = lazyWithRetry(loadCommandPalette, "CommandPalette");
let OnboardingModalLazy = lazyWithRetry(loadOnboardingModal, "OnboardingModal");
let HowToInspectModalLazy = lazyWithRetry(loadHowToInspectModal, "HowToInspectModal");

const OVERLAY_SUSPENSE_FALLBACK = (
  <div
    role="status"
    aria-live="polite"
    className="fixed bottom-4 right-4 z-50 pointer-events-none rounded-md border border-cs-border-subtle bg-cs-surface px-3 py-1.5 text-xs text-cs-text-muted shadow-sm"
  >
    Loading…
  </div>
);

function hasCompletedOnboarding(): boolean {
  try {
    return localStorage.getItem(ONBOARDING_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export default function App() {
  const { actions } = useVariantAnalysis();
  const { fetchWithAuth } = useApiClient();
  const appIsStale = useAppStale();
  const { dispatch: consoleDispatch, pushErrorEntry } = useDevConsoleActions();
  const unreadConsoleCount = useDevConsoleUnreadCount();
  const {
    settings,
    updateSetting,
    isDark,
    toggleTheme,
    isSettingsOpen,
    setIsSettingsOpen,
    openSettingsTab
  } = useSettings();

  // Fine-grained Zustand selectors for the App shell to isolate root tree from rapid sub-state changes
  const gene = useVariantAnalysisStore(s => s.gene);
  const variant = useVariantAnalysisStore(s => s.variant);
  const uniprotId = useVariantAnalysisStore(s => s.uniprotId);
  const selectedResidueIndex = useVariantAnalysisStore(s => s.selectedResidueIndex);
  const analysisState = useVariantAnalysisStore(s => s.analysisState);
  const isBiophysicalLoading = useVariantAnalysisStore(s => s.isBiophysicalLoading);
  const isClinicalLoading = useVariantAnalysisStore(s => s.isClinicalLoading);
  const isNarrativeLoading = useVariantAnalysisStore(s => s.isNarrativeLoading);
  const isPocketLoading = useVariantAnalysisStore(s => s.isPocketLoading);
  const isFolding = useVariantAnalysisStore(s => s.isFolding);
  const foldingPhase = useVariantAnalysisStore(s => s.foldingProgress?.phase ?? null);
  const loadingStep = useVariantAnalysisStore(s => s.loadingStep);
  const notifications = useVariantAnalysisStore(s => s.notifications);

  const { removeNotification } = actions;

  /**
   * Re-run requests. Any surface can ask (`requestRerun()` — the Population card, the header's
   * run-state slot); App owns the pipeline, so it answers. The stored bundle is dropped first: the
   * reader is asking because the stored answer is incomplete, and restoring it would be no re-run.
   * `noteRerun` makes the server skip its own saved row for the same reason.
   * The submission is replayed as it was made (`SearchHistoryItem.query`).
   */
  const rerunNonce = useVariantAnalysisStore(s => s.rerunNonce);
  useEffect(() => {
    if (rerunNonce === 0) return;
    const { gene: g, variant: v, uniprotId: u, history, analysisState: st } = useVariantAnalysisStore.getState();
    if (!g || !v) return;
    const prior = history.find(h => h.gene === g && (h.variant === v || h.query === v));
    for (const key of new Set([v, prior?.variant, prior?.query, st.result?.metadata?.variant].filter(Boolean) as string[])) {
      invalidateCachedVariant(g, key);
      noteRerun(g, key);
    }
    actions.handleSelectHistoryItem({
      gene: g,
      variant: prior?.variant ?? v,
      uniprotId: u,
      ...(prior?.query ? { query: prior.query } : {}),
    });
    // Keyed on the request alone: re-running must not be re-triggered by the run it starts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rerunNonce]);

  const [masterView, setMasterView] = useState<MasterView>("search");
  const [metricMode, setMetricMode] = useState<"mean" | "max">("mean");
  // The ribbon width is the Settings value, so a change in either place shows in both at once.
  const windowSize = settings.seqScrollStep || 31;
  const setWindowSize = useCallback((size: number) => updateSetting("seqScrollStep", size), [updateSetting]);
  const [activeEvidenceTab, setActiveEvidenceTabRaw] = useState<string>("clinical");
  const setActiveEvidenceTab = useCallback((tab: string) => setActiveEvidenceTabRaw(normalizeEvidenceTab(tab)), []);
  useRetiredEvidenceTabRedirect(masterView, activeEvidenceTab, setActiveEvidenceTabRaw, setMasterView);
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    /* Corrupt `cs-sidebar-width` entries used to parse to NaN and flow straight
       into the aside's inline style. clampSidebarWidth sends NaN (and any value
       outside the drag range) back to a legal width. */
    try {
      return clampSidebarWidth(parseInt(localStorage.getItem("cs-sidebar-width") ?? "", 10));
    } catch {
      return clampSidebarWidth(NaN);
    }
  });
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem("cs-sidebar-collapsed") === "true";
    } catch {
      return false;
    }
  });
  const [isOffline, setIsOffline] = useState<boolean>(!navigator.onLine);
  const isHowToInspectOpen = useVariantAnalysisStore(s => s.isHowToInspectOpen);
  const setIsHowToInspectOpen = useVariantAnalysisStore(s => s.setIsHowToInspectOpen);
  const [isPaletteOpen, setIsPaletteOpen] = useState(false);
  const [isOnboardingOpen, setIsOnboardingOpen] = useState(false);
  const [hasOpenedSettings, setHasOpenedSettings] = useState(() => isSettingsOpen);
  const [hasOpenedPalette, setHasOpenedPalette] = useState(false);
  const [hasOpenedOnboarding, setHasOpenedOnboarding] = useState(false);
  const [hasOpenedHowToInspect, setHasOpenedHowToInspect] = useState(() => isHowToInspectOpen);
  const [overlayAttempt, setOverlayAttempt] = useState({
    settings: 0,
    palette: 0,
    onboarding: 0,
    howToInspect: 0,
  });
  const prevOverlayOpenRef = useRef({
    settings: isSettingsOpen,
    palette: false,
    onboarding: false,
    howToInspect: isHowToInspectOpen,
  });
  const failedOverlayRef = useRef({
    settings: false,
    palette: false,
    onboarding: false,
    howToInspect: false,
  });

  useEffect(() => {
    const prev = prevOverlayOpenRef.current;
    const openedSettings = isSettingsOpen && !prev.settings;
    const openedPalette = isPaletteOpen && !prev.palette;
    const openedOnboarding = isOnboardingOpen && !prev.onboarding;
    const openedHowToInspect = isHowToInspectOpen && !prev.howToInspect;
    prevOverlayOpenRef.current = {
      settings: isSettingsOpen,
      palette: isPaletteOpen,
      onboarding: isOnboardingOpen,
      howToInspect: isHowToInspectOpen,
    };
    if (!isSettingsOpen || openedSettings) failedOverlayRef.current.settings = false;
    if (!isPaletteOpen || openedPalette) failedOverlayRef.current.palette = false;
    if (!isOnboardingOpen || openedOnboarding) failedOverlayRef.current.onboarding = false;
    if (!isHowToInspectOpen || openedHowToInspect) failedOverlayRef.current.howToInspect = false;

    if (openedSettings || openedPalette || openedOnboarding || openedHowToInspect) {
      setOverlayAttempt((curr) => ({
        settings: curr.settings + (openedSettings ? 1 : 0),
        palette: curr.palette + (openedPalette ? 1 : 0),
        onboarding: curr.onboarding + (openedOnboarding ? 1 : 0),
        howToInspect: curr.howToInspect + (openedHowToInspect ? 1 : 0),
      }));
    }

    if (isSettingsOpen && !hasOpenedSettings && !failedOverlayRef.current.settings) setHasOpenedSettings(true);
    if (isPaletteOpen && !hasOpenedPalette && !failedOverlayRef.current.palette) setHasOpenedPalette(true);
    if (isOnboardingOpen && !hasOpenedOnboarding && !failedOverlayRef.current.onboarding) setHasOpenedOnboarding(true);
    if (isHowToInspectOpen && !hasOpenedHowToInspect && !failedOverlayRef.current.howToInspect) setHasOpenedHowToInspect(true);
  }, [
    isSettingsOpen,
    hasOpenedSettings,
    isPaletteOpen,
    hasOpenedPalette,
    isOnboardingOpen,
    hasOpenedOnboarding,
    isHowToInspectOpen,
    hasOpenedHowToInspect,
  ]);

  useEffect(() => {
    if ("vi" in globalThis || typeof window === "undefined") return;
    const warm = () => {
      void loadSettingsDrawer().catch(() => {});
      void loadCommandPalette().catch(() => {});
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

  const handleSettingsOverlayError = useCallback(
    (error: Error, errorInfo: React.ErrorInfo) => {
      failedOverlayRef.current.settings = true;
      SettingsDrawerLazy = lazyWithRetry(loadSettingsDrawer, "SettingsDrawer");
      setHasOpenedSettings(false);
      setIsSettingsOpen(false);
      pushErrorEntry({
        level: "error",
        source: "component",
        message: `[ErrorBoundary: Settings Drawer] ${error.message}`,
        detail: error.stack,
        meta: { componentStack: errorInfo.componentStack },
      });
    },
    [pushErrorEntry, setIsSettingsOpen],
  );

  const handlePaletteOverlayError = useCallback(
    (error: Error, errorInfo: React.ErrorInfo) => {
      failedOverlayRef.current.palette = true;
      CommandPaletteLazy = lazyWithRetry(loadCommandPalette, "CommandPalette");
      setHasOpenedPalette(false);
      setIsPaletteOpen(false);
      pushErrorEntry({
        level: "error",
        source: "component",
        message: `[ErrorBoundary: Command Palette] ${error.message}`,
        detail: error.stack,
        meta: { componentStack: errorInfo.componentStack },
      });
    },
    [pushErrorEntry],
  );

  const handleOnboardingOverlayError = useCallback(
    (error: Error, errorInfo: React.ErrorInfo) => {
      failedOverlayRef.current.onboarding = true;
      OnboardingModalLazy = lazyWithRetry(loadOnboardingModal, "OnboardingModal");
      setHasOpenedOnboarding(false);
      setIsOnboardingOpen(false);
      pushErrorEntry({
        level: "error",
        source: "component",
        message: `[ErrorBoundary: Onboarding Modal] ${error.message}`,
        detail: error.stack,
        meta: { componentStack: errorInfo.componentStack },
      });
    },
    [pushErrorEntry],
  );

  const handleHowToInspectOverlayError = useCallback(
    (error: Error, errorInfo: React.ErrorInfo) => {
      failedOverlayRef.current.howToInspect = true;
      HowToInspectModalLazy = lazyWithRetry(loadHowToInspectModal, "HowToInspectModal");
      setHasOpenedHowToInspect(false);
      setIsHowToInspectOpen(false);
      pushErrorEntry({
        level: "error",
        source: "component",
        message: `[ErrorBoundary: How to Inspect Modal] ${error.message}`,
        detail: error.stack,
        meta: { componentStack: errorInfo.componentStack },
      });
    },
    [pushErrorEntry, setIsHowToInspectOpen],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector("dialog[open]")) return;
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "k") return;
      /* AltGr reports as ctrl+alt, and Shift is a different chord; neither is this hotkey. */
      if (e.altKey || e.shiftKey) return;

      /* Inside a text field the caret owns the keyboard — except the palette's own input,
         where the chord still lowers it. */
      const target = e.target as HTMLElement | null;
      const typingInField =
        !!target &&
        (target.isContentEditable ||
          target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT");
      if (typingInField && !target.closest("[cmdk-root]")) return;
      if (e.defaultPrevented && !target?.closest("[cmdk-root]")) return;

      e.preventDefault();
      setIsPaletteOpen((prev) => !prev);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  /* The variant chrome — identity in the top bar, context strip under it — appears on every
     analysis view. Not on Search (the page's own form names the variant) or About (app-level chrome,
     where a leftover variant would read as if the guide were about it). */
  const showVariantChrome = Boolean(gene) && masterView !== "search" && masterView !== "about";

  /* First visit: offer the tour once the shell has settled. Only on Search — a shared link that
     opens straight into a result view should show that result, not be pulled away from it. */
  const masterViewRef = useRef(masterView);
  masterViewRef.current = masterView;
  /* Nor over Settings: a reader who arrives with the drawer already open (the first admin lands on
     Team to invite people) is in the middle of a task; the tour stays available from the header. */
  const settingsOpenRef = useRef(isSettingsOpen);
  settingsOpenRef.current = isSettingsOpen;
  useEffect(() => {
    if (hasCompletedOnboarding()) return;
    const timer = window.setTimeout(() => {
      if (masterViewRef.current === "search" && !settingsOpenRef.current) setIsOnboardingOpen(true);
    }, 450);
    return () => window.clearTimeout(timer);
  }, []);

  /* Narrow-viewport drawer mode: below 900px the fixed-width rail + inspector +
     content cannot coexist, so the rail overlays as a drawer (MasterSidebar reads
     isDrawerMode to force the expanded layout and hide the resize handle). */
  const [isNavDrawerOpen, setIsNavDrawerOpen] = useState(false);
  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(
    () => window.matchMedia("(max-width: 899px)").matches
  );
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 899px)");
    const onChange = (e: MediaQueryListEvent) => {
      setIsNarrowViewport(e.matches);
      // Widening demotes the drawer: an open-at-narrow flag must not linger for the
      // next narrowing to restore unexpectedly.
      if (!e.matches) setIsNavDrawerOpen(false);
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  /* Stable identities: the drawer's focus/Escape effect re-arms on every App render
     if these are fresh lambdas (App re-renders on every pipeline tick), and that
     would steal focus back to the active nav row right when the reader tabbed away. */
  const closeNavDrawer = useCallback(() => setIsNavDrawerOpen(false), []);
  const toggleNavDrawer = useCallback(() => setIsNavDrawerOpen((open) => !open), []);

  /* App-level navigation dismisses the drawer. The sidebar closes it after a leaf
     selection itself, keeping it open while a section reveals its pages. */
  const navigate = useCallback(
    (view: MasterView) => {
      setMasterView(view);
      setIsNavDrawerOpen(false);
    },
    []
  );

  /* The tour's stops all live on the Search page, so every entry point (header, palette, About,
     the Search page itself) lands there first. */
  const openTour = useCallback(() => {
    navigate("search");
    setIsOnboardingOpen(true);
  }, [navigate]);

  const handleSelectOnboardingPreset = useCallback(
    (preset: OnboardingPreset) => {
      actions.setGene(preset.gene);
      actions.setVariant(preset.variant);
      actions.setUniprotId(preset.uniprotId);
      actions.setCustomGene(preset.gene);
      actions.setCustomVariant(preset.variant);
      actions.setCustomUniprot(preset.uniprotId);
      actions.setCustomGenomic("");
      navigate("search");
      actions.handleSearchSubmit({ preventDefault: () => {} } as React.FormEvent);
    },
    [actions, navigate]
  );

  /* One toggle for the sidebar button, the palette action and Ctrl/⌘B. On narrow viewports the
     rail is a drawer, so the same intent opens or closes the drawer instead of flipping the
     desktop preference behind the user's back. */
  const toggleSidebar = useCallback(() => {
    if (isNarrowViewport) {
      setIsNavDrawerOpen((open) => !open);
      return;
    }
    setIsSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("cs-sidebar-collapsed", String(next));
      } catch {
        /* persistence is best-effort */
      }
      return next;
    });
  }, [isNarrowViewport]);

  useSidebarShortcut(toggleSidebar);

  // Address bar mirrors the active variant, so the URL is always a working share link.
  useVariantUrlSync();

  // A result that used saved data because a provider is limiting requests says so (WP-I2).
  useStaleDataNotice();
  // After a remote model result: whose token it ran on, or why it did not run (WP-I4).
  useCredentialUseNotice();

  // Keep the Console's session snapshot current so every captured entry says what was on screen.
  useEffect(() => {
    consoleDispatch({
      type: "UPDATE_SESSION_CONTEXT",
      context: { gene, variant, uniprotId, activeView: masterView, online: !isOffline },
    });
  }, [consoleDispatch, gene, variant, uniprotId, masterView, isOffline]);

  // Application side-effects hook
  useAppEffects({
    actions,
    masterView,
    setIsOffline,
    fetchWithAuth,
    consoleDispatch,
    settings
  });

  // Theme-adaptive typography & card styling tokens (L-9: use CSS variable-backed Tailwind utility classes instead of hardcoded hex values)
  const classRoot = "bg-cs-bg text-cs-text-primary" + (isDark ? " dark" : "");
  const classCardHeader = "border-cs-border-subtle";
  const classCardTitle = "text-cs-text-primary";
  const classBorderSec = "border-cs-border-subtle";
  const classTextBody = "text-cs-text-secondary";
  const classTextMute = "text-cs-text-muted";

  return (
    <MotionConfig reducedMotion={settings.reducedMotion ? "always" : "user"}>
      <VariantAnalysisProvider>
        <EvidenceContextPrefetch result={analysisState.result} pendingGene={analysisState.isLoading ? gene : undefined} pendingVariant={variant} pendingUniprotId={uniprotId} />
        <div
          className={`app-shell font-sans select-none antialiased transition-colors duration-200 ${classRoot}`}
          /* The variant strip's block reservation lives in CSS (.app-shell[data-variant-chrome]);
             fixed-height views derive --cs-masthead from it. */
          data-variant-chrome={showVariantChrome ? "true" : undefined}
        >

        {/* ── Resizable and Collapsible Master Sidebar ── */}
        <MasterSidebar
          activeView={masterView}
          onViewChange={setMasterView}
          sidebarWidth={sidebarWidth}
          setSidebarWidth={setSidebarWidth}
          isCollapsed={isSidebarCollapsed}
          onToggleCollapse={toggleSidebar}
          isDrawerMode={isNarrowViewport}
          isDrawerOpen={isNavDrawerOpen}
          onCloseDrawer={closeNavDrawer}
          activeEvidenceTab={activeEvidenceTab}
          onEvidenceTabChange={setActiveEvidenceTab}
          analysisResult={analysisState.result}
          isFolding={isFolding}
          foldingPhase={foldingPhase}
          isBiophysicalLoading={isBiophysicalLoading}
          isClinicalLoading={isClinicalLoading}
          isNarrativeLoading={isNarrativeLoading}
          isPocketLoading={isPocketLoading}
          isLoadingSearch={analysisState.isLoading}
          loadingStep={loadingStep}
          unreadConsoleCount={unreadConsoleCount}
        />

        {/* ── App Main Viewport ── */}
        <div
          className="app-main flex flex-col flex-1 relative overflow-hidden"
          /* While the drawer is open it is the modal (see the aside in MasterSidebar):
             everything behind the scrim is inert — no rogue Tab, no background clicks. */
          inert={isNavDrawerOpen ? true : undefined}
        >

          {/* ── Slim Header Bar with integrated alerts + global chrome actions ── */}
          <HeaderBar
            isOffline={isOffline}
            showNavToggle={isNarrowViewport}
            navDrawerOpen={isNavDrawerOpen}
            onToggleNavDrawer={toggleNavDrawer}
            onOpenPalette={() => setIsPaletteOpen(true)}
            error={analysisState.error}
            onDismissError={() => actions.setAnalysisState((prev: any) => ({ ...prev, error: null }))}
            isDark={isDark}
            onToggleTheme={toggleTheme}
            onOpenSettings={() => setIsSettingsOpen(true)}
            onOpenOnboarding={openTour}
            variant={showVariantChrome ? { gene, variant, uniprotId, analysisResult: analysisState.result } : null}
          />

          {/* ── Variant context strip: gene constraint, notes and the run's state ── */}
          {showVariantChrome && (
            <VariantHeader
              gene={gene}
              variant={variant}
              uniprotId={uniprotId}
              analysisResult={analysisState.result}
              onProvideAllele={() => {
                actions.setCustomGene(gene);
                actions.setShowCustomInputs(true);
                navigate("search");
              }}
            />
          )}

          {/* ── Primary Viewport Screen Router ── */}
          <AppViews
            masterView={masterView}
            setMasterView={navigate}
            actions={actions}
            pushErrorEntry={pushErrorEntry}
            setIsSettingsOpen={setIsSettingsOpen}
            onOpenOnboarding={openTour}
            activeEvidenceTab={activeEvidenceTab}
            setActiveEvidenceTab={setActiveEvidenceTab}
            metricMode={metricMode}
            setMetricMode={setMetricMode}
            windowSize={windowSize}
            setWindowSize={setWindowSize}
            classCardTitle={classCardTitle}
            classCardHeader={classCardHeader}
            classBorderSec={classBorderSec}
            classTextBody={classTextBody}
            classTextMute={classTextMute}
          />

          {/* Settings Drawer Slide-over */}
          {(hasOpenedSettings || isSettingsOpen) && (
            <ErrorBoundary
              key={`settings-drawer-${overlayAttempt.settings}`}
              name="Settings Drawer"
              fallback={<></>}
              onError={handleSettingsOverlayError}
            >
              <Suspense fallback={isSettingsOpen ? OVERLAY_SUSPENSE_FALLBACK : null}>
                <SettingsDrawerLazy
                  onNavigateAbout={() => {
                    setIsSettingsOpen(false);
                    navigate("about");
                  }}
                />
              </Suspense>
            </ErrorBoundary>
          )}

          {/* Command palette (Ctrl+K) — views, tabs, recents, system actions, variant runs */}
          {(hasOpenedPalette || isPaletteOpen) && (
            <ErrorBoundary
              key={`command-palette-${overlayAttempt.palette}`}
              name="Command Palette"
              fallback={<></>}
              onError={handlePaletteOverlayError}
            >
              <Suspense fallback={isPaletteOpen ? OVERLAY_SUSPENSE_FALLBACK : null}>
                <CommandPaletteLazy
                  open={isPaletteOpen}
                  onOpenChange={setIsPaletteOpen}
                  manageGlobalShortcut={false}
                  onViewChange={navigate}
                  activeView={masterView}
                  activeEvidenceTab={activeEvidenceTab}
                  onEvidenceTabChange={(tab) => {
                    setActiveEvidenceTab(tab);
                    navigate("evidence");
                  }}
                  onSelectHistory={actions.handleSelectHistoryItem}
                  onRunQuery={actions.handleSearchSubmit}
                  onOpenOnboarding={openTour}
                  onToggleSidebar={toggleSidebar}
                />
              </Suspense>
            </ErrorBoundary>
          )}

          {/* Workspace Onboarding & API Keys Guide Modal */}
          {(hasOpenedOnboarding || isOnboardingOpen) && (
            <ErrorBoundary
              key={`onboarding-modal-${overlayAttempt.onboarding}`}
              name="Onboarding Modal"
              fallback={<></>}
              onError={handleOnboardingOverlayError}
            >
              <Suspense fallback={isOnboardingOpen ? OVERLAY_SUSPENSE_FALLBACK : null}>
                <OnboardingModalLazy
                  isOpen={isOnboardingOpen}
                  onClose={() => setIsOnboardingOpen(false)}
                  onSelectPreset={handleSelectOnboardingPreset}
                  onOpenSettings={(tab) => openSettingsTab((tab ?? "connections") as SettingsTabId)}
                />
              </Suspense>
            </ErrorBoundary>
          )}

          {/* How to Inspect Modal Popup */}
          {(hasOpenedHowToInspect || isHowToInspectOpen) && (
            <ErrorBoundary
              key={`how-to-inspect-modal-${overlayAttempt.howToInspect}`}
              name="How to Inspect Modal"
              fallback={<></>}
              onError={handleHowToInspectOverlayError}
            >
              <Suspense fallback={isHowToInspectOpen ? OVERLAY_SUSPENSE_FALLBACK : null}>
                <HowToInspectModalLazy
                  isOpen={isHowToInspectOpen}
                  onClose={() => setIsHowToInspectOpen(false)}
                  isDark={isDark}
                  selectedResidueIndex={selectedResidueIndex}
                  gene={gene}
                />
              </Suspense>
            </ErrorBoundary>
          )}

          <NewVersionBanner stale={appIsStale} onReload={() => window.location.reload()} />

          {/* Floating Notifications Toast Container */}
          <NotificationToastContainer
            notifications={notifications}
            isDark={isDark}
            onRemoveNotification={removeNotification}
          />

        </div>{/* end app-main */}
      </div>{/* end app-shell */}
      </VariantAnalysisProvider>
    </MotionConfig>
  );
}
