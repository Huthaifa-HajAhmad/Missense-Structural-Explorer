import { describe, it, expect, vi, beforeEach } from "vitest";
import { executeFullAnalysisWorkflow } from "../workflowOrchestrator";
import { executeFoldxPipeline } from "../foldxService";
import { fetchBiophysicalAnalysis } from "../biophysicalService";
import * as variantCache from "../variantCache";
import { createAnalysisCacheContext } from "../analysisContext";
import { BIOPHYSICS_RETRY_COOLDOWN_MS } from "../../../shared/timeouts";
import { NUMBERING_PROOF_FAN_OUT_WAIT_MS } from "../../../shared/structureLookupBudgets";

vi.mock("../biophysicalService", () => ({
  fetchBiophysicalAnalysis: vi.fn().mockResolvedValue({
    analysis: "Mock biophysics completed",
    clinvar: { classification: "Pathogenic" },
    predictorData: { revel: 0.88 },
    metadata: { gene: "PAH", variant: "p.Arg408Trp", uniprotId: "P00439" }
  }),
  fetchProgressiveLandscape: vi.fn(),
  fetchProgressiveStructuralAssessments: vi.fn(),
  fetchProgressiveMultimer: vi.fn(),
  fetchProgressivePpi: vi.fn()
}));

vi.mock("../structureService", () => ({
  fetchPdbCoordinates: vi.fn().mockResolvedValue("ATOM 1 N ...")
}));

vi.mock("../foldxService", () => ({
  executeFoldxPipeline: vi.fn().mockResolvedValue(undefined)
}));

vi.mock("../narrativeService", () => ({
  generateClinicalNarrative: vi.fn().mockResolvedValue(undefined)
}));

const createMockSinks = () => ({
    search: {
      setGene: vi.fn(),
      setVariant: vi.fn(),
      setUniprotId: vi.fn(),
      setSearchVal: vi.fn(),
      setCustomGene: vi.fn(),
      setCustomVariant: vi.fn(),
      setCustomUniprot: vi.fn(),
      addToHistory: vi.fn(),
      setSelectedResidueIndex: vi.fn()
    },
    analysis: {
      setAnalysisState: vi.fn(),
      setLoadingStep: vi.fn(),
      setIsBiophysicalLoading: vi.fn(),
      setIsStructuralLoading: vi.fn(),
      setIsClinicalLoading: vi.fn(),
      setIsNarrativeLoading: vi.fn()
    },
    biophysical: {
      setIsFolding: vi.fn(),
      setFoldingError: vi.fn(),
      setFoldingStatus: vi.fn(),
      setMutantPdb: vi.fn(),
      setFoldedResidueIndex: vi.fn(),
      setFoldingDdG: vi.fn(),
      setFoldingEnergetics: vi.fn(),
      setThermompnnStatus: vi.fn(),
      setThermompnnError: vi.fn()
    },
    structure: {
      setPdbText: vi.fn(),
      setCustomPdbUrl: vi.fn(),
      setIsStructureLoading: vi.fn(),
      setComputedPocket: vi.fn(), setIsPocketLoading: vi.fn(), setPocketError: vi.fn(),
      setHomologs: vi.fn(), setIsHomologsLoading: vi.fn(),
      setComputedResiduesCache: vi.fn(), setDisruptionPredictor: vi.fn(),
      resetViewerState: vi.fn()
    }
});

describe("workflowOrchestrator", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    variantCache.clearClientVariantCache();
  });

  it("exits early without making calls when activeSignal is already aborted", async () => {
    const sinks = createMockSinks();
    const controller = new AbortController();
    controller.abort();

    const mockApiClient = {
      resolveGene: vi.fn()
    };

    await executeFullAnalysisWorkflow({
      targetGeneArg: "PAH",
      targetVariantArg: "p.Arg408Trp",
      targetUniprotArg: "",
      options: {
        fetchWithAuth: vi.fn(),
        apiClient: mockApiClient,
        settings: { biophysicsConditions: {} },
        userDirections: "",
        sinks: sinks as any
      },
      activeSignal: controller.signal,
      requestId: 1,
      getActiveRequestId: () => 1,
      getTraceContext: () => ({ activeTraceId: "t1", traceStart: 0, addTraceSpan: vi.fn() }),
      fetchHomologs: vi.fn(),
      fetchPocketData: vi.fn(),
      mutantFoldAbortRef: { current: null }
    });

    expect(mockApiClient.resolveGene).not.toHaveBeenCalled();
    expect(sinks.analysis.setAnalysisState).not.toHaveBeenCalled();
  });

  describe("numbering proof for a typed protein notation", () => {
    const run = (apiClient: Record<string, unknown>, targetUniprotArg = "", sinks = createMockSinks(), targetVariantArg = "p.Arg408Trp") => {
      return executeFullAnalysisWorkflow({
        targetGeneArg: "PAH",
        targetVariantArg,
        targetUniprotArg,
        options: { fetchWithAuth: vi.fn(), apiClient, settings: { biophysicsConditions: {} }, userDirections: "", sinks: sinks as any },
        activeSignal: new AbortController().signal,
        requestId: 1,
        getActiveRequestId: () => 1,
        getTraceContext: () => ({ activeTraceId: "t1", traceStart: 0, addTraceSpan: vi.fn() }),
        fetchHomologs: vi.fn(),
        fetchPocketData: vi.fn(),
        mutantFoldAbortRef: { current: null }
      });
    };

    describe("when UniProt does not answer", () => {
      const noAnswer = Object.assign(new Error("UniProt did not answer in time."), {
        status: 503,
        code: "SOURCE_NO_ANSWER",
        details: { sourceFailure: { source: "UniProt", step: "numbering", subject: "p.Arg408Trp", cause: "timeout", elapsedMs: 8000 } },
      });
      /** Replays every state update, because most of them are functions of the state before. */
      const finalFailure = (sinks: ReturnType<typeof createMockSinks>) =>
        sinks.analysis.setAnalysisState.mock.calls.reduce((state: any, [next]: any[]) => (typeof next === "function" ? next(state) : next), null)
          .result.metadata.runFailure;
      beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); });

      it("starts nothing for the residue, and records that the analysis was not started", async () => {
        const { fetchPdbCoordinates } = await import("../structureService");
        const sinks = createMockSinks();
        await run({ getNumberingProof: vi.fn().mockRejectedValue(noAnswer) }, "P00439", sinks);

        expect(fetchPdbCoordinates).not.toHaveBeenCalled();
        expect(fetchBiophysicalAnalysis).not.toHaveBeenCalled();
        expect(finalFailure(sinks)).toMatchObject({ title: "UniProt did not answer in time", analysisStarted: false, formNotations: ["p.Arg408Trp"] });
      });

      it("records that the analysis had started when the analysis request itself is the one that fails", async () => {
        vi.mocked(fetchBiophysicalAnalysis).mockRejectedValueOnce(noAnswer);
        const sinks = createMockSinks();
        await run({ getNumberingProof: vi.fn().mockResolvedValue({ residueProof: "canonical-vs-mane", numberingProof: "np1.b.s" }) }, "P00439", sinks);

        expect(finalFailure(sinks)).toMatchObject({ title: "UniProt did not answer in time", analysisStarted: true });
      });
    });

    it("keeps the notation it wrote into the form, so an unedited form can be tried again", async () => {
      vi.mocked(fetchBiophysicalAnalysis).mockRejectedValueOnce(Object.assign(new Error("no answer"), {
        status: 503,
        details: { sourceFailure: { source: "UniProt", step: "sequence", subject: "Q9Y305", cause: "timeout", elapsedMs: 20000 } },
      }));
      vi.spyOn(console, "error").mockImplementation(() => {});
      const sinks = createMockSinks();
      await run({
        translateVariant: vi.fn().mockResolvedValue({
          gene: "ACOT9", variant: "p.Lys272Asn", uniprotId: "Q9Y305", numberingBasis: "remapped",
          numberingRemap: { reportedVariant: "p.Lys281Asn", reportedIsoform: "Q9Y305-4", canonicalVariant: "p.Lys272Asn" },
        }),
        getNumberingProof: vi.fn().mockResolvedValue(null),
      }, "", sinks, "NP_001032248.1:p.Lys281Asn");

      const written = sinks.search.setCustomVariant.mock.calls.at(-1)![0];
      const final = sinks.analysis.setAnalysisState.mock.calls.reduce((state: any, [next]: any[]) => (typeof next === "function" ? next(state) : next), null);
      expect(final.result.metadata.runFailure.formNotations).toEqual(["NP_001032248.1:p.Lys281Asn", written]);
    });

    it("asks for the proof before the parallel requests start, and sends it with the analysis", async () => {
      const { fetchPdbCoordinates } = await import("../structureService");
      const apiClient = {
        getNumberingProof: vi.fn().mockResolvedValue({ gene: "PAH", variant: "p.Arg408Trp", uniprotId: "P00439", residueProof: "canonical-vs-mane", numberingProof: "np1.b.s" }),
        resolveGene: vi.fn()
      };
      await run(apiClient);

      expect(apiClient.getNumberingProof.mock.calls[0][0]).toEqual({ gene: "PAH", variant: "p.Arg408Trp" });
      // The intake answer names the accession, so no separate gene lookup is made.
      expect(apiClient.resolveGene).not.toHaveBeenCalled();
      expect(apiClient.getNumberingProof.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(fetchPdbCoordinates).mock.invocationCallOrder[0]);
      expect(vi.mocked(fetchBiophysicalAnalysis).mock.calls[0][0]).toMatchObject({ uniprotId: "P00439", numberingProof: "np1.b.s" });
      expect(vi.mocked(executeFoldxPipeline).mock.calls[0][0]).toMatchObject({ uniprotId: "P00439", numberingProof: "np1.b.s" });
    });

    it("with a known accession, asks after the cache read and waits only briefly before the parallel requests", async () => {
      const { fetchPdbCoordinates } = await import("../structureService");
      const apiClient = {
        getNumberingProof: vi.fn().mockResolvedValue({ gene: "PAH", variant: "p.Arg408Trp", uniprotId: "P00439", residueProof: "canonical-vs-mane", numberingProof: "np1.b.s" })
      };
      await run(apiClient, "P00439");

      expect(apiClient.getNumberingProof).toHaveBeenCalledWith(
        { gene: "PAH", variant: "p.Arg408Trp", uniprotId: "P00439" }, expect.anything(), NUMBERING_PROOF_FAN_OUT_WAIT_MS
      );
      expect(apiClient.getNumberingProof.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(fetchPdbCoordinates).mock.invocationCallOrder[0]);
      expect(vi.mocked(fetchBiophysicalAnalysis).mock.calls[0][0]).toMatchObject({ numberingProof: "np1.b.s" });
    });

    it("reuses the proof saved with a cached run: no new request, and the re-saved run keeps it", async () => {
      const pipelineContext = { ...createAnalysisCacheContext("P00439", { biophysicsConditions: {} } as any), numberingProof: "np1.saved" };
      variantCache.setCachedVariant("PAH", "p.Arg408Trp", "P00439", {
        biophysicsContext: pipelineContext.simulationConditions,
        analysisResult: {
          analysis: "Cached report", isFallback: false, clinvar: { classification: "Pathogenic" }, predictorData: { revel: 0.88 },
          metadata: { gene: "PAH", variant: "p.Arg408Trp", uniprotId: "P00439", pipelineContext }
        },
        pdbText: "ATOM CA ...", foldingStatus: "success", foldingDdG: 2.1, foldingEnergetics: { foldx: 2.1 }
      } as any);
      const apiClient = { getNumberingProof: vi.fn() };

      await run(apiClient, "P00439");

      expect(apiClient.getNumberingProof).not.toHaveBeenCalled();
      expect(variantCache.getCachedVariant("PAH", "p.Arg408Trp")?.analysisResult?.metadata?.pipelineContext?.numberingProof).toBe("np1.saved");
    });

    it("does not ask for a proof on a cached revisit that sends no follow-up request", async () => {
      const pipelineContext = createAnalysisCacheContext("P00439", { biophysicsConditions: {} } as any);
      variantCache.setCachedVariant("PAH", "p.Arg408Trp", "P00439", {
        biophysicsContext: pipelineContext.simulationConditions,
        analysisResult: {
          analysis: "Cached report", isFallback: false, clinvar: { classification: "Pathogenic" }, predictorData: { revel: 0.88 },
          multimerData: {}, ppiBindingData: {}, landscapeData: [],
          metadata: { gene: "PAH", variant: "p.Arg408Trp", uniprotId: "P00439", pipelineContext, pipelineStages: { landscape: "complete", structural: "complete" } }
        },
        homologs: [{ pdbId: "1ABC" }],
        pdbText: "ATOM CA ...", mutantPdb: "ATOM CA ...", foldingStatus: "success", foldingDdG: 2.1, foldingEnergetics: { foldx: 2.1 }
      } as any);
      const apiClient = { getNumberingProof: vi.fn() };

      await run(apiClient, "P00439");

      expect(vi.mocked(executeFoldxPipeline)).not.toHaveBeenCalled();
      expect(apiClient.getNumberingProof).not.toHaveBeenCalled();
    });

    /** The server's answer when it will not analyse the residue: the analysis would refuse it the same way. */
    const refusal = () => Object.assign(new Error("Numbering not verified for PAH p.Arg408Trp: the isoform model could not be reached."), {
      status: 422, code: "UNVERIFIED_RESIDUE_NUMBERING", details: { inputKind: "protein" }
    });
    const lastState = (sinks: ReturnType<typeof createMockSinks>) => sinks.analysis.setAnalysisState.mock.calls.at(-1)?.[0];

    it.each([
      ["without an accession", ""],
      ["with a known accession", "P00439"],
    ])("shows the intake check's refusal and starts nothing for the refused residue (%s)", async (_label, accession) => {
      const { fetchPdbCoordinates } = await import("../structureService");
      const sinks = createMockSinks();
      const apiClient = { getNumberingProof: vi.fn().mockRejectedValue(refusal()), resolveGene: vi.fn() };

      const outcome = await run(apiClient, accession, sinks);

      expect(outcome).toBe("failed");
      expect(lastState(sinks)?.error).toContain("Numbering not verified");
      // The analysis would refuse the same residue, so FoldX, the structure and the analysis are never asked.
      expect(vi.mocked(fetchBiophysicalAnalysis)).not.toHaveBeenCalled();
      expect(vi.mocked(executeFoldxPipeline)).not.toHaveBeenCalled();
      expect(vi.mocked(fetchPdbCoordinates)).not.toHaveBeenCalled();
      expect(apiClient.resolveGene).not.toHaveBeenCalled();
    });

    it("offers the two readings when the intake check finds the notation ambiguous", async () => {
      // The reader still gets the choice buttons, now without the run first starting FoldX for a coin flip.
      const ambiguous = Object.assign(new Error("p.Arg408Trp can be read two ways"), {
        status: 422, code: "AMBIGUOUS_PROTEIN_NUMBERING",
        details: { notation: "p.Arg408Trp", candidates: [
          { variant: "p.Arg408Trp", basisId: "P00439", basisKind: "canonical", canonicalPosition: 408 },
          { variant: "p.Arg399Trp", basisId: "P00439-2", basisKind: "isoform", canonicalPosition: 399 },
        ] }
      });
      const sinks = createMockSinks();

      await run({ getNumberingProof: vi.fn().mockRejectedValue(ambiguous), resolveGene: vi.fn() }, "", sinks);

      expect(lastState(sinks)?.result?.numberingChoices).toHaveLength(2);
      expect(vi.mocked(executeFoldxPipeline)).not.toHaveBeenCalled();
    });

    it("keeps a saved result on screen when the check refuses on a revisit", async () => {
      // The saved result remains available, but no new calculations may use the refused residue.
      const pipelineContext = createAnalysisCacheContext("P00439", { biophysicsConditions: {} } as any);
      variantCache.setCachedVariant("PAH", "p.Arg408Trp", "P00439", {
        biophysicsContext: pipelineContext.simulationConditions,
        analysisResult: {
          analysis: "Cached report", isFallback: false, clinvar: { classification: "Pathogenic" }, predictorData: { revel: 0.88 },
          metadata: { gene: "PAH", variant: "p.Arg408Trp", uniprotId: "P00439", pipelineContext }
        },
        pdbText: "ATOM CA ...", foldingStatus: "success", foldingDdG: 2.1, foldingEnergetics: { foldx: 2.1 }
      } as any);
      const sinks = createMockSinks();
      const apiClient = { getNumberingProof: vi.fn().mockRejectedValue(refusal()) };

      const outcome = await run(apiClient, "P00439", sinks);

      expect(apiClient.getNumberingProof).toHaveBeenCalled();
      expect((await import("../biophysicalService")).fetchProgressiveLandscape).not.toHaveBeenCalled();
      expect(outcome).toBe("completed");
      const states = sinks.analysis.setAnalysisState.mock.calls.map((call: any[]) => call[0]).filter((state: any) => typeof state === "object");
      expect(states.some((state: any) => state?.error)).toBe(false);
      expect(lastState(sinks).result.metadata.runFailure).toMatchObject({ canRetry: false });
    });

    it("publishes the submitted gene before the accession is known", async () => {
      const sinks = createMockSinks();
      const getNumberingProof = vi.fn().mockRejectedValue(new Error("timeout"));
      await run({ getNumberingProof }, "", sinks);
      expect(sinks.search.setGene).toHaveBeenCalledWith("PAH");
      expect(sinks.search.setGene.mock.invocationCallOrder[0]).toBeLessThan(getNumberingProof.mock.invocationCallOrder[0]);
    });

    it("keeps partial artifacts hidden when verification fails", async () => {
      variantCache.setCachedVariant("PAH", "p.Arg408Trp", "P00439", { pdbText: "ATOM old" } as any);
      const sinks = createMockSinks();
      await run({ getNumberingProof: vi.fn().mockRejectedValue(refusal()) }, "P00439", sinks);
      expect(sinks.structure.setPdbText).not.toHaveBeenCalledWith("ATOM old");
    });

    it.each(["P00439", ""])("keeps a saved report with retry advice after rate limiting (%s)", async accession => {
      const pipelineContext = createAnalysisCacheContext("P00439", { biophysicsConditions: {} } as any);
      variantCache.setCachedVariant("PAH", "p.Arg408Trp", "P00439", {
        analysisResult: {
          analysis: "Saved report", predictorData: { revel: 0.88 },
          metadata: { gene: "PAH", variant: "p.Arg408Trp", uniprotId: "P00439", pipelineContext }
        },
      } as any);
      const sinks = createMockSinks();
      const limited = Object.assign(new Error("Too many requests"), { status: 429, retryAfterSeconds: 17 });
      await run({ getNumberingProof: vi.fn().mockRejectedValue(limited) }, accession, sinks);
      expect(lastState(sinks)).toMatchObject({ error: null, result: {
        analysis: "Saved report", metadata: { runFailure: { canRetry: true, message: expect.stringContaining("17 seconds") } }
      } });
      expect(executeFoldxPipeline).not.toHaveBeenCalled();
    });

    it("does not start a typed run when the verification client is unavailable", async () => {
      expect(await run({}, "P00439")).toBe("failed");
      expect(fetchBiophysicalAnalysis).not.toHaveBeenCalled();
      expect(executeFoldxPipeline).not.toHaveBeenCalled();
    });

    it("holds calculations when translation explicitly reports an unverified residue", async () => {
      const translateVariant = vi.fn().mockResolvedValue({
        gene: "PAH", variant: "p.Arg408Trp", uniprotId: "P00439", numberingBasis: "unverified"
      });
      expect(await run({ translateVariant }, "", createMockSinks(), "12-102852875-G-A")).toBe("failed");
      expect(fetchBiophysicalAnalysis).not.toHaveBeenCalled();
      expect(executeFoldxPipeline).not.toHaveBeenCalled();
    });

    it.each(["", "P00439"])("stops on a browser timeout and offers retry (accession %s)", async accession => {
      const sinks = createMockSinks();
      const outcome = await run({ getNumberingProof: vi.fn().mockRejectedValue(new Error("Request timed out")) }, accession, sinks);
      expect(outcome).toBe("failed");
      expect(lastState(sinks).result.metadata.runFailure).toMatchObject({ canRetry: true, analysisStarted: false });
      expect(fetchBiophysicalAnalysis).not.toHaveBeenCalled();
      expect(executeFoldxPipeline).not.toHaveBeenCalled();
    });

    it("shows progress after three seconds and never models an unverified response", async () => {
      vi.useFakeTimers();
      try {
        const sinks = createMockSinks();
        let finish!: (value: unknown) => void;
        const pending = new Promise(resolve => { finish = resolve; });
        const outcome = run({ getNumberingProof: () => pending }, "P00439", sinks);
        await vi.advanceTimersByTimeAsync(3000);
        expect(sinks.analysis.setLoadingStep).toHaveBeenCalledWith("Checking residue numbering with UniProt...");
        expect(executeFoldxPipeline).not.toHaveBeenCalled();
        finish({ residueProof: "unverified", uniprotId: "P00439" });
        expect(await outcome).toBe("failed");
        expect(fetchBiophysicalAnalysis).not.toHaveBeenCalled();
        expect(executeFoldxPipeline).not.toHaveBeenCalled();
        expect(sinks.analysis.setLoadingStep).toHaveBeenLastCalledWith("");
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("accession after notation translation", () => {
    const run = (translated: { gene: string; variant: string; uniprotId: string }) => {
      const sinks = createMockSinks();
      const apiClient = {
        translateVariant: vi.fn().mockResolvedValue(translated),
        resolveGene: vi.fn().mockResolvedValue({ gene: translated.gene, uniprotId: "Q99999" })
      };
      const done = executeFullAnalysisWorkflow({
        targetGeneArg: "GATA4",
        targetVariantArg: "8-11708788-C-G",
        targetUniprotArg: "P43694",
        options: {
          fetchWithAuth: vi.fn(),
          apiClient,
          settings: { biophysicsConditions: {} },
          userDirections: "",
          sinks: sinks as any
        },
        activeSignal: new AbortController().signal,
        requestId: 1,
        getActiveRequestId: () => 1,
        getTraceContext: () => ({ activeTraceId: "t1", traceStart: 0, addTraceSpan: vi.fn() }),
        fetchHomologs: vi.fn(),
        fetchPocketData: vi.fn(),
        mutantFoldAbortRef: { current: null }
      });
      return { sinks, apiClient, done };
    };

    it("keeps the accession it was given when translation returns none for the same gene", async () => {
      const { sinks, apiClient, done } = run({ gene: "GATA4", variant: "p.Ser159Cys", uniprotId: "" });
      await done;
      expect(apiClient.resolveGene).not.toHaveBeenCalled();
      expect(sinks.search.setUniprotId).toHaveBeenCalledWith("P43694");
    });

    it("does not reuse the accession when translation names a different gene", async () => {
      const { sinks, apiClient, done } = run({ gene: "OTHER1", variant: "p.Ser159Cys", uniprotId: "" });
      await done;
      expect(apiClient.resolveGene).toHaveBeenCalledWith("OTHER1", expect.anything());
      expect(sinks.search.setUniprotId).toHaveBeenCalledWith("Q99999");
    });

    it("prefers the accession translation returns", async () => {
      const { sinks, apiClient, done } = run({ gene: "GATA4", variant: "p.Ser159Cys", uniprotId: "P43694-2" });
      await done;
      expect(apiClient.resolveGene).not.toHaveBeenCalled();
      expect(sinks.search.setUniprotId).toHaveBeenCalledWith("P43694-2");
    });
  });

  it("restores cached snapshot on cache hit without re-running biophysics pipeline", async () => {
    const sinks = createMockSinks();
    const cachedAnalysis = {
      analysis: "Cached report",
      isFallback: false,
      metadata: { gene: "PAH", variant: "p.Arg408Trp", uniprotId: "P00439", pipelineContext: createAnalysisCacheContext("P00439", { biophysicsConditions: {} }) },
      clinvar: { classification: "Pathogenic" }
    };

    variantCache.setCachedVariant("PAH", "p.Arg408Trp", "P00439", {
      analysisResult: cachedAnalysis,
      biophysicsContext: createAnalysisCacheContext("P00439", { biophysicsConditions: {} }).simulationConditions,
      pdbText: "ATOM CA ...",
      foldingStatus: "success",
      foldingDdG: 2.1
    });

    await executeFullAnalysisWorkflow({
      targetGeneArg: "PAH",
      targetVariantArg: "p.Arg408Trp",
      targetUniprotArg: "P00439",
      options: {
        fetchWithAuth: vi.fn(),
        apiClient: { getNumberingProof: async () => ({ residueProof: "canonical-vs-mane", uniprotId: "P00439" }) },
        settings: { biophysicsConditions: {} },
        userDirections: "",
        sinks: sinks as any
      },
      activeSignal: new AbortController().signal,
      requestId: 1,
      getActiveRequestId: () => 1,
      getTraceContext: () => ({ activeTraceId: "t1", traceStart: 0, addTraceSpan: vi.fn() }),
      fetchHomologs: vi.fn(),
      fetchPocketData: vi.fn(),
      mutantFoldAbortRef: { current: null }
    });

    expect(sinks.structure.setPdbText).toHaveBeenCalledWith("ATOM CA ...");
    expect(sinks.biophysical.setFoldingDdG).toHaveBeenCalledWith(2.1);
    expect(sinks.analysis.setAnalysisState).toHaveBeenCalledWith(
      expect.objectContaining({
        result: expect.objectContaining({ analysis: "Cached report" })
      })
    );
  });

  it("reports core failure as a failed run and preserves its error", async () => {
    const sinks = createMockSinks();
    vi.mocked(fetchBiophysicalAnalysis).mockRejectedValueOnce(new Error("Cluster offline"));
    const failingApiClient = { getNumberingProof: async () => ({ residueProof: "canonical-vs-mane", uniprotId: "P00439" }) };


    const outcome = await executeFullAnalysisWorkflow({
      targetGeneArg: "PAH",
      targetVariantArg: "invalid_format",
      targetUniprotArg: "P00439",
      options: {
        fetchWithAuth: vi.fn(),
        apiClient: failingApiClient,
        settings: { biophysicsConditions: {} },
        userDirections: "",
        sinks: sinks as any
      },
      activeSignal: new AbortController().signal,
      requestId: 1,
      getActiveRequestId: () => 1,
      getTraceContext: () => ({ activeTraceId: "t1", traceStart: 0, addTraceSpan: vi.fn() }),
      fetchHomologs: vi.fn(),
      fetchPocketData: vi.fn(),
      mutantFoldAbortRef: { current: null }
    });

    expect(outcome).toBe("failed");
    expect(sinks.analysis.setAnalysisState).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringContaining("Cluster offline") }));
    expect(sinks.analysis.setIsBiophysicalLoading).toHaveBeenCalledWith(false);
  });

  it("does not mark outstanding coordinates complete when enrichment finishes", async () => {
    const { fetchPdbCoordinates } = await import("../structureService");
    let release!: (value: string) => void;
    vi.mocked(fetchPdbCoordinates).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const sinks = createMockSinks();
    let state: any = null;
    sinks.analysis.setAnalysisState.mockImplementation((update: any) => {
      state = typeof update === "function" ? update(state) : update;
    });
    await executeFullAnalysisWorkflow({
      targetGeneArg: "PAH", targetVariantArg: "p.Arg408Trp", targetUniprotArg: "P00439",
      options: { fetchWithAuth: vi.fn(), apiClient: { getNumberingProof: async () => ({ residueProof: "canonical-vs-mane", uniprotId: "P00439" }) }, settings: { biophysicsConditions: {}, narrativeMode: "manual" }, userDirections: "", sinks: sinks as any },
      activeSignal: new AbortController().signal, requestId: 1, getActiveRequestId: () => 1,
      getTraceContext: () => ({ activeTraceId: "t1", traceStart: 0, addTraceSpan: vi.fn() }),
      fetchHomologs: vi.fn(), fetchPocketData: vi.fn(), mutantFoldAbortRef: { current: null }
    });
    expect(state.result.metadata.pipelineStages.coordinates).toBe("running");
    // Finishing the awaited enrichment must not clear the pocket request's loading flag: it owns that.
    expect(sinks.structure.setIsPocketLoading).not.toHaveBeenCalledWith(false);
    release("ATOM 1 N ...");
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(state.result.metadata.pipelineStages.coordinates).toBe("complete");
  });

  it("clears loadingStep, lowers loading flags, and settles pipeline stages when enrichment finishes", async () => {
    const sinks = createMockSinks();
    let currentState: any = null;
    sinks.analysis.setAnalysisState.mockImplementation((updater: any) => {
      currentState = typeof updater === "function" ? updater(currentState) : updater;
    });

    const outcome = await executeFullAnalysisWorkflow({
      targetGeneArg: "SOD1",
      targetVariantArg: "p.Ala5Val",
      targetUniprotArg: "P00441",
      options: {
        fetchWithAuth: vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }),
        apiClient: {
          getNumberingProof: async () => ({ residueProof: "canonical-vs-mane", uniprotId: "P00441" }),
          getLandscapeData: vi.fn().mockResolvedValue({ landscapeData: [] }),
          getStructuralAssessments: vi.fn().mockResolvedValue({ esm3Eval: { state: "computed" } }),
          getNarrative: vi.fn().mockResolvedValue({ analysis: "Prose", isFallback: false })
        },
        settings: { biophysicsConditions: {}, narrativeMode: "automatic" },
        userDirections: "",
        sinks: sinks as any
      },
      activeSignal: new AbortController().signal,
      requestId: 1,
      getActiveRequestId: () => 1,
      getTraceContext: () => ({ activeTraceId: "t1", traceStart: 0, addTraceSpan: vi.fn() }),
      fetchHomologs: vi.fn().mockResolvedValue([]),
      fetchPocketData: vi.fn().mockResolvedValue(null),
      mutantFoldAbortRef: { current: null }
    });

    expect(outcome).toBe("completed");
    expect(sinks.analysis.setLoadingStep).toHaveBeenLastCalledWith("");
    expect(sinks.analysis.setIsStructuralLoading).toHaveBeenLastCalledWith(false);
    expect(sinks.analysis.setIsNarrativeLoading).toHaveBeenLastCalledWith(false);
    expect(sinks.analysis.setIsClinicalLoading).toHaveBeenLastCalledWith(false);
    expect(sinks.analysis.setIsBiophysicalLoading).toHaveBeenLastCalledWith(false);

    const stages = currentState?.result?.metadata?.pipelineStages ?? {};
    const runningStages = Object.entries(stages).filter(([, status]) => status === "running");
    expect(runningStages).toEqual([]);
  });
});

/**
 * The backfill gate decides whether revisiting a variant spends minutes of compute.
 *
 * The predicate it replaced was permanently true in any deployment without the Python sidecar
 * (`foldingEnergetics.stabilityoracle == null` can never be satisfied), so every visit re-ran the
 * full FoldX pipeline and the watchdog then stamped a fresh failure onto a good cached snapshot.
 * These tests pin the three replacement rules.
 */
describe("workflowOrchestrator biophysics backfill gate", () => {
  const COMPLETE_ANALYSIS = {
    analysis: "Cached report",
    isFallback: false,
    metadata: { gene: "PAH", variant: "p.Arg408Trp", uniprotId: "P00439", pipelineContext: createAnalysisCacheContext("P00439", { biophysicsConditions: {} }) },
    clinvar: { classification: "Pathogenic" },
    predictorData: { revel: 0.88 }
  };

  const HEALTHY_SNAPSHOT = {
    analysisResult: COMPLETE_ANALYSIS,
    biophysicsContext: createAnalysisCacheContext("P00439", { biophysicsConditions: {} }).simulationConditions,
    pdbText: "ATOM CA ...",
    mutantPdb: "ATOM CA ...",
    foldingStatus: "success",
    foldingDdG: 2.1,
    // StabilityOracle is null because the sidecar is absent — NOT because the snapshot is stale.
    foldingEnergetics: { foldx: 2.1, thermompnn: 0.5, stabilityoracle: null }
  };

  async function runWithCache({ biophysicsAttemptedAt, ...bundle }: Record<string, unknown>) {
    const sinks = createMockSinks();
    const conditions = createAnalysisCacheContext("P00439", { biophysicsConditions: {} } as any).simulationConditions;
    variantCache.setCachedVariant("PAH", "p.Arg408Trp", "P00439", { biophysicsContext: conditions, ...bundle });
    if (typeof biophysicsAttemptedAt === "number") variantCache.recordBiophysicsAttempt("PAH", "p.Arg408Trp", conditions, biophysicsAttemptedAt);
    await executeFullAnalysisWorkflow({
      targetGeneArg: "PAH",
      targetVariantArg: "p.Arg408Trp",
      targetUniprotArg: "P00439",
      options: {
        fetchWithAuth: vi.fn(),
        apiClient: { getNumberingProof: async () => ({ residueProof: "canonical-vs-mane", uniprotId: "P00439" }) },
        settings: { biophysicsConditions: {} },
        userDirections: "",
        sinks: sinks as any
      },
      activeSignal: new AbortController().signal,
      requestId: 1,
      getActiveRequestId: () => 1,
      getTraceContext: () => ({ activeTraceId: "t1", traceStart: 0, addTraceSpan: vi.fn() }),
      fetchHomologs: vi.fn(),
      fetchPocketData: vi.fn(),
      mutantFoldAbortRef: { current: null }
    });
    return sinks;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    variantCache.clearClientVariantCache();
  });

  it("does NOT re-run FoldX when a healthy snapshot only lacks an unavailable engine", async () => {
    await runWithCache(HEALTHY_SNAPSHOT);
    expect(executeFoldxPipeline).not.toHaveBeenCalled();
  });

  it("does NOT retry a structurally impossible failure (repair failed)", async () => {
    await runWithCache({
      ...HEALTHY_SNAPSHOT,
      foldingStatus: "failed",
      foldingDdG: null,
      foldingEnergetics: { foldx: null, foldxRepairFailed: true, stabilityoracle: null },
      biophysicsAttemptedAt: Date.now() - BIOPHYSICS_RETRY_COOLDOWN_MS * 2
    });
    expect(executeFoldxPipeline).not.toHaveBeenCalled();
  });

  it("rate-limits a retryable failure instead of re-running on every visit", async () => {
    const bundle = {
      ...HEALTHY_SNAPSHOT,
      foldingStatus: "failed",
      biophysicsAttemptedAt: Date.now() - 1000
    };
    await runWithCache(bundle);
    expect(executeFoldxPipeline).not.toHaveBeenCalled();
  });

  it("retries a transient failure once the cooldown has elapsed", async () => {
    await runWithCache({
      ...HEALTHY_SNAPSHOT,
      foldingStatus: "failed",
      biophysicsAttemptedAt: Date.now() - BIOPHYSICS_RETRY_COOLDOWN_MS - 1000
    });
    expect(executeFoldxPipeline).toHaveBeenCalledTimes(1);
  });

  it("does not start the cooldown when the run only lost contact with the server", async () => {
    // The server may already hold the result; the next load must be allowed to ask for it.
    const conditions = createAnalysisCacheContext("P00439", { biophysicsConditions: {} } as any).simulationConditions;
    const before = Date.now() - BIOPHYSICS_RETRY_COOLDOWN_MS - 1000;
    vi.mocked(executeFoldxPipeline).mockResolvedValueOnce("lost-contact");
    await runWithCache({ ...HEALTHY_SNAPSHOT, foldingStatus: "failed", biophysicsAttemptedAt: before });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(executeFoldxPipeline).toHaveBeenCalledTimes(1);
    expect(variantCache.getBiophysicsAttemptedAt("PAH", "p.Arg408Trp", conditions)).toBe(before);
  });

  it("starts the cooldown when the run reached the server's own answer", async () => {
    const conditions = createAnalysisCacheContext("P00439", { biophysicsConditions: {} } as any).simulationConditions;
    const before = Date.now() - BIOPHYSICS_RETRY_COOLDOWN_MS - 1000;
    vi.mocked(executeFoldxPipeline).mockResolvedValueOnce(undefined);
    await runWithCache({ ...HEALTHY_SNAPSHOT, foldingStatus: "failed", biophysicsAttemptedAt: before });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(variantCache.getBiophysicsAttemptedAt("PAH", "p.Arg408Trp", conditions)).toBeGreaterThan(before);
  });

  it("still backfills a snapshot that is genuinely missing its structure", async () => {
    await runWithCache({
      ...HEALTHY_SNAPSHOT,
      mutantPdb: null,
      biophysicsAttemptedAt: Date.now() - BIOPHYSICS_RETRY_COOLDOWN_MS * 2
    });
    expect(executeFoldxPipeline).toHaveBeenCalledTimes(1);
  });

  it("seeds EVERY dispatch with the variant's restored remote state", async () => {
    /**
     * R1, and a correction to how this test was first written.
     *
     * `analysisResult: undefined` is the point of this fixture, not incidental. The invariant is about
     * EVERY dispatch, and the one that matters is Stage 3. With a complete analysis the orchestrator
     * returns at `if (hasCompleteAnalysis)` BEFORE Stage 3 — so a fixture built on
     * HEALTHY_SNAPSHOT alone can only ever exercise the backfill, and this loop would pass without ever
     * observing the path it is named for. A record-integrity review caught exactly that: the first
     * version asserted the invariant with a fixture that could not reach the dispatch whose missing seed
     * had been deleted on the strength of the same blind spot.
     *
     * A cached bundle with no `analysisResult` is what `variantCache` persists mid-run, and it falls
     * through to Stage 3.
     */
    await runWithCache({
      ...HEALTHY_SNAPSHOT,
      analysisResult: undefined,
      foldingStatus: "failed",
      biophysicsAttemptedAt: Date.now() - BIOPHYSICS_RETRY_COOLDOWN_MS - 1000,
      foldingEnergetics: { ...(HEALTHY_SNAPSHOT as any).foldingEnergetics, thermompnn: null },
      thermompnnStatus: "busy",
    });

    const calls = (executeFoldxPipeline as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    expect(calls.length, "the fixture must actually dispatch").toBeGreaterThan(0);

    for (const [options] of calls as Array<[{ initialRemoteState?: { thermompnnStatus?: string | null } }]>) {
      expect(
        options.initialRemoteState,
        "a dispatch went out unseeded"
      ).toBeDefined();
      expect(options.initialRemoteState?.thermompnnStatus).toBe("busy");
    }
  });

  it("seeds the settle with the RESOLVED status, not the raw cached one", async () => {
    await runWithCache({
      ...HEALTHY_SNAPSHOT,
      analysisResult: undefined,
      foldingStatus: "failed",
      biophysicsAttemptedAt: Date.now() - BIOPHYSICS_RETRY_COOLDOWN_MS - 1000,
      // A score is present, so the resolver reports "done" even when the stored status says "pending".
      foldingEnergetics: { ...(HEALTHY_SNAPSHOT as any).foldingEnergetics, thermompnn: 1.2 },
      thermompnnStatus: "pending",
    });

    const calls = (executeFoldxPipeline as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    expect(calls.length, "the fixture must actually dispatch").toBeGreaterThan(0);

    for (const [options] of calls as Array<[{ initialRemoteState?: { thermompnnStatus?: string | null } }]>) {
      expect(
        options.initialRemoteState?.thermompnnStatus,
        "the raw cached 'pending' was seeded for an engine that already has a score"
      ).toBe("done");
    }
  });

  it("settles a stale pending ThermoMPNN status with no score to unavailable on restore", async () => {
    const sinks = await runWithCache({
      ...HEALTHY_SNAPSHOT,
      foldingEnergetics: { foldx: 2.1, thermompnn: null, stabilityoracle: null },
      thermompnnStatus: "pending",
    });

    expect(sinks.biophysical.setThermompnnStatus).toHaveBeenCalledWith("unavailable");
  });

  it("keeps a restored engine with a score as done, whatever its status says", async () => {
    const sinks = await runWithCache({
      ...HEALTHY_SNAPSHOT,
      thermompnnStatus: "pending",
    });

    // A value that exists outranks a stale lifecycle status.
    expect(sinks.biophysical.setThermompnnStatus).toHaveBeenCalledWith("done");
  });
});
