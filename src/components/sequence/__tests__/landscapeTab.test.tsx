// @vitest-environment jsdom
/**
 * Landscape tab, rendered. Pins what lives in markup rather than in pure rules:
 *   — the focus heatmap shows single substitutions on the calibrated bands, marks the queried one,
 *     and hatches substitutions one SNV cannot reach;
 *   — the overview moves the window and reports a lane it could not load as "not loaded";
 *   — loading / failure states for the sequence.
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AlphaGenomeSaturationPosition, LandscapeResidueItem } from "../../../shared/contracts";

const landscapeApi = vi.hoisted(() => ({
  getLandscapeData: vi.fn(),
  getLandscapeOverview: vi.fn(() => new Promise(() => {})),
  getLandscapeContext: vi.fn(() => new Promise(() => {}))
}));
const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock("../../../apiClient", () => ({
  useApiClient: () => ({ fetchWithAuth, apiClient: landscapeApi })
}));
const sequenceState = { sequence: "", isLoading: false, error: null as string | null };
vi.mock("../../../hooks/useProteinSequence", () => ({ useProteinSequence: () => sequenceState }));
vi.mock("../../../context/SettingsContext", () => ({ useSettings: () => ({ settings: { seqColorScheme: "chemical" } }) }));

import { LandscapeFocus } from "../LandscapeFocus";
import { LandscapeOverview } from "../LandscapeOverview";
import { GenomicSaturationHeatmap } from "../GenomicSaturationHeatmap";
import { alignCodonsToSequence, codonsByResidue } from "../useAlphaGenomeRegion";
import SequenceVisualizer, { resolveTarget } from "../../SequenceVisualizer";
import { useVariantAnalysisStore } from "../../../stores/useVariantAnalysisStore";
import { toOneLetter } from "../sequenceConstants";

// NAE1-like: residue 116 is D (coding GAT), gene on the − strand. Genomic positions descend 5'→3'.
const minusStrandCodon: AlphaGenomeSaturationPosition[] = [
  { pos: 102, ref: "C", isExonic: true, codonIndex: 116, codonPosition: 1, variants: { A: { phred: 22 }, G: { phred: 8 }, T: { phred: 15 } }, meanPhred: 15, maxPhred: 22 },
  { pos: 101, ref: "T", isExonic: true, codonIndex: 116, codonPosition: 2, variants: { A: { phred: 3 }, C: { phred: 12 }, G: { phred: 25 } }, meanPhred: 13, maxPhred: 25 },
  { pos: 100, ref: "A", isExonic: true, codonIndex: 116, codonPosition: 3, variants: { C: { phred: 1 }, G: { phred: 2 }, T: { phred: 3 } }, meanPhred: 2, maxPhred: 3 }
] as any;

const rows = new Map<number, LandscapeResidueItem>([
  [115, { residx: 115, amMean: 0.1, amMax: 0.2, amCount: 6, revelMean: 0.2, revelCount: 6, gerp: 5, phylop: 8, nucleotideCount: 3, substitutions: [{ alt: "P", am: 0.95, revel: 0.8 }] }],
  [
    116,
    {
      residx: 116, amMean: 0.4, amMax: 0.9, amCount: 7, revelMean: 0.3, revelCount: 7, gerp: 4.8, phylop: 7.6, nucleotideCount: 3,
      substitutions: [
        { alt: "G", am: 0.362, revel: 0.231 },
        { alt: "V", am: 0.95, revel: 0.9 },
        { alt: "N", am: 0.1, revel: 0.1 }
      ]
    }
  ]
]);

function renderFocus(onPickSubstitution = vi.fn()) {
  render(
    <LandscapeFocus
      residues={["N", "D"]}
      start={115}
      target={{ wt: "D", pos: 116, mut: "G" }}
      width={15}
      rows={rows}
      mode="mean"
      colorBy="alphaMissense"
      variantScores={{ revel: 0.231, am: 0.362, gerp: 4.78, phylop: 7.64 }}
      domains={[{ name: "Domain 1", start: 100, end: 116, kind: "domain" }]}
      selected={null}
      hoveredPos={null}
      loadingWindow={false}
      codons={codonsByResidue(minusStrandCodon, "-")}
      onPickResidue={vi.fn()}
      onPickSubstitution={onPickSubstitution}
      onHover={vi.fn()}
    />
  );
}

describe("LandscapeFocus", () => {
  it("colours single substitutions on the calibrated bands and outlines the queried one", () => {
    const pick = vi.fn();
    renderFocus(pick);
    const query = screen.getByLabelText(/^D116G: AlphaMissense 0\.362 \(Indeterminate\) · the queried variant/);
    expect(query.getAttribute("data-band")).toBe("indeterminate");
    expect(query.getAttribute("data-focus")).toBe("target");
    expect(screen.getByLabelText(/^D116V: AlphaMissense 0\.950 \(PP3 Moderate\)/).getAttribute("data-band")).toBe("pp3-moderate");
    fireEvent.click(query);
    expect(pick).toHaveBeenCalledWith(116, "G");
  });

  it("hatches substitutions one SNV cannot reach, using the codon of the AlphaGenome region", () => {
    renderFocus();
    // GAT → W needs two changes; GAT → E (GAA/GAG) is one change but unscored here.
    expect(screen.getByLabelText(/^D116W: needs two or more nucleotide changes/).getAttribute("data-band")).toBe("unreachable");
    expect(screen.getByLabelText(/^D116E: no AlphaMissense score \(SNV-reachable\)/).getAttribute("data-band")).toBe("unscored");
  });
});

describe("LandscapeOverview", () => {
  it("moves the window from the keyboard without selecting, and says when a lane was not loaded", () => {
    const pick = vi.fn();
    const move = vi.fn();
    render(
      <LandscapeOverview
        length={534}
        status="ready"
        positions={[]}
        context={{ clinvar: null, gnomad: [], regions: [], regionsStatus: "none", transcript: null, regionsBasis: "gnomAD v4.1.1 genomic intervals", errors: ["ClinVar not loaded"] }}
        domains={[]}
        domainsLoaded
        window={{ start: 101, end: 131 }}
        targetPos={116}
        mode="mean"
        lanes={{ clinvar: true, gnomad: true, regions: true }}
        onMove={move}
        onPick={pick}
        pageStep={31}
      />
    );
    const slider = screen.getByRole("slider");
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(move).toHaveBeenLastCalledWith(117);
    fireEvent.keyDown(slider, { key: "PageDown" });
    expect(move).toHaveBeenLastCalledWith(147);
    expect(pick).not.toHaveBeenCalled();
    expect(screen.getByText("ClinVar not loaded")).toBeTruthy();
    expect(screen.getByText("no regional missense constraint call for this gene")).toBeTruthy();
  });

  it("renders AlphaMissense scores and shows pending context states while context is loading", () => {
    render(
      <LandscapeOverview
        length={100}
        status="ready"
        contextStatus="loading"
        positions={[{ residx: 10, amMean: 0.82, revelMean: null, gerp: null, phylop: null }]}
        context={null}
        domains={[]}
        domainsLoaded
        window={{ start: 1, end: 31 }}
        targetPos={10}
        mode="mean"
        lanes={{ clinvar: true, gnomad: true, regions: true }}
        onMove={vi.fn()}
        onPick={vi.fn()}
        pageStep={31}
      />
    );
    expect(screen.queryByText("Loading whole-protein scores…")).toBeNull();
    expect(screen.getByText("ClinVar context pending")).toBeTruthy();
    expect(screen.getByText("gnomAD context pending")).toBeTruthy();
    expect(screen.getByText("Regional constraint pending")).toBeTruthy();
  });
});

describe("GenomicSaturationHeatmap on a − strand gene", () => {
  it("complements bases and still highlights the queried substitution", () => {
    render(
      <GenomicSaturationHeatmap
        region={{
          params: { chrom: "16", start: 100, end: 102, clamped: false, strand: "-", exonNumber: 6, exonStart: 100, exonEnd: 102 },
          data: { chrom: "16", start: 100, end: 102, strand: "-", positions: minusStrandCodon } as any,
          pending: false,
          error: null,
          reload: vi.fn()
        }}
        genomicPos={101}
        genomicAlt="C"
        mutationIndex={116}
        residueIndex={null}
      />
    );
    expect(screen.getByText("coding strand (−), complemented")).toBeTruthy();
    const queried = screen.getByLabelText(/chr16:101 T>C .*AVI Phred 12\.0/);
    expect(queried.getAttribute("data-base")).toBe("G");
    expect(screen.getByLabelText(/^Reference A at chr16:101/)).toBeTruthy();
  });

  it("isolates the grid and distant codon chunks while highlighting only the hovered codon", () => {
    let distantVariantReads = 0;
    let distantCodonPosReads = 0;
    const distantVariants = { A: { phred: 4 }, C: { phred: 5 }, T: { phred: 6 } };
    const distantPos: any = {
      pos: 168,
      ref: "G",
      isExonic: true,
      codonIndex: 90,
      meanPhred: 5,
      maxPhred: 6
    };
    Object.defineProperty(distantPos, "variants", {
      enumerable: true,
      get() {
        distantVariantReads += 1;
        return distantVariants;
      }
    });
    Object.defineProperty(distantPos, "codonPosition", {
      enumerable: true,
      get() {
        distantCodonPosReads += 1;
        return 1;
      }
    });

    const spacerPositions: AlphaGenomeSaturationPosition[] = [];
    // Build positions 169..103 (with 168 instrumented) so pos 168 sits in chunk 0 (indices 0..63)
    // and the hovered codon (pos 102..100, codon 116) sits in chunk 1 (indices 64..70).
    spacerPositions.push({
      pos: 169,
      ref: "G",
      isExonic: false,
      codonIndex: null,
      codonPosition: null,
      variants: { A: { phred: 4 }, C: { phred: 5 }, T: { phred: 6 } },
      meanPhred: 5,
      maxPhred: 6
    } as any);
    spacerPositions.push(distantPos);
    for (let pos = 167; pos >= 103; pos -= 1) {
      const offset = 168 - pos;
      spacerPositions.push({
        pos,
        ref: "G",
        isExonic: true,
        codonIndex: 90 + Math.floor(offset / 3),
        codonPosition: (offset % 3) + 1,
        variants: { A: { phred: 4 }, C: { phred: 5 }, T: { phred: 6 } },
        meanPhred: 5,
        maxPhred: 6
      } as any);
    }

    const withFlank: AlphaGenomeSaturationPosition[] = [
      ...spacerPositions,
      ...minusStrandCodon,
      { pos: 99, ref: "T", isExonic: false, codonIndex: null, codonPosition: null, variants: { A: { phred: 2 }, C: { phred: 3 }, G: { phred: 4 } }, meanPhred: 3, maxPhred: 4 }
    ] as any;

    render(
      <GenomicSaturationHeatmap
        region={{
          params: { chrom: "16", start: 99, end: 169, clamped: false, strand: "-", exonNumber: 6, exonStart: 100, exonEnd: 168 },
          data: { chrom: "16", start: 99, end: 169, strand: "-", positions: withFlank } as any,
          pending: false,
          error: null,
          reload: vi.fn()
        }}
        genomicPos={101}
        genomicAlt="C"
        mutationIndex={116}
        residueIndex={115}
      />
    );
    expect(distantVariantReads).toBeGreaterThan(0);
    expect(distantCodonPosReads).toBeGreaterThan(0);
    distantVariantReads = 0;
    distantCodonPosReads = 0;

    const cell = screen.getByLabelText(/chr16:101 T>C .*AVI Phred 12\.0/);
    fireEvent.mouseEnter(cell);

    // Quick-HUD updates on hover while the memoized grid and distant codon chunk skip re-render.
    expect(screen.getByText(/Codon Residue #116/)).toBeTruthy();
    expect(distantVariantReads).toBe(0);
    expect(distantCodonPosReads).toBe(0);

    // Flank bracket (codonIndex: null) must not match undefined hoveredResidueIndex.
    const flankBracket = screen.getByTitle("Genomic Pos: 99 | Codon: Flank Pos: -");
    expect(flankBracket.className).not.toContain("border-cs-text-primary");
    expect(flankBracket.className).toContain("border-cs-border-subtle");

    // Roving tabindex still advances with ArrowRight (on − strand, displayed base A is genomic T, the ref at 101).
    expect(screen.getByLabelText(/^Reference A at chr16:101/).getAttribute("tabindex")).toBe("0");
    fireEvent.keyDown(screen.getByRole("group", { name: /Saturation grid/ }), { key: "ArrowRight" });
    expect(screen.getByLabelText(/chr16:100 A>T/).getAttribute("tabindex")).toBe("0");
  });
});

describe("SequenceVisualizer residue window", () => {
  const SEQUENCE = "M".repeat(100) + "SGSFVEESPENLLDNDPSFFCRFTVVVATQL" + "A".repeat(50);
  const renderViewer = () =>
    render(<SequenceVisualizer uniprotId="Q13564" gene="NAE1" variant="p.Asp116Gly" residueIndex={116} landscapeData={[...rows.values()]} />);

  beforeEach(() => {
    sequenceState.sequence = SEQUENCE;
    landscapeApi.getLandscapeData.mockReset();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    sequenceState.sequence = "";
    useVariantAnalysisStore.setState({ landscapeOverview: null, analysisState: { isLoading: false, error: null, result: null } as any });
    vi.restoreAllMocks();
  });

  it("says so when the scores for the window could not be fetched, and asks again on Retry for the same span", async () => {
    const errors = vi.spyOn(console, "error");
    landscapeApi.getLandscapeData.mockRejectedValueOnce(new Error("network down")).mockResolvedValueOnce({ landscapeData: [] }).mockImplementation(() => new Promise(() => {}));
    renderViewer();
    fireEvent.click(screen.getByRole("tab", { name: "Focus residue" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/could not be loaded/);
    expect(landscapeApi.getLandscapeData).toHaveBeenCalledTimes(1);
    const firstSpan = landscapeApi.getLandscapeData.mock.calls[0][0].landscapeWindow;

    fireEvent.click(within(alert).getByRole("button", { name: "Retry residue scores" }));
    await waitFor(() => expect(landscapeApi.getLandscapeData).toHaveBeenCalledTimes(2));
    expect(landscapeApi.getLandscapeData.mock.calls[1][0].landscapeWindow).toEqual(firstSpan);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(landscapeApi.getLandscapeData).toHaveBeenCalledTimes(2);
    expect(errors.mock.calls.flat().join(" ")).not.toContain("Maximum update depth exceeded");
  });

  const pipelineContext = {
    uniprotId: "Q13564", acmgWeighting: "standard", assembly: "GRCh38", genomicCoordinates: "3-71024345-T-C",
    resolvedAssembly: "GRCh38", liftedGenomicCoordinates: "", numberingBasis: "", numberingProof: "np1.body.sig",
    userDirections: "", simulationConditions: "", providerConfiguration: ""
  };
  const showRun = (variant: string, context: Record<string, unknown> = pipelineContext) =>
    useVariantAnalysisStore.setState({
      landscapeOverview: null,
      analysisState: { isLoading: false, error: null, result: { metadata: { variant, uniprotId: "Q13564", pipelineContext: context } } } as any
    });

  it("sends the run's coordinate and numbering proof with the landscape requests, so the server judges the same residue", async () => {
    showRun("p.Asp116Gly");
    landscapeApi.getLandscapeData.mockResolvedValue({ landscapeData: [] });
    landscapeApi.getLandscapeOverview.mockClear();
    landscapeApi.getLandscapeContext.mockClear();
    // The overview answers without its context, so the viewer asks for the context in a second request.
    landscapeApi.getLandscapeOverview.mockResolvedValueOnce({ meta: { transcript: "ENST00000001" }, context: null });
    renderViewer();
    fireEvent.click(screen.getByRole("tab", { name: "Focus residue" }));
    await waitFor(() => expect(landscapeApi.getLandscapeData).toHaveBeenCalled());
    const runFields = { genomicCoordinates: "3-71024345-T-C", assembly: "GRCh38", numberingProof: "np1.body.sig" };
    expect(landscapeApi.getLandscapeData.mock.calls[0][0]).toMatchObject(runFields);
    await waitFor(() => expect(landscapeApi.getLandscapeOverview).toHaveBeenCalled());
    expect((landscapeApi.getLandscapeOverview.mock.calls[0] as any[])[0]).toMatchObject(runFields);
    await waitFor(() => expect(landscapeApi.getLandscapeContext).toHaveBeenCalled());
    expect((landscapeApi.getLandscapeContext.mock.calls[0] as any[])[0]).toMatchObject(runFields);
  });

  it("does not send another variant's coordinate or proof, even on the same protein", async () => {
    showRun("p.Asp116Ala");
    landscapeApi.getLandscapeData.mockResolvedValue({ landscapeData: [] });
    renderViewer();
    fireEvent.click(screen.getByRole("tab", { name: "Focus residue" }));
    await waitFor(() => expect(landscapeApi.getLandscapeData).toHaveBeenCalled());
    expect(landscapeApi.getLandscapeData.mock.calls[0][0]).not.toHaveProperty("numberingProof");
    expect(landscapeApi.getLandscapeData.mock.calls[0][0]).not.toHaveProperty("genomicCoordinates");
  });

  it("takes the run's fields when the search shows the reported, renumbered form of the same variant", async () => {
    useVariantAnalysisStore.setState({
      landscapeOverview: null,
      analysisState: { isLoading: false, error: null, result: {
        metadata: { variant: "p.Asp107Gly", uniprotId: "Q13564", pipelineContext },
        numberingRemap: { from: { hgvsp: "p.Asp116Gly", isoform: "Q13564-2" } }
      } } as any
    });
    landscapeApi.getLandscapeData.mockResolvedValue({ landscapeData: [] });
    render(<SequenceVisualizer uniprotId="Q13564" gene="NAE1" variant="Q13564-2:p.Asp116Gly" residueIndex={116} landscapeData={[...rows.values()]} />);
    fireEvent.click(screen.getByRole("tab", { name: "Focus residue" }));
    await waitFor(() => expect(landscapeApi.getLandscapeData).toHaveBeenCalled());
    expect(landscapeApi.getLandscapeData.mock.calls[0][0]).toMatchObject({ numberingProof: "np1.body.sig" });
  });

  it("keeps a window request running when the run's saved context is replaced by an equal copy", async () => {
    showRun("p.Asp116Gly");
    landscapeApi.getLandscapeData.mockReturnValue(new Promise(() => {}));
    renderViewer();
    fireEvent.click(screen.getByRole("tab", { name: "Focus residue" }));
    await waitFor(() => expect(landscapeApi.getLandscapeData).toHaveBeenCalledTimes(1));

    act(() => { showRun("p.Asp116Gly", { ...pipelineContext }); });

    expect((landscapeApi.getLandscapeData.mock.calls[0] as any[])[1].aborted).toBe(false);
  });

  it("asks again for a window whose request was cancelled when the run's fields changed", async () => {
    showRun("p.Asp116Gly");
    landscapeApi.getLandscapeData.mockReturnValue(new Promise(() => {}));
    renderViewer();
    fireEvent.click(screen.getByRole("tab", { name: "Focus residue" }));
    await waitFor(() => expect(landscapeApi.getLandscapeData).toHaveBeenCalledTimes(1));

    act(() => { showRun("p.Asp116Gly", { ...pipelineContext, numberingProof: "np1.newer.sig" }); });

    await waitFor(() => expect(landscapeApi.getLandscapeData).toHaveBeenCalledTimes(2));
    expect(landscapeApi.getLandscapeData.mock.calls[1][0]).toMatchObject({ numberingProof: "np1.newer.sig" });
  });

  it("raises no alert when the request is cancelled by moving on", async () => {
    landscapeApi.getLandscapeData.mockRejectedValue(Object.assign(new Error("aborted"), { name: "AbortError" }));
    renderViewer();
    fireEvent.click(screen.getByRole("tab", { name: "Focus residue" }));
    await waitFor(() => expect(landscapeApi.getLandscapeData).toHaveBeenCalled());
    await Promise.resolve();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("SequenceVisualizer states", () => {
  it("says it is loading while the sequence loads, not that the user must run an analysis", () => {
    sequenceState.isLoading = true;
    render(<SequenceVisualizer uniprotId="Q13564" gene="NAE1" variant="p.Asp116Gly" residueIndex={116} />);
    expect(screen.getByRole("status").textContent).toMatch(/Loading the UniProt sequence for Q13564/);
    expect(screen.queryByText(/Analyze Mutation Effect/)).toBeNull();
    sequenceState.isLoading = false;
  });

  it("reports a failed sequence load as a failure", () => {
    sequenceState.error = "UniProt sequence data unavailable.";
    render(<SequenceVisualizer uniprotId="Q13564" gene="NAE1" variant="p.Asp116Gly" residueIndex={116} />);
    expect(within(screen.getByRole("alert")).getByText(/could not be loaded/)).toBeTruthy();
    sequenceState.error = null;
  });

  it("lays out finding, overview and focus once the sequence and scores are in", () => {
    sequenceState.sequence = "M".repeat(100) + "SGSFVEESPENLLDNDPSFFCRFTVVVATQL" + "A".repeat(50);
    render(
      <SequenceVisualizer
        uniprotId="Q13564"
        gene="NAE1"
        variant="p.Asp116Gly"
        residueIndex={116}
        landscapeData={[...rows.values()]}
        conservationData={{ revel: 0.231 }}
        predictorData={{ amPathogenicity: 0.362 }}
      />
    );
    expect(screen.getByRole("slider", { name: "Focus window position" })).toBeTruthy();
    expect(screen.queryByRole("group", { name: /Substitution heatmap/ })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Focus residue" }));
    expect(screen.getByText(/^D116G: REVEL 0\.231 \(BP4\) · AlphaMissense 0\.362 \(Indeterminate\); it ranks 2 of the 3 substitutions with an AlphaMissense score/)).toBeTruthy();
    expect(screen.queryByRole("slider")).toBeNull();
    expect(screen.getByRole("group", { name: /Substitution heatmap/ })).toBeTruthy();
    expect(screen.queryByText(/Nucleotides · coding strand/)).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Nucleotide map" }));
    expect(screen.queryByRole("group", { name: /Substitution heatmap/ })).toBeNull();
    expect(screen.queryByRole("slider")).toBeNull();
    sequenceState.sequence = "";
  });

  it("displays gene-wide context as loading while background context is pending, not as a failure", () => {
    sequenceState.sequence = "M".repeat(100) + "SGSFVEESPENLLDNDPSFFCRFTVVVATQL" + "A".repeat(50);
    useVariantAnalysisStore.setState({
      landscapeOverview: {
        key: "NAE1|p.Asp116Gly|Q13564",
        status: "ready",
        contextStatus: "loading",
        data: {
          positions: [],
          meta: { source: "dbnsfp-local", sourceVersion: "dbNSFP 4.9a", transcriptBasis: "mane", transcript: "ENST1", window: null, referenceSequence: null, cached: false, qualityFlags: [], retrievedAt: "2026-10-15T00:00:00Z" },
          context: null
        },
        error: null
      }
    });

    render(
      <SequenceVisualizer
        uniprotId="Q13564"
        gene="NAE1"
        variant="p.Asp116Gly"
        residueIndex={116}
        landscapeData={[...rows.values()]}
        conservationData={{ revel: 0.231 }}
        predictorData={{ amPathogenicity: 0.362 }}
      />
    );

    fireEvent.click(screen.getByRole("tab", { name: "Focus residue" }));
    expect(screen.getByText(/Gene-wide ClinVar, gnomAD and regional-constraint context is loading/)).toBeTruthy();
    expect(screen.queryByText(/ClinVar, gnomAD and regional constraint could not be loaded/)).toBeNull();
    sequenceState.sequence = "";
  });
});

describe("SequenceVisualizer data cautions", () => {
  it("shows source-quality cautions on the Whole protein tab, not only on Focus residue", () => {
    sequenceState.sequence = "M".repeat(100) + "SGSFVEESPENLLDNDPSFFCRFTVVVATQL" + "A".repeat(50);
    render(
      <SequenceVisualizer
        uniprotId="Q13564"
        gene="NAE1"
        variant="p.Asp116Gly"
        residueIndex={116}
        landscapeData={[...rows.values()]}
        landscapeMeta={{ source: "dbnsfp-local", sourceVersion: "dbNSFP 4.9a", transcriptBasis: "mane", transcript: "ENST1", cached: false, qualityFlags: ["truncated:5000"] } as any}
        conservationData={{ revel: 0.231 }}
        predictorData={{ amPathogenicity: 0.362 }}
      />
    );
    expect(screen.getByRole("tab", { name: "Whole protein", selected: true })).toBeTruthy();
    // One notice that names how many cautions it holds, above the heading, open so the reader sees them.
    const summary = screen.getByText("Data cautions (1) — review before comparing scores");
    const notice = summary.closest("details")!;
    expect(notice.open).toBe(true);
    const heading = screen.getByRole("heading", { name: "Residue landscape" });
    expect(notice.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(notice).getByText(/The source stopped at its row limit/)).toBeTruthy();
    fireEvent.click(summary);
    expect(notice.open).toBe(false);
    fireEvent.click(summary);
    // Focus residue no longer carries its own copy: the notice is the one home for cautions.
    fireEvent.click(screen.getByRole("tab", { name: "Focus residue" }));
    expect(screen.getAllByText(/The source stopped at its row limit/)).toHaveLength(1);
    sequenceState.sequence = "";
  });
});

describe("SequenceVisualizer regional O/E when the run could not place the intervals", () => {
  it("withholds the overview's regional O/E as the inspector does, not as a number", () => {
    sequenceState.sequence = "M".repeat(100) + "SGSFVEESPENLLDNDPSFFCRFTVVVATQL" + "A".repeat(50);
    useVariantAnalysisStore.setState({
      landscapeOverview: {
        key: "NAE1|p.Asp116Gly|Q13564",
        status: "ready",
        contextStatus: "ready",
        data: {
          positions: [],
          meta: { source: "dbnsfp-local", sourceVersion: "dbNSFP 4.9a", transcriptBasis: "mane", transcript: "ENST1", window: null, referenceSequence: null, cached: false, qualityFlags: [], retrievedAt: "2026-10-15T00:00:00Z" },
          context: { clinvar: null, gnomad: [], regions: [{ start: 1, end: 50, oe: 0.5, pValue: 0.01 }], regionsStatus: "available", transcript: null, regionsBasis: "gnomAD v4.1.1 genomic intervals", errors: [] }
        },
        error: null
      } as any,
      analysisState: { isLoading: false, error: null, result: { gnomadConstraint: { regionalStatus: "unverified-locus" } } } as any
    });
    render(<SequenceVisualizer uniprotId="Q13564" gene="NAE1" variant="p.Asp116Gly" residueIndex={116} landscapeData={[...rows.values()]} />);
    expect(screen.getByText("Regional O/E withheld")).toBeTruthy();
    expect(screen.queryByText(/regional missense O\/E 0\.50/)).toBeNull();
    useVariantAnalysisStore.setState({ landscapeOverview: null, analysisState: { isLoading: false, error: null, result: null } as any });
    sequenceState.sequence = "";
  });
});

describe("Focus residue window stepping", () => {
  it("moves the window one width at a time and disables a step at the protein's end", () => {
    sequenceState.sequence = "M".repeat(100) + "SGSFVEESPENLLDNDPSFFCRFTVVVATQL" + "A".repeat(50);
    render(<SequenceVisualizer uniprotId="Q13564" gene="NAE1" variant="p.Asp116Gly" residueIndex={116} landscapeData={[...rows.values()]} />);
    fireEvent.click(screen.getByRole("tab", { name: "Focus residue" }));
    expect(screen.getByText(/Finding · residues 101–131/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Next 31/ }));
    expect(screen.getByText(/Finding · residues 132–162/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Next 31/ }));
    expect(screen.getByText(/Finding · residues 151–181/)).toBeTruthy();
    expect((screen.getByRole("button", { name: /Next 31/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /Previous 31/ }));
    expect(screen.getByText(/Finding · residues 120–150/)).toBeTruthy();
    sequenceState.sequence = "";
  });
});

describe("resolveTarget", () => {
  it("normalises three-letter amino acids, trims, and drops names it does not know", () => {
    expect(toOneLetter(" Asp ")).toBe("D");
    expect(toOneLetter("g")).toBe("G");
    expect(toOneLetter("Ter")).toBe("");
    expect(toOneLetter(null)).toBe("");
  });

  it("takes the pipeline's residue for genomic notation instead of following the selection", () => {
    expect(resolveTarget("16-66823281-T-C", { pos: 116, wt: "D", mut: "G" })).toEqual({ pos: 116, wt: "D", mut: "G" });
    expect(resolveTarget("16-66823281-T-C", null).pos).toBe(0);
  });

  it("prefers the resolved (remapped) numbering over the typed one", () => {
    expect(resolveTarget("p.Asp125Gly", { pos: 116, wt: "Asp", mut: "Gly" })).toEqual({ pos: 116, wt: "D", mut: "G" });
    expect(resolveTarget("p.Asp116Gly", null)).toEqual({ pos: 116, wt: "D", mut: "G" });
  });
});

describe("alignCodonsToSequence", () => {
  it("keeps a codon that encodes its residue and drops one that does not", () => {
    const seq = "A".repeat(115) + "D";
    const good = codonsByResidue(minusStrandCodon, "-"); // GAT → D at 116
    expect(alignCodonsToSequence(good, seq)).toMatchObject({ mismatches: 0 });
    expect(alignCodonsToSequence(good, seq).codons.has(116)).toBe(true);
    // Genomic A at codon position 2 → coding T: GTT encodes V, not the D drawn at 116.
    const wrong = codonsByResidue(minusStrandCodon.map((p, i) => (i === 1 ? { ...p, ref: "A" } : p)) as any, "-");
    const aligned = alignCodonsToSequence(wrong, seq);
    expect(aligned.mismatches).toBe(1);
    expect(aligned.codons.has(116)).toBe(false);
  });
});
