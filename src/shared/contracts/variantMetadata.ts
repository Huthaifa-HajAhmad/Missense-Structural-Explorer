import type { RunFailure } from "../sourceFailure";

export type AnalysisPipelineStage = "core" | "coordinates" | "landscape" | "structural" | "multimer" | "ppi" | "narrative" | "literature";

export type AnalysisStageOutcome = "running" | "complete" | "degraded" | "error" | "skipped";

export type AnalysisPipelineStages = Partial<Record<AnalysisPipelineStage, AnalysisStageOutcome>>;

export interface VariantMetadata {
  gene: string;
  variant: string;
  uniprotId: string;
  residueIndex: number | null;
  wildType: string;
  mutant: string;
  acmgWeighting?: string;
  pipelineRunId?: string;
  pipelineContext?: Record<string, unknown>;
  pipelineStages?: AnalysisPipelineStages;
  /** Why the run stopped, when the cause is known. */
  runFailure?: RunFailure;
  narrativeMode?: "automatic" | "on-demand" | "off";
  serviceTimings?: Record<string, number>;
  /** Settlement offsets, not start offsets. */
  serviceTimingOffsets?: Record<string, number>;
  structuralTimings?: Record<string, number>;
  structuralTimingOffsets?: Record<string, number>;
  cacheHit?: boolean;
  cacheLayer?: string | null;
  pdbId?: string | null;
  pdbSource?: string | null;
  /**
   * The chain of `pdbId` that carries the variant residue; null when no experimental chain was
   * mapped. A pocket on a multi-chain structure is matched on residue number and chain, so the
   * same number on another chain is not read as the variant residue.
   */
  chain?: string | null;
  /**
   * The canonical sequence the pipeline analysed.
   *
   * Declared here because this interface did not carry it while the client's re-synthesis
   * already sent it, which forced every caller that needed it to reach through `as any`. It is
   * populated by both payload builders and parsed by `biophysicalAnalysisResponseSchema` — the
   * schema the client actually parses the analysis with.
   */
  sequence?: string | null;
  alternativeVariants?: any;
  mutatedSequence?: string | null;
  analysisVersion?: {
    thresholds: string;
    geminiModel: string;
    foldxVersion: string;
    timestamp: string;
  } | null;
  serviceStatus?: Record<string, string>;
}
