import type { LiteratureSummaryReceipt } from "../literatureSummary";
import type { ACMGCriteriaItem } from "./acmg.ts";
import { z } from "zod";

export type AcmgVerdict = "Pathogenic" | "Likely Pathogenic" | "VUS" | "Likely Benign" | "Benign";

export interface ClinicalInsight {
  literature?: LiteratureSummaryReceipt;
  biochemicalShift: string;
  structuralImpact: string;
  acmgCriteria: ACMGCriteriaItem[];
  pathogenicity?: string;
  plausibility?: string;
  acmgVerdict?: AcmgVerdict;
  partialEvidence?: { available: string[]; unavailable: string[] };
  /**
   * The model that produced this narrative.
   *
   * Set by `performGeminiAnalysis` from the attempt that actually returned text, NOT from the head
   * of the configured ladder — the ladder is a fallback chain, so naming its first entry would
   * credit a model that may have 503'd. Absent on a rule-based fallback, where no model answered.
   * Surfaces that report inference provenance read this; "Not recorded" is the honest fallback.
   */
  model?: string;
  /**
   * Who authored the prose. Set by the route (`handleNarrativeResponse`), never by the model.
   *
   * `rule_based` marks a degraded run whose narrative was assembled from the rule engine and the
   * retrieved database evidence. Without this the payload could not distinguish the two, and a
   * fallback was labelled `ai_inference` alongside a model name it never reached.
   */
  source?: "ai_inference" | "rule_based";
}

export interface RuleBasedInsights {
  plausibility: string;
  acmgVerdict: AcmgVerdict;
  acmgCriteria: ACMGCriteriaItem[];
  partialEvidence?: { available: string[]; unavailable: string[] };
}

/**
 * Shared wire schema for `POST /api/v1/analyze-variant-narrative` responses.
 *
 * Uses `.passthrough()` on criteria items and `insights` so legacy cached analyses and optional
 * receipt fields (`literature`, 5-tier VUS strings, custom `source` tags) never fail client parsing
 * while structural corruption (`acmgCriteria: "NOT_AN_ARRAY"`, non-string `analysis`) is rejected.
 */
export const narrativeCriterionWireSchema = z
  .object({
    code: z.string(),
    reason: z.string(),
    source: z.string().optional(),
  })
  .passthrough();

export const narrativeInsightsWireSchema = z
  .object({
    biochemicalShift: z.string().optional(),
    structuralImpact: z.string().optional(),
    acmgCriteria: z.array(narrativeCriterionWireSchema).optional(),
    pathogenicity: z.string().optional(),
    plausibility: z.string().optional(),
    acmgVerdict: z.string().optional(),
    partialEvidence: z
      .object({
        available: z.array(z.string()),
        unavailable: z.array(z.string()),
      })
      .passthrough()
      .optional(),
    model: z.string().optional(),
    source: z.string().optional(),
  })
  .passthrough();

export const narrativeAnalysisResponseSchema = z.object({
  analysis: z.string(),
  isFallback: z.boolean().optional(),
  fallbackReason: z.string().optional(),
  fallbackMessage: z.string().optional(),
  fallbackRetryable: z.boolean().optional(),
  providerDetail: z.string().optional(),
  attemptedModels: z.array(z.string()).optional(),
  insights: narrativeInsightsWireSchema.nullable().optional(),
});

export type NarrativeAnalysisResponse = z.infer<typeof narrativeAnalysisResponseSchema>;
