import { useEvidenceContext, type EvidenceContextInput } from '../../hooks/useEvidenceContext';
import { resolveHotspotTranscript } from '../../shared/evidenceKeys';
import type { AnalysisResult } from '../../types';

/** Warm gene-level evidence during a submitted analysis, before the first core chunk arrives.
 * Coordinate-only searches wait for their resolved gene. Draft fields never start requests, but demo
 * results DO read hot spots: they carry a full identity, the rest of their content is a fallback, and
 * without this the Sources card would never leave "Reading…" (nothing else loads the slot).
 * The same reader survives the first result so shared store slots coalesce every request. */
export function EvidenceContextPrefetch({ result, pendingGene, pendingVariant = '', pendingUniprotId = '' }: {
  result: AnalysisResult | null; pendingGene?: string; pendingVariant?: string; pendingUniprotId?: string;
}) {
  // Hot spots are keyed by protein AND transcript. Derive the transcript through the shared helper
  // before demo and streaming branches so prefetch and readers always agree on the store slot.
  const effectiveTranscriptId = resolveHotspotTranscript(result);
  const normalizedResult =
    result && effectiveTranscriptId !== result.transcriptId
      ? { ...result, transcriptId: effectiveTranscriptId }
      : result;
  if (normalizedResult?.isDemoData) return normalizedResult.metadata?.gene ? <ContextReads key={`demo:${normalizedResult.metadata.gene}`} result={normalizedResult} hotspots onlyHotspots /> : null;
  const identity = normalizedResult ?? (pendingGene ? { metadata: { gene: pendingGene, variant: pendingVariant, uniprotId: pendingUniprotId } } : null);
  // During an in-flight core stream, wait until the transcript (or a RefSeq-only MANE ID, or a settled
  // predictor status) is known so we do not warm an untranscripted slot and immediately build a second
  // response once predictorData arrives.
  const predStatus = result?.serviceStatus?.predictorData ?? result?.metadata?.serviceStatus?.predictorData;
  const predictorSettled = predStatus !== undefined && predStatus !== 'pending';
  const coreStage = result?.metadata?.pipelineStages?.core;
  const hasCoreEvidence = Boolean(
    result?.predictorData ||
      result?.clinvar ||
      result?.ruleBasedInsights ||
      result?.insights ||
      (typeof result?.analysis === 'string' && result.analysis.length > 0 && !result.analysis.includes('in progress')),
  );
  const coreInFlight =
    coreStage === 'running' || (coreStage === undefined && Boolean(result?.metadata?.pipelineRunId) && !hasCoreEvidence);
  const transientRawFinalChunk =
    coreStage === 'running' && typeof (result as { disclaimer?: unknown } | null)?.disclaimer === 'string';
  const readyForHotspots =
    Boolean(result) &&
    !transientRawFinalChunk &&
    (!coreInFlight ||
      ((Boolean(result?.metadata?.uniprotId?.trim()) || predictorSettled) &&
        (Boolean(effectiveTranscriptId) || Boolean(result?.maneRefSeqId?.trim()) || predictorSettled)));
  return identity ? <ContextReads key={identity.metadata?.gene} result={identity} hotspots={readyForHotspots} /> : null;
}
function ContextReads({ result, hotspots, onlyHotspots = false }: { result: EvidenceContextInput; hotspots: boolean; onlyHotspots?: boolean }) {
  // A demo result reads hot spots only: its other contexts are the fallback prose this demo already holds.
  useEvidenceContext(result, { expression: !onlyHotspots, dosage: !onlyHotspots, models: !onlyHotspots, hotspots });
  return null;
}
