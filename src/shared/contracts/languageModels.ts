import { z } from "zod";
import { DEEP_EVIDENCE_MODEL_IDS, type DeepEvidenceModelId, DEEP_MODEL_EVIDENCE_VERSION } from "../deepModelEvidence";
import { ENGINE_STATE_IDS, type EngineState } from "../engineStatus";

// ============================================================================
// 3. Language Model Evaluations (ESM-C, ESM-2, SaProt) — LEGACY. These models were retired on
//    2026-11-18 (doc/PROTEIN_LANGUAGE_MODELS_DECISION.md); no run writes these fields any more. The
//    schemas stay so analyses saved before then still parse.
// ============================================================================
export const esmcPreferenceSchema = z.object({
  aa: z.string(),
  prob: z.number()
});

export const esmcLocalShiftSchema = z.object({
  position: z.number(),
  residue: z.string(),
  shift: z.number()
});

export const esmcEvalResultSchema = z.object({
  wtProbability: z.number().optional(),
  mutProbability: z.number().optional(),
  llr: z.number().optional(),
  preferences: z.array(esmcPreferenceSchema).optional(),
  mutRank: z.number().optional(),
  positionalEntropy: z.number().optional(),
  embeddingShift: z.number().optional(),
  localEmbeddingShift: z.number().optional(),
  localShiftMap: z.array(esmcLocalShiftSchema).optional(),
  klDivergence: z.number().nullable().optional(),
  conformationState: z.string().nullable().optional(),
  provenance: z.string().optional(),
  /** Hub id of the checkpoint that produced the numbers, and how the site was scored. */
  checkpoint: z.string().optional(),
  scoringMethod: z.string().optional(),
  /** Why the embedding shift is absent while the score is present (e.g. skipped to stay within the time budget). */
  embeddingNote: z.string().optional(),
  /** A remote refusal as a code ("billing", "auth", …), so the tab names the cause without parsing prose. */
  remoteFailure: z.object({ provider: z.string(), code: z.string() }).nullable().optional(),
  /**
   * Fallback diagnostics. A card that silently serves another model's numbers has to be able to
   * say which engine failed and why, per tier; both are free text from the failing tier itself.
   */
  remoteEngineNote: z.string().nullable().optional(),
  fallbackReason: z.string().nullable().optional(),
  error: z.string().optional(),
  status: z.string().optional()
});

// ============================================================================
// 3b. Deep-Model Evidence — the narrative request's trusted contract
// ============================================================================
/**
 * The deep-model observations a narrative synthesis may be GIVEN.
 *
 * WHY THIS SCHEMA IS STRICT
 * -------------------------
 * The narrative request is client-supplied, so every part of it that reaches the prompt is untrusted
 * input. This payload's whole purpose is to be interpolated into a clinical prompt, so it is validated
 * here rather than read ad hoc off `req.body`: the ids are a closed set (one row per model, in the
 * app's own order), the state vocabulary is `ENGINE_STATE_IDS` from `engineStatus.ts` rather than a
 * string the client invents, values must be finite and plausible, and every free-text field is
 * length-capped. A payload that does not describe one of THIS app's models is rejected, not
 * paraphrased — which is what keeps a synthesis from being handed, or from appearing to have been
 * handed, evidence the app never produced.
 *
 * It travels in the request beside the fast evidence, and it is part of the narrative evidence hash
 * (see `src/shared/deepModelEvidence.ts` and `narrativeEvidence.ts`), so a narrative written with these
 * observations can never be served for a run without them.
 */
export const deepModelEvidenceObservationSchema = z.object({
  id: z.enum(DEEP_EVIDENCE_MODEL_IDS as unknown as [DeepEvidenceModelId, ...DeepEvidenceModelId[]]),
  source: z.string().min(1).max(64),
  state: z.enum(ENGINE_STATE_IDS as unknown as [EngineState, ...EngineState[]]),
  value: z.number().nullable().refine(v => v === null || (Number.isFinite(v) && Math.abs(v) <= 1000), {
    message: "Deep-model value must be finite and within ±1000",
  }),
  unit: z.enum(["kcal/mol"]).nullable(),
  call: z.string().max(48).nullable(),
  provenance: z.string().max(160).nullable(),
  note: z.string().max(240).nullable(),
});

export const deepModelEvidenceSchema = z.object({
  /** The projection's version; a value the server has not learned is refused rather than guessed at. */
  version: z.literal(DEEP_MODEL_EVIDENCE_VERSION),
  observations: z.array(deepModelEvidenceObservationSchema).max(DEEP_EVIDENCE_MODEL_IDS.length),
});

export type EsmcPreference = z.infer<typeof esmcPreferenceSchema>;

export type EsmcLocalShift = z.infer<typeof esmcLocalShiftSchema>;

export type EsmcEvalResult = z.infer<typeof esmcEvalResultSchema>;

export interface Esm3EvalResult {
  uniprotId: string;
  position: number;
  wtResidue: string;
  mutResidue: string;
  pdbText: string | null;
  perturbationScores: number[];
  maxDriftResidue: number;
  structuralChangeLevel: "none" | "minor" | "moderate" | "major";
  microenvironments: string[];
  putativeStructuralChanges: string[];
  confidence: {
    level: "high" | "moderate" | "low" | null;
    plddt?: number | null;
    sequenceCoverage?: number | null;
  };
  /** Present when the local fallback served this result; says why the remote ESM3 tier did not. */
  remoteEngineNote?: string | null;
}

export interface Esm2ScoreData {
  llr: number | null;
  verdict: string | null;
}

/**
 * @deprecated Retained strictly for backward compatibility with persisted analyses and negative-proof
 * tests confirming retired runtime PLM fields are ignored (`doc/PROTEIN_LANGUAGE_MODELS_DECISION.md`).
 */
export interface LanguageModelEvaluations {
  esm3Eval?: Esm3EvalResult | { error: string } | null;
  esmcEval?: EsmcEvalResult | null;
  esm2Eval?: EsmcEvalResult | null;
  saprotEval?: (EsmcEvalResult & { conformationState?: string | null; klDivergence?: number | null; hfError?: string | null }) | null;
  esm2?: Esm2ScoreData | null;
}
