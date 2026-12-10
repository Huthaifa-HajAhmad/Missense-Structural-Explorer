import { beforeEach, describe, expect, it } from "vitest";
import { useVariantAnalysisStore } from "../useVariantAnalysisStore";

describe("VariantAnalysisStore structural & state-machine invariants", () => {
  beforeEach(() => {
    useVariantAnalysisStore.getState().resetVariantAnalysisState();
    useVariantAnalysisStore.setState({ gene: "", variant: "", uniprotId: "" });
  });

  it("updateAnalysisResultSlice guards against stale variant updates via result.metadata.variant even when top-level variant is unset", () => {
    useVariantAnalysisStore.getState().setAnalysisState({
      isLoading: false,
      error: null,
      result: {
        analysis: "Initial BRAF V600E report",
        metadata: {
          gene: "BRAF",
          variant: "p.Val600Glu",
          uniprotId: "P15056",
        },
      } as any,
    });

    // Stale callback from an earlier variant ("p.Gly469Ala") must NOT overwrite "p.Val600Glu"
    useVariantAnalysisStore
      .getState()
      .updateAnalysisResultSlice("analysis", "STALE OVERWRITE", "p.Gly469Ala");
    expect(useVariantAnalysisStore.getState().analysisState.result?.analysis).toBe(
      "Initial BRAF V600E report",
    );

    // Matching targetVariant updates cleanly
    useVariantAnalysisStore
      .getState()
      .updateAnalysisResultSlice("analysis", "Updated BRAF V600E report", "p.Val600Glu");
    expect(useVariantAnalysisStore.getState().analysisState.result?.analysis).toBe(
      "Updated BRAF V600E report",
    );
  });

  it("setVariantBiophysics({ isFolding: false }) clears stale foldingProgress identically to setIsFolding(false)", () => {
    const store = useVariantAnalysisStore.getState();
    store.setVariantBiophysics({
      isFolding: true,
      foldingProgress: {
        phase: "repairing",
        elapsedMs: 12_000,
        receivedAt: Date.now(),
        queuePosition: 0,
        queueEtaMs: null,
      },
    });
    expect(useVariantAnalysisStore.getState().foldingProgress?.phase).toBe("repairing");
    expect(useVariantAnalysisStore.getState().primaryBiophysics.foldingProgress?.phase).toBe(
      "repairing",
    );

    store.setVariantBiophysics({ isFolding: false });
    expect(useVariantAnalysisStore.getState().isFolding).toBe(false);
    expect(useVariantAnalysisStore.getState().foldingProgress).toBeNull();
    expect(useVariantAnalysisStore.getState().primaryBiophysics.foldingProgress).toBeNull();
  });
});
