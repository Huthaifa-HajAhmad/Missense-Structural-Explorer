import { StateCreator } from "zustand";
import { AnalysisState, AnalysisResult, PdbHomolog, DisruptionPredictorResult } from "../../types";
import { isUsableUniprotAccession, normalizeUniprotAccession } from "../../shared/uniprotAccession";
import type { VariantAnalysisStore } from "../useVariantAnalysisStore";

export interface PipelineState {
  analysisState: AnalysisState;
  loadingStep: string;
  isBiophysicalLoading: boolean;
  isStructuralLoading: boolean;
  isClinicalLoading: boolean;
  isNarrativeLoading: boolean;
  homologs: PdbHomolog[];
  isHomologsLoading: boolean;
  disruptionPredictor: DisruptionPredictorResult | null;
  computedResiduesCache: Record<string, any>;
  triageOverride: boolean;
}

export interface PipelineActions {
  setAnalysisState: (updater: AnalysisState | ((prev: AnalysisState) => AnalysisState)) => void;
  setLoadingStep: (loadingStep: string) => void;
  setIsBiophysicalLoading: (isBiophysicalLoading: boolean) => void;
  setIsStructuralLoading: (isStructuralLoading: boolean) => void;
  setIsClinicalLoading: (isClinicalLoading: boolean) => void;
  setIsNarrativeLoading: (isNarrativeLoading: boolean) => void;
  setHomologs: (homologs: PdbHomolog[] | ((prev: PdbHomolog[]) => PdbHomolog[])) => void;
  setIsHomologsLoading: (isHomologsLoading: boolean) => void;
  setDisruptionPredictor: (updater: DisruptionPredictorResult | null | ((prev: DisruptionPredictorResult | null) => DisruptionPredictorResult | null)) => void;
  setComputedResiduesCache: (cache: Record<string, any> | ((prev: Record<string, any>) => Record<string, any>)) => void;
  setTriageOverride: (triageOverride: boolean) => void;
  updateAnalysisResultSlice: <K extends keyof AnalysisResult>(key: K, value: AnalysisResult[K], targetVariant?: string) => void;
  setLoadingStates: (states: Partial<{
    biophysical: boolean;
    structural: boolean;
    clinical: boolean;
    narrative: boolean;
    homologs: boolean;
  }>) => void;
}

export type PipelineSlice = PipelineState & PipelineActions;

export const createPipelineSlice: StateCreator<VariantAnalysisStore, [], [], PipelineSlice> = (set) => ({
  analysisState: {
    result: null,
    isLoading: false,
    error: null
  },
  loadingStep: "",
  isBiophysicalLoading: false,
  isStructuralLoading: false,
  isClinicalLoading: false,
  isNarrativeLoading: false,
  homologs: [],
  isHomologsLoading: false,
  disruptionPredictor: null,
  computedResiduesCache: {},
  triageOverride: false,

  setAnalysisState: (updater) =>
    set((state) => {
      const next = typeof updater === "function" ? updater(state.analysisState) : updater;
      const metaAcc = normalizeUniprotAccession(next?.result?.metadata?.uniprotId);
      const metaSeq =
        typeof next?.result?.metadata?.sequence === "string"
          ? next.result.metadata.sequence
          : "";
      const activeAcc = normalizeUniprotAccession(state.uniprotId);
      const shouldSeed =
        Boolean(metaAcc) &&
        isUsableUniprotAccession(metaAcc) &&
        metaSeq.length > 0 &&
        (!activeAcc || activeAcc === metaAcc) &&
        (state.proteinSequence?.accession !== metaAcc ||
          state.proteinSequence?.sequence !== metaSeq);

      if (next === state.analysisState && !shouldSeed) {
        return state;
      }

      return shouldSeed
        ? {
            analysisState: next,
            proteinSequence: { accession: metaAcc, sequence: metaSeq }
          }
        : { analysisState: next };
    }),

  setLoadingStep: (loadingStep) => set({ loadingStep }),
  setIsBiophysicalLoading: (isBiophysicalLoading) => set({ isBiophysicalLoading }),
  setIsStructuralLoading: (isStructuralLoading) => set({ isStructuralLoading }),
  setIsClinicalLoading: (isClinicalLoading) => set({ isClinicalLoading }),
  setIsNarrativeLoading: (isNarrativeLoading) => set({ isNarrativeLoading }),

  setHomologs: (updater) => set((state) => ({
    homologs: typeof updater === "function" ? updater(state.homologs) : updater
  })),

  setIsHomologsLoading: (isHomologsLoading) => set({ isHomologsLoading }),
  setDisruptionPredictor: (updater) => set((state) => ({
    disruptionPredictor: typeof updater === "function" ? updater(state.disruptionPredictor) : updater
  })),

  setComputedResiduesCache: (updater) => set((state) => ({
    computedResiduesCache: typeof updater === "function" ? updater(state.computedResiduesCache) : updater
  })),

  setTriageOverride: (triageOverride) => set({ triageOverride }),

  updateAnalysisResultSlice: (key, value, targetVariant) => set((state) => {
    if (!state.analysisState.result) return state;
    const currentVariant = state.variant || state.analysisState.result.metadata?.variant;
    if (targetVariant && currentVariant && targetVariant !== currentVariant) {
      return state;
    }
    return {
      analysisState: {
        ...state.analysisState,
        result: {
          ...state.analysisState.result,
          [key]: value
        }
      }
    };
  }),

  setLoadingStates: (states) => set((state) => ({
    ...(states.biophysical !== undefined ? { isBiophysicalLoading: states.biophysical } : {}),
    ...(states.structural !== undefined ? { isStructuralLoading: states.structural } : {}),
    ...(states.clinical !== undefined ? { isClinicalLoading: states.clinical } : {}),
    ...(states.narrative !== undefined ? { isNarrativeLoading: states.narrative } : {}),
    ...(states.homologs !== undefined ? { isHomologsLoading: states.homologs } : {})
  }))
});
