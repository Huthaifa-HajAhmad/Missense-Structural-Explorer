/**
 * insightsEvidence.ts — the consolidated case for one variant, for the Insights tab and its rail.
 *
 * ONE QUESTION: after reading every evidence tab, where does the evidence leave this variant, and
 * what would move it?
 *
 * Insights is a consolidator. It adds no science: each lane below is the recorded call of a tab that
 * already has a pure model (`buildPredictorEvidence`, `buildFrequencyEvidence`, `buildSplicingEvidence`,
 * `buildFunctionEvidence`, the stability consensus). The only verdict is the rule engine's tier.
 *
 * INVARIANTS
 *   • No composite score. None of these tools is calibrated to be added, so nothing here sums or
 *     averages lanes. A lane is "counted" only when the ENGINE recorded a code for it.
 *   • The tier is the engine's record; when the record and the current combining rule disagree, that
 *     is stated (an earlier engine classified the payload), never silently resolved.
 *   • Model proposals never count. A proposal for a code the engine owns is dropped (see
 *     `ENGINE_OWNED_CODES`); one for a code the engine cannot compute is listed, dashed, uncounted.
 *   • "What would move it" is found by running the engine's own `classifyVariant` on hypothetical
 *     additions, so it cannot describe a rule the engine does not apply.
 *
 * Defects this replaced (doc/INSIGHTS_TAB_REVIEW.md): a verdict badge that listed model-proposed codes
 * the tier never used; a model PM2 shown beside an engine that had not fired it; prose "reconciled"
 * with rules it was never checked against.
 */
import type { AnalysisResult } from "./contracts.ts";
import { classifyVariant, codeWeight, strengthWord } from "./acmgClassifier.ts";
import {
  acmgCriteriaView,
  baseAcmgCode,
  partitionCriteria,
  type AcmgCriteriaView,
} from "./acmgCriteriaView.ts";
import { everyCandidateRead } from "./candidateFrequency.ts";
import { buildPredictorEvidence } from "./predictorEvidence.ts";
import { PREDICTOR_TOOL_LABEL } from "./insilico/primaryPredictor.ts";
import { activeToolText, disagreementText, noCriterionText } from "./predictorSummary.ts";
import { buildFrequencyEvidence, frequencyEvidenceInputFromResult } from "./frequencyEvidence.ts";
import { buildSplicingEvidence, formatDelta } from "./splicingEvidence.ts";
import { buildFunctionEvidence, type FunctionEvidenceInput } from "./functionEvidence.ts";
import { buildInterfacesEvidence, isStaleAssembly } from "./interfacesEvidence.ts";
import { partnerPhrase } from "./interfaces/format.ts";
import { THRESHOLDS, formatEvidenceCode } from "./thresholds.ts";
import type { NarrativeAuthorship } from "./narrativeAuthorship.ts";
import { narrativeAuthorshipOfResult } from "./narrativeEvidence.ts";
import { NARRATIVE_PROMPT_EVIDENCE, narrativePromptSources } from "./narrativeSynthesis.ts";

export type LaneKey =
  | "computational"
  | "population"
  | "splicing"
  | "function"
  | "stability"
  | "assembly"
  | "language-models";

export type Lean = "pathogenic" | "benign" | "none";

/** Evidence tab ids, as `EVIDENCE_SUB_ITEMS` names them. */
/** The tab ids, from the one registry (`evidenceTabs.ts`). Re-exported for existing importers. */
export type { EvidenceTabId } from "./evidenceTabs.ts";
import type { EvidenceTabId } from "./evidenceTabs.ts";

export interface LaneLink { label: string; tab: EvidenceTabId }

export interface Lane {
  key: LaneKey;
  name: string;
  links: LaneLink[];
  /** Which way the tab's own call leans. `none` = no call, or a call that points nowhere. */
  lean: Lean;
  /** The engine recorded a code for this lane. Only counted lanes enter the tier. */
  counted: boolean;
  /** The code the engine recorded, e.g. "PP3", or null. */
  code: string | null;
  /** 1 Supporting, 2 Moderate, 3 Strong or above; 1 for an uncounted lane (a short tick, not a magnitude). */
  length: 1 | 2 | 3;
  /** The tab supports a code the engine did not record. */
  unconfirmed: boolean;
  /** No criterion in this engine ever reads this area: it is context, never a vote. */
  contextOnly: boolean;
  state: "read" | "pending" | "absent";
  lead: string;
  rest: string;
}

export interface StabilityInput {
  verdict: string;
  enginesCounted: number;
  enginesDestabilizing: number;
  /** Counted engines in the moderately destabilising band. Older callers may omit it. */
  enginesModerate?: number;
  /** A stability engine is still running, so the counts may change. Optional: older callers omit it. */
  provisional?: boolean;
  /** Display names of the engines still running; named in the lane's sentence. */
  runningEngines?: string[];
  /** The sentence that replaces the direction when the engines withhold a conclusion (for example very low confidence). */
  withheldText?: string | null;
}

export interface InsightsEvidenceInput {
  result: AnalysisResult;
  /** The function tab's own input assembly (`functionEvidenceInputFrom`), passed in to keep this module pure. */
  functionInput: FunctionEvidenceInput;
  /** The stability consensus the Energetics tab shows, from `computeStabilityConsensus`. */
  stability: StabilityInput | null;
  isLoading?: boolean;
  /**
   * The narrative is the pipeline's degraded rule-based report (`isFallbackNarrative`, a client service
   * this module may not import). A degraded run can never be AI-authored, whatever the payload says.
   */
  narrativeDegraded?: boolean;
  /** The deep-model sources this run names to the narrative model (`narrativeDeepEvidenceStatus().present`). */
  deepEnginesNamed?: readonly string[];
  /** An expert panel's PM1 specification covers this gene, so the panel decides PM1 (see `expertPm1Specified`). */
  expertPm1Specified?: boolean;
  /** Tri-state CSpec PM1 applicability: distinguishes loading/unavailable from confirmed not-specified. */
  expertPm1Status?: "specified" | "not-specified" | "loading" | "unavailable";
}

export const TIERS = ["Benign", "Likely benign", "Uncertain", "Likely pathogenic", "Pathogenic"] as const;
export type TierLabel = (typeof TIERS)[number];

/** What the tier counts, and what it does not. Shown once on Insights and once in the Report. */
export const TIER_SCOPE_SENTENCE =
  "This tier counts only the criteria the app computes: population frequency, in-silico predictors, regional constraint and protein-domain context. ClinVar assertions are not counted as PP5/BP6; ClinVar is checked only for same-amino-acid PS1 comparators, conservative weighting and fallback allele frequency when gnomAD has no reading. This tier does not include case, segregation, functional or patient phenotype evidence.";

/** The tier's plain-English name, as the headline uses it. */
const TIER_PHRASE: Record<number, string> = {
  0: "benign",
  1: "likely benign",
  2: "uncertain significance",
  3: "likely pathogenic",
  4: "pathogenic",
};

/** How far the run has got: still running, finished with gaps, or complete. */
export interface RunStatus {
  state: "running" | "gaps" | "complete";
  /** Evidence areas that are still running. */
  running: string[];
  /** Evidence areas that were not assessed, and criteria that were withheld. */
  gaps: string[];
}

/**
 * Whether the run is still going, finished with gaps, or complete. Built only from the lane and
 * criterion states the consolidator already holds, so the Insights, the Report and the export agree.
 */
export function runStatusOf(ev: InsightsEvidence): RunStatus {
  const running = ev.lanes.filter(l => l.state === "pending").map(l => l.name);
  const gaps = [
    ...(ev.ready ? [] : ["Rule-engine record (not recorded)"]),
    ...ev.lanes.filter(l => l.state === "absent").map(l => `${l.name} (not assessed)`),
    ...ev.criteria.filter(c => c.state === "withheld").map(c => `${formatEvidenceCode(c.code)} (withheld)`),
  ];
  const state = ev.pending || running.length > 0 ? "running" : gaps.length > 0 ? "gaps" : "complete";
  return { state, running: state === "running" && running.length === 0 ? ["analysis in progress"] : running, gaps };
}

export function runStatusText(run: RunStatus): string {
  const status = run.state === "running" ? `Still running: ${run.running.join(", ") || "analysis in progress"}.`
    : run.state === "gaps" ? "Finished with gaps." : "Complete.";
  return status + (run.gaps.length ? ` Evidence gaps: ${run.gaps.join("; ")}.` : "");
}

/** A counted criterion with its strength, e.g. "PM2 Supporting" or "PP3 Moderate". */
function countedLabel(code: string): string {
  return code.includes("_") ? formatEvidenceCode(code) : `${formatEvidenceCode(code)} ${strengthWord(code)}`;
}

export function tierIndexOf(verdict: string): number {
  const v = verdict.toLowerCase();
  if (v.includes("likely benign")) return 1;
  if (v.includes("benign")) return 0;
  if (v.includes("likely pathogenic")) return 3;
  if (v.includes("pathogenic")) return 4;
  return 2;
}

export interface TierGap {
  side: "pathogenic" | "benign";
  target: TierLabel;
  /** Counted criteria on that side today, by strength. */
  have: string;
  /** Up to three smallest additions that reach the target tier, in words. */
  options: string[];
  /** Kinds of evidence that carry each strength the options use, so "1 Strong" names something to look for. */
  examples: Array<{ strength: string; codes: string }>;
  /** The whole sentence a surface prints, so the tab and a report cannot word it differently. */
  sentence: string;
}

export interface Contrast { text: string }

export type CriterionState = "met" | "not met" | "withheld" | "not recorded";

const CRITERION_STATE_LABEL: Record<CriterionState, string> = {
  met: "Met",
  "not met": "Not met",
  withheld: "Withheld",
  "not recorded": "Not recorded",
};

/** The word a criterion state shows on every surface. Data attributes keep the raw state. */
export function criterionStateLabel(state: CriterionState): string {
  return CRITERION_STATE_LABEL[state];
}

/** One criterion the engine owns, with what happened to it. Plain strings, so a report can print it. */
export interface CriterionRow {
  code: string;
  /** Strength in the engine's own weighting, including its Supporting default for PM2. */
  strength: string;
  state: CriterionState;
  reason: string;
  /** The evidence tab that owns the criterion, or null. */
  tab: EvidenceTabId | null;
}

export interface NarrativeFacts {
  authorship: NarrativeAuthorship;
  model: string | null;
  sent: readonly string[];
  notSent: readonly string[];
}

export interface NeededRow { code: string; title: string; text: string; tab: EvidenceTabId | null }

export interface InsightsEvidence {
  clinvar: AnalysisResult["clinvar"] | null;
  ready: boolean;
  pending: boolean;
  weighting: string | null;
  tier: TierLabel | null;
  tierIndex: number;
  /** Verbatim engine verdict string, for the chip. */
  verdictText: string | null;
  /** The engine's recorded tier differs from the combining rule run on its recorded codes. */
  recordMismatch: boolean;
  engineCodes: AcmgCriteriaView[];
  proposals: AcmgCriteriaView[];
  droppedEngineOwned: AcmgCriteriaView[];
  /** The verdict card's headline and its supporting sentence, worded once. */
  finding: { headline: string; rest: string };
  /** Every engine-owned criterion with its state; model proposals are never in this list. */
  criteria: CriterionRow[];
  narrative: NarrativeFacts;
  lanes: Lane[];
  gap: TierGap | null;
  agree: Contrast[];
  differ: Contrast[];
  needed: NeededRow[];
  /** How many nucleotide alleles the protein change can come from, when there is more than one. */
  candidateAlleles: number | null;
  /** gnomAD answered for every one of those alleles (a hit or a confirmed absence). */
  candidateFrequencyRead: boolean;
  glossary: Array<{ term: string; text: string }>;
}

/** A criterion row's reason when the engine left no record for the code at all. */
export const NO_RECORD_REASON = "The engine recorded no criterion for this code.";

/** Resolve the recorded criterion before falling back to its canonical family. */
export function criterionForLane(evidence: InsightsEvidence, lane: Pick<Lane, 'code'>) {
  const code = lane.code;
  if (!code) return undefined;
  return evidence.criteria.find(c => c.code === code)
    ?? evidence.criteria.find(c => baseAcmgCode(c.code) === baseAcmgCode(code));
}

// ── Strength vocabulary ──────────────────────────────────────────────────────────────────────────

const STRENGTH_WORD: Record<number, string> = { 8: "Very strong", 4: "Strong", 2: "Moderate", 1: "Supporting" };
// −8 is BA1 (stand-alone) or BP4 Very Strong; as a count of strengths it reads "Very strong". `strengthWord` names BA1.
const BENIGN_STRENGTH_WORD: Record<number, string> = { 8: "Very strong", 4: "Strong", 2: "Moderate", 1: "Supporting" };

function recordedLength(code: string | null): 1 | 2 | 3 {
  if (!code) return 1;
  const weight = codeWeight(code);
  const words = weight > 0 ? STRENGTH_WORD : BENIGN_STRENGTH_WORD;
  const strength = words[Math.abs(weight)];
  return strength === 'Moderate' ? 2 : strength === 'Strong' || strength === 'Very strong' || strength === 'Stand-alone' ? 3 : 1;
}

function countByStrength(codes: ReadonlyArray<{ code: string }>, side: "pathogenic" | "benign") {
  const out = new Map<number, number>();
  for (const c of codes) {
    const w = codeWeight(c.code);
    if ((side === "pathogenic" && w > 0) || (side === "benign" && w < 0)) {
      out.set(Math.abs(w), (out.get(Math.abs(w)) ?? 0) + 1);
    }
  }
  return out;
}

function describeStrengths(counts: Map<number, number>, side: "pathogenic" | "benign"): string {
  const words = side === "pathogenic" ? STRENGTH_WORD : BENIGN_STRENGTH_WORD;
  const parts = [...counts.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([w, n]) => `${n} ${words[w] ?? "criterion"}`);
  return parts.length ? parts.join(", ") : "none";
}

/**
 * Evidence this app does not compute, grouped by the strength ACMG gives it (Richards et al. 2015,
 * Table 3 and 4). Shown beside the gap so "1 Strong" points to something a reader can look for.
 */
const GAP_EXAMPLES: Record<"pathogenic" | "benign", Array<{ strength: string; codes: string }>> = {
  pathogenic: [
    { strength: "Very strong", codes: "PVS1, a loss-of-function change in a loss-of-function gene" },
    { strength: "Strong", codes: "PS3 functional assay, PS2 confirmed de novo, PS4 case-control excess" },
    { strength: "Moderate", codes: "PM6 assumed de novo, PM3 in trans with a pathogenic variant (recessive)" },
    { strength: "Supporting", codes: "PP1 co-segregation in a family, PP4 a phenotype specific to the gene" },
  ],
  benign: [
    { strength: "Strong", codes: "BS3 functional assay shows no effect, BS4 non-segregation in a family" },
    { strength: "Supporting", codes: "BP2 seen with a pathogenic variant, BP5 another cause found in a case" },
  ],
};

/**
 * A stop or frameshift, written in protein HGVS ("p.Arg12Ter", "p.Arg12*", "p.Gly5ArgfsTer3").
 * In-frame deletions and insertions are left out, as the engine's PVS1 rule leaves them out.
 * This app takes missense substitutions today, so the stop branch is for the day it takes more.
 */
const NULL_VARIANT = /fs|stop|(ter|\*|x)$/i;

// ── The tier gap ─────────────────────────────────────────────────────────────────────────────────

/**
 * The smallest additions that would move the tier one step toward the side the counted evidence leans.
 * Found by running `classifyVariant` on hypothetical criteria, so the answer is the engine's own.
 */
export function computeTierGap(
  codes: ReadonlyArray<{ code: string; reason: string }>,
  { nullVariant = false }: { nullVariant?: boolean } = {},
): TierGap | null {
  const current = tierIndexOf(classifyVariant([...codes]));
  const net = codes.reduce((sum, c) => sum + codeWeight(c.code), 0);
  const side: "pathogenic" | "benign" = net < 0 ? "benign" : "pathogenic";
  if (side === "pathogenic" ? current >= 4 : current <= 0) return null;
  // One step toward the side the counted evidence leans; from Uncertain that is Likely pathogenic or Likely benign.
  const tgt = side === "pathogenic" ? Math.max(current + 1, 3) : Math.min(current - 1, 1);
  const target = TIERS[tgt];
  const reached = (idx: number) => (side === "pathogenic" ? idx >= tgt : idx <= tgt);

  // Hypothetical additions: [code, word, most to try]. PVS1 is for null variants (stop, frameshift)
  // only, so it is never offered for a missense change, which can never meet it.
  const kinds: Array<[string, string, number]> = side === "pathogenic"
    ? [...(nullVariant ? [["PVS1", "Very strong", 1] as [string, string, number]] : []), ["PS3", "Strong", 2], ["PM5", "Moderate", 3], ["PP4", "Supporting", 4]]
    : [["BS3", "Strong", 2], ["BP2", "Supporting", 3]];
  const found: Array<{ total: number; text: string }> = [];
  const walk = (i: number, picked: number[]) => {
    if (i === kinds.length) {
      const added = picked.flatMap((n, k) => Array(n).fill({ code: kinds[k][0], reason: "hypothetical" }));
      if (!added.length) return;
      if (reached(tierIndexOf(classifyVariant([...codes, ...added])))) {
        const text = picked
          .map((n, k) => (n ? `${n} ${kinds[k][1]}` : null))
          .filter(Boolean)
          .join(" + ");
        found.push({ total: picked.reduce((a, b) => a + b, 0), text });
      }
      return;
    }
    for (let n = 0; n <= kinds[i][2]; n++) walk(i + 1, [...picked, n]);
  };
  walk(0, []);
  // Keep only additions no other addition is a strict subset of.
  const minimal = found
    .sort((a, b) => a.total - b.total || a.text.localeCompare(b.text))
    .filter((f, _i, all) => !all.some(o => o !== f && o.total < f.total && subsetOf(o.text, f.text)));
  const options = [...new Set(minimal.map(m => m.text))].slice(0, 3);

  const have = describeStrengths(countByStrength(codes, side), side);
  // Conflicting evidence: the combining rules return VUS whenever both sides reach a tier, so no
  // addition on this side can reach the target while the other side's criteria stand. Say so rather
  // than print an empty list.
  const sentence = options.length
    ? `To reach ${target.toLowerCase()} the engine needs one of these on top of what it has (${have}): ${options.join("; ")}.`
    : `The counted evidence conflicts (${have} on the ${side} side, and criteria on the other side also count), so adding ${side} criteria alone cannot reach ${target.toLowerCase()}; the conflict has to be resolved first.`;
  const examples = GAP_EXAMPLES[side].filter(e => options.some(o => o.includes(` ${e.strength}`)));
  return { side, target, have, options, examples, sentence };
}

function subsetOf(a: string, b: string): boolean {
  const parse = (t: string) => new Map(t.split(" + ").map(p => { const [n, ...w] = p.split(" "); return [w.join(" "), Number(n)] as const; }));
  const A = parse(a), B = parse(b);
  for (const [k, n] of A) if ((B.get(k) ?? 0) < n) return false;
  return true;
}

/** Candidate alleles of a protein change the locus step could not pin to one nucleotide change. */
function candidateAlleleCount(result: AnalysisResult): number | null {
  const trail = result.predictorData?.locusResolution;
  const n = trail?.failureKind === "multiple-candidates" ? trail.candidates?.length ?? 0 : 0;
  return n > 1 ? n : null;
}

// ── Lane construction ────────────────────────────────────────────────────────────────────────────

function engineCodeFor(codes: ReadonlyArray<{ code: string }>, owned: string[]): string | null {
  return codes.find(c => owned.includes(baseAcmgCode(c.code)))?.code ?? null;
}

const CODE_LEAN = (code: string | null): Lean => {
  if (!code) return "none";
  const w = codeWeight(code);
  return w > 0 ? "pathogenic" : w < 0 ? "benign" : "none";
};

const oxfordList = (items: string[]) =>
  items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

function supportPhrase(k: number, n: number): string {
  return k >= n ? `in all ${n} solved structures` : `in ${k} of ${n} solved structures`;
}

export function buildInsightsEvidence(input: InsightsEvidenceInput): InsightsEvidence {
  const { result, functionInput, stability, isLoading = false } = input;
  const weighting = result.metadata?.acmgWeighting ?? null;

  const view = acmgCriteriaView(result.insights?.acmgCriteria, result.ruleBasedInsights?.acmgCriteria);
  const { engine: mergedEngineCodes, proposals, droppedEngineOwned: mergedDropped } = partitionCriteria(view);
  // The merged narrative can be older than the raw engine record. Read the same raw list
  // as the lanes, including an explicitly empty list; otherwise the headline and map disagree.
  const engineCodes = result.ruleBasedInsights?.acmgCriteria != null
    ? partitionCriteria(acmgCriteriaView(null, result.ruleBasedInsights.acmgCriteria)).engine
    : mergedEngineCodes;
  const droppedEngineOwned = mergedDropped.filter(proposal => !engineCodes.some(c => baseAcmgCode(c.code) === baseAcmgCode(proposal.code)));
  const recordedVerdict = result.ruleBasedInsights?.acmgVerdict ?? result.insights?.acmgVerdict ?? null;
  const computedVerdict = classifyVariant(engineCodes.map(c => ({ code: c.code, reason: c.reason })));
  const hasRecord = Boolean(result.ruleBasedInsights || result.insights);
  const verdictText = hasRecord ? (recordedVerdict ?? computedVerdict) : null;
  const tierIndex = verdictText ? tierIndexOf(verdictText) : 2;
  const recordMismatch = Boolean(recordedVerdict) && tierIndexOf(recordedVerdict!) !== tierIndexOf(computedVerdict);

  const lanes: Lane[] = [];

  // Computational ─ the primary calibrated tool is the shared rule; "counted" is what the engine recorded.
  const pe = buildPredictorEvidence({ result, isLoading });
  const peCode = pe.engine.code;
  const peCounted = Boolean(peCode) && ["PP3", "BP4"].includes(baseAcmgCode(peCode!));
  const ruleCode = pe.primary.code;
  const ruleLean: Lean = pe.primary.direction === "PP3" ? "pathogenic" : pe.primary.direction === "BP4" ? "benign" : "none";
  const compLean: Lean = peCounted ? CODE_LEAN(peCode) : ruleLean;
  const activeTool = activeToolText(pe.primary);
  const disagreement = disagreementText(pe.primary);
  const compLead = (() => {
    if (pe.primary.outcome === "vcep-excluded" && pe.primary.vcepRule) {
      const v = pe.primary.vcepRule;
      return `${v.vcep} (${v.cspecId} v${v.version}) excludes missense computational predictors.`;
    }
    if (activeTool === null) return "No calibrated predictor returned a score.";
    if (!ruleCode) return `${noCriterionText(pe.primary)}.`;
    if (pe.primary.criterionSource === "spliceai") {
      return `${activeTool} supports ${formatEvidenceCode(ruleCode)} for predicted splicing impact (PP3 applied once when PVS1 is absent).`;
    }
    if (pe.primary.criterionSource === "vcep" && pe.primary.vcepRule) {
      const v = pe.primary.vcepRule;
      return `${activeTool} gives ${formatEvidenceCode(ruleCode)} under ${v.vcep} (${v.cspecId} v${v.version}).`;
    }
    return `${PREDICTOR_TOOL_LABEL[pe.primary.activeTool!]} is the first tool in the standard order that has a score. It gives ${formatEvidenceCode(ruleCode)}.`;
  })();
  const compRest = (() => {
    if (activeTool === null) {
      return peCounted ? "The engine recorded this criterion, but its calibrated inputs are unavailable in this payload." : "Nothing is counted for this lane.";
    }
    if ((peCode ?? null) !== ruleCode && pe.engine.known) {
      return "The recorded criterion differs from the current rule. Re-run the analysis to refresh it.";
    }
    if (disagreement) return `Contested: ${disagreement}`;
    if (pe.primary.splicePp3Corroboration && peCounted) return pe.primary.splicePp3Corroboration;
    return peCounted ? "The engine recorded this call." : "The engine recorded no code for it.";
  })();
  lanes.push({
    key: "computational",
    name: "Computational",
    links: [{ label: "In-silico predictors", tab: "predictors" }],
    lean: compLean,
    counted: peCounted,
    code: peCounted ? peCode : null,
    length: peCounted ? recordedLength(peCode) : 1,
    unconfirmed: !peCounted && Boolean(ruleCode) && pe.engine.known,
    contextOnly: false,
    state: pe.pending && activeTool === null ? "pending" : activeTool === null && pe.primary.outcome !== "vcep-excluded" ? "absent" : "read",
    lead: compLead,
    rest: compRest,
  });

  // Population ─ the frequency tab's own criterion and what the engine recorded.
  // Insights reads only the rule engine's criteria (not the narrative's), so that stays explicit.
  const fe = buildFrequencyEvidence(frequencyEvidenceInputFromResult(result, {
    engineCriteria: result.ruleBasedInsights?.acmgCriteria ?? null,
    acmgWeighting: weighting,
  }));
  const popCode = fe.applied.code;
  const popRead = fe.criterion.af !== null || fe.criterion.code === "PM2" || fe.criterion.code === "BS1" || fe.criterion.code === "BA1" || fe.criterion.code === "none";
  lanes.push({
    key: "population",
    name: "Population",
    links: [{ label: "Population data", tab: "clinical" }],
    lean: CODE_LEAN(popCode ?? (fe.applied.suppressed ? fe.criterion.code : null)),
    counted: Boolean(popCode),
    code: popCode,
    length: recordedLength(popCode),
    unconfirmed: fe.applied.suppressed,
    contextOnly: false,
    state: fe.hasPendingSource && !popRead ? "pending" : popRead ? "read" : "absent",
    lead: popCode
      ? `${fe.criterion.headline ?? fe.criterion.statement}.`
      : fe.applied.suppressed
        ? "The frequency supports a criterion that was not recorded."
        : popRead
        ? (fe.criterion.candidatesDisagree ? "Candidate alleles disagree." : fe.criterion.pm2Hold ? "PM2 is withheld." : "No frequency criterion applies.")
        : "No frequency evidence was counted.",
    // BS2 is never counted here; say why in the engine's own words, as the Population tab does.
    rest: [popCode
      ? (fe.criterion.predicate ? `${fe.criterion.predicate[0].toUpperCase()}${fe.criterion.predicate.slice(1)}.` : "")
      : fe.applied.suppressed
        ? fe.applied.withheldByWeighting ? `The ${weighting} weighting withheld it; it does not count toward the classification.` : "Inspect Population data for the current reading. Only the engine's recorded criteria count toward the classification."
        : popRead
        ? (fe.candidates && fe.criterion.predicate
            ? `${fe.criterion.predicate[0].toUpperCase()}${fe.criterion.predicate.slice(1)}.`
            : fe.criterion.pm2Hold ? `The frequency read is ${fe.criterion.predicate}.`
            : fe.criterion.predicate ? `The frequency read is ${fe.criterion.predicate}, so PM2, BS1 and BA1 are all unmet.` : "The frequency read meets none of PM2, BS1 or BA1.")
        : fe.hasProviderFault
          ? "A source failed to answer, so rarity (PM2) was not computed."
          : "Rarity (PM2) was not computed because no frequency was read.",
      popRead && fe.homozygoteCriterion.reason ? `${fe.homozygoteCriterion.reason}.` : "",
    ].filter(Boolean).join(" "),
  });

  // Splicing ─ context row beside Computational (so PP3 is never counted twice across two lanes).
  const sp = buildSplicingEvidence({ result, isLoading });
  const spState = sp.rule.state;
  const dsText = sp.rule.maxDs !== null ? formatDelta(sp.rule.maxDs) : null;
  lanes.push({
    key: "splicing",
    name: "Splicing",
    links: [{ label: "RNA splicing", tab: "splicing" }],
    lean: spState === "pp3" ? "pathogenic" : spState === "bp4" ? "benign" : "none",
    counted: false,
    code: null,
    length: 1,
    unconfirmed: false,
    contextOnly: false,
    state: spState === "pending" ? "pending" : spState === "no-score" ? "absent" : "read",
    lead: spState === "pp3" ? `SpliceAI predicts a splicing change (max Δ ${dsText}).`
      : spState === "bp4" ? `No predicted effect on splicing (max Δ ${dsText}).`
      : spState === "between" ? `The splicing prediction sits between the cut-points (max Δ ${dsText}).`
      : spState === "pending" ? "The splicing prediction is still running."
      : "No splicing score was returned.",
    rest: spState === "pending"
      ? "The engine withholds missense BP4 until SpliceAI has answered; no separate splicing-only code is added while pending or unscored."
      : spState === "no-score"
        ? (sp.geometry.refusal
          ? "No splicing check was made, because no exact DNA change was established. BP4 is withheld for that reason."
          : "No splicing score was returned, so the engine withholds missense BP4.")
      : `The ClinGen splicing rule (Walker 2023) reads ≥ ${THRESHOLDS.spliceai.splicingPp3.toFixed(2)} as PP3 (applied once in the Computational lane when PVS1 is absent, blocking BP4) and ≤ ${THRESHOLDS.spliceai.splicingBp4Below.toFixed(2)} as clearing the missense BP4 gate.`,
  });

  // Function ─ PM1.
  const expertPm1 = input.expertPm1Specified === true || input.expertPm1Status === "specified";
  const fn = buildFunctionEvidence({
    ...functionInput,
    engineCriteria: functionInput.engineCriteria ?? result.ruleBasedInsights?.acmgCriteria ?? null,
    expertPm1Specified: expertPm1,
  });
  const pm1Code = engineCodeFor(engineCodes, ["PM1"]);
  const fnMet = fn.verdict === "met";
  const pm1Pending = fn.verdict === "not-met" && input.expertPm1Status === "loading";
  const pm1CspecUnavailable = fn.verdict === "not-met" && input.expertPm1Status === "unavailable";
  // A feature read that has finished without a table is "not available", a gap. Only a live read is running.
  const fnRunning = (fn.availability.state === "running" && isLoading) || pm1Pending;
  const expertPm1Lead = "PM1 not assessed — the expert panel's PM1 specification applies.";
  lanes.push({
    key: "function",
    name: "Protein function",
    links: [{ label: "Functional domains", tab: "function" }],
    lean: fnMet || pm1Code ? "pathogenic" : "none",
    counted: Boolean(pm1Code),
    code: pm1Code,
    length: recordedLength(pm1Code),
    unconfirmed: fnMet && !pm1Code,
    contextOnly: false,
    state: fnRunning ? "pending" : fn.verdict === "not-assessed" ? "absent" : "read",
    lead: pm1Pending ? "Checking ClinGen CSpec for an expert-panel PM1 specification."
      : fn.verdict === "met" ? "The residue sits in an experimentally evidenced functional site."
      : fn.verdict === "not-assessed" && expertPm1 ? expertPm1Lead
      : fn.verdict === "not-met" ? "The residue is not inside a curated functional site."
      : fn.verdict === "not-assessed" ? "Functional sites were not assessed for this run."
      : "PM1 is supported but withheld.",
    rest: pm1Pending
      ? "No experimentally evidenced UniProt site was found; waiting for ClinGen CSpec before settling PM1."
      : fn.verdict === "not-met"
        ? pm1CspecUnavailable
          ? "That is absence of annotation, not evidence of benignity. ClinGen CSpec could not be read, so expert-panel PM1 applicability was not verified."
          : "That is absence of annotation, not evidence of benignity."
      : fn.verdict === "not-assessed"
        ? expertPm1 ? "The expert panel's rule decides this criterion, so the generic site check is not its answer."
        : fn.availability.state === "running" ? "UniProtKB's feature table did not load for this protein, so functional sites were not read."
        : fn.availability.reason
        : fn.verdict === "met" ? (fn.engineMismatch ?? "The engine recorded PM1.") : "The cap or weighting withheld it.",
  });

  // Stability ─ context: destabilisation is not pathogenicity.
  // Fold stability is a mechanistic observation, never a pathogenic/benign vote.
  const stabilityLean: Lean = "none";
  lanes.push({
    key: "stability",
    name: "Stability",
    links: [{ label: "Energetics", tab: "structure" }],
    lean: stabilityLean,
    counted: false,
    code: null,
    length: 1,
    unconfirmed: false,
    contextOnly: true,
    state: stability?.provisional ? "pending" : !stability || stability.enginesCounted === 0 ? (isLoading ? "pending" : "absent") : "read",
    lead: stability?.withheldText ?? (!stability || stability.enginesCounted === 0
      ? (stability?.provisional ? "No stability engine has returned a value yet." : "No stability engine returned a value.")
      : `${stability.enginesDestabilizing} of ${stability.enginesCounted} stability ${plural(stability.enginesCounted, "engine", "engines")} past their local destabilising mark${stability.provisional ? " so far" : ""}${stability.enginesModerate ? `; ${stability.enginesModerate} in the moderately destabilising band` : ""}.`),
    rest: stability?.provisional
      ? `${stability.runningEngines?.length ? `${oxfordList(stability.runningEngines)} ${stability.runningEngines.length === 1 ? "is" : "are"} still running` : "A stability engine is still running"}, so this count may change. A looser fold can still be harmless, so the engine does not count stability.`
      : "A looser fold can still be harmless, so the engine does not count stability.",
  });

  // Assembly ─ context. Read from the Interfaces & PPI model, so the lane and the tab say the same
  // thing. It used to read `isMultimer` alone: "UniProt records no complex" for a protein with NO
  // SUBUNIT record (not stated is not a monomer), and it never said whether the residue is at an
  // interface although the pipeline had already read the solved structures.
  const uf = result.uniprotFeatures;
  const asm = (result as any).multimerData ?? null;
  const ifc = buildInterfacesEvidence({
    result,
    assembly: asm,
    assemblyStatus: asm && !isStaleAssembly(asm) ? "ready" : isLoading ? "loading" : "ready",
    ppi: null,
    ppiStatus: "ready",
    shift: null,
    shiftLoading: false,
  });
  const ifcRead = Boolean(uf || (asm && !isStaleAssembly(asm)));
  const asmKind = ifc.assembly.kind;
  lanes.push({
    key: "assembly",
    name: "Assembly",
    links: [{ label: "Interfaces & PPI", tab: "interfaces" }],
    lean: "none",
    counted: false,
    code: null,
    length: 1,
    unconfirmed: false,
    contextOnly: true,
    state: ifcRead ? "read" : isLoading ? "pending" : "absent",
    lead: !ifcRead ? "UniProt's subunit record was not read."
      : ifc.interface.verdict === "at-interface"
        ? ifc.interface.observed
          ? `${ifc.residueLabel} is at the interface with ${partnerPhrase(ifc.interface.observed.partner, ifc.gene)} ${supportPhrase(ifc.interface.observed.k, ifc.interface.observed.n)}.`
          : `${ifc.residueLabel} is at an interface in the predicted complex only.`
        : asmKind === "unstated" ? "UniProt states no assembly for this protein."
        : asmKind === "monomer" ? "UniProt records this protein as a monomer."
        : `UniProt records a ${ifc.assembly.label.toLowerCase()}${ifc.assembly.qualifier ? ` (${ifc.assembly.qualifier.toLowerCase()})` : ""}.`,
    rest: !ifcRead ? ""
      : ifc.interface.verdict === "at-interface"
        ? `${asmKind === "unstated" ? "" : `The ${ifc.gene} ${ifc.assembly.label.toLowerCase()}${ifc.assembly.qualifier ? ` (${ifc.assembly.qualifier.toLowerCase()})` : ""} is listed separately. `}Contact is not disruption, and the engine does not read assembly.`
        : asmKind === "unstated" ? "Not stated is not a monomer. The engine does not read assembly."
        : ifc.interface.verdict === "not-at-interface" && ifc.interface.unmodelled ? `${ifc.residueLabel} is not at an interface in the predicted complex; none of the ${ifc.interface.unmodelled.total} solved structures models it, so they cannot confirm that. The engine does not read assembly.`
        : ifc.interface.verdict === "not-at-interface" ? `${ifc.residueLabel} is not at any native interface in solved structures${ifc.interface.reference ? ` (0 of ${ifc.interface.reference.n})` : ""}${ifc.interface.fibril ? `; it touches another chain only in ${ifc.interface.fibril.k} of ${ifc.interface.fibril.n} amyloid fibril structures` : ""}. The engine does not read assembly.`
        // No solved structure has coordinates for the residue, so none can say whether it is at an interface.
        : ifc.interface.verdict === "not-modelled" ? `${ifc.residueLabel} is not modelled in any of the ${ifc.interface.unmodelled?.total ?? 0} solved structures, so they cannot place it. The engine does not read assembly.`
        : "The engine does not read assembly.",
  });

  if (ifc.interface.verdict !== "at-interface" && ifc.observed.peptides.some(p => p.variantAtInterface)) {
    const peptides = ifc.observed.peptides;
    const k = new Set(peptides.flatMap(p => p.variantEntries)).size;
    const n = new Set(peptides.flatMap(p => p.modelledEntries ?? p.pdbEntries)).size;
    lanes[lanes.length - 1].rest += ` The residue touches another chain in ${k} of ${n} short-peptide structures, read apart from native whole-protein interfaces.`;
  }

  // Genome-wide models ─ informational readings; none of them sets PP3/BP4.
  const genome = pe.readings.filter(r => r.group === "genome");
  const lm = genome.filter(r => r.score !== null);
  const lmP = lm.filter(r => r.callTone === "danger").length;
  const lmB = lm.filter(r => r.callTone === "good").length;
  lanes.push({
    key: "language-models",
    name: "Genome-wide scores",
    links: [{ label: "Predictors", tab: "predictors" }, { label: "AlphaGenome", tab: "alphagenome" }],
    lean: lmP > lmB ? "pathogenic" : lmB > lmP ? "benign" : "none",
    counted: false,
    code: null,
    length: 1,
    unconfirmed: false,
    contextOnly: true,
    state: lm.length ? "read" : isLoading || pe.pending ? "pending" : "absent",
    lead: lm.length
      ? `${lm.length} genome-wide ${plural(lm.length, "score", "scores")} (${oxfordList(lm.map(r => r.name))}) returned; ${lmP} flag the variant and ${lmB} read it as tolerated.`
      : "No genome-wide score returned.",
    rest: "These genome-wide models are informational; none sets PP3/BP4. CADD has published bands but is not in the fixed order.",
  });

  // Contrasts ─ generated from the lanes' own calls, never from a new score.
  const agree: Contrast[] = [];
  const differ: Contrast[] = [];
  const readLanes = lanes.filter(l => l.state === "read");
  // Each name carries its own tag, so "(not counted)" cannot read as applying to the names before it.
  const directionName = (lane: Lane) => `${lane.name} (${lane.counted ? "counted" : "not counted"})`;
  for (const lean of ["pathogenic", "benign"] as const) {
    const same = readLanes.filter(l => l.lean === lean);
    if (same.length >= 2) agree.push({ text: `${oxfordList(same.map(directionName))} ${same.length === 2 ? "both" : "all"} point to ${lean}.` });
  }
  const silent = readLanes.filter(l => l.lean === "none");
  if (silent.length >= 2) agree.push({ text: `${oxfordList(silent.map(l => l.name))} provide context without an assessed clinical direction.` });

  if (disagreement) differ.push({ text: disagreement });
  const path = readLanes.filter(l => l.lean === "pathogenic");
  const ben = readLanes.filter(l => l.lean === "benign");
  if (path.length && ben.length) {
    differ.push({ text: `${oxfordList(path.map(directionName))} ${path.length === 1 ? "leans" : "lean"} pathogenic while ${oxfordList(ben.map(directionName))} ${ben.length === 1 ? "leans" : "lean"} benign.` });
  }
  for (const l of readLanes) {
    if (l.lean !== "none" && !l.counted && !l.unconfirmed && tierIndex <= 2) {
      differ.push({ text: `${l.name}: ${l.lean} direction, but the engine does not count it, so it does not move the tier.` });
    }
  }
  const countedLanes = lanes.filter(l => l.counted);
  if (countedLanes.length === 1 && hasRecord) {
    differ.push({ text: `Only one evidence area is counted (${countedLanes[0].name}). The tier rests on it alone.` });
  }

  // What is still needed.
  const needed: NeededRow[] = [
    { code: "PS3", title: "Lab evidence", text: "A functional assay of this exact change. The engine cannot compute PS3 and no assay data is held here.", tab: null },
    { code: "PP1, PS2", title: "Family evidence", text: "Whether the variant travels with disease in a family, or arose newly in an affected child. Ask the referring clinician.", tab: null },
  ];
  const pop = lanes.find(l => l.key === "population")!;
  if (pop.state !== "read") {
    needed.unshift({ code: "PM2", title: "Population rarity", text: "No frequency was counted for this run. Check gnomAD directly, then re-run.", tab: "clinical" });
  }

  // Criteria table ─ every code the engine owns, with what became of it.
  const laneOf = (key: LaneKey) => lanes.find(l => l.key === key)!;
  const strengthOf = strengthWord;
  const OWNERS: Array<[string, EvidenceTabId | null, LaneKey | null]> = [
    ["PVS1", null, null], ["PS1", null, null], ["PM1", "function", "function"], ["PM2", "clinical", "population"],
    ["PM4", null, null], ["PP2", null, null], ["PP3", "predictors", "computational"],
    ["BA1", "clinical", "population"], ["BS1", "clinical", "population"], ["BS2", "clinical", "population"],
    ["BP3", null, null], ["BP4", "predictors", "computational"],
  ];
  const DEFAULT_STRENGTH: Record<string, string> = { PVS1: "Very strong", PS1: "Strong", PM1: "Moderate", PM2: "Supporting", PM4: "Moderate", PP2: "Supporting", PP3: "Supporting", BA1: "Stand-alone", BS1: "Strong", BS2: "Strong", BP3: "Supporting", BP4: "Supporting" };
  const unavailableNotes = result.ruleBasedInsights?.partialEvidence?.unavailable ?? [];
  const explicitCriterionNote = (base: string): { state: CriterionState; reason: string } | null => {
    const note = unavailableNotes.find(n => n.startsWith(`${base} (`));
    const noted = note?.match(/^\S+ \((not applied|homozygote count not applied|withheld): (.*)\)$/s);
    if (!noted) return null;
    if (noted[1] === "withheld") return { state: "withheld", reason: noted[2] };
    if (noted[1] === "homozygote count not applied") {
      return { state: "not met", reason: `Homozygote count not applied: ${noted[2]}` };
    }
    return { state: "not met", reason: noted[2] };
  };
  const sourceLevelCriterionOutcome = (base: string): { state: CriterionState; reason: string } | null => {
    if (base === "PM2") {
      if (unavailableNotes.includes("GNOMAD_FREQUENCY (this coordinate's build is not one gnomAD r4 serves — PM2 withheld)")) {
        return { state: "withheld", reason: "This coordinate's build is not one gnomAD r4 serves, so PM2 is withheld." };
      }
      if (unavailableNotes.includes("GNOMAD_FREQUENCY (timeout/error — PM2 withheld)")) {
        return { state: "withheld", reason: "gnomAD frequency lookup timed out or errored, so PM2 is withheld." };
      }
    }
    if (base === "PM2" || base === "BS1" || base === "BA1") {
      for (const note of unavailableNotes) {
        const missingCand = note.match(/^GNOMAD_FREQUENCY \(no reading for candidate allele (.+) — PM2, BS1 and BA1 withheld because (.+)\)$/s);
        if (missingCand) {
          return {
            state: "withheld",
            reason: `No gnomAD reading for candidate allele ${missingCand[1]}; PM2, BS1 and BA1 are withheld because ${missingCand[2]}.`,
          };
        }
        const disagree = note.match(/^GNOMAD_FREQUENCY \(the candidate alleles disagree: (.+) — no frequency criterion applied\)$/s);
        if (disagree) {
          return {
            state: "not met",
            reason: `The candidate alleles disagree (${disagree[1]}), so no frequency criterion applies.`,
          };
        }
      }
    }
    if (base === "PP3" || base === "BP4") {
      const incompleteDbnsfp = unavailableNotes.includes("DBNSFP_SCORES (dbNSFP ensemble incomplete — PP3/BP4 withheld)");
      if (incompleteDbnsfp || pe.primary.outcome === "withheld-base") {
        return {
          state: "withheld",
          reason: pe.primary.outcome === "withheld-base"
            ? noCriterionText(pe.primary)
            : "No PP3 or BP4 yet: the dbNSFP ensemble is incomplete, so PP3/BP4 is withheld",
        };
      }
    }
    if (base === "BP4") {
      // Distinguish transient/coordinate holds from measured SpliceAI blocks using structured gate status,
      // never by substring-matching the word "withheld" (#341).
      if (
        pe.primary.outcome === "withheld-spliceai" ||
        pe.primary.spliceGate?.status === "withheld-transient" ||
        pe.primary.spliceGate?.status === "withheld-coordinate"
      ) {
        return { state: "withheld", reason: noCriterionText(pe.primary) };
      }
      if (pe.primary.outcome === "blocked-spliceai" || pe.primary.spliceGate?.status === "blocked") {
        const blockedReason = pe.primary.outcome === "blocked-spliceai"
          ? noCriterionText(pe.primary)
          : pe.primary.splicePp3Corroboration
            ?? (pe.primary.spliceGate?.status === "blocked"
              ? `No BP4: ${pe.primary.spliceGate.reason.replace(/^BP4 withheld:\s*/i, "")}`
              : noCriterionText(pe.primary));
        return { state: "not met", reason: blockedReason };
      }
    }
    return null;
  };
  const criteria: CriterionRow[] = OWNERS.map(([base, tab, laneKey]) => {
    // 1. Recorded criterion always wins.
    const met = engineCodes.find(c => baseAcmgCode(c.code) === base);
    if (met) return { code: met.code, strength: strengthOf(met.code), state: "met" as const, reason: met.reason, tab };
    // 2. Explicit criterion-specific engine note wins over generic lane wording (#341).
    const explicit = explicitCriterionNote(base);
    if (explicit) return { code: base, strength: DEFAULT_STRENGTH[base], state: explicit.state, reason: explicit.reason, tab };
    // 3. Recognized source-level note or structured SpliceAI gate status (#341).
    const sourced = sourceLevelCriterionOutcome(base);
    if (sourced) return { code: base, strength: DEFAULT_STRENGTH[base], state: sourced.state, reason: sourced.reason, tab };
    // 4. Existing lane wording fallback.
    const lane = laneKey ? laneOf(laneKey) : null;
    const withheld = base === "PM2" && (fe.criterion.code === "withheld" || fe.applied.suppressed)
      || base === "PM1" && fn.verdict !== "met" && fn.verdict !== "not-met" && fn.verdict !== "not-assessed"
      || base === "PM1" && fn.verdict === "not-assessed" && input.expertPm1Specified === true
      || (base === "PP3" || base === "BP4") && lane?.unconfirmed && ((base === "PP3") === (lane.lean === "pathogenic"))
      // The engine stopped before it could check splicing or the predictors, so BP4 was never tested.
      || base === "BP4" && pe.primary.outcome.startsWith("withheld");
    const bp4Withheld = base === "BP4" && pe.primary.outcome.startsWith("withheld");
    if (withheld) return { code: base, strength: DEFAULT_STRENGTH[base], state: "withheld" as const, reason: bp4Withheld ? noCriterionText(pe.primary) : lane?.lead ?? "Supported but not recorded by the engine.", tab };
    const notMetReason = hasRecord
      ? (lane && lane.state === "read" ? lane.lead : NO_RECORD_REASON)
      : "The variant has not been classified.";
    return { code: base, strength: DEFAULT_STRENGTH[base], state: (hasRecord ? "not met" : "not recorded") as CriterionState, reason: notMetReason, tab };
  });

  const proposalSentence = proposals.length
    ? ` The model proposed ${proposals.map(p => p.code).join(", ")}, which the engine cannot compute, so ${proposals.length === 1 ? "it is" : "they are"} not counted.`
    : "";
  const finding = !hasRecord
    ? { headline: "Nothing has been counted yet.", rest: "The rule engine recorded no criterion for this variant." }
    : {
        headline: `Automated tier: ${TIER_PHRASE[tierIndex]}.`,
        rest: (engineCodes.length ? `Counted: ${engineCodes.map(c => countedLabel(c.code)).join(", ")}.` : "No criterion counted.") + proposalSentence,
      };

  const narrative: NarrativeFacts = {
    authorship: narrativeAuthorshipOfResult(result, Boolean(input.narrativeDegraded)),
    model: (result.insights as { model?: string } | undefined)?.model ?? null,
    sent: narrativePromptSources(input.deepEnginesNamed),
    notSent: NARRATIVE_PROMPT_EVIDENCE.notSent,
  };

  return {
    ready: hasRecord,
    clinvar: result.clinvar ?? null,
    pending: isLoading,
    weighting,
    tier: verdictText ? TIERS[tierIndex] : null,
    tierIndex,
    verdictText,
    recordMismatch,
    engineCodes,
    proposals,
    droppedEngineOwned,
    finding,
    criteria,
    narrative,
    lanes,
    gap: hasRecord
      ? computeTierGap(engineCodes.map(c => ({ code: c.code, reason: c.reason })), { nullVariant: NULL_VARIANT.test(result.metadata?.variant ?? "") })
      : null,
    agree: agree.slice(0, 3),
    differ: differ.slice(0, 4),
    needed,
    candidateAlleles: candidateAlleleCount(result),
    candidateFrequencyRead: everyCandidateRead(result.gnomadFrequency?.candidates ?? []),
    glossary: glossaryFor(engineCodes, tierIndex),
  };
}

// ── Plain-language glossary ──────────────────────────────────────────────────────────────────────

const TIER_TEXT: Record<number, string> = {
  0: "Benign. The evidence is strong enough to call the change harmless.",
  1: "Likely benign. Most evidence says harmless, short of certainty.",
  2: "Variant of uncertain significance. The evidence is not enough to call it disease-causing or harmless. It is not a diagnosis.",
  3: "Likely pathogenic. Most evidence says it causes disease, short of certainty.",
  4: "Pathogenic. The evidence is strong enough to call the change disease-causing.",
};

const CODE_TEXT: Record<string, string> = {
  PVS1: "A change that should switch the gene off entirely, such as a premature stop. Very strong.",
  PS1: "The same amino-acid change is already known to cause disease.",
  PM1: "The residue sits in a functional site where changes are known to matter. Moderate.",
  PM2: "The change is very rare or absent in healthy population databases. Supporting.",
  PM4: "The change alters protein length. Moderate.",
  PP2: "The change sits in a stretch of the protein where healthy people carry far fewer missense changes than expected (gnomAD regional O/E, calibrated band). Supporting, or Moderate at the deepest depletion.",
  PP3: "One calibrated missense model (or gene-specific ClinGen VCEP specification) or SpliceAI splicing prediction (applied once, when PVS1 is absent) supports impact.",
  BA1: "The change is common in healthy people. Stand-alone benign.",
  BS1: "More common in healthy people than the disorder allows.",
  BS2: "Seen in healthy adults who carry two copies.",
  BP3: "An in-frame change in a repetitive region with no known function.",
  BP4: "One calibrated missense model (or gene-specific ClinGen VCEP specification) reads harmless after SpliceAI clears splicing.",
};

function glossaryFor(codes: ReadonlyArray<{ code: string }>, tierIndex: number) {
  const out = [{ term: "Tier", text: TIER_TEXT[tierIndex] }];
  for (const c of codes) {
    const t = CODE_TEXT[baseAcmgCode(c.code)];
    if (t && !out.some(o => o.term === c.code)) out.push({ term: c.code, text: t });
  }
  out.push({ term: "Stability (ΔΔG)", text: "How much the change loosens the protein fold. A looser fold can still be harmless, so it is context here, not a vote." });
  return out;
}
