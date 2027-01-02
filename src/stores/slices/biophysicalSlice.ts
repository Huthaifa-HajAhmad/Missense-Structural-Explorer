import { StateCreator } from "zustand";
import { VariantBiophysicsState, createInitialBiophysicsState } from "../models";
import type { PocketResult, EnergeticsData, StructuralDiffResult } from "../../types";
import type { CompanionStatus, StructureProvenance } from "../../shared/contracts";
import type { ModelSecondary } from "../../shared/structureSecondary";
import type { FoldxProgress } from "../../shared/foldxPhase";
import type { VariantAnalysisStore } from "../useVariantAnalysisStore";

export interface FoldxReferenceState {
  state: "idle" | "loading" | "ready" | "unavailable";
  reason: string | null;
  provenance: StructureProvenance | null;
  /**
   * Which coordinates the variant is measured against: FoldX's own paired wild type from the same
   * run, or the template re-fetched from the resolver (results cached before the pair was kept).
   */
  basis?: "foldx-paired" | "template" | null;
}

export const IDLE_FOLDX_REFERENCE: FoldxReferenceState = { state: "idle", reason: null, provenance: null, basis: null };

/** Lifecycle of the canvas secondary-structure read; `unavailable` is a result, not "still loading". */
export type CanvasSecondaryState = "idle" | "reading" | "ready" | "unavailable";

export interface BiophysicalState {
  // Normalized Sub-State Models
  primaryBiophysics: VariantBiophysicsState;

  // Shared / Global Viewer State
  pdbText: string | null;
  /**
   * Where `pdbText` came from — the wild type the AlphaFold view draws.
   *
   * A single `structureProvenance` field used to be written by both the structure fetch and the
   * FoldX run (with its template), last writer wins, so the toolbar labelled the AlphaFold model
   * "RCSB PDB: 1YOV" once FoldX finished on 1YOV. That field is gone: this one describes `pdbText`,
   * and FoldX's template lives on `foldingEnergetics.structureProvenance`.
   */
  pdbTextProvenance: StructureProvenance | null;
  /** Secondary structure Mol* assigned to the model now drawn on the 3D canvas; null while loading. */
  canvasSecondary: ModelSecondary | null;
  /**
   * Lifecycle of `canvasSecondary`, so "not read yet" is never shown for a read that failed:
   * `reading` while the assignment is computed, `unavailable` when Mol* returned nothing or threw.
   */
  canvasSecondaryState: CanvasSecondaryState;
  /**
   * The coordinates FoldX built its variant on, fetched so the superposition pairs the variant with
   * its OWN template. Overlaying it on the AlphaFold model instead measured AlphaFold-versus-crystal
   * differences and reported them as the substitution's effect.
   */
  foldxReferencePdb: string | null;
  foldxReference: FoldxReferenceState;
  /**
   * FoldX BuildModel's own wild type for the variant's run (`WT_wt_1_0.pdb`): the repaired template
   * with its side chains repacked alongside the variant's. The superposition prefers it to a
   * re-fetched template, whose differences from the variant include every change RepairPDB made.
   */
  foldxWtPdb: string | null;
  /** The FoldX variant after superposition on `foldxReferencePdb`; its B column holds Cα displacement (Å). */
  foldxAlignedPdb: string | null;
  computedPocket: PocketResult | null;
  isPocketLoading: boolean;
  pocketError: string | null;
  lastFetchedFold: string;

  // Flat Primary Variant Properties (retained for 100% backward compatibility)
  /** @deprecated Use granular selectors on primaryBiophysics, e.g. s => s.primaryBiophysics.mutantPdb */
  mutantPdb: string | null;
  /** @deprecated Use primaryBiophysics.foldedResidueIndex */
  foldedResidueIndex: number | null;
  /** @deprecated Use primaryBiophysics.isFolding */
  isFolding: boolean;
  /** @deprecated Use primaryBiophysics.foldingProgress */
  foldingProgress: FoldxProgress | null;
  /** @deprecated Use primaryBiophysics.foldingError */
  foldingError: string | null;
  /** @deprecated Use primaryBiophysics.foldingStatus */
  foldingStatus: string | null;
  /** @deprecated Use primaryBiophysics.foldingDdG */
  foldingDdG: number | null;
  /** @deprecated Use primaryBiophysics.foldingEnergetics */
  foldingEnergetics: EnergeticsData | null;
  /** @deprecated Use primaryBiophysics.thermompnnStatus */
  thermompnnStatus: CompanionStatus | null;
  /** @deprecated Use primaryBiophysics.thermompnnError */
  thermompnnError: string | null;
  /** @deprecated Use primaryBiophysics.structuralDiff */
  structuralDiff: StructuralDiffResult | null;

  // Flat Comparison Variant Properties (retained for 100% backward compatibility)
}

export interface BiophysicalActions {
  // Normalized Atomic Actions
  setVariantBiophysics: (partial: Partial<VariantBiophysicsState>, targetVariant?: string) => void;
  resetBiophysics: () => void;

  // Shared / Global Setters
  setPdbText: (pdbText: string | null) => void;
  setPdbTextProvenance: (pdbTextProvenance: StructureProvenance | null) => void;
  setCanvasSecondary: (canvasSecondary: ModelSecondary | null) => void;
  setCanvasSecondaryState: (canvasSecondaryState: CanvasSecondaryState) => void;
  setFoldxReference: (reference: FoldxReferenceState, referencePdb?: string | null) => void;
  setFoldxWtPdb: (pdb: string | null) => void;
  setFoldxAlignedPdb: (foldxAlignedPdb: string | null) => void;
  setComputedPocket: (computedPocket: PocketResult | null) => void;
  setIsPocketLoading: (isPocketLoading: boolean) => void;
  setPocketError: (pocketError: string | null) => void;
  setLastFetchedFold: (lastFetchedFold: string) => void;
  resetViewerState: () => void;

  // Flat Primary Setters (retained for 100% backward compatibility)
  setMutantPdb: (mutantPdb: string | null) => void;
  setFoldedResidueIndex: (foldedResidueIndex: number | null) => void;
  setIsFolding: (isFolding: boolean) => void;
  setFoldingProgress: (foldingProgress: FoldxProgress | null) => void;
  setFoldingError: (foldingError: string | null) => void;
  setFoldingStatus: (foldingStatus: string | null) => void;
  setFoldingDdG: (foldingDdG: number | null) => void;
  setFoldingEnergetics: (foldingEnergetics: any | null | ((prev: any) => any)) => void;
  setThermompnnStatus: (thermompnnStatus: CompanionStatus | null) => void;
  setThermompnnError: (thermompnnError: string | null) => void;
  setStructuralDiff: (structuralDiff: any | null) => void;

  // Flat Comparison Setters (retained for 100% backward compatibility)
}

export type BiophysicalSlice = BiophysicalState & BiophysicalActions;

export const createBiophysicalSlice: StateCreator<VariantAnalysisStore, [], [], BiophysicalSlice> = (set) => ({
  // Sub-models
  primaryBiophysics: createInitialBiophysicsState(""),

  // Shared
  pdbText: null,
  pdbTextProvenance: null,
  canvasSecondary: null,
  canvasSecondaryState: "idle",
  foldxReferencePdb: null,
  foldxReference: IDLE_FOLDX_REFERENCE,
  foldxWtPdb: null,
  foldxAlignedPdb: null,
  computedPocket: null,
  isPocketLoading: false,
  pocketError: null,
  lastFetchedFold: "",

  // Flat Primary
  mutantPdb: null,
  foldedResidueIndex: null,
  isFolding: false,
  foldingProgress: null,
  foldingError: null,
  foldingStatus: null,
  foldingDdG: null,
  foldingEnergetics: null,
  thermompnnStatus: null,
  thermompnnError: null,
  structuralDiff: null,

  // Flat Comparison

  // Atomic Normalized Actions
  setVariantBiophysics: (partial, targetVariant) => set((state) => {
    const activeVariant = state.variant || state.primaryBiophysics?.variant;
    if (targetVariant && activeVariant && targetVariant !== activeVariant) {
      return state;
    }
    // Keep `isFolding` and `foldingProgress` coupled here just like `setIsFolding(false)` does:
    // stopping folding without explicitly supplying a progress snapshot must clear any stale progress banner.
    const nextProgress =
      partial.foldingProgress !== undefined
        ? partial.foldingProgress
        : partial.isFolding === false
          ? null
          : undefined;
    const normalizedPartial: Partial<VariantBiophysicsState> = {
      ...partial,
      ...(nextProgress !== undefined ? { foldingProgress: nextProgress } : {}),
    };
    const updated = { ...state.primaryBiophysics, ...normalizedPartial };
    return {
      primaryBiophysics: updated,
      ...(normalizedPartial.variant !== undefined ? { variant: normalizedPartial.variant } : {}),
      ...(normalizedPartial.mutantPdb !== undefined ? { mutantPdb: normalizedPartial.mutantPdb } : {}),
      ...(normalizedPartial.foldedResidueIndex !== undefined ? { foldedResidueIndex: normalizedPartial.foldedResidueIndex } : {}),
      ...(normalizedPartial.isFolding !== undefined ? { isFolding: normalizedPartial.isFolding } : {}),
      ...(normalizedPartial.foldingProgress !== undefined ? { foldingProgress: normalizedPartial.foldingProgress } : {}),
      ...(normalizedPartial.foldingError !== undefined ? { foldingError: normalizedPartial.foldingError } : {}),
      ...(normalizedPartial.foldingStatus !== undefined ? { foldingStatus: normalizedPartial.foldingStatus } : {}),
      ...(normalizedPartial.foldingDdG !== undefined ? { foldingDdG: normalizedPartial.foldingDdG } : {}),
      ...(normalizedPartial.foldingEnergetics !== undefined ? { foldingEnergetics: normalizedPartial.foldingEnergetics } : {}),
      ...(normalizedPartial.thermompnnStatus !== undefined ? { thermompnnStatus: normalizedPartial.thermompnnStatus } : {}),
      ...(normalizedPartial.thermompnnError !== undefined ? { thermompnnError: normalizedPartial.thermompnnError } : {}),
      ...(normalizedPartial.structuralDiff !== undefined ? { structuralDiff: normalizedPartial.structuralDiff } : {}),
    };
  }),

  resetBiophysics: () => set({
    primaryBiophysics: createInitialBiophysicsState(""),
    mutantPdb: null,
    foldxWtPdb: null,
    foldedResidueIndex: null,
    isFolding: false,
    foldingProgress: null,
    foldingError: null,
    foldingStatus: null,
    foldingDdG: null,
    foldingEnergetics: null,
    thermompnnStatus: null,
    thermompnnError: null,
    structuralDiff: null,
  }),

  // Shared Setters
  setPdbText: (pdbText) => set({ pdbText }),
  setPdbTextProvenance: (pdbTextProvenance) => set({ pdbTextProvenance }),
  setCanvasSecondary: (canvasSecondary) => set({ canvasSecondary }),
  setCanvasSecondaryState: (canvasSecondaryState) => set({ canvasSecondaryState }),
  setFoldxReference: (foldxReference, referencePdb) =>
    set(referencePdb === undefined ? { foldxReference } : { foldxReference, foldxReferencePdb: referencePdb }),
  setFoldxWtPdb: (foldxWtPdb) => set({ foldxWtPdb }),
  setFoldxAlignedPdb: (foldxAlignedPdb) => set({ foldxAlignedPdb }),
  setComputedPocket: (computedPocket) => set({ computedPocket }),
  setIsPocketLoading: (isPocketLoading) => set({ isPocketLoading }),
  setPocketError: (pocketError) => set({ pocketError }),
  setLastFetchedFold: (lastFetchedFold) => set({ lastFetchedFold }),

  // Primary Setters
  setMutantPdb: (mutantPdb) => set((state) => ({
    mutantPdb,
    primaryBiophysics: { ...state.primaryBiophysics, mutantPdb }
  })),
  setFoldedResidueIndex: (foldedResidueIndex) => set((state) => ({
    foldedResidueIndex,
    primaryBiophysics: { ...state.primaryBiophysics, foldedResidueIndex }
  })),
  setIsFolding: (isFolding) => set((state) => ({
    isFolding,
    /**
     * The flag and the progress object move together.
     *
     * `isFolding` is the run's lifecycle; `foldingProgress` is its address. Clearing the flag while
     * the last phase stays on screen is the contradiction this pairing removes: a finished run can
     * never render "Structure repair" beside a result.
     */
    ...(isFolding ? {} : { foldingProgress: null }),
    primaryBiophysics: {
      ...state.primaryBiophysics,
      isFolding,
      ...(isFolding ? {} : { foldingProgress: null })
    }
  })),
  setFoldingProgress: (foldingProgress) => set((state) => ({
    foldingProgress,
    primaryBiophysics: { ...state.primaryBiophysics, foldingProgress }
  })),
  setFoldingError: (foldingError) => set((state) => ({
    foldingError,
    primaryBiophysics: { ...state.primaryBiophysics, foldingError }
  })),
  setFoldingStatus: (foldingStatus) => set((state) => ({
    foldingStatus,
    primaryBiophysics: { ...state.primaryBiophysics, foldingStatus }
  })),
  setFoldingDdG: (foldingDdG) => set((state) => ({
    foldingDdG,
    primaryBiophysics: { ...state.primaryBiophysics, foldingDdG }
  })),
  setFoldingEnergetics: (foldingEnergetics) => set((state) => {
    const val = typeof foldingEnergetics === "function" ? foldingEnergetics(state.foldingEnergetics) : foldingEnergetics;
    if (Object.is(val, state.foldingEnergetics) && Object.is(val, state.primaryBiophysics.foldingEnergetics)) {
      return state;
    }
    return {
      foldingEnergetics: val,
      primaryBiophysics: { ...state.primaryBiophysics, foldingEnergetics: val }
    };
  }),
  setThermompnnStatus: (thermompnnStatus) => set((state) => ({
    thermompnnStatus,
    primaryBiophysics: { ...state.primaryBiophysics, thermompnnStatus }
  })),
  setThermompnnError: (thermompnnError) => set((state) => ({
    thermompnnError,
    primaryBiophysics: { ...state.primaryBiophysics, thermompnnError }
  })),
  setStructuralDiff: (structuralDiff) => set((state) => ({
    structuralDiff,
    primaryBiophysics: { ...state.primaryBiophysics, structuralDiff }
  })),

  // Comparison Setters

  resetViewerState: () => set({
    primaryBiophysics: createInitialBiophysicsState(""),
    pdbText: null,
    pdbTextProvenance: null,
    canvasSecondary: null,
    canvasSecondaryState: "idle",
    foldxReferencePdb: null,
    foldxReference: IDLE_FOLDX_REFERENCE,
    foldxWtPdb: null,
    foldxAlignedPdb: null,
    mutantPdb: null,
    foldedResidueIndex: null,
    isFolding: false,
    foldingProgress: null,
    foldingError: null,
    foldingStatus: null,
    foldingDdG: null,
    foldingEnergetics: null,
    thermompnnStatus: null,
    thermompnnError: null,
    structuralDiff: null,
    computedPocket: null,
    isPocketLoading: false,
    pocketError: null,
    lastFetchedFold: "",
    // A loaded experimental PDB entry is part of what the viewer shows, so a reset drops it too.
    customPdbUrl: null,
    customPdbEntry: null
  })
});
