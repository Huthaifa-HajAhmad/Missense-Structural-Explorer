// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import VariantSearchPanel from "../VariantSearchPanel";
import { useVariantAnalysisStore } from "../../stores/useVariantAnalysisStore";
import { SettingsProvider } from "../../context/SettingsContext";

beforeEach(() => { useVariantAnalysisStore.getState().resetVariantAnalysisState(); });
function renderPipeline() {
  render(<SettingsProvider><VariantSearchPanel /></SettingsProvider>);
}
function seed() {
  const store = useVariantAnalysisStore.getState();
  // Seed a settled core evidence payload so all evidence lanes are read when the 6 stages settle (advisor Must-fix #3).
  store.setAnalysisState({ isLoading: false, error: null, result: {
    metadata: { gene: "SLC12A4", variant: "p.Gln867His", uniprotId: "Q9UP95", pipelineStages: { core: "complete", landscape: "complete" } },
    ruleBasedInsights: { acmgVerdict: "Uncertain Significance", acmgCriteria: [] },
    predictorData: { caddPhred: 24.5 },
    conservationData: { revel: 0.4, spliceai: { max_ds: 0.01, ds_ag: 0.01, ds_al: 0, ds_dg: 0, ds_dl: 0 } },
    gnomadFrequency: { maxAF: 0.002, groupMaxAF: 0.002, exomeAF: 0.002, exomeAC: 20, exomeAN: 10000 },
    serviceStatus: { gnomadFrequency: "ok", uniprotFeatures: "ok" },
    uniprotFeatures: { features: [], subunitComment: "Homodimer." },
    landscapeData: [{ position: 867 }]
  } as any });
  store.setPdbText("ATOM coordinates");
  return store;
}
describe("pipeline rail engine-state parity", () => {
  it("shows delayed readiness guidance in the progress summary and lets the reader dismiss it", () => {
    vi.useFakeTimers();
    try {
      const store = seed();
      store.setFoldingStatus("loading");
      store.setIsFolding(true);
      renderPipeline();
      expect(screen.queryByText(/No need to wait/)).toBeNull();
      act(() => { vi.advanceTimersByTime(10_000); });
      const notice = screen.getByText(/No need to wait/).closest('[role="status"]');
      expect(notice).not.toBeNull();
      expect(notice?.closest('.workbench-pipeline-summary')).not.toBeNull();
      expect(notice).toHaveTextContent('Evidence');
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss notice' }));
      expect(screen.queryByText(/No need to wait/)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
  it("shows real stored energy values without copying them into core evidence", () => {
    const store = seed();
    store.setFoldingStatus("success");
    store.setFoldingEnergetics({ foldx: 2.5 });
    renderPipeline();
    expect(screen.getByText("FoldX ΔΔG = +2.50 kcal/mol · Available")).toBeInTheDocument();
    expect(screen.getByText("On demand")).toBeInTheDocument();
    expect(screen.getByText("6 of 6 settled")).toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuemax", "6");
  });
  it("discloses settled failures and partial readiness instead of pending or all-green success", () => {
    const store = seed();
    store.setFoldingStatus("failed");
    store.setFoldingError("Native process crash through Box64");
    store.setThermompnnStatus("busy");
    renderPipeline();
    expect(screen.getByText("Workspace ready · Partial results")).toBeInTheDocument();
    expect(screen.getByText(/FoldX, ThermoMPNN failed or unavailable/)).toBeInTheDocument();
    expect(screen.getByLabelText("partial results")).toBeInTheDocument();
    expect(screen.getByText("6 of 6 settled")).toBeInTheDocument();
  });
  it("settles rolling spinner and active tab dot to complete checkmark when all 6 stages have settled", () => {
    const store = seed();
    store.setFoldingStatus("success");
    store.setFoldingEnergetics({ foldx: 2.5 });
    renderPipeline();

    // 1. Header shows Workspace ready with no rolling spinner
    expect(screen.getByText("Workspace ready")).toBeInTheDocument();
    expect(document.querySelector(".cs-spinner")).toBeNull();

    // 2. Tab badge shows complete (green dot), not running (pulsing dot)
    expect(screen.getByLabelText("complete")).toBeInTheDocument();
    expect(screen.queryByLabelText("running")).toBeNull();

    // 3. Counter reports 6 of 6 settled
    expect(screen.getByText("6 of 6 settled")).toBeInTheDocument();

    // 4. Explore-early hint notice is dismissed
    expect(screen.queryByText(/No need to wait — the workspace is already live/)).toBeNull();
  });
  it("truthfully displays 'Analysis failed' and structured non-missense refusal prompt on intronic coordinate refusal", () => {
    const store = useVariantAnalysisStore.getState();
    store.setAnalysisState({
      isLoading: false,
      error: 'Analysis query error: Genomic coordinate translated to non-missense consequence (BMI1 p.?): Protein effect unknown: "p.?". The reference annotation does not predict a protein change for this coordinate, so it is not a missense substitution.',
      result: {
        isDemoData: false,
        metadata: {
          gene: "BMI1",
          variant: "p.?",
          uniprotId: "",
          pipelineStages: { core: "error" },
        },
        nonMissenseRefusal: {
          gene: "BMI1",
          hgvsc: "NM_005180.9:c.317-21C>G",
          hgvsp: "p.?",
          consequence: ["intron_variant"],
          isCoding: false,
          hasCodon: false,
          reason: "Intronic variant: does not alter a coding sequence or codon.",
        },
        insights: {
          biochemicalShift: "⚠️ Biochemical Shift Unavailable",
          structuralImpact: "⚠️ Structural Impact Unavailable",
          acmgCriteria: [],
        },
      } as any,
    });

    renderPipeline();

    expect(screen.getByText("Analysis failed")).toBeInTheDocument();
    expect(screen.getByTestId("non-missense-error-prompt")).toBeInTheDocument();
    expect(screen.getByText("Variant Out of Scope: Non-Missense Consequence")).toBeInTheDocument();
    expect(screen.getByText("Non-coding / Intronic · No mature codon")).toBeInTheDocument();
    expect(screen.getByText("NM_005180.9:c.317-21C>G")).toBeInTheDocument();
    expect(screen.getByText(/Does this variant alter a codon\?/)).toBeInTheDocument();
    expect(screen.getByText(/Recommended resolution:/)).toBeInTheDocument();
    expect(screen.getByText(/ClinVar \(NCBI\)/)).toBeInTheDocument();
    expect(screen.getByText(/gnomAD \(Broad\)/)).toBeInTheDocument();
    expect(screen.getByLabelText("analysis failed")).toBeInTheDocument();
  });
});

describe("a run stopped because a source did not answer", () => {
  const stopRun = () => {
    const store = useVariantAnalysisStore.getState();
    store.setCustomGene("KIF1A");
    store.setCustomVariant("S252N");
    store.setCustomUniprot("Q12756");
    store.setAnalysisState({
      isLoading: false,
      error: "UniProt did not answer in time. Try again now.",
      result: {
        metadata: {
          gene: "KIF1A", variant: "p.Ser252Asn", uniprotId: "Q12756", pipelineStages: { core: "error" },
          runFailure: { title: "UniProt did not answer in time", message: "Try again now.", canRetry: true, analysisStarted: false, formNotations: ["S252N"] },
        },
      } as any,
    });
  };

  it("names the source, says that no stage was started, and runs the same query again", () => {
    stopRun();
    const submit = vi.fn();
    render(<SettingsProvider><VariantSearchPanel handleSearchSubmit={submit} /></SettingsProvider>);

    expect(screen.getByText("UniProt did not answer in time")).toBeInTheDocument();
    expect(screen.getByText("Analysis not started")).toBeInTheDocument();
    expect(screen.getAllByText("Not started")).toHaveLength(6);
    expect(screen.getByLabelText("analysis not started")).toBeInTheDocument();
    expect(screen.getByText("0 of 6 settled")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["another variant", () => useVariantAnalysisStore.getState().setCustomVariant("p.Arg316Trp")],
    ["no gene", () => useVariantAnalysisStore.getState().setCustomGene("")],
    ["another protein", () => useVariantAnalysisStore.getState().setCustomUniprot("P04637")],
  ])("withdraws the retry when the form holds %s, which is what would be submitted", (_label, edit) => {
    stopRun();
    renderPipeline();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    act(edit);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });
});
