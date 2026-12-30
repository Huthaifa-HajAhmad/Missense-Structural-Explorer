import { Fragment, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "motion/react";
import {
  ArrowRight,
  Check,
  Database,
  Dna,
  FlaskConical,
  KeyRound,
  LayoutGrid,
  Palette,
  RotateCcw,
  Search,
  SearchX,
  Settings2,
  SlidersHorizontal,
  UserRound,
  Users,
  X
} from "lucide-react";
import { useSettings, SettingsTabId } from "../../context/SettingsContext";
import { AppearanceSection } from "./sections/AppearanceSection";
import { useOptionalAccount } from "../../context/AccountContext";
import { resetLossNote } from "./settingsBackup";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { lazyWithRetry } from "../../lib/utils";
import { ErrorBoundary } from "../ErrorBoundary";

const loadViewportSection = () => import("./sections/ViewportSection");
const loadSequenceSection = () => import("./sections/SequenceSection");
const loadAnalysisSection = () => import("./sections/AnalysisSection");
const loadWorkspaceSection = () => import("./sections/WorkspaceSection");
const loadConnectionsSection = () => import("./sections/ConnectionsSection");
const loadDataStorageSection = () => import("./sections/DataStorageSection");
const loadAccountSection = () => import("./sections/AccountSection");
const loadTeamSection = () => import("./sections/TeamSection");

const ViewportSection = lazyWithRetry(
  () => loadViewportSection().then((m) => ({ default: m.ViewportSection })),
  "ViewportSection"
);
const SequenceSection = lazyWithRetry(
  () => loadSequenceSection().then((m) => ({ default: m.SequenceSection })),
  "SequenceSection"
);
const AnalysisSection = lazyWithRetry(
  () => loadAnalysisSection().then((m) => ({ default: m.AnalysisSection })),
  "AnalysisSection"
);
const WorkspaceSection = lazyWithRetry(
  () => loadWorkspaceSection().then((m) => ({ default: m.WorkspaceSection })),
  "WorkspaceSection"
);
const ConnectionsSection = lazyWithRetry(
  () => loadConnectionsSection().then((m) => ({ default: m.ConnectionsSection })),
  "ConnectionsSection"
);
const DataStorageSection = lazyWithRetry(
  () => loadDataStorageSection().then((m) => ({ default: m.DataStorageSection })),
  "DataStorageSection"
);
const AccountSection = lazyWithRetry(
  () => loadAccountSection().then((m) => ({ default: m.AccountSection })),
  "AccountSection"
);
const TeamSection = lazyWithRetry(
  () => loadTeamSection().then((m) => ({ default: m.TeamSection })),
  "TeamSection"
);

const FOCUSABLE_SELECTOR =
  'a[href], area[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), iframe, object, embed, [tabindex="0"], [contenteditable]';

interface SectionConfig {
  id: SettingsTabId;
  label: string;
  description: string;
  group: "Account" | "Display" | "Workflow" | "System";
  /** Shown only when this returns true; absent = always shown. */
  visible?: (account: { enabled: boolean; isAdmin: boolean }) => boolean;
  icon: React.ComponentType<{ className?: string }>;
  Component: React.ComponentType<{ onNavigateAbout?: () => void }>;
  preload?: () => Promise<unknown>;
}

const SECTIONS: readonly SectionConfig[] = [
  { id: "account", group: "Account", label: "Account", description: "Your profile, where your jobs run, and your password.", icon: UserRound, Component: AccountSection, preload: loadAccountSection, visible: (a) => a.enabled },
  { id: "team", group: "Account", label: "Team", description: "Invite people, reset passwords, and manage access.", icon: Users, Component: TeamSection, preload: loadTeamSection, visible: (a) => a.isAdmin },
  { id: "appearance", group: "Display", label: "Appearance", description: "Theme, accent color, and accessibility.", icon: Palette, Component: AppearanceSection },
  { id: "viewport", group: "Display", label: "Viewport", description: "3D highlight color, camera, and rendering.", icon: SlidersHorizontal, Component: ViewportSection, preload: loadViewportSection },
  { id: "sequence", group: "Display", label: "Sequence", description: "Ribbon coloring and residue window size.", icon: Dna, Component: SequenceSection, preload: loadSequenceSection },
  { id: "analysis", group: "Workflow", label: "Analysis", description: "Evidence weighting, default models, and simulation conditions.", icon: FlaskConical, Component: AnalysisSection, preload: loadAnalysisSection },
  { id: "workspace", group: "Workflow", label: "Workspace", description: "Notifications and local search history.", icon: LayoutGrid, Component: WorkspaceSection, preload: loadWorkspaceSection },
  { id: "connections", group: "System", label: "Connections", description: "Keys for AI and model services, each with its current state.", icon: KeyRound, Component: ConnectionsSection, preload: loadConnectionsSection },
  { id: "data", group: "System", label: "Data & storage", description: "Backup, local caches, and lab-server storage.", icon: Database, Component: DataStorageSection, preload: loadDataStorageSection }
] as const;

interface SearchableItem {
  id: string;
  sectionId: SettingsTabId;
  sectionLabel: string;
  title: string;
  description: string;
  keywords: string;
  /** data-setting-title of the row to scroll to and flash after navigating. */
  anchor: string;
}

const SEARCHABLE_SETTINGS: SearchableItem[] = [
  { id: "account-placement", sectionId: "account", sectionLabel: "Account", title: "Where your jobs run", description: "Automatic, prefer my computer, or shared server only", keywords: "placement compute foldx p2rank agent my computer server jobs", anchor: "Where your jobs run" },
  { id: "account-share", sectionId: "account", sectionLabel: "Account", title: "Share my results with the team", description: "Add results computed on your computer to the shared cache", keywords: "share results cache team privacy", anchor: "Share my results with the team" },
  { id: "account-password", sectionId: "account", sectionLabel: "Account", title: "Change password", description: "Signs you out on every other browser", keywords: "password change security sign out", anchor: "Password" },
  { id: "team-invite", sectionId: "team", sectionLabel: "Team", title: "Invite someone", description: "Create a one-time invite link", keywords: "invite user add member admin team link", anchor: "Invite someone" },
  { id: "theme-mode", sectionId: "appearance", sectionLabel: "Appearance", title: "Color scheme", description: "Light, dark, or follow system theme", keywords: "theme dark light mode appearance", anchor: "Color scheme" },
  { id: "theme-accent", sectionId: "appearance", sectionLabel: "Appearance", title: "Workspace accent", description: "Tints selection highlights and interactive buttons app-wide", keywords: "accent color clay indigo purple rose emerald amber blue", anchor: "Workspace accent" },
  { id: "reduce-motion", sectionId: "appearance", sectionLabel: "Appearance", title: "Reduce motion", description: "Disables animations, transitions, and camera easing", keywords: "motion animation performance speed accessible", anchor: "Reduce motion" },
  { id: "high-contrast", sectionId: "appearance", sectionLabel: "Appearance", title: "High-contrast viewport", description: "Boosts residue color saturation and outline strength", keywords: "contrast vision neon bright accessible", anchor: "High-contrast viewport" },
  { id: "residue-color", sectionId: "viewport", sectionLabel: "Viewport", title: "Target residue highlight", description: "Color used to mark missense residue in 3D viewport", keywords: "residue color target 3d highlight sphere vibrant muted", anchor: "Target residue highlight" },
  { id: "camera-speed", sectionId: "viewport", sectionLabel: "Viewport", title: "Camera transition speed", description: "Snap, fast, balanced, or cinematic camera interpolation", keywords: "camera speed transition zoom snap cinematic", anchor: "Transition speed" },
  { id: "auto-zoom", sectionId: "viewport", sectionLabel: "Viewport", title: "Auto-zoom on selection", description: "Re-centers and zooms viewport onto selected residue", keywords: "zoom center focus selection residue", anchor: "Auto-zoom on selection" },
  { id: "3d-labels", sectionId: "viewport", sectionLabel: "Viewport", title: "3D residue labels", description: "Renders residue identity labels inside 3D viewport", keywords: "labels names text 3d residue molstar", anchor: "3D residue labels" },
  { id: "polar-contacts", sectionId: "viewport", sectionLabel: "Viewport", title: "Polar contacts & hydrogen bonds", description: "Draws hydrogen bonds and non-covalent interactions", keywords: "polar contacts bonds hydrogen interactions hbond", anchor: "Polar contacts" },
  { id: "seq-color", sectionId: "sequence", sectionLabel: "Sequence", title: "Residue color scheme", description: "Chemical properties, hydrophobicity gradient, or monochrome", keywords: "sequence ribbon track chemical hydrophobic monochrome amino acid", anchor: "Color scheme" },
  { id: "seq-slice", sectionId: "sequence", sectionLabel: "Sequence", title: "Ribbon slice size", description: "Number of residues visible per ribbon viewport (15, 21, 31, 41)", keywords: "slice size window length scroll ribbon", anchor: "Visible slice size" },
  { id: "narrative-mode", sectionId: "analysis", sectionLabel: "Analysis", title: "Generate AI narrative", description: "Automatic, on demand, or off; evidence never waits for Gemini", keywords: "gemini optional ai narrative synthesis background off on demand", anchor: "Generate AI narrative" },
  { id: "acmg-model", sectionId: "analysis", sectionLabel: "Analysis", title: "ACMG weighting model", description: "Standard, conservative, or strict-structural evidence weights", keywords: "acmg classification pathogenicity clinical weighting hotspot pm1 ps3", anchor: "ACMG weighting model" },
  { id: "energy-unit", sectionId: "analysis", sectionLabel: "Analysis", title: "ΔΔG energy unit", description: "Stability free energy in kcal/mol or kJ/mol", keywords: "ddg delta delta g energy unit kcal kj mol stability", anchor: "ΔΔG energy unit" },
  { id: "simulation-conditions", sectionId: "analysis", sectionLabel: "Analysis", title: "Simulation conditions", description: "pH, temperature (°C), and ionic strength (mM) for FoldX", keywords: "ph temperature ionic conditions salt foldx simulation biophysics physiological", anchor: "Simulation conditions" },
  { id: "auto-alerts", sectionId: "workspace", sectionLabel: "Workspace", title: "Show alert banners automatically", description: "Banners when a background job fails", keywords: "alerts notifications warnings banners", anchor: "Show alert banners automatically" },
  { id: "search-history-toggle", sectionId: "workspace", sectionLabel: "Workspace", title: "Save variant search history", description: "Keeps recent searches in this browser between visits", keywords: "history save recent queries privacy", anchor: "Save variant search history" },
  { id: "history-limit", sectionId: "workspace", sectionLabel: "Workspace", title: "History limit", description: "Maximum number of recent queries kept (5–50)", keywords: "history limit max items recent", anchor: "History limit" },
  { id: "gemini-key", sectionId: "connections", sectionLabel: "Connections", title: "Google Gemini API key", description: "Session token for AI clinical interpretation and literature synthesis", keywords: "gemini api key ai token llm clinical interpretation session", anchor: "Google Gemini API key" },
  { id: "app-token", sectionId: "connections", sectionLabel: "Connections", title: "Lab server API token", description: "Authorizes structural mutations and AlphaFold proxies", keywords: "app api token lab server credential auth", anchor: "Application / Lab API token" },
  { id: "japanfold-key", sectionId: "connections", sectionLabel: "Connections", title: "JapanFold API key", description: "Boltz-2 multimer folding on api.japanfold.aiand.com", keywords: "japanfold boltz multimer complex api key token", anchor: "JapanFold API key" },
  { id: "alphagenome-key", sectionId: "connections", sectionLabel: "Connections", title: "AlphaGenome Atlas API key", description: "Variant impact scoring and SHAP attributions", keywords: "alphagenome deepmind atlas avi shap splicing key", anchor: "AlphaGenome Atlas API key" },
  { id: "settings-backup", sectionId: "data", sectionLabel: "Data & storage", title: "Settings backup", description: "Export or import preferences JSON file", keywords: "export import backup json restore settings", anchor: "Settings backup" },
  { id: "clear-history", sectionId: "data", sectionLabel: "Data & storage", title: "Clear search history", description: "Remove locally stored variant queries", keywords: "clear delete history queries privacy local", anchor: "Search query history" },
  { id: "purge-cache", sectionId: "data", sectionLabel: "Data & storage", title: "Purge client & server caches", description: "Clear local variant snapshots and compute server caches", keywords: "cache clear purge delete storage disk memory server", anchor: "Pipeline registries" }
];

function isTypingTarget(el: Element | null) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (el as HTMLElement).isContentEditable;
}

export default function SettingsDrawer({ onNavigateAbout }: { onNavigateAbout?: () => void }) {
  const {
    isSettingsOpen,
    setIsSettingsOpen,
    settingsTab,
    setSettingsTab,
    resetSettingsToDefault,
    hasConfiguredGeminiKey,
    serverGeminiReady,
    settings
  } = useSettings();

  const reduceMotion = Boolean(settings?.reducedMotion);

  const drawerRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [confirmingReset, setConfirmingReset] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [pendingAnchor, setPendingAnchor] = useState<string | null>(null);
  const resetTimer = useRef<number | undefined>(undefined);
  const flashTimerRef = useRef<number | undefined>(undefined);
  const flashedTargetRef = useRef<HTMLElement | null>(null);

  // Latest values for the window-level key handler without re-binding it.
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;

  const account = useOptionalAccount();
  const accountEnabled = Boolean(account?.accountsEnabled);
  const isAdmin = account?.user?.role === "admin";
  const sections = useMemo(
    () => SECTIONS.filter((section) => !section.visible || section.visible({ enabled: accountEnabled, isAdmin })),
    [accountEnabled, isAdmin]
  );

  const activeIndex = useMemo(() => {
    const idx = sections.findIndex((section) => section.id === settingsTab);
    // A hidden or unknown tab (Team after a role change) falls back to the first visible section.
    return idx >= 0 ? idx : sections.findIndex((section) => section.id === "appearance");
  }, [settingsTab, sections]);

  const activeSection = sections[activeIndex];

  // Keep the stored tab in step with what is shown. Without this a hidden tab (Team, after an admin
  // demotes themselves) stays "selected": no tab is highlighted and the panel is labelled by a tab
  // that is no longer in the DOM.
  useEffect(() => {
    if (activeSection && activeSection.id !== settingsTab) setSettingsTab(activeSection.id);
  }, [activeSection, settingsTab, setSettingsTab]);
  const ActiveSection = activeSection.Component;

  // Search results filtered across title, description, and keywords
  const filteredSettings = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return null;
    const visible = new Set(sections.map((s) => s.id));
    return SEARCHABLE_SETTINGS.filter(
      (item) =>
        visible.has(item.sectionId) && (
        item.title.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.keywords.toLowerCase().includes(q) ||
        item.sectionLabel.toLowerCase().includes(q))
    );
  }, [searchQuery, sections]);

  const groupedResults = useMemo(() => {
    if (!filteredSettings) return null;
    return sections.map((section) => ({
      section,
      items: filteredSettings.filter((item) => item.sectionId === section.id)
    })).filter((group) => group.items.length > 0);
  }, [filteredSettings, sections]);

  // ── Open / close lifecycle: scroll lock, initial focus, focus restore ──
  useEffect(() => {
    if (!isSettingsOpen) {
      setSearchQuery("");
      setConfirmingReset(false);
      setPendingAnchor(null);
      window.clearTimeout(resetTimer.current);
      window.clearTimeout(flashTimerRef.current);
      flashedTargetRef.current?.classList.remove("settings-flash");
      flashedTargetRef.current = null;
      return;
    }

    /**
     * Opening lands on the section that was asked for. A filter carried in from anywhere else —
     * a password manager writing into the field the instant it mounts, or a query left over from
     * the last visit — would otherwise hide that section behind the results view before the reader
     * ever saw it. Clearing the DOM value directly and not only React state matters here: a filler
     * that wrote without firing an event leaves the box looking filled while state says empty.
     */
    setSearchQuery("");
    if (searchRef.current) searchRef.current.value = "";
    const autofillSweep = window.setTimeout(syncFilterToState, 600);

    openerRef.current = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const appShell = document.querySelector<HTMLElement>(".app-shell");
    const prevInert = Boolean(appShell?.inert || appShell?.hasAttribute("inert"));
    if (appShell) {
      appShell.inert = true;
      appShell.setAttribute("inert", "");
    }

    const focusActive = () => {
      const current = drawerRef.current;
      if (!current || current.contains(document.activeElement)) return;
      const activeTab = current.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      (activeTab || current.querySelector<HTMLElement>(FOCUSABLE_SELECTOR))?.focus();
    };
    focusActive();
    const frame = requestAnimationFrame(focusActive);

    const handleFocusIn = (e: FocusEvent) => {
      const current = drawerRef.current;
      if (!current || (e.target instanceof Node && current.contains(e.target))) return;
      focusActive();
    };
    document.addEventListener("focusin", handleFocusIn);

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // First Escape clears an active search; the next one closes.
        if (searchQueryRef.current && document.activeElement === searchRef.current) {
          setSearchQuery("");
          e.preventDefault();
          return;
        }
        setIsSettingsOpen(false);
        return;
      }

      // "/" jumps to search from anywhere in the dialog (unless typing).
      if (e.key === "/" && !e.metaKey && !e.ctrlKey && !isTypingTarget(document.activeElement)) {
        searchRef.current?.focus();
        searchRef.current?.select();
        e.preventDefault();
        return;
      }

      if (e.key === "Tab" && drawerRef.current) {
        const focusable = Array.from(
          drawerRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
        ).filter(
          (el) =>
            el.tabIndex >= 0 &&
            !el.hasAttribute("disabled") &&
            (el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0)
        );
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          last.focus();
          e.preventDefault();
        } else if (!e.shiftKey && document.activeElement === last) {
          first.focus();
          e.preventDefault();
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);

    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(autofillSweep);
      window.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("focusin", handleFocusIn);
      document.body.style.overflow = previousOverflow;
      if (appShell) {
        appShell.inert = prevInert;
        if (prevInert) appShell.setAttribute("inert", "");
        else appShell.removeAttribute("inert");
      }
      if (openerRef.current?.isConnected) {
        openerRef.current.focus?.();
      }
    };
  }, [isSettingsOpen, setIsSettingsOpen]);

  useEffect(
    () => () => {
      window.clearTimeout(resetTimer.current);
      window.clearTimeout(flashTimerRef.current);
      flashedTargetRef.current?.classList.remove("settings-flash");
      flashedTargetRef.current = null;
    },
    []
  );

  // Idle-preload visible non-default sections once the drawer opens.
  useEffect(() => {
    if (!isSettingsOpen) return;
    if ("vi" in globalThis) return;

    const preloadSections = () => {
      for (const section of sections) {
        if (section.preload) {
          void section.preload().catch(() => {});
        }
      }
    };

    if (typeof window.requestIdleCallback === "function") {
      const idleId = window.requestIdleCallback(preloadSections);
      return () => {
        if (typeof window.cancelIdleCallback === "function") {
          window.cancelIdleCallback(idleId);
        }
      };
    }

    const timerId = window.setTimeout(preloadSections, 150);
    return () => window.clearTimeout(timerId);
  }, [isSettingsOpen, sections]);

  // Reset scroll to top whenever the section changes (unless a search jump will position it).
  const pendingAnchorRef = useRef(pendingAnchor);
  pendingAnchorRef.current = pendingAnchor;
  useEffect(() => {
    if (!pendingAnchorRef.current) panelRef.current?.scrollTo?.({ top: 0 });
  }, [settingsTab, searchQuery]);

  // After a search jump: scroll the target row into view, flash it, focus its control.
  useEffect(() => {
    if (!pendingAnchor || filteredSettings) return;
    const originFocus = document.activeElement;
    const safe = pendingAnchor.replace(/["\\]/g, "\\$&");
    const selector = `[data-setting-title="${safe}"]`;
    let observer: MutationObserver | undefined;
    let giveUpTimer: number | undefined;
    let outerCapTimer: number | undefined;

    const cleanup = () => {
      window.clearTimeout(giveUpTimer);
      giveUpTimer = undefined;
      window.clearTimeout(outerCapTimer);
      outerCapTimer = undefined;
      if (observer) {
        observer.disconnect();
        observer = undefined;
      }
    };

    const giveUp = () => {
      cleanup();
      setPendingAnchor(null);
    };

    const syncGiveUpTimer = (panel: HTMLElement, statusJustCleared = false) => {
      if (panel.querySelector('[role="status"]')) {
        window.clearTimeout(giveUpTimer);
        giveUpTimer = undefined;
        return;
      }
      if (statusJustCleared || giveUpTimer === undefined) {
        window.clearTimeout(giveUpTimer);
        giveUpTimer = window.setTimeout(giveUp, 5000);
      }
    };

    const applyAnchor = (target: HTMLElement) => {
      cleanup();
      setPendingAnchor(null);
      target.scrollIntoView?.({ block: "center", behavior: reduceMotion ? "auto" : "smooth" });
      window.clearTimeout(flashTimerRef.current);
      flashedTargetRef.current?.classList.remove("settings-flash");
      flashedTargetRef.current = target;
      target.classList.add("settings-flash");
      flashTimerRef.current = window.setTimeout(() => {
        target.classList.remove("settings-flash");
        if (flashedTargetRef.current === target) flashedTargetRef.current = null;
      }, 1800);
      const activeEl = document.activeElement;
      if (activeEl === null || activeEl === document.body || activeEl === originFocus) {
        const control = target.querySelector<HTMLElement>(
          '[role="switch"], [role="radio"][aria-checked="true"], button[aria-pressed="true"], input:not([disabled]), button:not([disabled])'
        );
        control?.focus({ preventScroll: true });
      }
    };

    const frame = requestAnimationFrame(() => {
      const panel = panelRef.current;
      if (!panel) return;
      const existing = panel.querySelector<HTMLElement>(selector);
      if (existing) {
        applyAnchor(existing);
        return;
      }
      let hadStatus = Boolean(panel.querySelector('[role="status"]'));
      observer = new MutationObserver(() => {
        const mounted = panel.querySelector<HTMLElement>(selector);
        if (mounted) {
          applyAnchor(mounted);
          return;
        }
        const hasStatus = Boolean(panel.querySelector('[role="status"]'));
        const statusJustCleared = hadStatus && !hasStatus;
        hadStatus = hasStatus;
        syncGiveUpTimer(panel, statusJustCleared);
      });
      observer.observe(panel, { childList: true, subtree: true });
      outerCapTimer = window.setTimeout(giveUp, 15000);
      syncGiveUpTimer(panel);
    });

    return () => {
      cancelAnimationFrame(frame);
      cleanup();
    };
  }, [pendingAnchor, filteredSettings, settingsTab, reduceMotion]);

  /**
   * The filter is for the reader's fingers only.
   *
   * A sign-in form exists in this app, so browsers' password managers and autofill extensions
   * happily write the saved account address into any text field they misidentify — including this
   * one. That is what filled the box the moment Connections (six masked credential rows) mounted:
   * the password manager paired its saved username with the only text field it could find, the
   * filter, and turned the drawer into "0 settings found" over an empty panel — making a
   * "Configure" click look like the settings screen was broken.
   *
   * A fill lands in a field nobody is typing in, so focus is the test: a reader who types, pastes,
   * drops text or uses an IME always has the box focused first, while an autofill engine writes
   * into it from the outside. Refuse those, and the replacement insertions password managers use,
   * restoring the real query (only ever the query) so no credential can become a search term.
   */
  const handleSearchChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const input = e.currentTarget;
    const inputType = (e.nativeEvent as InputEvent | undefined)?.inputType;
    const isAutofill =
      inputType === "insertReplacementText" ||
      document.activeElement !== input;
    if (isAutofill) {
      input.value = searchQueryRef.current;
      return;
    }
    setSearchQuery(input.value);
  };

  /**
   * A filler that writes without firing an event (Firefox autofill) leaves the box showing text the
   * filter never accepted — the drawer keeps its section, but the field looks filled. The value is
   * only ever the query, so sync it back, once after opening and again when the field takes focus.
   */
  const syncFilterToState = () => {
    const el = searchRef.current;
    if (el && el.value !== searchQueryRef.current) el.value = searchQueryRef.current;
  };

  const goToSection = (id: SettingsTabId, anchor?: string) => {
    setSettingsTab(id);
    setSearchQuery("");
    setPendingAnchor(anchor ?? null);
  };

  const handleNavKeyDown = (e: React.KeyboardEvent) => {
    let next: number;
    if (e.key === "ArrowDown" || e.key === "ArrowRight") next = (activeIndex + 1) % sections.length;
    else if (e.key === "ArrowUp" || e.key === "ArrowLeft") next = (activeIndex - 1 + sections.length) % sections.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = sections.length - 1;
    else return;

    goToSection(sections[next].id);
    const focusNext = () => {
      drawerRef.current?.querySelector<HTMLElement>(`#settings-tab-${sections[next].id}`)?.focus();
    };
    focusNext();
    requestAnimationFrame(focusNext);
    e.preventDefault();
  };

  const resetNote = resetLossNote(settings);
  // Matches Tailwind's `md:` breakpoint, where the section list turns from a row into a column.
  const navIsColumn = useMediaQuery("(min-width: 768px)");

  const handleResetClick = () => {
    if (!confirmingReset) {
      setConfirmingReset(true);
      resetTimer.current = window.setTimeout(() => setConfirmingReset(false), 5000);
      return;
    }
    window.clearTimeout(resetTimer.current);
    setConfirmingReset(false);
    resetSettingsToDefault();
  };

  const spring = reduceMotion ? { duration: 0 } : { type: "spring" as const, stiffness: 420, damping: 36, mass: 0.9 };
  const fade = reduceMotion ? { duration: 0 } : { duration: 0.18, ease: [0.23, 1, 0.32, 1] as const };
  const HeaderIcon = filteredSettings ? Search : activeSection.icon;

  return createPortal(
    <AnimatePresence>
      {isSettingsOpen && (
        <>
          <motion.div
            key="settings-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={reduceMotion ? { duration: 0 } : { duration: 0.2 }}
            onClick={() => setIsSettingsOpen(false)}
            className="settings-backdrop fixed inset-0 z-50 cursor-pointer"
            aria-hidden
          />

          <div
            key="settings-shell"
            className="fixed inset-0 z-50 flex items-center justify-center p-0 md:p-6 pointer-events-none"
          >
            <motion.div
              ref={drawerRef}
              role="dialog"
              aria-modal="true"
              aria-labelledby="settings-drawer-title"
              initial={{ opacity: 0, scale: 0.97, y: 8 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.98, y: 4, transition: reduceMotion ? { duration: 0 } : { duration: 0.14 } }}
              transition={spring}
              className="settings-dialog pointer-events-auto relative flex flex-col md:flex-row w-full h-full md:max-w-[1000px] md:max-h-[min(700px,calc(100dvh-3rem))] md:rounded-2xl overflow-hidden"
            >
              {/* ════════ Sidebar ════════ */}
              <aside className="settings-sidebar flex flex-col shrink-0 md:w-[248px] border-b md:border-b-0 md:border-r border-cs-border-subtle">
                <div className="flex items-center gap-2.5 px-4 md:px-5 pt-4 md:pt-5 pb-3 pr-14 md:pr-5">
                  <div className="grid place-items-center w-8 h-8 rounded-lg bg-cs-accent-clay/12 text-cs-accent-clay shrink-0">
                    <Settings2 className="w-4 h-4" />
                  </div>
                  <div className="min-w-0">
                    <h2
                      id="settings-drawer-title"
                      className="text-[15px] font-semibold leading-tight tracking-tight text-cs-text-primary"
                    >
                      Settings
                    </h2>
                    <p className="text-[11.5px] leading-tight text-cs-text-muted truncate">Missense Structural Explorer</p>
                  </div>
                </div>

                {/* Search */}
                <div className="px-3 md:px-4 pb-2 md:pb-3">
                  <div className="settings-search relative">
                    <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-cs-text-muted pointer-events-none" />
                    <input
                      ref={searchRef}
                      type="search"
                      value={searchQuery}
                      onChange={handleSearchChange}
                      onFocus={syncFilterToState}
                      placeholder="Search settings…"
                      aria-label="Filter settings"
                      // Marked as "not a credential field" for every autofill engine that reads a
                      // hint: browsers, 1Password, Bitwarden, LastPass, Dashlane, Proton Pass.
                      autoComplete="off"
                      autoCapitalize="off"
                      autoCorrect="off"
                      spellCheck={false}
                      data-form-type="other"
                      data-1p-ignore
                      data-bh-no-autofill="true"
                      data-lpignore="true"
                      data-protonpass-ignore="true"
                      // focus-guard-allow: this ring lives in CSS — `.settings-search input:focus` in src/styles/settings.css draws a clay border plus a 3px box-shadow.
                      className="w-full h-9 text-[13px] rounded-lg pl-8.5 pr-9 text-cs-text-primary placeholder:text-cs-text-muted focus:outline-none [&::-webkit-search-cancel-button]:hidden"
                    />
                    {searchQuery ? (
                      <button
                        type="button"
                        onClick={() => {
                          setSearchQuery("");
                          searchRef.current?.focus();
                        }}
                        aria-label="Clear search"
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 grid place-items-center w-6 h-6 rounded-md text-cs-text-muted hover:text-cs-text-primary hover:bg-cs-bg-subtle cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    ) : (
                      <kbd
                        aria-hidden
                        className="hidden md:grid absolute right-2 top-1/2 -translate-y-1/2 place-items-center min-w-5 h-5 px-1 rounded border border-cs-border-subtle bg-cs-surface font-mono text-[10.5px] text-cs-text-muted"
                      >
                        /
                      </kbd>
                    )}
                  </div>
                </div>

                {/* Section nav */}
                <nav
                  role="tablist"
                  aria-label="Settings sections"
                  aria-orientation={navIsColumn ? "vertical" : "horizontal"}
                  onKeyDown={handleNavKeyDown}
                  className="settings-nav flex md:flex-col gap-0.5 px-3 pb-3 md:pb-4 overflow-x-auto md:overflow-x-visible md:overflow-y-auto"
                >
                  {sections.map((section, index) => {
                    const Icon = section.icon;
                    const startsGroup = index === 0 || sections[index - 1].group !== section.group;
                    const selected = section.id === activeSection.id;
                    const active = selected && !filteredSettings;
                    const hasStatusDot =
                      section.id === "connections" && (hasConfiguredGeminiKey || serverGeminiReady);

                    return (
                      <Fragment key={section.id}>
                      {startsGroup && (
                        <span
                          aria-hidden
                          className={`hidden md:block px-2.5 pb-1 text-[10.5px] font-semibold uppercase tracking-[0.08em] text-cs-text-muted/80 ${
                            index === 0 ? "pt-1" : "pt-4"
                          }`}
                        >
                          {section.group}
                        </span>
                      )}
                      <button
                        id={`settings-tab-${section.id}`}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        aria-controls="settings-panel"
                        tabIndex={selected ? 0 : -1}
                        onClick={() => goToSection(section.id)}
                        className={`settings-nav-item group relative flex items-center gap-2.5 h-9 px-2.5 rounded-lg text-[13px] whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                          active
                            ? "text-cs-text-primary font-semibold"
                            : "text-cs-text-secondary font-medium hover:text-cs-text-primary hover:bg-cs-bg-subtle/70"
                        }`}
                      >
                        {active && (
                          <motion.span
                            layoutId="settings-nav-pill"
                            transition={spring}
                            aria-hidden
                            className="settings-nav-pill absolute inset-0 rounded-lg"
                          />
                        )}
                        <Icon
                          className={`relative w-4 h-4 shrink-0 transition-colors ${
                            active ? "text-cs-accent-clay" : "text-cs-text-muted group-hover:text-cs-text-secondary"
                          }`}
                        />
                        <span className="relative">{section.label}</span>
                        {hasStatusDot && (
                          <span
                            title="Gemini AI synthesis ready"
                            aria-label="Gemini AI synthesis ready"
                            className="relative ml-auto w-1.5 h-1.5 rounded-full bg-emerald-500 shadow-[0_0_0_3px_rgba(16,185,129,0.15)] shrink-0"
                          />
                        )}
                      </button>
                      </Fragment>
                    );
                  })}
                </nav>

                {/* Both footer bands share one 60px floor (nav note: 2 wrapped lines + py-2;
                    actions: 36px button + py-3), so the two bottom borders meet level across the
                    drawer. min-h, not h: a third wrapped line on a narrow nav grows the band
                    instead of clipping it. */}
                <div className="hidden md:flex mt-auto items-center gap-1.5 px-5 py-2 min-h-[60px] border-t border-cs-border-subtle text-[11.5px] text-cs-text-muted">
                  <Check className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                  Changes save automatically to this browser.
                </div>
              </aside>

              {/* ════════ Content ════════ */}
              <div className="settings-main flex flex-col flex-1 min-w-0 min-h-0">
                <header className="settings-main-header shrink-0 flex items-center gap-3 px-5 md:px-8 pt-4 md:pt-6 pb-4 border-b border-cs-border-subtle">
                  <div className="hidden sm:grid place-items-center w-9 h-9 rounded-xl bg-cs-accent-clay/10 text-cs-accent-clay shrink-0">
                    <HeaderIcon className="w-[18px] h-[18px]" />
                  </div>
                  <div className="min-w-0 pr-10">
                    <p className="text-[17px] font-semibold leading-tight tracking-tight text-cs-text-primary">
                      {filteredSettings ? "Search results" : activeSection.label}
                    </p>
                    <p className="mt-0.5 text-[12.5px] text-cs-text-muted truncate">
                      {filteredSettings
                        ? `${filteredSettings.length} setting${filteredSettings.length === 1 ? "" : "s"} found`
                        : activeSection.description}
                    </p>
                  </div>
                </header>

                <div
                  ref={panelRef}
                  id="settings-panel"
                  role="tabpanel"
                  aria-labelledby={filteredSettings ? undefined : `settings-tab-${activeSection.id}`}
                  aria-label={filteredSettings ? "Search results" : undefined}
                  tabIndex={-1}
                  // focus-guard-allow: programmatic focus target (tabIndex={-1} on the panel) — a ring here would mark a surface the user never tabbed to.
                  className="settings-canvas flex-1 min-h-0 overflow-y-auto overscroll-contain focus:outline-none"
                >
                  <div className="px-4 md:pl-8 md:pr-6 py-5 md:py-7 max-w-[760px]">
                    {groupedResults ? (
                      groupedResults.length === 0 ? (
                        <div className="flex flex-col items-center justify-center py-16 text-center">
                          <div className="grid place-items-center w-11 h-11 rounded-full bg-cs-bg-subtle text-cs-text-muted mb-3">
                            <SearchX className="w-5 h-5" />
                          </div>
                          <p className="text-[13px] font-medium text-cs-text-primary">
                            No settings match &ldquo;{searchQuery}&rdquo;
                          </p>
                          <p className="mt-1 text-[12px] text-cs-text-muted">
                            Try a broader term like “color”, “cache”, or “token”.
                          </p>
                        </div>
                      ) : (
                        <div className="space-y-6">
                          {groupedResults.map(({ section, items }) => {
                            const Icon = section.icon;
                            return (
                              <section key={section.id}>
                                <h3 className="flex items-center gap-1.5 px-1 pb-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-cs-text-muted">
                                  <Icon className="w-3.5 h-3.5" />
                                  {section.label}
                                </h3>
                                <div className="settings-card divide-y divide-cs-border-subtle">
                                  {items.map((item) => (
                                    <button
                                      key={item.id}
                                      type="button"
                                      aria-label={`Configure ${item.title} in ${item.sectionLabel}`}
                                      onClick={() => goToSection(item.sectionId, item.anchor)}
                                      className="group w-full flex items-center justify-between gap-4 px-4 py-3 text-left cursor-pointer hover:bg-cs-bg-subtle/50 focus-visible:bg-cs-bg-subtle/60 focus-visible:outline-none transition-colors"
                                    >
                                      <span className="min-w-0">
                                        <span className="block text-[13px] font-medium text-cs-text-primary">
                                          {item.title}
                                        </span>
                                        <span className="mt-0.5 block text-[12px] leading-snug text-cs-text-muted">
                                          {item.description}
                                        </span>
                                      </span>
                                      <span className="inline-flex items-center gap-1 shrink-0 text-[12px] font-medium text-cs-text-muted group-hover:text-cs-text-accent group-focus-visible:text-cs-text-accent transition-colors">
                                        Configure
                                        <ArrowRight className="w-3.5 h-3.5 transition-transform group-hover:translate-x-0.5" />
                                      </span>
                                    </button>
                                  ))}
                                </div>
                              </section>
                            );
                          })}
                        </div>
                      )
                    ) : (
                      <motion.div
                        key={settingsTab}
                        initial={reduceMotion ? false : { opacity: 0, y: 6 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={fade}
                      >
                        <ErrorBoundary
                          key={settingsTab}
                          name={`Settings (${settingsTab})`}
                          fallback={
                            <div
                              role="alert"
                              className="rounded-xl bg-rose-500/10 ring-1 ring-inset ring-rose-500/30 px-4 py-3 text-[13px] text-rose-600 dark:text-rose-400"
                            >
                              Unable to load {activeSection.label} settings. Select another section or reopen Settings to try again.
                            </div>
                          }
                        >
                          <Suspense
                            fallback={
                              <div role="status" className="py-8 text-xs text-cs-text-muted">
                                Loading section…
                              </div>
                            }
                          >
                            <ActiveSection onNavigateAbout={onNavigateAbout} />
                          </Suspense>
                        </ErrorBoundary>
                      </motion.div>
                    )}
                  </div>
                </div>

                <footer className="settings-main-footer shrink-0 flex items-center justify-between gap-3 px-4 md:px-8 py-3 min-h-[60px] border-t border-cs-border-subtle">
                  <button
                    type="button"
                    onClick={handleResetClick}
                    className={`inline-flex items-center gap-1.5 h-8 px-2.5 -ml-2.5 rounded-lg text-[12.5px] font-medium cursor-pointer transition-colors active:scale-[0.97] ${
                      confirmingReset
                        ? "text-rose-600 dark:text-rose-400 bg-rose-500/10 ring-1 ring-inset ring-rose-500/30"
                        : "text-cs-text-muted hover:text-cs-text-primary hover:bg-cs-bg-subtle"
                    }`}
                  >
                    {confirmingReset ? <Check className="w-3.5 h-3.5" /> : <RotateCcw className="w-3.5 h-3.5" />}
                    {confirmingReset ? "Confirm reset" : "Reset defaults"}
                    {confirmingReset && resetNote && <span className="font-normal">— {resetNote}</span>}
                  </button>

                  <button
                    type="button"
                    onClick={() => setIsSettingsOpen(false)}
                    className="cs-btn-primary h-9 !px-5 active:scale-[0.97] transition-transform duration-150"
                  >
                    Done
                  </button>
                </footer>
              </div>

              <button
                type="button"
                onClick={() => setIsSettingsOpen(false)}
                aria-label="Close settings"
                className="absolute top-3.5 right-3.5 md:top-5 md:right-5 grid place-items-center w-8 h-8 rounded-lg text-cs-text-muted hover:text-cs-text-primary hover:bg-cs-bg-subtle active:scale-[0.94] transition-all cursor-pointer z-10"
              >
                <X className="w-[18px] h-[18px]" />
              </button>
            </motion.div>
          </div>
        </>
      )}
    </AnimatePresence>,
    document.body
  );
}
