// @vitest-environment jsdom
import React from "react";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/* The palette touches two providers. Both are mocked so the assertions are about the
   palette's own behaviour — which fields it writes and which callbacks it fires — rather than
   about the pipeline behind them. */
const mocks = vi.hoisted(() => ({
  actions: {
    setCustomGene: vi.fn(),
    setCustomVariant: vi.fn(),
    setCustomGenomic: vi.fn(),
    setCustomUniprot: vi.fn(),
    clearHistory: vi.fn(),
  },
  history: [] as { gene: string; variant: string; uniprotId: string }[],
  /**
   * The loading flags the palette reads to mirror the Search form's in-flight guard. They live
   * here rather than being hard-coded in the mock so a test can put the pipeline into a running
   * state; `resetPipelineActivity` returns them to idle between tests.
   */
  pipeline: {
    isRunning: false,
  },
  settings: {
    settings: { seqScrollStep: 31, reducedMotion: false },
    updateSetting: vi.fn(),
    isDark: false,
    toggleTheme: vi.fn(),
    isSettingsOpen: false,
    setIsSettingsOpen: vi.fn(),
    openSettingsTab: vi.fn(),
    hasConfiguredGeminiKey: true,
  },
  overlays: {
    isHowToInspectOpen: false,
    setIsHowToInspectOpen: vi.fn(),
    pushErrorEntry: vi.fn(),
  },
  appActions: {
    removeNotification: vi.fn(),
    setGene: vi.fn(),
    setVariant: vi.fn(),
    setUniprotId: vi.fn(),
    setCustomGene: vi.fn(),
    setCustomVariant: vi.fn(),
    setCustomUniprot: vi.fn(),
    setCustomGenomic: vi.fn(),
    setShowCustomInputs: vi.fn(),
    setAnalysisState: vi.fn(),
    handleSelectHistoryItem: vi.fn(),
    handleSearchSubmit: vi.fn(),
  },
}));

/**
 * A store shaped like the real one for every field the palette selects. A partial literal would
 * silently return `undefined` for anything added later, which is how a mock drifts from its
 * subject without a single test going red.
 */
const storeState = () => ({
  gene: "TP53",
  variant: "R175H",
  uniprotId: "P04637",
  selectedResidueIndex: 175,
  history: mocks.history,
  analysisState: { isLoading: mocks.pipeline.isRunning, result: null, error: null },
  isBiophysicalLoading: false,
  isStructuralLoading: false,
  isClinicalLoading: false,
  isNarrativeLoading: false,
  isPocketLoading: false,
  isFolding: false,
  foldingProgress: null,
  loadingStep: "",
  notifications: [] as unknown[],
  rerunNonce: 0,
  isHowToInspectOpen: mocks.overlays.isHowToInspectOpen,
  setIsHowToInspectOpen: mocks.overlays.setIsHowToInspectOpen,
});

vi.mock("../../stores/useVariantAnalysisStore", () => ({
  useVariantAnalysisActions: () => mocks.actions,
  useVariantAnalysisStore: Object.assign(
    (selector: (state: ReturnType<typeof storeState>) => unknown) => selector(storeState()),
    { getState: () => storeState() },
  ),
}));

vi.mock("../../context/SettingsContext", () => ({
  useSettings: () => mocks.settings,
}));

import CommandPalette, { armSyntheticSubmit } from "../CommandPalette";
import { ResearchGuideButton } from '../knowledge/ResearchGuideButton';

type Props = React.ComponentProps<typeof CommandPalette>;

const setup = (overrides: Partial<Props> = {}): Props => ({
  open: true,
  onOpenChange: vi.fn(),
  onViewChange: vi.fn(),
  onEvidenceTabChange: vi.fn(),
  onSelectHistory: vi.fn(),
  onRunQuery: vi.fn(),
  ...overrides,
});

const typeLine = (line: string) => {
  fireEvent.change(screen.getByPlaceholderText(/search views/i), { target: { value: line } });
};

const originalToggleTheme = mocks.settings.toggleTheme;
const originalSetIsSettingsOpen = mocks.settings.setIsSettingsOpen;
const originalSetIsHowToInspectOpen = mocks.overlays.setIsHowToInspectOpen;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.history = [];
  mocks.pipeline.isRunning = false;
  mocks.settings.hasConfiguredGeminiKey = true;
  mocks.settings.isDark = false;
  mocks.settings.isSettingsOpen = false;
  mocks.overlays.isHowToInspectOpen = false;
  /* `clearAllMocks` wipes call history but cannot undo a reassignment, and the theme test
     replaces `toggleTheme`. Restoring the original here keeps that test's leak from reaching
     whatever runs after it. */
  mocks.settings.toggleTheme = originalToggleTheme;
  mocks.settings.setIsSettingsOpen = originalSetIsSettingsOpen;
  mocks.overlays.setIsHowToInspectOpen = originalSetIsHowToInspectOpen;
});

afterEach(() => cleanup());

describe("CommandPalette — mount and hotkey", () => {
  it.each([false, true])('leaves the keyboard with a native explanation drawer (palette open: %s)', async open => {
    HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
    HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
    const props = setup({ open });
    render(<><CommandPalette {...props} /><ResearchGuideButton topic="foldx" label="About FoldX" /></>);
    fireEvent.click(screen.getByRole('button', { name: 'About FoldX' }));
    const title = await screen.findByRole('heading', { name: 'FoldX' });
    fireEvent.keyDown(title, { key: 'k', ctrlKey: true });
    expect(props.onOpenChange).not.toHaveBeenCalled();
    for (const key of ['Tab', 'Escape']) {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      title.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(props.onOpenChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Close explanation' }));
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    expect(props.onOpenChange).toHaveBeenCalledWith(!open);
  });
  it("renders nothing while closed", () => {
    render(<CommandPalette {...setup({ open: false })} />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("announces itself as a modal dialog when open", () => {
    render(<CommandPalette {...setup()} />);
    expect(screen.getByRole("dialog", { name: /command palette/i })).toBeInTheDocument();
  });

  /* The chord used to be registered only while the palette was open, so it could close a
     palette that was already up and could never raise one. */
  it("raises the palette with Ctrl+K while it is closed", () => {
    const onOpenChange = vi.fn();
    render(<CommandPalette {...setup({ open: false, onOpenChange })} />);
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(onOpenChange).toHaveBeenCalledWith(true);
  });

  it("lowers the palette with Cmd+K while it is open", () => {
    const onOpenChange = vi.fn();
    render(<CommandPalette {...setup({ onOpenChange })} />);
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("leaves an unrelated Ctrl+A alone", () => {
    const onOpenChange = vi.fn();
    render(<CommandPalette {...setup({ open: false, onOpenChange })} />);
    fireEvent.keyDown(window, { key: "a", ctrlKey: true });
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("leaves a text field's own Ctrl+K alone", () => {
    const onOpenChange = vi.fn();
    render(
      <>
        <CommandPalette {...setup({ open: false, onOpenChange })} />
        <input aria-label="gene field" />
      </>,
    );
    /* The search panel, the settings search box and the dev console all have a field like
       this. The palette is a launcher, not a takeover: taking the chord mid-word ate the
       keystroke and the caret with it. */
    fireEvent.keyDown(screen.getByLabelText("gene field"), { key: "k", ctrlKey: true });
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("still lowers itself from its own input", () => {
    const onOpenChange = vi.fn();
    render(<CommandPalette {...setup({ onOpenChange })} />);
    /* The palette's own field is the one exception — the chord has to keep working while the
       user is typing in it, or the hotkey could open the palette but never close it. */
    fireEvent.keyDown(screen.getByPlaceholderText(/search views/i), { key: "k", ctrlKey: true });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("ignores Shift and Alt chords", () => {
    const onOpenChange = vi.fn();
    render(<CommandPalette {...setup({ open: false, onOpenChange })} />);
    /* AltGr on a European layout reports ctrl+alt; neither is this hotkey. */
    fireEvent.keyDown(window, { key: "k", ctrlKey: true, shiftKey: true });
    fireEvent.keyDown(window, { key: "k", ctrlKey: true, altKey: true });
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("removes its window listener on unmount", () => {
    const onOpenChange = vi.fn();
    const { unmount } = render(<CommandPalette {...setup({ open: false, onOpenChange })} />);
    unmount();
    /* A leaked listener means a second mount double-toggles: the chord opens the palette and
       closes it again in the same keypress, so the feature looks simply dead. */
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("suppresses its internal Ctrl/Cmd+K window listener when manageGlobalShortcut is false", () => {
    const onOpenChange = vi.fn();
    const { rerender } = render(
      <CommandPalette {...setup({ open: false, onOpenChange, manageGlobalShortcut: false })} />,
    );
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(onOpenChange).not.toHaveBeenCalled();

    rerender(
      <CommandPalette {...setup({ open: true, onOpenChange, manageGlobalShortcut: false })} />,
    );
    fireEvent.keyDown(screen.getByPlaceholderText(/search views/i), { key: "k", metaKey: true });
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("closes on Escape", () => {
    const onOpenChange = vi.fn();
    render(<CommandPalette {...setup({ onOpenChange })} />);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("closes when the backdrop is clicked but not when the panel is", () => {
    const onOpenChange = vi.fn();
    render(<CommandPalette {...setup({ onOpenChange })} />);
    const input = screen.getByPlaceholderText(/search views/i);
    const overlay = input.closest(".cs-palette-overlay") as HTMLElement;
    fireEvent.mouseDown(input);
    expect(onOpenChange).not.toHaveBeenCalled();
    fireEvent.mouseDown(overlay);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

describe("CommandPalette — browse mode", () => {
  it("lists views and recents without any typing", () => {
    mocks.history = [{ gene: "TP53", variant: "R175H", uniprotId: "P04637" }];
    render(<CommandPalette {...setup()} />);
    expect(screen.getByText("Views")).toBeInTheDocument();
    expect(screen.getByText("Recent analyses")).toBeInTheDocument();
    expect(screen.getByText("TP53 · R175H")).toBeInTheDocument();
    /* Tab and system rows stay hidden until there is something to match against. */
    expect(screen.queryByText("Evidence tabs")).not.toBeInTheDocument();
    expect(screen.queryByText("System")).not.toBeInTheDocument();
  });

  it("badges the row for the view already on screen", () => {
    render(<CommandPalette {...setup({ activeView: "evidence" })} />);
    expect(screen.getByText("current")).toBeInTheDocument();
  });

  it("badges the merged structure row while the AlphaFold tab is showing", () => {
    render(<CommandPalette {...setup({ activeView: "structure_alphafold" })} />);
    expect(screen.getByText("current")).toBeInTheDocument();
  });

  it("reveals evidence tabs and system actions once the reader types", () => {
    render(<CommandPalette {...setup()} />);
    typeLine("con");
    expect(screen.getByText("Evidence tabs")).toBeInTheDocument();
    expect(screen.getByText("System")).toBeInTheDocument();
  });

  it("jumps to a view and closes", () => {
    const onViewChange = vi.fn();
    const onOpenChange = vi.fn();
    render(<CommandPalette {...setup({ onViewChange, onOpenChange })} />);
    fireEvent.click(screen.getAllByText("Energetics")[0]);
    expect(onViewChange).toHaveBeenCalledWith("energetics");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("replays a recent analysis", () => {
    mocks.history = [{ gene: "BRCA2", variant: "R1567A", uniprotId: "P51587" }];
    const onSelectHistory = vi.fn();
    render(<CommandPalette {...setup({ onSelectHistory })} />);
    fireEvent.click(screen.getByText("BRCA2 · R1567A"));
    expect(onSelectHistory).toHaveBeenCalledWith({
      gene: "BRCA2",
      variant: "R1567A",
      uniprotId: "P51587",
    });
  });

  /* App keeps the palette MOUNTED for the life of the shell and flips `open`, so the real
     scenario is one instance going closed and reopening. The previous version unmounted and
     remounted a fresh tree, which passes whether or not the component clears its line on
     reopen — a remount resets state by construction, so the assertion was unfalsifiable. */
  it("starts each visit from a clean line without remounting", () => {
    const props = setup();
    const { rerender } = render(<CommandPalette {...props} />);
    typeLine("BRCA1 R175H");
    expect(screen.getByPlaceholderText(/search views/i)).toHaveValue("BRCA1 R175H");

    rerender(<CommandPalette {...props} open={false} />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    rerender(<CommandPalette {...props} open={true} />);
    expect(screen.getByPlaceholderText(/search views/i)).toHaveValue("");
  });
});

describe("CommandPalette — Run group", () => {
  it("runs a parsed gene + substitution", () => {
    const onRunQuery = vi.fn();
    const onViewChange = vi.fn();
    const onOpenChange = vi.fn();
    render(<CommandPalette {...setup({ onRunQuery, onViewChange, onOpenChange })} />);
    typeLine("BRCA1 R175H");
    fireEvent.click(screen.getByText("BRCA1 · R175H"));
    expect(mocks.actions.setCustomGene).toHaveBeenCalledWith("BRCA1");
    expect(mocks.actions.setCustomVariant).toHaveBeenCalledWith("R175H");
    expect(mocks.actions.setCustomGenomic).toHaveBeenCalledWith("");
    expect(onRunQuery).toHaveBeenCalledTimes(1);
    expect(onViewChange).toHaveBeenCalledWith("search");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("labels a coordinate line as needing VEP resolution", () => {
    render(<CommandPalette {...setup()} />);
    typeLine("20-23365054-G-A");
    expect(screen.getByText("VEP resolve")).toBeInTheDocument();
  });

  it("fills the fields without running for a gene on its own", () => {
    const onRunQuery = vi.fn();
    const onViewChange = vi.fn();
    render(<CommandPalette {...setup({ onRunQuery, onViewChange })} />);
    typeLine("BRCA1");
    fireEvent.click(screen.getByText(/Open in Variant query · BRCA1/));
    expect(mocks.actions.setCustomGene).toHaveBeenCalledWith("BRCA1");
    expect(onRunQuery).not.toHaveBeenCalled();
    expect(onViewChange).toHaveBeenCalledWith("search");
  });

  /* Writing only the slots the query filled left the previous run's variant sitting in the
     form, so `Open in Variant query · BRCA1` would stack BRCA1 on top of a stale R175H. The label
     promises what the form will hold, so the fields have to agree with it. */
  it("clears the slots a partial query says nothing about", () => {
    render(<CommandPalette {...setup()} />);
    typeLine("BRCA1");
    fireEvent.click(screen.getByText(/Open in Variant query · BRCA1/));
    expect(mocks.actions.setCustomVariant).toHaveBeenCalledWith("");
    expect(mocks.actions.setCustomGenomic).toHaveBeenCalledWith("");
    expect(mocks.actions.setCustomUniprot).toHaveBeenCalledWith("");
  });

  /* The palette hands the pipeline a synthetic event carrying only `preventDefault`. If
     `handleSearchSubmit` ever grows a read of another member, the object names the offender
     instead of handing back `undefined` — which would fail silently, as a run against the
     previous variant. */
  it("names the event member a changed submit handler would reach for", () => {
    const event = armSyntheticSubmit({ preventDefault: () => {} } as unknown as React.FormEvent);
    for (const member of ["currentTarget", "target", "nativeEvent", "bubbles", "defaultPrevented"]) {
      expect(() => (event as unknown as Record<string, unknown>)[member]).toThrow(
        new RegExp(`handleSearchSubmit read \`event\\.${member}\``),
      );
    }
    /* The one member that is real still works, or the guard would break the run itself. */
    expect(() => event.preventDefault()).not.toThrow();
  });

  it("marks the app behind the palette inert so aria-modal is honest", () => {
    const shell = document.createElement("div");
    shell.className = "app-shell";
    document.body.appendChild(shell);
    try {
      const { rerender } = render(<CommandPalette {...setup()} />);
      /* Tab is trapped and the backdrop eats clicks, but neither takes the background out of
         the accessibility tree — `aria-modal` claims it has been. */
      expect(shell.hasAttribute("inert")).toBe(true);

      rerender(<CommandPalette {...setup()} open={false} />);
      expect(shell.hasAttribute("inert")).toBe(false);
    } finally {
      shell.remove();
    }
  });

  /* Every action test in this file used `fireEvent.click`, which routes through cmdk's item
     click handling. The path a keyboard user actually takes is cmdk's root keydown handler
     dispatching `cmdk-item-select` on the active row, and it had no coverage at all: a
     regression where Enter stopped launching runs would have shipped green. */
  it("runs the top row on Enter", () => {
    const onRunQuery = vi.fn();
    render(<CommandPalette {...setup({ onRunQuery })} />);
    typeLine("BRCA1 R175H");
    fireEvent.keyDown(screen.getByPlaceholderText(/search views/i), { key: "Enter" });
    expect(onRunQuery).toHaveBeenCalledTimes(1);
  });

  /* Arrow navigation, asserted where more than one row is actually reachable. Typing a full
     query leaves the Run row as the only match, so there is nothing to move to — which is the
     intended behaviour, and is why this runs in browse mode instead. */
  it("moves the selection with the arrow keys", () => {
    const onViewChange = vi.fn();
    render(<CommandPalette {...setup({ onViewChange })} />);
    const input = screen.getByPlaceholderText(/search views/i);

    fireEvent.keyDown(input, { key: "Enter" });
    const first = onViewChange.mock.calls[0][0];
    expect(first).toBeDefined();

    onViewChange.mockClear();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onViewChange).toHaveBeenCalled();
    expect(onViewChange.mock.calls[0][0]).not.toBe(first);
  });

  it("wraps the selection with loop", () => {
    const onViewChange = vi.fn();
    render(<CommandPalette {...setup({ onViewChange })} />);
    const input = screen.getByPlaceholderText(/search views/i);

    fireEvent.keyDown(input, { key: "Enter" });
    const first = onViewChange.mock.calls[0][0];

    /* Up from the first row wraps to the last, and back again to the first. */
    onViewChange.mockClear();
    fireEvent.keyDown(input, { key: "ArrowUp" });
    fireEvent.keyDown(input, { key: "Enter" });
    const last = onViewChange.mock.calls[0][0];
    expect(last).not.toBe(first);

    onViewChange.mockClear();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onViewChange.mock.calls[0][0]).toBe(first);
  });

  /* The palette writes four fields and then hands over to the pipeline, which reads them back
     through `getState()`. If those two ever swap places the run analyses the PREVIOUS variant
     and nothing here would notice — which is exactly the bug this refactor set out to remove. */
  it("writes every field before it asks for the run", () => {
    const onRunQuery = vi.fn();
    render(<CommandPalette {...setup({ onRunQuery })} />);
    typeLine("BRCA1 R175H");
    fireEvent.click(screen.getByText("BRCA1 · R175H"));

    const lastWrite = Math.max(
      mocks.actions.setCustomGene.mock.invocationCallOrder[0],
      mocks.actions.setCustomVariant.mock.invocationCallOrder[0],
      mocks.actions.setCustomGenomic.mock.invocationCallOrder[0],
      mocks.actions.setCustomUniprot.mock.invocationCallOrder[0],
    );
    expect(onRunQuery.mock.invocationCallOrder[0]).toBeGreaterThan(lastWrite);
  });

  /* The palette's Escape listener is on `document` in the capture phase, so it runs before
     every bubble-phase handler. The settings drawer and the narrow-viewport nav both close on
     Escape from one of those, and a single keypress used to tear down both layers. */
  it("does not let Escape reach the layer behind it", () => {
    const onOpenChange = vi.fn();
    const behind = vi.fn();
    document.addEventListener("keydown", behind);
    try {
      render(<CommandPalette {...setup({ onOpenChange })} />);
      fireEvent.keyDown(document, { key: "Escape" });
      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(behind).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", behind);
    }
  });

  it("keeps ArrowDown and Enter working despite that guard", () => {
    const onViewChange = vi.fn();
    render(<CommandPalette {...setup({ onViewChange })} />);
    const input = screen.getByPlaceholderText(/search views/i);
    /* A blanket `stopPropagation` would have taken cmdk's key handling with it. */
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onViewChange).toHaveBeenCalled();
  });

  it("runs a typed variant without a Gemini key — keys only add the written narrative", () => {
    mocks.settings.hasConfiguredGeminiKey = false;
    const onRunQuery = vi.fn();
    render(<CommandPalette {...setup({ onRunQuery })} />);
    typeLine("BRCA1 R175H");
    expect(screen.queryByText(/API key required/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("BRCA1 · R175H"));
    expect(onRunQuery).toHaveBeenCalled();
  });

  it("hides the Run group for text that is not a query", () => {
    render(<CommandPalette {...setup()} />);
    typeLine("settings");
    expect(screen.queryByText("Run")).not.toBeInTheDocument();
  });

  /* The Search form disables its submit while a stage is live, and a run launched from here
     would abort that run mid-flight instead — silently, with the stages just going quiet. */
  it("will not start a second run while one is in flight", () => {
    mocks.pipeline.isRunning = true;
    const onRunQuery = vi.fn();
    const onViewChange = vi.fn();
    render(<CommandPalette {...setup({ onRunQuery, onViewChange })} />);
    typeLine("BRCA1 R175H");

    expect(screen.getByText(/analysis already running/)).toBeInTheDocument();
    fireEvent.click(screen.getByText(/analysis already running/));
    expect(onRunQuery).not.toHaveBeenCalled();
    /* It still takes the reader to the run that IS going, which is the useful thing to do. */
    expect(onViewChange).toHaveBeenCalledWith("search");
  });
});

describe("CommandPalette — system actions", () => {
  it("clears recents", () => {
    mocks.history = [{ gene: "TP53", variant: "R175H", uniprotId: "P04637" }];
    render(<CommandPalette {...setup()} />);
    typeLine("clear");
    fireEvent.click(screen.getByText("Clear recent analyses"));
    expect(mocks.actions.clearHistory).toHaveBeenCalled();
  });

  it("toggles the theme", () => {
    const toggleTheme = vi.fn();
    mocks.settings.toggleTheme = toggleTheme;
    mocks.settings.isDark = true;
    render(<CommandPalette {...setup()} />);
    typeLine("theme");
    fireEvent.click(screen.getByText("Switch to light mode"));
    expect(toggleTheme).toHaveBeenCalledTimes(1);
  });

  it("opens an evidence tab without changing the view itself", () => {
    const onEvidenceTabChange = vi.fn();
    render(<CommandPalette {...setup({ onEvidenceTabChange })} />);
    typeLine("predictors");
    fireEvent.click(screen.getByText("In-silico predictors"));
    expect(onEvidenceTabChange).toHaveBeenCalled();
  });

  it("launches the onboarding workspace tour", () => {
    const onOpenOnboarding = vi.fn();
    render(<CommandPalette {...setup({ onOpenOnboarding })} />);
    typeLine("tour");
    fireEvent.click(screen.getByText("Take the tour"));
    expect(onOpenOnboarding).toHaveBeenCalledTimes(1);
  });
});

describe("App — lazy overlay chunk failure isolation", () => {
  // Variable specifiers keep `doc/code-map/test-map-src.csv` and `unused-exports-ratchet.json` unchanged.
  const MOD = {
    app: "../../App",
    errorBoundary: "../ErrorBoundary",
    settingsDrawer: "../settings/SettingsDrawer",
    commandPalette: "../CommandPalette",
    onboardingModal: "../modals/OnboardingModal",
    howToInspectModal: "../modals/HowToInspectModal",
    appViews: "../AppViews",
    headerBar: "../HeaderBar",
    masterSidebar: "../MasterSidebar",
    variantHeader: "../VariantHeader",
    toastContainer: "../NotificationToastContainer",
    newVersionBanner: "../NewVersionBanner",
    prefetch: "../evidence/EvidenceContextPrefetch",
    useSidebarShortcut: "../../hooks/useSidebarShortcut",
    useRetiredEvidenceTabRedirect: "../../hooks/useRetiredEvidenceTabRedirect",
    benchmarkPresets: "../../shared/benchmarkPresets",
    evidenceTypes: "../evidence/types",
    useVariantAnalysis: "../../useVariantAnalysis",
    apiClient: "../../apiClient",
    useAppStale: "../../hooks/useAppStale",
    useAppEffects: "../../hooks/useAppEffects",
    useVariantUrlSync: "../../hooks/useVariantUrlSync",
    useStaleDataNotice: "../../hooks/useStaleDataNotice",
    useCredentialUseNotice: "../../hooks/useCredentialUseNotice",
    variantAnalysisContext: "../../context/VariantAnalysisContext",
    devConsoleContext: "../../context/DevConsoleContext",
    variantCache: "../../services/pipeline/variantCache",
    rerunRequests: "../../api/rerunRequests",
  } as const;

  const originalMatchMedia = window.matchMedia;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  const mockAppShellDeps = () => {
    vi.doMock(MOD.prefetch, () => ({ EvidenceContextPrefetch: () => null }));
    vi.doMock(MOD.useSidebarShortcut, () => ({ useSidebarShortcut: vi.fn() }));
    vi.doMock(MOD.useRetiredEvidenceTabRedirect, () => ({ useRetiredEvidenceTabRedirect: vi.fn() }));
    vi.doMock(MOD.benchmarkPresets, () => ({ ONBOARDING_STORAGE_KEY: "cs-onboarding-completed-v1" }));
    vi.doMock(MOD.evidenceTypes, () => ({ normalizeEvidenceTab: (tab: string) => tab }));
    vi.doMock(MOD.useVariantAnalysis, () => ({ default: () => ({ actions: mocks.appActions }) }));
    vi.doMock(MOD.apiClient, () => ({ useApiClient: () => ({ fetchWithAuth: vi.fn() }) }));
    vi.doMock(MOD.masterSidebar, () => ({
      default: () => <nav data-testid="sidebar" />,
      clampSidebarWidth: (w: number) => (Number.isFinite(w) ? w : 240),
    }));
    vi.doMock(MOD.headerBar, () => ({
      default: ({
        onOpenPalette,
        onOpenSettings,
        onOpenOnboarding,
      }: {
        onOpenPalette?: () => void;
        onOpenSettings?: () => void;
        onOpenOnboarding?: () => void;
      }) => (
        <header>
          <button type="button" onClick={onOpenPalette}>Open palette</button>
          <button type="button" onClick={onOpenSettings}>Open settings</button>
          <button type="button" onClick={onOpenOnboarding}>Open tour</button>
        </header>
      ),
    }));
    vi.doMock(MOD.variantHeader, () => ({ default: () => null }));
    vi.doMock(MOD.appViews, () => ({
      default: () => (
        <div data-testid="host-workspace">
          Active analysis running
          <button type="button" onClick={() => mocks.overlays.setIsHowToInspectOpen(true)}>
            Open inspect guide
          </button>
        </div>
      ),
    }));
    vi.doMock(MOD.toastContainer, () => ({ default: () => null }));
    vi.doMock(MOD.newVersionBanner, () => ({ NewVersionBanner: () => null }));
    vi.doMock(MOD.useAppStale, () => ({ useAppStale: () => false }));
    vi.doMock(MOD.useAppEffects, () => ({ useAppEffects: vi.fn() }));
    vi.doMock(MOD.useVariantUrlSync, () => ({ useVariantUrlSync: vi.fn() }));
    vi.doMock(MOD.useStaleDataNotice, () => ({ useStaleDataNotice: vi.fn() }));
    vi.doMock(MOD.useCredentialUseNotice, () => ({ useCredentialUseNotice: vi.fn() }));
    vi.doMock(MOD.variantAnalysisContext, () => ({
      VariantAnalysisProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    }));
    vi.doMock(MOD.devConsoleContext, () => ({
      useDevConsoleActions: () => ({ dispatch: vi.fn(), pushErrorEntry: mocks.overlays.pushErrorEntry }),
      useDevConsoleUnreadCount: () => 0,
    }));
    vi.doMock(MOD.variantCache, () => ({ invalidateCachedVariant: vi.fn() }));
    vi.doMock(MOD.rerunRequests, () => ({ noteRerun: vi.fn() }));
  };

  const renderIsolatedApp = async () => {
    const appMod = (await import(MOD.app)) as { default: React.ComponentType };
    const boundaryMod = (await import(MOD.errorBoundary)) as {
      ErrorBoundary: React.ComponentType<{ name?: string; children: React.ReactNode }>;
    };
    const App = appMod.default;
    const { ErrorBoundary } = boundaryMod;
    let notifyHost = () => {};
    mocks.settings.setIsSettingsOpen = vi.fn((open: boolean) => {
      mocks.settings.isSettingsOpen = open;
      notifyHost();
    });
    mocks.overlays.setIsHowToInspectOpen = vi.fn((open: boolean) => {
      mocks.overlays.isHowToInspectOpen = open;
      notifyHost();
    });
    const Host = () => {
      const [, setTick] = React.useState(0);
      notifyHost = () => setTick((n) => n + 1);
      return (
        <ErrorBoundary name="Root Shell">
          <App />
        </ErrorBoundary>
      );
    };
    return render(<Host />);
  };

  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem("cs-onboarding-completed-v1", "true");
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockAppShellDeps();
  });

  afterEach(() => {
    errorSpy.mockRestore();
    window.matchMedia = originalMatchMedia;
    localStorage.clear();
    sessionStorage.clear();
    for (const modPath of Object.values(MOD)) {
      vi.doUnmock(modPath);
    }
    vi.resetModules();
  });

  it.each([
    {
      chunkName: "CommandPalette",
      boundaryName: "Command Palette",
      target: MOD.commandPalette,
      trigger: () => fireEvent.keyDown(window, { key: "k", ctrlKey: true }),
      assertClosed: () => {
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      },
    },
    {
      chunkName: "SettingsDrawer",
      boundaryName: "Settings Drawer",
      target: MOD.settingsDrawer,
      trigger: () => fireEvent.click(screen.getByRole("button", { name: "Open settings" })),
      assertClosed: () => {
        expect(mocks.settings.setIsSettingsOpen).toHaveBeenCalledWith(false);
        expect(mocks.settings.isSettingsOpen).toBe(false);
      },
    },
    {
      chunkName: "OnboardingModal",
      boundaryName: "Onboarding Modal",
      target: MOD.onboardingModal,
      trigger: () => fireEvent.click(screen.getByRole("button", { name: "Open tour" })),
      assertClosed: () => {
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      },
    },
    {
      chunkName: "HowToInspectModal",
      boundaryName: "How to Inspect Modal",
      target: MOD.howToInspectModal,
      trigger: () => fireEvent.click(screen.getByRole("button", { name: "Open inspect guide" })),
      assertClosed: () => {
        expect(mocks.overlays.setIsHowToInspectOpen).toHaveBeenCalledWith(false);
        expect(mocks.overlays.isHowToInspectOpen).toBe(false);
      },
    },
  ])(
    "isolates $chunkName chunk rejection without crashing the active workspace",
    async ({ chunkName, boundaryName, target, trigger, assertClosed }) => {
      mocks.pipeline.isRunning = true;
      sessionStorage.setItem(`mrx_chunk_retry_${chunkName}`, "true");
      vi.doMock(target, () => Promise.reject(new Error("Failed to fetch dynamically imported module")));

      await renderIsolatedApp();
      const workspaceNode = screen.getByTestId("host-workspace");

      trigger();

      await waitFor(() => {
        expect(mocks.overlays.pushErrorEntry).toHaveBeenCalledWith(
          expect.objectContaining({
            level: "error",
            source: "component",
            message: expect.stringContaining(`[ErrorBoundary: ${boundaryName}]`),
          }),
        );
      });

      assertClosed();
      expect(screen.queryByText(/Component Render Failed/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/New Application Version Deployed/i)).not.toBeInTheDocument();
      expect(screen.getByTestId("host-workspace")).toBe(workspaceNode);
    },
  );

  it("allows reopening CommandPalette after a transient chunk rejection", async () => {
    mocks.pipeline.isRunning = true;
    sessionStorage.setItem("mrx_chunk_retry_CommandPalette", "true");
    let attempts = 0;
    vi.doMock(MOD.commandPalette, () => {
      attempts += 1;
      if (attempts === 1) {
        return Promise.reject(new Error("Failed to fetch dynamically imported module"));
      }
      return {
        default: ({ open }: { open: boolean }) =>
          open ? <div role="dialog" aria-label="Command palette">Recovered palette</div> : null,
      };
    });

    await renderIsolatedApp();
    const workspaceNode = screen.getByTestId("host-workspace");

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });

    await waitFor(() => {
      expect(mocks.overlays.pushErrorEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining("[ErrorBoundary: Command Palette]"),
        }),
      );
    });
    expect(screen.getByTestId("host-workspace")).toBe(workspaceNode);

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });

    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /command palette/i })).toHaveTextContent("Recovered palette");
    });
    expect(screen.getByTestId("host-workspace")).toBe(workspaceNode);
  });

  it("mounts a healthy lazy overlay exactly once without remounting on open", async () => {
    let mountCount = 0;
    let unmountCount = 0;
    vi.doMock(MOD.commandPalette, () => ({
      default: function HealthyCommandPalette({ open }: { open: boolean }) {
        React.useEffect(() => {
          mountCount += 1;
          return () => {
            unmountCount += 1;
          };
        }, []);
        return open ? <div role="dialog" aria-label="Command palette">Healthy palette</div> : null;
      },
    }));

    await renderIsolatedApp();

    // First open loads and mounts the lazy overlay once.
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /command palette/i })).toHaveTextContent("Healthy palette");
    });
    expect(mountCount).toBe(1);
    expect(unmountCount).toBe(0);

    // Closing and reopening a healthy overlay must keep the mounted instance rather than
    // mutating the ErrorBoundary key and unmounting/remounting one commit after open.
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /command palette/i })).not.toBeInTheDocument();
    });

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /command palette/i })).toHaveTextContent("Healthy palette");
    });
    expect(mountCount).toBe(1);
    expect(unmountCount).toBe(0);
  });
});

describe("ResearchGuideButton — lazy drawer chunk failure isolation", () => {
  // Variable specifiers keep `doc/code-map/test-map-src.csv` unchanged.
  const BTN_MOD = "../knowledge/ResearchGuideButton";
  const DRAWER_MOD = "../knowledge/ResearchGuideDrawer";
  const BOUNDARY_MOD = "../ErrorBoundary";

  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetModules();
    sessionStorage.clear();
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    sessionStorage.clear();
    vi.doUnmock(DRAWER_MOD);
    vi.resetModules();
  });

  it("isolates ResearchGuideDrawer chunk rejection, shows loading status, and recovers on retry", async () => {
    sessionStorage.setItem("mrx_chunk_retry_ResearchGuideDrawer", "true");
    let attempts = 0;
    let rejectFirst: ((err: Error) => void) | undefined;

    vi.doMock(DRAWER_MOD, () => {
      attempts += 1;
      if (attempts === 1) {
        return new Promise((_, reject) => {
          rejectFirst = reject;
        });
      }
      return {
        default: ({ isOpen, topic }: { isOpen: boolean; topic: string; onClose: () => void }) =>
          isOpen ? <div role="dialog" aria-label="Reading guide">Recovered {topic}</div> : null,
      };
    });

    const btnMod = (await import(BTN_MOD)) as {
      ResearchGuideButton: React.ComponentType<{ topic: string; label?: string }>;
    };
    const boundaryMod = (await import(BOUNDARY_MOD)) as {
      ErrorBoundary: React.ComponentType<{ name?: string; children: React.ReactNode }>;
    };
    const { ResearchGuideButton: IsolatedResearchGuideButton } = btnMod;
    const { ErrorBoundary } = boundaryMod;

    render(
      <ErrorBoundary name="Parent Workspace">
        <div data-testid="guide-sibling">Active analysis panel</div>
        <IsolatedResearchGuideButton topic="foldx" label="About FoldX" />
      </ErrorBoundary>,
    );

    const siblingNode = screen.getByTestId("guide-sibling");
    fireEvent.click(screen.getByRole("button", { name: "About FoldX" }));

    // While open and suspended, announce loading status.
    await waitFor(() => {
      expect(screen.getByRole("status")).toBeInTheDocument();
      expect(rejectFirst).toBeDefined();
    });

    rejectFirst?.(new Error("Failed to fetch dynamically imported module"));

    // Chunk rejection must be contained inside ResearchGuideButton, reset closed cleanly,
    // and leave the sibling subtree untouched.
    await waitFor(() => {
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("[ErrorBoundary: Research Guide Drawer]"),
        expect.any(Error),
        expect.anything(),
      );
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("guide-sibling")).toBe(siblingNode);
    expect(screen.queryByText(/Component Render Failed|New Application Version Deployed/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Clicking again after the chunk recovers opens the drawer without disturbing the sibling.
    fireEvent.click(screen.getByRole("button", { name: "About FoldX" }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /reading guide/i })).toHaveTextContent("Recovered foldx");
    });
    expect(screen.getByTestId("guide-sibling")).toBe(siblingNode);
  });
});
