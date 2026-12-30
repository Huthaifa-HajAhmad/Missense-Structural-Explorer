// @vitest-environment jsdom
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const landscapeGate = vi.hoisted(() => ({ current: null as Promise<void> | null }));
const structureControl = vi.hoisted(() => ({ shouldThrow: false }));

vi.mock("../LandscapeInspector", async () => {
  if (landscapeGate.current) await landscapeGate.current;
  return { default: () => <div data-testid="inspector-landscape" /> };
});

vi.mock("../StructureInspector", () => ({
  default: () => {
    if (structureControl.shouldThrow) {
      throw new Error("Structure inspector render failed");
    }
    return <div data-testid="inspector-structure" />;
  },
}));

import ViewInspector from "../ViewInspector";
import { SettingsProvider } from "../../../context/SettingsContext";
import {
  INSPECTOR_FOCUS_EVENT,
  INSPECTOR_SECTIONS,
  requestInspectorFocus
} from "../../../lib/inspectorFocus";

/**
 * The inspector is the only consumer of the cross-pane focus channel, and the
 * collapsed state persists in localStorage — so the reveal path is the sole
 * mechanism that makes the relocated narrative reachable for a reader who
 * collapsed the panel earlier. It had no coverage at all.
 */

const ANALYSIS_RESULT = {
  metadata: {
    gene: "MACO1",
    variant: "p.Glu433Lys",
    wildType: "Glu",
    mutant: "Lys",
    residueIndex: 433
  },
  insights: { biochemicalShift: "Charge swap: Negative (Glu) to Positive (Lys)." }
} as any;

function makeInspectorElement(overrides: Record<string, unknown> = {}) {
  const props = {
    activeView: "evidence" as const,
    onViewChange: vi.fn(),
    analysisResult: ANALYSIS_RESULT,
    isFolding: false,
    isBiophysicalLoading: false,
    isNarrativeLoading: false,
    gene: "MACO1",
    variant: "p.Glu433Lys",
    activeEvidenceTab: "structure",
    ...overrides
  };
  return (
    <SettingsProvider>
      <ViewInspector {...(props as any)} />
    </SettingsProvider>
  );
}

function renderInspector(overrides: Record<string, unknown> = {}) {
  return render(makeInspectorElement(overrides));
}

describe("ViewInspector reveal path", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("starts collapsed when the stored preference says so", () => {
    localStorage.setItem("cs-inspector-collapsed", "true");
    renderInspector();
    expect(screen.getByLabelText("Collapsed Context Inspector")).toBeInTheDocument();
  });

  it("expands and focuses the requested section when collapsed", async () => {
    localStorage.setItem("cs-inspector-collapsed", "true");
    renderInspector();

    requestInspectorFocus(INSPECTOR_SECTIONS.residueShiftNarrative);

    await waitFor(() =>
      expect(screen.getByLabelText("Context & Provenance Inspector")).toBeInTheDocument()
    );
    await waitFor(() =>
      expect(document.activeElement?.id).toBe(INSPECTOR_SECTIONS.residueShiftNarrative)
    );
    // The reader's preference is persisted, so the panel does not re-collapse.
    expect(localStorage.getItem("cs-inspector-collapsed")).toBe("false");
  });

  it("reveals without needing a collapse transition when already expanded", async () => {
    renderInspector();
    requestInspectorFocus(INSPECTOR_SECTIONS.residueShiftPocket);
    await waitFor(() => expect(document.activeElement?.id).toBe(INSPECTOR_SECTIONS.residueShiftPocket));
  });

  it("ignores an undeclared section id instead of retrying it", async () => {
    localStorage.setItem("cs-inspector-collapsed", "true");
    renderInspector();

    // Dispatched directly: `requestInspectorFocus` is typed to the declared union
    // precisely so this cannot be written by accident.
    window.dispatchEvent(
      new CustomEvent(INSPECTOR_FOCUS_EVENT, { detail: { sectionId: "inspector-typo" } })
    );

    // Give any (incorrect) retry loop time to run before asserting nothing happened.
    await new Promise(resolve => setTimeout(resolve, 120));
    expect(screen.getByLabelText("Collapsed Context Inspector")).toBeInTheDocument();
    expect(localStorage.getItem("cs-inspector-collapsed")).not.toBe("false");
  });

  it("reports a declared section that never appears rather than failing silently", async () => {
    // "clinical" does not render the Residue Shifts pane, so its section ids are
    // never mounted. Exhausting the retries must be observable.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    renderInspector({ activeEvidenceTab: "clinical" });

    requestInspectorFocus(INSPECTOR_SECTIONS.residueShiftNarrative);

    await waitFor(
      () => expect(warn).toHaveBeenCalledWith(expect.stringContaining("inspector-residue-shift-narrative")),
      { timeout: 2000 }
    );
    expect(warn.mock.calls[0][0]).toContain("never appeared");
  });

  it("survives unmounting with a reveal in flight", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { unmount } = renderInspector({ activeEvidenceTab: "clinical" });

    requestInspectorFocus(INSPECTOR_SECTIONS.residueShiftNarrative);
    unmount();

    // The pending retry must be cancelled, not fired against a dead component.
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(warn).not.toHaveBeenCalled();
  });

  it("pauses reveal attempts while a [data-inspector-suspending] descendant is mounted and focuses once resolved", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { container } = renderInspector({ activeView: "search" });
    const body = container.querySelector(".inspector-body")!;
    const sentinel = document.createElement("div");
    sentinel.setAttribute("data-inspector-suspending", "");
    body.appendChild(sentinel);

    requestInspectorFocus(INSPECTOR_SECTIONS.evidenceReading);

    await new Promise(resolve => setTimeout(resolve, 140));
    expect(warn).not.toHaveBeenCalled();

    const section = document.createElement("section");
    section.id = INSPECTOR_SECTIONS.evidenceReading;
    section.tabIndex = -1;
    sentinel.replaceWith(section);

    await waitFor(() =>
      expect(document.activeElement?.id).toBe(INSPECTOR_SECTIONS.evidenceReading)
    );
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("ViewInspector labels and keyboard access (release fix FC-a)", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
  });

  it("lets a keyboard reader reach the inspector body by a name", () => {
    renderInspector({ activeView: "insights" });
    const body = screen.getByRole("region", { name: "How this verdict was made" });
    expect(body).toHaveAttribute("tabindex", "0");
  });

  it("titles the Insights rail in plain words", () => {
    renderInspector({ activeView: "insights" });
    expect(screen.getByText("How this verdict was made")).toBeInTheDocument();
    expect(screen.queryByText("Synthesis Provenance")).not.toBeInTheDocument();
  });

  it("names the PDB entry that the FoldX variant was built on", () => {
    renderInspector({
      activeView: "structure_alphafold",
      foldingEnergetics: { structureProvenance: { source: "experimental", pdbId: "1r3q", chainId: "A" } },
    });
    expect(screen.getByText("AlphaFold model · FoldX variant on PDB 1R3Q:A")).toBeInTheDocument();
    expect(screen.queryByText("AlphaFold model, FoldX variant")).not.toBeInTheDocument();
  });

  it("keeps the AlphaFold caption when FoldX was built on the AlphaFold model", () => {
    renderInspector({
      activeView: "structure_alphafold",
      foldingEnergetics: { structureProvenance: { source: "alphafold" } },
    });
    expect(screen.getByText("AlphaFold model, FoldX variant")).toBeInTheDocument();
  });
});

describe("ViewInspector lazy boundary isolation", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
    landscapeGate.current = null;
    structureControl.shouldThrow = false;
    vi.restoreAllMocks();
  });

  it("isolates a rejecting lazy inspector pane behind a keyed ErrorBoundary without crashing the rail chrome and recovers when activeView changes", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    let rejectGate!: (reason?: unknown) => void;
    landscapeGate.current = new Promise<void>((_resolve, reject) => {
      rejectGate = reject;
    });
    try {
      const { rerender } = renderInspector({ activeView: "landscape" });
      const aside = screen.getByLabelText("Context & Provenance Inspector");
      const pendingStatus = screen.queryByRole("status")?.textContent ?? null;

      await act(async () => {
        rejectGate(new Error("Landscape inspector load failed"));
      });

      expect(await screen.findByText("Component Render Failed")).toBeInTheDocument();
      expect(pendingStatus).toContain("Loading inspector…");
      expect(screen.getByLabelText("Context & Provenance Inspector")).toBe(aside);
      expect(screen.getByText("Residue inspector")).toBeInTheDocument();

      rerender(makeInspectorElement({ activeView: "insights" }));
      expect(screen.queryByText("Component Render Failed")).toBeNull();
      expect(screen.getByLabelText("Context & Provenance Inspector")).toBe(aside);
      expect(screen.getByText("How this verdict was made")).toBeInTheDocument();
    } finally {
      landscapeGate.current = null;
      consoleError.mockRestore();
    }
  });

  it("resets the keyed ErrorBoundary when switching between structure and structure_alphafold", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    structureControl.shouldThrow = true;
    try {
      const { rerender } = renderInspector({ activeView: "structure" });
      expect(screen.getByText("Component Render Failed")).toBeInTheDocument();
      expect(screen.getByLabelText("Context & Provenance Inspector")).toBeInTheDocument();

      structureControl.shouldThrow = false;
      rerender(makeInspectorElement({ activeView: "structure_alphafold" }));
      expect(screen.getByTestId("inspector-structure")).toBeInTheDocument();
      expect(screen.queryByText("Component Render Failed")).toBeNull();
    } finally {
      structureControl.shouldThrow = false;
      consoleError.mockRestore();
    }
  });
});
