import React, { Suspense, useEffect, useMemo } from "react";
import { AlertTriangle, Database, ExternalLink, Gauge, Search, RotateCw, Scale, Star } from "lucide-react";
import { useVariantAnalysisStore } from "../../stores/useVariantAnalysisStore";
import { TabComponentProps } from "./types";
import {
  formatAlleleFrequency,
  formatCount,
  frequencyObservationName,
  populationReading,
  observationAbsence,
  type FrequencyApplication,
  type FrequencyCriterion,
  type FrequencyObservation, frequencyEvidenceForResult, summariseReadings, cohortDisagreement } from "../../shared/frequencyEvidence";
import { gnomadGroupLabel } from "../../shared/gnomadGroups";
import type { EvidenceAvailabilityState } from "../../shared/evidenceAvailability";
import { THRESHOLDS } from "../../shared/thresholds";
import { FrequencyScale, type ScaleReading } from "./population/FrequencyScale";
import { classificationTone, formatClinicalDate, namedConditionText, reviewStars } from "./population/populationFormat";
import { reviewStarsText } from "../../shared/populationFormat";
import { Prose } from "../ui/Prose";
import { ENGINE_STATE_LABELS } from '../../shared/engineStatus';
import { EvidenceViewTabs, EvidencePanel, InspectReadingButton, useEvidenceWorkspace } from './EvidenceWorkspace';
import { buildPopulationComparison } from '../../shared/evidenceComparison';
import { lazyWithRetry } from '../../lib/utils';
import { ErrorBoundary } from "../ErrorBoundary";
import { evidenceTab } from '../../shared/evidenceTabs';
import { clinvarMark } from '../../shared/viewMarks';
import { CandidateAlleleTable } from './CandidateAlleles';

const EvidenceComparisonLazy = lazyWithRetry(() => import("./EvidenceComparison"), "EvidenceComparison");

/**
 * Population Data.
 *
 * ONE QUESTION: has anyone seen this variant, how often, and what did the ACMG frequency rule make of
 * it? The screen answers in three tiers, top to bottom:
 *
 *   1. THE FINDING — the verdict chip, the busiest cohort's counts as the headline figure, the finding
 *      sentence, and a log-scale ruler placing the rule's input against the cut-points it was tested
 *      on. The frequency the rule read is its own labelled fact: it is usually gnomAD's
 *      ancestry-grouped maximum, which is NOT the quotient of the headline counts.
 *   2. SOURCE READINGS — one table, every dataset a row, AC · AN · AF in aligned columns. It replaced
 *      three cards of different heights, which made the most common view (a variant nobody has seen)
 *      a row of mostly-empty boxes and put the numbers a reviewer compares in three different places.
 *   3. CLINICAL ASSERTION — the ClinVar record. It is not a frequency source and no longer shares a
 *      grid slot with them; its submitted frequencies are rows of the table like any other reading.
 *
 * INVARIANTS KEPT FROM THE PREVIOUS REVISION (each pinned in ClinicalTab.test.tsx):
 *   • absence is never worded here — every empty source renders `observationAbsence`;
 *   • the engine's decision is read, not recomputed (`applied` vs `criterion`), and a suppression
 *     is stated rather than silently substituted;
 *   • cut-points come from `THRESHOLDS.populationFrequency`;
 *   • a count is never hidden because its frequency is missing.
 */

/** State chip tones. Keyed on the state, not the resolver's tone, so "no record" is never amber. */
const STATE_TONE: Record<EvidenceAvailabilityState, string> = {
  available: "good",
  "no-result": "neutral",
  "not-covered": "muted",
  "not-configured": "muted",
  "upstream-error": "warning",
  pending: "neutral",
};

function isFaulted(state: EvidenceAvailabilityState) {
  return state === "upstream-error" || state === "pending" || state === "not-covered" || state === "not-configured";
}

function StateChip({ observation }: { observation: FrequencyObservation }) {
  const { label, state } = observation.availability;
  // Counts without a denominator are a PARTIAL reading; "No result" above "AC 12" would deny it.
  const partial = !isFaulted(state) && observation.af === null && (observation.ac !== null || observation.an !== null);
  const text = partial ? "No frequency" : label ?? "Measured";
  return (
    <span className="ev-tier shrink-0" data-tone={partial ? "neutral" : STATE_TONE[state] ?? "neutral"}>
      {text}
    </span>
  );
}

/**
 * The verdict chip.
 *  - recorded by the engine: solid border, verdict colour;
 *  - supported by the frequency but no engine record in the payload: DASHED clay border (the dash is
 *    the whole qualifier; it is spelled out in the accessible name and title);
 *  - otherwise the words that stand in for a code.
 */
function VerdictChip({ criterion, applied }: { criterion: FrequencyCriterion; applied: FrequencyApplication }) {
  const supportsCode = criterion.code === "PM2" || criterion.code === "BS1" || criterion.code === "BA1";
  const unconfirmed = !applied.known && supportsCode;

  const text = applied.known
    ? (applied.code ?? "No criterion")
    : criterion.code === "none" ? "No criterion"
    : criterion.code === "unknown" ? "Not classified"
    : criterion.code === "withheld" ? "Withheld"
    : criterion.code;

  const tone =
    applied.suppressed ? "muted"
    : unconfirmed ? "accent"
    : applied.known && applied.code === "PM2" ? "danger"
    : applied.known && (applied.code === "BS1" || applied.code === "BA1") ? "good"
    : "neutral";

  const isCode = /^[A-Z]+\d+$/.test(text);

  return (
    <span
      className={`ev-tier pop-verdict shrink-0${isCode ? " chip-code" : ""}`}
      data-testid="verdict-chip"
      data-tone={tone}
      data-unconfirmed={unconfirmed || undefined}
      title={
        applied.known
          ? "The ACMG frequency criterion this run recorded"
          : unconfirmed
            ? `${criterion.code} is what the frequency supports — this payload carries no engine record to confirm it against`
            : "No frequency criterion was applied"
      }
      aria-label={unconfirmed ? `${criterion.code}${criterion.code === 'PM2' ? ', Supporting' : ''}, supported by the frequency, unconfirmed by the engine record` : undefined}
    >
      {text === "PM2" ? "PM2 · Supporting" : text}
    </span>
  );
}


/**
 * SOURCE READINGS — two parts, because they answer two different questions.
 *
 *   OBSERVED   "who saw it, how often" — one row per source that reported a figure, three columns:
 *              Source · AC / AN · AF. The allele count and number share one cell ("8 / 1,459,156"),
 *              which is how the pair is read and how gnomAD itself prints it; two half-empty columns
 *              of dashes were most of the old table's ink.
 *   NO READING "who didn't, and why" — a quiet list, one line per source: its name and the recorded
 *              reason. A chip appears only when the reason is a fault or a coverage gap, so a plain
 *              "no record" (the usual rare-disease answer) carries no chrome at all.
 *
 * No group-header rows: the source name carries its database ("gnomAD exomes", "ExAC via ClinVar").
 * The value the ACMG rule used is marked with the same clay dot as the scale's marker.
 */
interface SourceLine {
  observation: FrequencyObservation;
  name: string;
  qualifier?: string;
  source: "gnomad" | "all-of-us" | "clinvar-submissions";
  note?: React.ReactNode;
  ruleInput?: boolean;
}

function hasFigure(o: FrequencyObservation) {
  return o.ac !== null || o.an !== null || o.af !== null;
}

function RuleDot() {
  return <span className="pop-rule-dot" role="img" aria-label="Used for classification" title="The value the ACMG frequency rule used" />;
}

function SourceRow({ line }: { line: SourceLine }) {
  const { observation: o, name, qualifier, note, ruleInput = false } = line;
  const measured = o.availability.state === "available" && o.af !== null;
  const reason = o.af === null ? observationAbsence(o) : null;
  const counts = o.ac !== null || o.an !== null ? `${formatCount(o.ac)} / ${formatCount(o.an)}` : null;
  return (
    <tr data-testid={`reading-${o.key}`} data-source={line.source} data-rule-input={ruleInput || undefined}>
      <th scope="row" className="pop-subject">
        <span className="pop-subject__line">
          <span className="pop-subject__name"><InspectReadingButton tab="clinical" readingKey={o.key === 'gnomad-group' ? 'frequency-rule-input' : o.key}>{name}</InspectReadingButton></span>
          {qualifier && <span className="pop-dim">{qualifier}</span>}
          {!measured && <StateChip observation={o} />}
        </span>
        {reason && <span className="pop-subject__note">{reason}</span>}
        {note && <span className="pop-subject__note">{note}</span>}
      </th>
      <td className="pop-num" title="Allele count / allele number">
        {counts ?? <span className="pop-dim">—</span>}
      </td>
      <td className="pop-num pop-num--af" data-rule-input={ruleInput || undefined} title="Allele frequency">
        {ruleInput && <RuleDot />}
        {o.af !== null ? formatAlleleFrequency(o.af) : <span className="pop-dim">—</span>}
      </td>
    </tr>
  );
}

function NoReadingItem({ line }: { line: SourceLine }) {
  const { observation: o, name, qualifier } = line;
  const quiet = o.availability.state === "no-result";
  return (
    <li className="pop-noread__item" data-testid={`reading-${o.key}`} data-source={line.source}>
      <span className="pop-noread__name">
        <InspectReadingButton tab="clinical" readingKey={o.key}>{name}</InspectReadingButton>
        {qualifier && <span className="pop-dim"> {qualifier}</span>}
      </span>
      {!quiet && <StateChip observation={o} />}
      <span className="pop-noread__reason">{observationAbsence(o)}</span>
    </li>
  );
}

function Stars({ count }: { count: number }) {
  return (
    <span className="pop-stars" role="img" aria-label={reviewStarsText(count)} title={reviewStarsText(count)}>
      {[0, 1, 2, 3].map(i => (
        <Star key={i} className="w-3 h-3" data-filled={i < count || undefined} aria-hidden="true" />
      ))}
    </span>
  );
}

/**
 * The guard lives in a wrapper so every hook below runs on every render. The guard used to sit
 * between hooks, so a result that went from present to absent (a new query clearing the store)
 * rendered fewer hooks than the previous pass, and React threw "Rendered fewer hooks than expected".
 */
export function ClinicalTab(props: TabComponentProps) {
  if (!props.analysisState.result) return null;
  return <ClinicalTabContent {...props} />;
}

function ClinicalTabContent({ analysisState, onNavigateToView }: TabComponentProps) {
  const workspace = useEvidenceWorkspace('clinical');
  const requestRerun = useVariantAnalysisStore(s => s.requestRerun);
  const setCustomGene = useVariantAnalysisStore(s => s.setCustomGene);
  const setShowCustomInputs = useVariantAnalysisStore(s => s.setShowCustomInputs);
  // Non-null: the ClinicalTab wrapper renders this only when a result exists.
  const result = analysisState.result!;

  const provideAllele = () => {
    // Keep the current notation and gene context; never choose or submit a candidate allele.
    if (result.metadata?.gene) setCustomGene?.(result.metadata.gene);
    setShowCustomInputs?.(true);
    onNavigateToView?.("search");
  };

  const evidence = frequencyEvidenceForResult(result);

  const { criterion, applied, clinvar } = evidence;
  const FREQ = THRESHOLDS.populationFrequency;
  const gnomadRows = evidence.observations.filter(o => o.id.startsWith("gnomad"));
  const aouRow = evidence.observations.find(o => o.id === "all-of-us");
  const clinvarFrequencyRows = evidence.observations.filter(o => o.id === "clinvar-submissions");
  // Only a release the payload names; "release not reported" is not worth a line of its own.
  const gnomadRelease = evidence.gnomadRelease;
  const groupedMaxAf = criterion.usedGroupMax ? criterion.af : null;
  const ruleClinvarAf = criterion.sourceId === "clinvar-submissions" ? criterion.af : null;

  const reading = populationReading(evidence);

  /*
   * The headline figure is the number the verdict turned on — the design standard's "one headline
   * figure = the answer". It used to be the busiest cohort's counts, which for UROD p.Gly318Arg put
   * All of Us's AC 2,085 · AN 490,780 above a verdict computed from gnomAD. The counts are now the
   * second line, labelled with their cohort; a recorded absence is words, never a bare "0".
   */
  const leadFigure = criterion.absent ? "Not observed"
    : reading.ruleAf !== null ? formatAlleleFrequency(reading.ruleAf)
    : reading.mostCopies ? reading.mostCopies.counts
    : "No reading";
  const leadLabel = criterion.absent ? (evidence.candidates ? "in gnomAD — no record of any candidate allele" : "in gnomAD — no record of this variant")
    : reading.ruleAf !== null ? (evidence.candidates ? "The candidate allele closest to the cut-point" : "The frequency the rule read")
    : reading.mostCopies ? `${reading.mostCopies.label} · most copies in any one cohort`
    : null;
  // Where that frequency came from. gnomAD's "grouped maximum" is the highest frequency among its ancestry
  // groups, so the group is named in plain words rather than repeated as the engine's own label.
  const readsGroupMaximum = !criterion.absent && reading.ruleSource.startsWith("gnomAD ancestry-grouped maximum");
  const leadSource = criterion.absent || reading.ruleAf === null ? null
    : readsGroupMaximum
      ? reading.ruleSource.replace("gnomAD ancestry-grouped maximum", "Highest of gnomAD's ancestry groups")
      : reading.ruleSource;
  const mostCopies = reading.ruleAf !== null ? reading.mostCopies : null;
  const disagreement = cohortDisagreement(evidence);


  const scaleReadings: ScaleReading[] = evidence.observations
    .filter(o => o.af !== null && o.af > 0 && o.availability.state === "available")
    .map(o => ({
      key: o.key,
      label: frequencyObservationName(o),
      af: o.af as number,
    }));
  for (const c of evidence.candidates ?? []) {
    if (c.af !== null && c.af > 0) {
      scaleReadings.push({
        key: `candidate:${c.key}`,
        label: `gnomAD ${c.change ?? "allele"} · ${c.id}`,
        af: c.af,
      });
    }
  }
  if (groupedMaxAf !== null && groupedMaxAf > 0) {
    scaleReadings.push({ key: "gnomad-group", label: "gnomAD ancestry-grouped maximum", af: groupedMaxAf });
  }

  const cv = result.clinvar;
  const stars = reviewStars(cv?.reviewStatus);
  const lastEvaluated = formatClinicalDate(cv?.lastEvaluated);
  const clinvarUid = cv?.uid != null ? String(cv.uid) : null;
  const clinvarVcv = clinvarUid ? (clinvarUid.startsWith("VCV") ? clinvarUid : `VCV${clinvarUid.padStart(9, "0")}`) : null;
  const bs2 = evidence.homozygoteCriterion.recorded;

  // Every source as one display line, in reading order: gnomAD, All of Us, ClinVar submissions.
  const gnomadLines: SourceLine[] = gnomadRows.map(o => ({
    observation: o,
    name: o.id === "gnomad-local" ? o.label : frequencyObservationName(o),
    source: "gnomad",
    // The local ingest's combined AF IS the rule input; it has no separate grouped-maximum row.
    ruleInput: criterion.combinedCohorts && o.id === "gnomad-local",
  }));
  const groupedLine: SourceLine | null = groupedMaxAf !== null
    ? {
        observation: {
          key: "gnomad-group", id: "gnomad-exomes", label: "Ancestry-grouped maximum", dataset: gnomadRelease ?? "",
          af: groupedMaxAf, ac: null, an: null, homozygotes: null, heterozygotes: null,
          availability: { ...(gnomadRows[0]?.availability ?? {}), state: "available", label: null, reason: null, hasValue: true } as FrequencyObservation["availability"],
        },
        name: "gnomAD grouped maximum",
        qualifier: gnomadGroupLabel(criterion.groupMaxPopulation) ?? undefined,
        source: "gnomad",
        // PM2's input. When FAF95 decided BA1/BS1, that row carries the dot instead.
        ruleInput: !(criterion.inputs?.benignStatistic === "faf95" && (criterion.code === "BA1" || criterion.code === "BS1")),
        note: <>Frequency only, the highest of gnomAD&apos;s grpmax groups with ≥ {formatCount(FREQ.groupMinAn)} alleles · PM2 input</>,
      }
    : null;
  const fafLine: SourceLine | null = criterion.inputs?.benignStatistic === "faf95"
    ? {
        observation: {
          key: "gnomad-faf95", id: "gnomad-faf95", label: "Filtering allele frequency (FAF95)", dataset: gnomadRelease ?? "",
          af: criterion.inputs.benignAf, ac: null, an: null, homozygotes: null, heterozygotes: null,
          availability: { ...(gnomadRows[0]?.availability ?? {}), state: "available", label: null, reason: null, hasValue: true } as FrequencyObservation["availability"],
        },
        name: "gnomAD FAF95",
        qualifier: gnomadGroupLabel(criterion.faf95Population) ?? undefined,
        source: "gnomad",
        ruleInput: criterion.code === "BA1" || criterion.code === "BS1",
        note: <>Lower 95% bound of the grouped maximum · BA1/BS1 input (ClinGen SVI)</>,
      }
    : null;
  const aouLine: SourceLine | null = aouRow
    ? {
        observation: aouRow,
        name: "All of Us",
        source: "all-of-us",
        note: aouRow.heterozygotes !== null || aouRow.homozygotes !== null
          ? <span className="pop-mono">{formatCount(aouRow.heterozygotes)} het · {formatCount(aouRow.homozygotes)} hom</span>
          : undefined,
      }
    : null;
  const clinvarLines: SourceLine[] = clinvarFrequencyRows.map(o => ({
    observation: o,
    name: o.label,
    qualifier: "via ClinVar",
    source: "clinvar-submissions",
    ruleInput: ruleClinvarAf !== null && o.af === ruleClinvarAf,
  }));
  const allLines = [
    ...gnomadLines,
    ...(groupedLine ? [groupedLine] : []),
    ...(fafLine ? [fafLine] : []),
    ...(aouLine ? [aouLine] : []),
    ...clinvarLines,
  ];
  const observedLines = allLines.filter(l => hasFigure(l.observation));
  const noReadingLines = allLines.filter(l => !hasFigure(l.observation));
  const readingsHaveRuleDot = observedLines.some(l => l.ruleInput);
  const readingsSummary = summariseReadings(evidence.observations);

  const populationModel = useMemo(() => buildPopulationComparison(evidence), [evidence]);

  useEffect(() => {
    if ("vi" in globalThis || typeof window === "undefined") return;
    const preload = () => {
      void import("./EvidenceComparison").catch(() => {});
    };
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(preload);
      return () => {
        window.cancelIdleCallback?.(id);
      };
    }
    const timer = window.setTimeout(preload, 150);
    return () => {
      window.clearTimeout(timer);
    };
  }, []);
  return (
    <div data-evidence-screen className="pop-screen @container" data-comparison={workspace.comparison || undefined}>
      <header>
        <h1 className="screen-title">{evidenceTab('clinical').label}</h1>
        <p className="screen-tab-description">
          How often this allele is seen in gnomAD and All of Us, and which ACMG frequency criterion that supports.
        </p>
      </header>
      <EvidenceViewTabs tab="clinical" marks={{ records: clinvarMark(result.clinvar, result.serviceStatus) }} />
      <EvidencePanel tab="clinical">

      {/* ── 1. The finding ───────────────────────────────────────────────────────────────────
          In the workspace the finding belongs to the Comparison view; the Clinical assertion view is the
          ClinVar record alone, so the same finding is not printed on both views. */}
      {(!workspace.enabled || workspace.comparison) && <section className="pop-card pop-hero" aria-labelledby="pop-finding-title" data-testid="population-finding">
        <div className="pop-hero__body">
          <div className="pop-hero__top">
            <span className="eyebrow" id="pop-finding-title">
              <Gauge className="w-3.5 h-3.5" />
              ACMG population-frequency evidence
            </span>
            <VerdictChip criterion={criterion} applied={applied} />
          </div>

          <div className="pop-hero__figure">
            <span
              className="figure-headline pop-figure"
              data-testid="figure-headline"
              data-absent={criterion.absent ? true : undefined}
              title={reading.ruleAf !== null ? "The frequency the ACMG rule read" : "Allele count · allele number"}
            >
              {leadFigure}
            </span>
            {leadLabel && <span className="pop-hero__figure-label pop-hero__figure-label--lead">{leadLabel}</span>}
            {leadSource && <span className="pop-hero__figure-label" data-testid="rule-source">{leadSource}</span>}
            {mostCopies && (
              <div className="pop-hero__counts" data-testid="most-copies">
                <span className="pop-hero__counts-label">
                  Most copies in any one cohort <span className="pop-dim">· {mostCopies.label}</span>
                </span>
                <dl className="pop-hero__counts-pairs">
                  {mostCopies.ac !== null && (
                    <div>
                      <dt>AC<span className="sr-only"> (allele count)</span></dt>
                      <dd>{formatCount(mostCopies.ac)}</dd>
                    </div>
                  )}
                  {mostCopies.an !== null && (
                    <div>
                      <dt>AN<span className="sr-only"> (alleles assessed)</span></dt>
                      <dd>{formatCount(mostCopies.an)}</dd>
                    </div>
                  )}
                </dl>
              </div>
            )}
          </div>

          <Prose className="detail-prose pop-hero__finding">
            {criterion.headline !== null && criterion.predicate !== null ? (
              <>
                <strong className="pop-hero__finding-lead">{criterion.headline}</strong>
                <span className="pop-hero__finding-rule">{criterion.predicate}.</span>
              </>
            ) : (
              criterion.statement
            )}
          </Prose>

          {disagreement && (
            <p className="pop-callout" data-tone="neutral" data-testid="cohort-disagreement">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>
                {disagreement.label} reports {formatAlleleFrequency(disagreement.af)},{" "}
                {disagreement.ratio.toFixed(1)}× the frequency the rule read. That frequency comes from gnomAD (All of Us can
                only withhold PM2); a higher figure elsewhere can mean the allele is enriched in a group this input dilutes.
              </span>
            </p>
          )}

          {applied.suppressed && (
            <p className="pop-callout" data-tone="warning">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>
                The engine recorded no frequency criterion for this run
                {applied.withheldByWeighting
                  ? ` — the ${applied.weighting} weighting is what withholds it.`
                  : applied.weighting
                    ? ` (ACMG weighting: ${applied.weighting}).`
                    : "."}
              </span>
            </p>
          )}
        </div>

        {/* BS2 is the other population criterion and the homozygote count is its input: it belongs to the
            finding, not to a loose line under the chart. It shows in every workspace view (the finding card does);
            the standalone readings table carries it in its own foot. */}
        {workspace.enabled && evidence.gnomadHomozygotes !== null && (
          <p className="pop-hero__hom">
            <span>{evidence.candidates ? "gnomAD homozygotes (min across candidates)" : "gnomAD homozygotes"}</span>
            <span className="pop-mono pop-strong">{formatCount(evidence.gnomadHomozygotes)}</span>
            {bs2 !== null && (
              <span
                className="ev-tier chip-code"
                data-tone={bs2 ? "good" : "muted"}
                title={bs2 ? "The engine recorded BS2 for this run" : evidence.homozygoteCriterion.reason ? `BS2 not applied: ${evidence.homozygoteCriterion.reason}` : "The engine did not record BS2 for this run"}
              >
                {bs2 ? "BS2 applied" : evidence.homozygoteCriterion.applicable ? "BS2 not met" : "BS2 not applied"}
                <span className="sr-only">{bs2 ? " — the engine recorded BS2 for this run" : evidence.homozygoteCriterion.reason ? ` — not applied: ${evidence.homozygoteCriterion.reason}` : " — the engine did not record BS2 for this run"}</span>
              </span>
            )}
          </p>
        )}

        {criterion.af !== null && (!workspace.enabled || workspace.comparison) && (
          <details className="pop-hero__scale pop-thresholds">
            <summary>Rule thresholds · app-defined frequency policy</summary>
            <FrequencyScale
              criterion={criterion}
              readings={scaleReadings}
            />
          </details>
        )}

        {criterion.fallback && (
          <p className="pop-hero__footnote">
            grouped maximum fell back to the global maximum — no ancestry group reached{" "}
            {formatCount(FREQ.groupMinAn)} alleles
          </p>
        )}

        {(evidence.hasProviderFault || evidence.hasPendingSource || evidence.recoveryAction === "provide-allele" || evidence.recoveryAction === "retry") && (
          <div role="status" className="pop-callout pop-callout--banner" data-tone="warning">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>
              {evidence.coreFailure?.kind === "rate-limited"
                ? `Analysis rate limited${evidence.coreFailure.retryAfterSeconds ? ` — try again in ${evidence.coreFailure.retryAfterSeconds}s` : " — try again shortly"}, so population sources were not read.`
                : evidence.coreFailure
                ? "The core evidence request failed or was interrupted, so population sources were not read."
                : evidence.recoveryAction === "provide-allele"
                ? "Coordinate-based evidence needs the original nucleotide allele before it can be queried."
                : evidence.hasProviderFault
                ? "At least one source did not deliver a reading for this run, so the figures above may be incomplete."
                : evidence.hasPendingSource
                ? "At least one source is still being queried, so the figures above may be incomplete."
                : "Locus resolution failed transiently, so coordinate-based evidence could not be queried."}{" "}
              {evidence.candidates ? "Affected candidate alleles are marked below." : "The affected rows are marked below."}
            </span>
            {/* Offered only when another attempt could change the answer, never for a coverage fact. */}
            {evidence.recoveryAction === "provide-allele" && onNavigateToView && (
              <button type="button" className="pop-callout__action" onClick={provideAllele}>
                <Search className="w-3.5 h-3.5" aria-hidden="true" />
                Provide nucleotide allele
              </button>
            )}
            {evidence.recoveryAction === "retry" && !evidence.hasPendingSource && (
              <button type="button" className="pop-callout__action" onClick={requestRerun}>
                <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
                Re-run analysis
              </button>
            )}
          </div>
        )}
      </section>}

      {workspace.comparison && (populationModel.rows.some(row => row.value !== null)
        ? (
          <ErrorBoundary
            name="Comparison Chart"
            fallback={
              <div
                role="alert"
                className="rounded-2xl border border-cs-border bg-cs-surface px-5 py-4 text-xs text-cs-text-secondary"
              >
                Comparison figure could not load. Source readings remain available above.
              </div>
            }
          >
            <Suspense fallback={<div role="status" data-comparison-suspending className="text-xs text-cs-text-muted py-4">Loading comparison…</div>}>
              <EvidenceComparisonLazy tab="clinical" model={populationModel} title="How often is this allele observed?" description="Compare source frequencies and the input used by the engine. Each step on the axis represents a multiplicative change." />
            </Suspense>
          </ErrorBoundary>
        )
        : <section className="pop-card pop-availability" aria-labelledby="pop-availability-title">
            <h2 id="pop-availability-title">Population source coverage</h2>
            <p>No positive allele frequencies were returned. Select a source to inspect its exact record.</p>
            <ul>{populationModel.rows.map(row => <li key={row.key} data-rule={row.group === 'rule' || undefined}>
              <div><InspectReadingButton tab="clinical" readingKey={row.key}>{row.name}</InspectReadingButton><strong>{row.valueText}</strong></div>
              <p>{row.description}</p>
              {row.group !== 'rule' && row.contextText && <p className="pop-mono">{row.contextText}</p>}
            </li>)}</ul>
          </section>)}
      {!workspace.comparison && <div className={workspace.enabled ? undefined : "pop-lower"}>
        {/* ── 2. Source readings ──────────────────────────────────────────────────────────── */}
        {!workspace.enabled && <section className="pop-section" aria-labelledby="pop-readings-title">
          <h2 className="eyebrow" id="pop-readings-title">
            <Database className="w-3.5 h-3.5" />
            Source readings
            {gnomadRelease && <span className="pop-eyebrow-meta">gnomAD {gnomadRelease}</span>}
          </h2>
          <div className="pop-card pop-card--split pop-readings" data-testid="population-readings">
            {evidence.candidates && <CandidateAlleleTable rows={evidence.candidates} />}
            {observedLines.length > 0 ? (
              <div className="pop-table-wrap">
                <table className="pop-table">
                  <thead>
                    <tr>
                      <th scope="col">Source</th>
                      <th scope="col" className="pop-num" title="Allele count / allele number — copies of the allele, out of alleles genotyped">AC / AN</th>
                      <th scope="col" className="pop-num" title="Allele frequency (AC ÷ AN)">AF</th>
                    </tr>
                  </thead>
                  <tbody>
                    {observedLines.map(line => <SourceRow key={line.observation.key} line={line} />)}
                  </tbody>
                </table>
              </div>
            ) : !evidence.candidates && (
              <>
                <div className="pop-card__head pop-card__head--cols">
                  <span className="pop-card__head-label">Source</span>
                  <span className="pop-card__head-label">Reading</span>
                </div>
                {/* Bounded to what was actually asked: "reported nothing" only for sources that answered. */}
                <p className="pop-readings__empty" data-kind={readingsSummary?.kind}>
                  <span className="pop-readings__empty-mark" aria-hidden="true" />
                  <strong>{readingsSummary?.text ?? "No source reported this allele."}</strong>
                </p>
              </>
            )}

            {noReadingLines.length > 0 && (
              <div className="pop-noread">
                {/* With nothing observed, the summary line above already says it. */}
                {observedLines.length > 0
                  ? <h3 className="pop-noread__title">No reading</h3>
                  : <h3 className="sr-only">No reading</h3>}
                <ul className="pop-noread__list">
                  {noReadingLines.map(line => <NoReadingItem key={line.observation.key} line={line} />)}
                </ul>
              </div>
            )}

            {/* Always present, so its bottom edge matches the ClinVar card's foot beside it. */}
            <div className="pop-card__foot">
              {readingsHaveRuleDot ? (
                <span className="pop-readings__key"><RuleDot /> Value the ACMG rule used</span>
              ) : (
                <span>gnomAD{gnomadRelease ? ` ${gnomadRelease}` : ""} · All of Us · ClinVar submissions</span>
              )}
                {/* BS2 is the other population criterion; the homozygote count is its input. */}
                {evidence.gnomadHomozygotes !== null && (
                  <span className="pop-readings__hom">
                    gnomAD homozygotes <span className="pop-mono pop-strong">{formatCount(evidence.gnomadHomozygotes)}</span>
                    {bs2 !== null && (
                      <span
                        className="ev-tier chip-code"
                        data-tone={bs2 ? "good" : "muted"}
                        title={bs2 ? "The engine recorded BS2 for this run" : evidence.homozygoteCriterion.reason ? `BS2 not applied: ${evidence.homozygoteCriterion.reason}` : "The engine did not record BS2 for this run"}
                      >
                        {bs2 ? "BS2 applied" : evidence.homozygoteCriterion.applicable ? "BS2 not met" : "BS2 not applied"}
                      </span>
                    )}
                  </span>
                )}
            </div>
          </div>
        </section>}

        {/* ── 3. Clinical assertion ───────────────────────────────────────────────────────── */}
        <section className="pop-section" aria-labelledby="pop-clinvar-title">
          <h2 className="eyebrow" id="pop-clinvar-title">
            <Scale className="w-3.5 h-3.5" />
            Clinical assertion
          </h2>
          <div className="pop-card pop-card--split pop-clinvar" data-testid="clinvar-panel">
            <div className="pop-card__head">
              <span className="pop-card__head-label">ClinVar</span>
              {clinvarVcv && (
                <a
                  className="pop-link"
                  href={`https://www.ncbi.nlm.nih.gov/clinvar/variation/${encodeURIComponent(clinvarUid ?? "")}/`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {clinvarVcv}
                  <ExternalLink className="w-3 h-3" aria-hidden="true" />
                  <span className="sr-only">(opens in a new tab)</span>
                </a>
              )}
            </div>

            {!clinvar.availability.hasValue ? (
              <div className="pop-clinvar__empty">
                <p className="pop-clinvar__empty-title">
                  {clinvar.availability.state === "no-result" ? "No classification" : clinvar.availability.label ?? ENGINE_STATE_LABELS['no-result']}
                </p>
                <p className="pop-clinvar__empty-body">
                  {clinvar.availability.reason ?? "No classification in ClinVar is available for this variant."}
                </p>
              </div>
            ) : (
              <dl className="pop-clinvar__rows">
                <div>
                  <dt>Classification</dt>
                  <dd>
                    <span className="ev-tier ev-tier--lg" data-tone={classificationTone(clinvar.classification ?? "")}>
                      {clinvar.classification}
                    </span>
                  </dd>
                </div>
                <div>
                  <dt>Review</dt>
                  <dd>
                    {stars !== null && <Stars count={stars} />}
                    <span>{cv?.reviewStatus || "Not reported"}</span>
                  </dd>
                </div>
                <div>
                  <dt>Condition</dt>
                  <dd title={cv?.trait ?? undefined}>{namedConditionText(cv?.trait) ?? (cv?.trait ? "ClinVar names no condition" : "Not reported")}</dd>
                </div>
              </dl>
            )}

            <div className="pop-card__foot">
              <span>NCBI ClinVar</span>
              {clinvar.availability.hasValue && (
                <span>
                  Last evaluated <span className="pop-mono pop-strong">{lastEvaluated ?? "Not reported"}</span>
                </span>
              )}
            </div>
          </div>
        </section>
      </div>}
      </EvidencePanel>
    </div>
  );
}
