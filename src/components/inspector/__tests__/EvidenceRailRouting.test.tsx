// @vitest-environment jsdom
/**
 * EvidenceRailRouting.test.tsx — one registry names every Evidence tab, and one map routes its rail.
 *
 * Before: the tab list lived in five hand-kept copies (titles had drifted: "Predictors" vs
 * "In-silico predictors", "Residue shifts and pockets" vs "& pockets"), and rail routing was split
 * between ViewInspector and EvidenceInspector with an unreachable placeholder fallback.
 */
import { describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";

const contextRailGate = vi.hoisted(() => ({ current: null as Promise<void> | null }));
const alphaGenomeRailGate = vi.hoisted(() => ({ current: null as Promise<void> | null }));
vi.mock("../SplicingRail", () => ({ default: () => <div data-testid="rail-splicing" /> }));
vi.mock("../ResidueShiftInspector", () => ({ default: () => <div data-testid="rail-structure" /> }));
vi.mock("../PopulationRail", () => ({ PopulationRail: () => <div data-testid="rail-clinical" /> }));
vi.mock("../EvidenceContextRail", async () => {
  if (contextRailGate.current) await contextRailGate.current;
  return { EvidenceContextRail: () => <div data-testid="rail-context" /> };
});
vi.mock("../AlphaGenomeRail", async () => {
  if (alphaGenomeRailGate.current) await alphaGenomeRailGate.current;
  return { AlphaGenomeRail: () => <div data-testid="rail-alphagenome" /> };
});

import { EvidenceInspector } from "../EvidenceInspector";
import { EVIDENCE_TABS, findEvidenceTab, isEvidenceTabId } from "../../../shared/evidenceTabs";
import { EVIDENCE_SUB_ITEMS } from "../../MasterSidebar";
import { EVIDENCE_GUIDES, RESEARCH_GUIDES } from "../../../shared/researchGuides";
import { emptyWorkspace } from "../../ui/AnalysisEmptyState";

describe("Evidence tab registry", () => {
  it("is the sidebar's list, in order, with the same labels", () => {
    expect(EVIDENCE_SUB_ITEMS).toEqual(EVIDENCE_TABS.map(({ id, label }) => ({ id, label })));
  });

  it("gives every tab a research guide that exists, a subtitle and a detail view", () => {
    for (const tab of EVIDENCE_TABS) {
      expect(RESEARCH_GUIDES[EVIDENCE_GUIDES[tab.id]], tab.id).toBeDefined();
      expect(tab.subtitle.length).toBeGreaterThan(0);
      expect(tab.detailView.length).toBeGreaterThan(0);
    }
  });

  it("carries the exact research guide title for every tab without importing researchGuides in the dashboard shell", () => {
    for (const tab of EVIDENCE_TABS) {
      expect((tab as { guideTitle?: string }).guideTitle, tab.id).toBe(
        RESEARCH_GUIDES[EVIDENCE_GUIDES[tab.id]].title,
      );
    }
  });

  it("titles the empty workspace with the registry label", () => {
    for (const tab of EVIDENCE_TABS) expect(emptyWorkspace("evidence", tab.id)?.title).toBe(tab.label);
  });

  it("recognises only registered ids", () => {
    expect(isEvidenceTabId("species-models")).toBe(true);
    expect(isEvidenceTabId("thresholds")).toBe(false);
    expect(findEvidenceTab("CLINICAL")?.id).toBe("clinical");
  });
});

describe("EvidenceInspector routes every tab, including the two ViewInspector used to route", () => {
  const result: any = { metadata: { gene: "UROD", variant: "p.Gly318Arg" } };
  it.each([["splicing"], ["structure"]])("renders the %s rail", tab => {
    const { getByTestId, container } = render(<EvidenceInspector analysisResult={result} activeEvidenceTab={tab} />);
    expect(getByTestId(`rail-${tab}`)).toBeTruthy();
    expect(container.textContent).not.toMatch(/placeholder/);
  });

  it("falls back to the Population rail for an unknown id, as the tab body does", () => {
    const { getByTestId } = render(<EvidenceInspector analysisResult={result} activeEvidenceTab="no-such-tab" />);
    expect(getByTestId("rail-clinical")).toBeTruthy();
  });

  it("renders a [data-inspector-suspending] boundary while a lazy rail chunk is pending and resolves cleanly", async () => {
    let resolveGate!: () => void;
    contextRailGate.current = new Promise<void>(resolve => {
      resolveGate = resolve;
    });
    try {
      const { container, findByTestId, queryByTestId } = render(
        <EvidenceInspector analysisResult={result} activeEvidenceTab="gene-disease" />,
      );
      expect(container.querySelector("[data-inspector-suspending]")).not.toBeNull();
      expect(container.querySelector('[role="status"]')?.textContent).toContain("Loading inspector…");
      expect(queryByTestId("rail-context")).toBeNull();

      await act(async () => {
        resolveGate();
      });
      expect(await findByTestId("rail-context")).toBeTruthy();
      expect(container.querySelector("[data-inspector-suspending]")).toBeNull();
    } finally {
      contextRailGate.current = null;
    }
  });

  it("isolates a rejecting lazy rail in a keyed ErrorBoundary without crashing the host and recovers on tab switch", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    let rejectGate!: (reason?: unknown) => void;
    alphaGenomeRailGate.current = new Promise<void>((_resolve, reject) => {
      rejectGate = reject;
    });
    try {
      const { container, findByText, getByTestId, queryByRole, queryByText, rerender } = render(
        <EvidenceInspector analysisResult={result} activeEvidenceTab="alphagenome" />,
      );
      const pendingStatus = queryByRole("status")?.textContent ?? null;
      const host = container.querySelector("[data-evidence-rail='alphagenome']");
      expect(host).not.toBeNull();

      await act(async () => {
        rejectGate(new Error("AlphaGenome rail load failed"));
      });

      expect(await findByText("Component Render Failed")).toBeTruthy();
      expect(pendingStatus).toContain("Loading inspector…");
      expect(container.querySelector("[data-evidence-rail='alphagenome']")).not.toBeNull();

      rerender(<EvidenceInspector analysisResult={result} activeEvidenceTab="clinical" />);
      expect(getByTestId("rail-clinical")).toBeTruthy();
      expect(queryByText("Component Render Failed")).toBeNull();
    } finally {
      alphaGenomeRailGate.current = null;
      consoleError.mockRestore();
    }
  });
});
