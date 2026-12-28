import { z } from "zod";
import type { StabilityVerdict } from "../energeticsEvidence.ts";
import { nullableFiniteNumber } from "./numeric.ts";

// ============================================================================
// 2. Structure Provenance & Energetics Contracts
// ============================================================================
export const structureProvenanceSchema = z.object({
  source: z.enum(["experimental", "alphafold", "homolog", "client-provided"]),
  pdbId: z.string().optional(),
  chainId: z.string().optional(),
  resolution: z.number().nullable().optional(),
  method: z.string().optional(),
  identity: z.number().optional(),
  foldxVersion: z.string().optional(),
  foldxRuns: z.number().optional(),
  seed: z.number().nullable().optional(),
  /**
   * @deprecated Older servers stamped "2023-Zenodo-6835877" and "VESM_150M_v1" on EVERY run, whether or
   * not RaSP returned a value or any VESM model ran. Kept optional so cached payloads parse; read
   * `energetics.raspSource` instead.
   */
  raspDatasetSnapshot: z.string().optional(),
  /** @deprecated See `raspDatasetSnapshot`. No Energetics engine uses VESM. */
  vesmModel: z.string().optional(),
  afdbVersion: z.string().optional(),
  modelSha: z.string().optional(),
  timestamp: z.string().optional(),
  /**
   * Where an experimental chain departs from the UniProt sequence ("D86G (engineered mutation)").
   * Set on an experimental template that was kept anyway (a view, not a mutating engine).
   */
  sequenceDifferences: z.array(z.string()).optional(),
  /**
   * Why no experimental structure was used, set on the structure used instead (normally the AlphaFold
   * model), so the screen can say so. Either the entry the resolver refused for a mutating engine
   * because its chain is not the wild type, or no solved structure having coordinates for the residue.
   */
  excludedExperimental: z
    .union([
      z.object({
        pdbId: z.string(),
        chainId: z.string().optional(),
        /** The residues that disqualified the chain. */
        differences: z.array(z.string()),
        /**
         * True when the chain was refused WITHOUT a sequence check (the UniProt sequence could not be
         * fetched): the entry is then not known to be a mutant — only unverified. The screen must say
         * "could not be checked", never "is not the wild type".
         */
        unverified: z.boolean().optional(),
        /**
         * True when the chain was refused because its coordinates could not be downloaded from RCSB
         * (as opposed to UniProt sequence unavailability). Implies `unverified: true`.
         */
        downloadFailed: z.boolean().optional(),
        /**
         * Set when the local-quality rule examined several chains and none qualified: this entry is the
         * first refused, and this many other examined chains were not usable either.
         */
        otherChainsRefused: z.number().int().nonnegative().optional()
      }),
      z.object({
        /** The variant residue, which `entries` solved structures span without coordinates for it. */
        unmodelledResidue: z.number().int().positive(),
        entries: z.number().int().positive()
      })
    ])
    .optional()
});

export type StructureProvenance = z.infer<typeof structureProvenanceSchema>;

export const companionStatusSchema = z.enum(["pending", "done", "unavailable", "error", "busy"]);

export type CompanionStatus = z.infer<typeof companionStatusSchema>;

const lenientStabilityVerdictSchema = z
  .custom<StabilityVerdict>((val) => typeof val === "string")
  .nullable()
  .optional();

export const energeticsDataSchema = z.object({
  foldx: nullableFiniteNumber.optional(),
  foldxMean: nullableFiniteNumber.optional(),
  foldxSd: nullableFiniteNumber.optional(),
  vdw: nullableFiniteNumber.optional(),
  electrostatics: nullableFiniteNumber.optional(),
  stericClashWarning: z.boolean().optional(),
  localSidechainRmsd: nullableFiniteNumber.optional(),
  /** What `localSidechainRmsd` was measured against: FoldX's paired wild type, or the input template. */
  localSidechainRmsdReference: z.enum(["foldx-paired", "template"]).nullable().optional(),
  foldxRepairFailed: z.boolean().optional(),
  foldxBinaryMissing: z.boolean().optional(),
  foldxStatus: z.enum(["success", "failed", "unavailable"]).nullable().optional(),
  foldxUnavailableReason: z.enum(["build_expired", "binary_missing", "not_runnable"]).optional(),
  foldxBuildExpired: z.boolean().optional(),
  /**
   * Repair was deliberately not attempted, and why.
   *
   * `foldxRepairFailed` already existed for "repair was attempted and failed"; these two describe
   * a budget/size skip or a rejected cached template. `alphafold-plddt` is accepted only for
   * legacy payloads; pLDDT is not a repair exclusion in the current preparation policy.
   */
  foldxRepairSkipped: z.boolean().optional(),
  foldxRepairSkippedReason: z.enum(["large-structure", "alphafold-plddt", "repair-exceeds-budget", "cached-repair-rejected"]).optional(),
  /** Server cache identity, preserved across enrichment/backfill; not a credential or client input. */
  foldxRepairCacheKey: z.string().optional(),
  /** Solver-only refresh window after background repair admission; absent when no refresh can help. */
  foldxRepairRefresh: z.object({ after: z.number().finite(), until: z.number().finite() }).optional(),
  /** The repaired template was reused from cache instead of recomputed — same coordinates, disclosed. */
  foldxRepairCached: z.boolean().optional(),
  /**
   * The repair the template actually got (`src/shared/foldxRepairMode.ts`), the one it was meant to get,
   * how much of the structure a local repair could move, and what the value rests on. Absent on results
   * from before these were kept.
   */
  repairMode: z.enum(["full", "fix-shell:r15-seq14:v1", "none"]).optional(),
  repairModeIntended: z.enum(["full", "fix-shell:r15-seq14:v1"]).optional(),
  repairShell: z
    .object({
      radiusA: z.number(),
      sequenceBuffer: z.number(),
      sphereResidues: z.number(),
      movableResidues: z.number(),
      totalResidues: z.number(),
      sequenceBufferApplied: z.boolean(),
    })
    .optional(),
  conditions: z.object({ pH: z.number(), temperature: z.number(), ionicStrength: z.number() }).optional(),
  templateExtent: z
    .object({ residueCount: z.number(), chainId: z.string(), firstResidue: z.number(), lastResidue: z.number() })
    .optional(),
  foldxError: z.string().nullable().optional(),
  rasp: nullableFiniteNumber.optional(),
  /** Lookup lifecycle; `done` with no score means the installed table returned no estimate. */
  raspStatus: z.enum(["pending", "done", "unavailable", "error"]).nullable().optional(),
  raspError: z.string().nullable().optional(),
  thermompnn: nullableFiniteNumber.optional(),
  /**
   * Typed as the closed verdict set, so a comparison with a string the consensus cannot return fails `tsc`.
   * Parsing stays lenient: a payload stored under an earlier verdict wording normalizes to `null` without `as unknown as`.
   */
  consensusVerdict: lenientStabilityVerdictSchema,
  raspReason: z.string().optional(),
  /** Which RaSP table served `rasp` (see `shared/raspIndex.ts`). */
  raspSource: z.enum(["experimental", "alphafold"]).optional(),
  /** What the installed RaSP index covers, so "not covered" can say how much is. */
  raspCoverage: z
    .object({
      proteins: z.number().int().nonnegative(),
      sources: z.object({ experimental: z.number().optional(), alphafold: z.number().optional() }),
    })
    .optional(),
  evidenceComplete: z.boolean().optional(),
  pendingTools: z.array(z.string()).optional(),
  rawDdGs: z.array(z.number()).nullable().optional(),
  stabilityoracle: nullableFiniteNumber.optional(),
  stabilityoracleStatus: companionStatusSchema.nullable().optional(),
  stabilityoracleError: z.string().nullable().optional(),
  /**
   * EBI ProtVar's precomputed FoldX ΔΔG on the AlphaFold model (kcal/mol, positive = destabilizing).
   * A cross-check, never a second vote: FoldX again. It counts as THE FoldX reading only when there is
   * no local FoldX value and the template is the AlphaFold model (`FOLDX_STAND_IN_RULE`).
   */
  protvar: nullableFiniteNumber.optional(),
  protvarStatus: z.enum(["pending", "done", "unavailable", "error"]).nullable().optional(),
  /** pLDDT at this residue in the AlphaFold model ProtVar's FoldX ran on. */
  protvarPlddt: nullableFiniteNumber.optional(),
  /** The AlphaFold DB model, e.g. `AF-P15056-F1`. */
  protvarModel: z.string().nullable().optional(),
  /** Why ProtVar has no value (no prediction, fragment models disagree, residue differs). */
  protvarReason: z.string().nullable().optional(),
  protvarError: z.string().nullable().optional(),
  /**
   * @deprecated No longer produced. They came from hand-typed curves (`thresholds/consensus.ts`) and
   * are kept only so payloads cached before their retirement still parse. Nothing may read them.
   */
  consensusProbability: nullableFiniteNumber.optional(),
  /** @deprecated See `consensusProbability`. */
  consensusConfMin: nullableFiniteNumber.optional(),
  /** @deprecated See `consensusProbability`. */
  consensusConfMax: nullableFiniteNumber.optional(),
  /** Engines whose ΔΔG the consensus counted. */
  consensusEnginesCounted: z.number().int().nonnegative().optional(),
  /** Counted engines at or past their own destabilizing mark. */
  consensusEnginesDestabilizing: z.number().int().nonnegative().optional(),
  /** Median canonical ΔΔG of the counted engines, kcal/mol. */
  consensusMedianDdg: nullableFiniteNumber.optional(),
  seed: nullableFiniteNumber.optional(),
  bFactorMetadata: z.object({
    source: z.string(),
    semantic: z.string(),
    inherited: z.boolean()
  }).nullable().optional(),
  structureProvenance: structureProvenanceSchema.nullable().optional()
}).passthrough();

export type EnergeticsData = z.infer<typeof energeticsDataSchema>;

export interface BiophysicalModelingData {
  rasp?: number | null;
  thermompnn?: number | null;
  thermompnnStatus?: CompanionStatus | null;
  foldingEnergetics?: EnergeticsData | null;
  biophysicalEnergetics?: any;
}
