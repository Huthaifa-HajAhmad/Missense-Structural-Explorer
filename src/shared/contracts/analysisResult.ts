import type { BiophysicalModelingData } from "./energetics.ts";
import type { TranscriptMetadata, NumberingChoice, BuildHint, NonMissenseRefusal } from "./intake.ts";
import type { LanguageModelEvaluations } from "./languageModels.ts";
import type { ClinicalInsight, RuleBasedInsights } from "./insights.ts";
import type { ClinVarData } from "./clinvar.ts";
import type { PredictorData, AouLookup } from "./predictor.ts";
import type { ConservationData } from "./conservation.ts";
import type { LandscapeResidueItem, LandscapeMeta } from "./landscape.ts";
import type { StringInteractionItem, PpiBindingData, PpiBindingShift } from "./interactions.ts";
import type { MultimerData } from "./multimer.ts";
import type { VariantMetadata } from "./variantMetadata.ts";
import type { DisruptionPredictorResult, UniprotFeaturesData } from "./uniprotFeatures.ts";
import type { GnomadConstraintData, GnomadFrequencyData, AouFrequencyData } from "./populationData.ts";

export interface AnalysisResult extends BiophysicalModelingData, TranscriptMetadata, LanguageModelEvaluations {
  /**
   * Present when the run was REFUSED because the notation's numbering is genuinely ambiguous.
   *
   * Each entry is already canonical-numbered, so the UI can offer the readings and re-submit the
   * chosen one — a decision instead of a dead end. Carried on the result (not only in the error
   * string) because the choice has to survive to the component that renders it.
   */
  numberingChoices?: NumberingChoice[] | null;
  /** The ambiguous notation as written, echoed so the prompt can quote it. */
  numberingNotation?: string | null;
  /**
   * Present when the run was REFUSED because the coordinate's REF allele matches no reference base
   * on the build it was read against (`COORDINATE_REFERENCE_MISMATCH`).
   *
   * Carries the same coordinate annotated with the OTHER build, ready to submit, so the refusal is a
   * one-click next step instead of a dead end — the usual cause is a genome-build mismatch, and the
   * remedy is to state the build rather than to retype the coordinate.
   */
  buildHint?: BuildHint | null;
  /** Present when the run was REFUSED because the coordinate translated to a non-missense consequence */
  nonMissenseRefusal?: NonMissenseRefusal | null;
  analysis?: string | null;
  isFallback?: boolean;
  /** Stable degradation code — see src/shared/narrativeFallback.ts. */
  fallbackReason?: string;
  /** Safe one-line explanation of the degradation, suitable for clinical UI. */
  fallbackMessage?: string;
  /** Whether re-running the same request may succeed. */
  fallbackRetryable?: boolean;
  /** Sanitized provider diagnostics — surfaced in the Developer Console only. */
  providerDetail?: string;
  /** Models the request attempted, in order. */
  attemptedModels?: string[];
  insights?: ClinicalInsight | null;
  ruleBasedInsights?: RuleBasedInsights | null;
  clinvar?: ClinVarData | null;
  predictorData?: PredictorData | null;
  conservationData?: ConservationData | null;
  landscapeData?: LandscapeResidueItem[] | null;
  landscapeMeta?: LandscapeMeta | null;
  stringInteractions?: StringInteractionItem[] | null;
  multimerData?: MultimerData | null;
  ppiBindingData?: PpiBindingData | null;
  ppiBindingShift?: PpiBindingShift | null;
  isDemoData?: boolean;
  metadata?: VariantMetadata;
  disruptionPredictor?: DisruptionPredictorResult;
  uniprotFeatures?: UniprotFeaturesData | null;
  gnomadConstraint?: GnomadConstraintData | null;
  gnomadFrequency?: GnomadFrequencyData | null;
  aouFrequency?: AouFrequencyData | null;
  aouLookup?: AouLookup | null;
  /** The curated GenCC inheritance the ACMG frequency rules read; null when the gene has none. */
  curatedInheritance?: import('../inheritanceBasis.ts').CuratedInheritance | null;
  /** The curated LOF mechanism summary PVS1 reads; null when the gene has none. */
  curatedLofMechanism?: import('../lofMechanismBasis.ts').CuratedLofMechanism | null;
  serviceStatus?: Record<string, string>;
}
