import React, { useEffect, useRef, useState } from "react";
import { useSettings } from "../../../context/SettingsContext";
import { useApiClient } from "../../../apiClient";
import { useVariantAnalysisStore } from "../../../stores/useVariantAnalysisStore";
import { setCachedVariant } from "../../../services/pipeline/variantCache";
import { isEngineOwnedCode } from "../../../shared/acmgCriteriaView";
import { serviceStatusOf } from "../../../shared/serviceStatus";
import { SPLICEAI_WINDOWS, describeSpliceAiFailure, type SplicingEvidence } from "../../../shared/splicingEvidence";
import type { SpliceAiScoreRequest } from "../../../shared/contracts";
import type { AnalysisResult } from "../../../types";
import { spliceRequestCoordinate, spliceRequestIdentity } from '../../../shared/splicingWorkspace';

/**
 * The SpliceAI window, where the reader is looking at it.
 *
 * The window decides which gained or lost sites SpliceAI reports at all (it is -D: how far from the
 * variant a site may be), so a reader judging a splicing call needs to change it HERE, beside the
 * score, not three screens away in Settings. Choosing a window saves it as the default (the same
 * setting Settings → Analysis shows) and re-scores just this variant: a single request to
 * `/spliceai/score`, not a re-run of the analysis.
 *
 * What it will not do: replace a score with a failure. If the re-score fails, the score on screen
 * stays, labelled with the window it was actually computed under, and the control says why.
 */

export interface SpliceAiScoreResponse {
  distance: number;
  spliceai: NonNullable<NonNullable<AnalysisResult["conservationData"]>["spliceai"]> | null;
  spliceaiFailure: NonNullable<AnalysisResult["conservationData"]>["spliceaiFailure"] | null;
  ruleBasedInsights?: AnalysisResult["ruleBasedInsights"];
  attempted: boolean;
}

/**
 * Fold a re-score into the payload's conservation data. A new score replaces the old one and clears
 * any failure; no new score leaves the old one in place and records why. Pure.
 */
export function mergeSpliceAiRescore(
  conservation: NonNullable<AnalysisResult["conservationData"]>,
  response: SpliceAiScoreResponse
): NonNullable<AnalysisResult["conservationData"]> {
  if (response.spliceai) {
    const modelStatus = conservation.modelStatus ? { ...conservation.modelStatus, spliceai: "settled" as const } : undefined;
    return {
      ...conservation,
      spliceai: response.spliceai,
      spliceaiFailure: null,
      ...(modelStatus ? { modelStatus } : {}),
    };
  }
  return { ...conservation, spliceaiFailure: response.spliceaiFailure ?? conservation.spliceaiFailure ?? null };
}

function validAcmgWeighting(value: unknown): "standard" | "conservative" | "strict-structural" | undefined {
  return value === "standard" || value === "conservative" || value === "strict-structural" ? value : undefined;
}

function buildSpliceAiAcmgContext(
  result: AnalysisResult,
  settingsWeighting?: unknown,
): SpliceAiScoreRequest["acmgContext"] {
  const meta = result.metadata;
  const gene = typeof meta?.gene === "string" ? meta.gene.trim() : "";
  const variant = typeof meta?.variant === "string" ? meta.variant.trim() : "";
  if (!gene || !variant) return undefined;

  const acmgWeighting =
    validAcmgWeighting(meta?.acmgWeighting) ??
    validAcmgWeighting((meta?.pipelineContext as Record<string, unknown> | undefined)?.acmgWeighting) ??
    validAcmgWeighting(settingsWeighting);

  const rawStatus = serviceStatusOf(result);
  const serviceStatus = rawStatus
    ? Object.fromEntries(
        Object.entries(rawStatus).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
      )
    : null;
  const rawSequence = typeof meta?.sequence === "string" ? meta.sequence : null;
  const sequence = rawSequence && rawSequence.length <= 50_000 ? rawSequence : null;

  return {
    gene,
    variant,
    ...(typeof meta?.residueIndex === "number" && Number.isInteger(meta.residueIndex) && meta.residueIndex > 0
      ? { residueIndex: meta.residueIndex }
      : {}),
    clinvar: result.clinvar ?? null,
    predictorData: result.predictorData ?? null,
    conservationData: result.conservationData ?? null,
    gnomadConstraint: result.gnomadConstraint ?? null,
    gnomadFrequency: result.gnomadFrequency ?? null,
    curatedInheritance: result.curatedInheritance ?? null,
    curatedLofMechanism: result.curatedLofMechanism ?? null,
    aouFrequency: result.aouFrequency ?? null,
    ...(acmgWeighting ? { acmgWeighting } : {}),
    uniprotFeatures: result.uniprotFeatures?.features ? { features: result.uniprotFeatures.features } : null,
    sequence,
    serviceStatus,
  };
}

function reconcileInsightsWithRuleBased(
  insights: NonNullable<AnalysisResult["insights"]>,
  ruleBasedInsights: NonNullable<AnalysisResult["ruleBasedInsights"]>,
): NonNullable<AnalysisResult["insights"]> {
  const ruleCodes = new Set(ruleBasedInsights.acmgCriteria.map((c) => c.code));
  const preservedAiCriteria = (insights.acmgCriteria ?? [])
    .filter((c) => c.source !== "database_verified" && !ruleCodes.has(c.code) && !isEngineOwnedCode(c.code))
    .map((c) => ({ ...c, source: "ai_suggested" as const }));

  const mergedCriteria = [
    ...ruleBasedInsights.acmgCriteria.map((c) => ({ ...c, source: "database_verified" as const })),
    ...preservedAiCriteria,
  ];

  return {
    ...insights,
    acmgCriteria: mergedCriteria,
    acmgVerdict: ruleBasedInsights.acmgVerdict,
    partialEvidence: ruleBasedInsights.partialEvidence,
  };
}

function applySpliceAiRescoreToResult(result: AnalysisResult, response: SpliceAiScoreResponse): AnalysisResult {
  const conservationData = mergeSpliceAiRescore(result.conservationData ?? ({} as NonNullable<AnalysisResult["conservationData"]>), response);
  const nextRuleBased = response.ruleBasedInsights ?? result.ruleBasedInsights;
  const nextInsights =
    response.ruleBasedInsights && result.insights
      ? reconcileInsightsWithRuleBased(result.insights, response.ruleBasedInsights)
      : result.insights;

  return {
    ...result,
    conservationData,
    ...(nextRuleBased !== undefined ? { ruleBasedInsights: nextRuleBased } : {}),
    ...(nextInsights !== undefined ? { insights: nextInsights } : {}),
  };
}

/** The request the route accepts (`spliceAiScoreRequestSchema`); typed against it so the two cannot drift apart. */
export function spliceAiScoreRequest(
  coordinates: string,
  assembly: "GRCh37" | "GRCh38",
  distance: number,
  acmgContext?: SpliceAiScoreRequest["acmgContext"],
): SpliceAiScoreRequest {
  return acmgContext ? { coordinates, assembly, distance, acmgContext } : { coordinates, assembly, distance };
}

export function SpliceWindowControl({
  result,
  ev,
  disabled,
}: {
  result: AnalysisResult;
  ev: SplicingEvidence;
  disabled?: boolean;
}) {
  return <SpliceWindowRequest key={spliceRequestIdentity(result)} result={result} ev={ev} disabled={disabled} />;
}

function SpliceWindowRequest({ result, ev, disabled }: { result: AnalysisResult; ev: SplicingEvidence; disabled?: boolean }) {
  const { settings, updateSetting } = useSettings();
  const { fetchWithAuth } = useApiClient();
  const [target, setTarget] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A late reply for a window the reader has already moved off must not land.
  const latest = useRef(0);
  useEffect(() => () => { latest.current++; }, []);
  const identity = spliceRequestIdentity(result);

  const locus = spliceRequestCoordinate(result);
  const coordinates = locus?.coordinates ?? null;
  const assembly = locus?.assembly ?? 'GRCh38';
  const scoredWindow = ev.spliceai.provenance?.distanceBp ?? null;
  // A saved default is a request preference, never provenance for an existing score.
  const selected = target ?? scoredWindow;
  const retained = ev.rule.maxDs === null ? 'No score was replaced.' : ev.spliceai.windowText === 'Not stated'
    ? 'Kept the previous score; its reporting window is not stated.' : `Kept ${ev.spliceai.windowText}.`;
  const busy = target !== null;
  const unavailable = !coordinates || Boolean(disabled);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const choose = async (distance: number) => {
    if (busy || distance === selected || unavailable) return;
    const mine = ++latest.current;
    setTarget(distance);
    setError(null);
    try {
      const acmgContext = buildSpliceAiAcmgContext(result, settings?.acmgWeighting);
      const response = await fetchWithAuth("/api/v1/spliceai/score", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(spliceAiScoreRequest(coordinates as string, assembly, distance, acmgContext)),
      });
      if (!response.ok) throw new Error(`Server returned ${response.status}`);
      const json = (await response.json()) as SpliceAiScoreResponse;
      if (mine !== latest.current) return;
      if (!json.attempted) {
        setError("SpliceAI was not asked: this coordinate's genome build is not one its service covers.");
      } else if (json.spliceai) {
        if (json.distance !== distance || json.spliceai.provenance?.distanceBp !== distance) {
          setError(`${retained} The response did not identify the requested reporting window.`);
          return;
        }
        updateSetting?.("spliceaiWindow", distance);
        const store = useVariantAnalysisStore.getState();
        let nextResultToCache: AnalysisResult | null = null;
        let updaterRan = false;
        store.setAnalysisState((prev: any) => {
          updaterRan = true;
          if (!prev?.result || spliceRequestIdentity(prev.result) !== identity) return prev;
          const nextResult = applySpliceAiRescoreToResult(prev.result, json);
          nextResultToCache = nextResult;
          return { ...prev, result: nextResult };
        });
        const toCache = updaterRan ? nextResultToCache : applySpliceAiRescoreToResult(result, json);
        const meta = toCache?.metadata;
        if (toCache && meta?.gene && meta?.variant && meta?.uniprotId) {
          setCachedVariant(meta.gene, meta.variant, meta.uniprotId, { analysisResult: toCache });
        }
      } else {
        setError(`${retained} ${json.spliceaiFailure ? describeSpliceAiFailure(json.spliceaiFailure) : "SpliceAI returned no score at that window."}`);
      }
    } catch (err: any) {
      if (mine === latest.current) setError(`${retained} ${err?.message ?? "The re-score failed."}`);
    } finally {
      if (mine === latest.current) setTarget(null);
    }
  };

  // WAI-ARIA radiogroup keys: arrows (and Home/End) MOVE focus along the options; Space/Enter choose. Choosing
  // is a network request, so selection does not follow focus the way a free radio would.
  const onKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = SPLICEAI_WINDOWS.length - 1;
    const next =
      e.key === "ArrowRight" || e.key === "ArrowDown" ? (index + 1) % (last + 1)
      : e.key === "ArrowLeft" || e.key === "ArrowUp" ? (index + last) % (last + 1)
      : e.key === "Home" ? 0
      : e.key === "End" ? last
      : null;
    if (next === null) return;
    e.preventDefault();
    optionRefs.current[next]?.focus();
  };
  // One tab stop for the group: the selected option, or the first when none is.
  const stop = Math.max(0, (SPLICEAI_WINDOWS as readonly number[]).indexOf(selected ?? settings.spliceaiWindow ?? 500));

  return (
    <div className="spl-window" data-testid="splice-window">
      <span className="spl-window__label" id="spl-window-label">Reporting window</span>
      <div className="spl-window__group" role="radiogroup" aria-labelledby="spl-window-label" aria-busy={busy}>
        {SPLICEAI_WINDOWS.map((w, i) => (
          <button
            key={w}
            ref={el => { optionRefs.current[i] = el; }}
            tabIndex={i === stop ? 0 : -1}
            onKeyDown={e => onKeyDown(e, i)}
            type="button"
            role="radio"
            aria-checked={w === selected}
            className="spl-window__opt"
            data-selected={w === selected || undefined}
            disabled={unavailable || (busy && w !== selected)}
            onClick={() => void choose(w)}
          >
            ±{w}
          </button>
        ))}
      </div>
      <span className="spl-window__status" role="status" aria-live="polite" data-error={error ? true : undefined}>
        {busy ? `Re-scoring at ±${target}…` : error ?? (!coordinates ? "No genomic coordinate to re-score" : disabled ? "Available once the running analysis has finished." : scoredWindow === null ? 'Current reporting window not stated; choose a window to re-score.' : '')}
      </span>
    </div>
  );
}
