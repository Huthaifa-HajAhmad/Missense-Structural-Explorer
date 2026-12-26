/**
 * shared.ts — Shared helpers for route modules.
 * Contains: gemini response cache, narrative response handler,
 * alt-variant generator. These utilities are consumed by multiple route files.
 */
import express from "express";
import type { CuratedInheritance } from "../../src/shared/inheritanceBasis.ts";
import type { CuratedLofMechanism } from "../../src/shared/lofMechanismBasis.ts";

import { type AnalysisResult, type AouFrequencyData } from "../../src/shared/contracts.ts";
import { computeRuleBasedACMG } from "../services/prediction/acmg.ts";
import {
  type ClinVarData,
  type PredictorData,
  type ConservationData,
  type GnomadGeneConstraint,
  type GnomadVariantFrequency,
  type UniprotFeaturesResult,
} from "../services/external.ts";
import { type ACMGItem } from "../services/prediction/acmg.ts";
import { isEngineOwnedCode } from "../../src/shared/acmgCriteriaView.ts";
import { narrativeCache } from "../services/infra/cache.ts";

// ---------------------------------------------------------------------------
// Gemini response cache (LRU in-memory + L2 AnalysisDatabase SQLite)
// ---------------------------------------------------------------------------
export const geminiCache = narrativeCache;

export function getFromCache(cacheKey: string): any | null {
  return narrativeCache.get(cacheKey) || null;
}

export function writeToCache(cacheKey: string, data: any): void {
  narrativeCache.set(cacheKey, data);
}

// ---------------------------------------------------------------------------
// Narrative response handler
// ---------------------------------------------------------------------------
/**
 * Everything the narrative response needs to re-derive the rule-based verdict.
 *
 * Named rather than positional: this used to be fifteen positional parameters, and `serviceStatus`
 * was simply never threaded through them, so every withholding the engine does — PM2 for an
 * unanswered gnomAD, PM1 and the PVS1 domain check for an unanswered UniProt — was skipped on the
 * report path while the analysis path withheld correctly. A missing named property is a type error;
 * a missing fifteenth argument is a silent wrong answer.
 */
export interface NarrativeResponseInput {
  res: express.Response;
  analysisResult: AnalysisResult;
  gene: string;
  variant: string;
  clinvar: ClinVarData | null;
  predictorData: PredictorData | null;
  conservationData: ConservationData | null;
  gnomadConstraint: GnomadGeneConstraint | null;
  gnomadFrequency: GnomadVariantFrequency | null;
  acmgWeighting: "standard" | "conservative" | "strict-structural";
  /** Which sources answered on this run. Without it no criterion can be withheld. */
  serviceStatus?: Record<string, string> | null;
  uniprotFeatures?: UniprotFeaturesResult | null;
  sequence?: string | null;
  curatedInheritance?: CuratedInheritance | null;
  curatedLofMechanism?: CuratedLofMechanism | null;
  aouFrequency?: AouFrequencyData | null;
}

export function handleNarrativeResponse(input: NarrativeResponseInput) {
  const {
    res, analysisResult, gene, variant, clinvar, predictorData, conservationData,
    gnomadConstraint, gnomadFrequency, acmgWeighting, serviceStatus, uniprotFeatures,
    sequence, curatedInheritance, curatedLofMechanism, aouFrequency,
  } = input;
  if (analysisResult.insights) {
    /**
     * Provenance is a fact about this run, so it is stamped by the route rather than by the model.
     *
     * This used to write `source = "ai_inference"` and `model = getConfiguredGeminiModels()[0]`
     * unconditionally, INCLUDING for the degraded rule-based report the route itself assembles when
     * synthesis fails. A fallback therefore travelled to the client claiming AI inference by a model
     * that never answered — and it named the HEAD of the fallback ladder, not the model that
     * answered on a healthy run either. `model` now comes from the engine (`performGeminiAnalysis`
     * reports the attempt that returned text) and is absent for a fallback, where nothing did.
     */
    const isFallback = Boolean(analysisResult.isFallback);
    (analysisResult.insights as any).source = isFallback ? "rule_based" : "ai_inference";
    if (isFallback) {
      delete (analysisResult.insights as any).model;
    }
  }

  // ACMG-1: Reconciliation layer — merge AI-suggested ACMG criteria with rule-based criteria.
  // Rule-based items (database-evidenced) take precedence for overlapping codes.
  const aiCriteria: ACMGItem[] = (analysisResult.insights?.acmgCriteria ?? []) as ACMGItem[];
  const ruleInsights = computeRuleBasedACMG({
    gene,
    variant,
    clinvar,
    predictorData,
    conservationData,
    gnomadConstraint,
    gnomadFrequency,
    curatedInheritance: curatedInheritance ?? null,
    curatedLofMechanism: curatedLofMechanism ?? null,
    aouFrequency: aouFrequency ?? null,
    acmgWeighting,
    serviceStatus: serviceStatus ?? null,
    uniprotFeatures,
    sequence
  });
  const ruleCodesSet = new Set(ruleInsights.acmgCriteria.map((c: ACMGItem) => c.code));

  // Only include AI suggestions that don't duplicate a rule-based code
  // and none for a code the engine owns: it ruled on those from data the model was never shown, so a
  // proposal there can only contradict "not met" or "withheld" (see `ENGINE_OWNED_CODES`).
  const uniqueAiCriteria = aiCriteria
    .filter((c: ACMGItem) => !ruleCodesSet.has(c.code) && !isEngineOwnedCode(c.code))
    .map((c: ACMGItem) => ({ ...c, source: "ai_suggested" as const }));

  const mergedCriteria: (ACMGItem & { source?: string })[] = [
    ...ruleInsights.acmgCriteria.map((c: ACMGItem) => ({ ...c, source: "database_verified" as const })),
    ...uniqueAiCriteria,
  ];

  res.json({
    analysis: analysisResult.analysis,
    isFallback: Boolean(analysisResult.isFallback),
    fallbackReason: analysisResult.fallbackReason || undefined,
    fallbackMessage: analysisResult.fallbackMessage || undefined,
    fallbackRetryable: analysisResult.fallbackRetryable,
    // Diagnostics travel beside the report, never inside its prose.
    providerDetail: analysisResult.providerDetail || undefined,
    attemptedModels: analysisResult.attemptedModels,
    insights: {
      ...analysisResult.insights,
      acmgCriteria: mergedCriteria,
      acmgVerdict: ruleInsights.acmgVerdict,
      partialEvidence: ruleInsights.partialEvidence,
    },
  });
}

export { enrichBiophysicalResult } from "../services/stability/biophysics.ts";
