/**
 * clinvar-ps1-record.ts — which ClinVar record, if any, supports PS1.
 *
 * PS1 reads: "the same amino acid change as a variant already ESTABLISHED as pathogenic, reached by a
 * different nucleotide change" (Richards et al. 2015). Three things must hold, and the old rule checked
 * only the first:
 *
 *   1. a DIFFERENT nucleotide change from the one being analysed, proven rather than assumed;
 *   2. the record asserts **Pathogenic**, not merely "Likely pathogenic", which is by definition not
 *      established;
 *   3. the record carries at least **one ClinVar review star**, meaning somebody stated the criteria
 *      they used. A zero-star record ("no assertion criteria provided") is a claim with no shown work.
 *
 * Without 2 and 3, a single unreviewed submission at another allele of the same residue awarded Strong
 * pathogenic evidence. Records that fail 2 or 3 are still returned, marked `counted: false`, so the
 * reason PS1 was not applied can be shown instead of the criterion appearing or vanishing in silence.
 */
import { assertsPathogenic, classifyClinvar, clinvarReviewStars, type ClinvarStars } from "../../../src/shared/clinvarClassification.ts";

/** The least a record must be reviewed for PS1 to lean on it: one star, i.e. criteria were stated. */
const PS1_MIN_STARS = 1;

export interface Ps1Candidate {
  id: string;
  cleanTitle: string;
  entry: {
    germline_classification?: { description?: string; review_status?: string };
    variation_set?: Array<{ canonical_spdi?: string }>;
  };
}

/** What PS1 found at this residue: the strongest other record, and whether it qualifies. */
export interface Ps1Record {
  uid: string;
  classification: string;
  reviewStatus: string;
  stars: ClinvarStars;
  /** True only when every PS1 condition held. The criterion is recorded from this and nothing else. */
  counted: boolean;
  /** Plain-English reason it did not count. Empty when it did. */
  reason: string;
}

export interface Ps1Selection {
  /** The analysed allele's own coding notation, needed to prove "a different nucleotide change". */
  matchedCoding: string | null;
  matchedTranscript: { full: string; base: string } | null;
  matchedSpdis: string[];
  matchedId: string;
  codingOf: (title: string) => string | null;
  transcriptOf: (text: string) => { full: string; base: string } | null;
  spdisOf: (entry: Ps1Candidate["entry"]) => string[];
}

/**
 * True when `other` is provably a DIFFERENT nucleotide change from the analysed allele.
 *
 * Coding notations can only be compared on a shared, versioned transcript; otherwise two different
 * `c.` strings may name the same genomic change. Canonical GRCh38 SPDIs settle it independently when
 * both records carry them.
 */
function isDistinctAllele(other: Ps1Candidate, sel: Ps1Selection): boolean {
  const otherCoding = sel.codingOf(other.cleanTitle);
  if (!otherCoding || otherCoding === sel.matchedCoding) return false;
  const otherTranscript = sel.transcriptOf(other.cleanTitle);
  const sameTranscript = Boolean(
    sel.matchedTranscript && otherTranscript &&
    sel.matchedTranscript.full.includes(".") && sel.matchedTranscript.full === otherTranscript.full
  );
  const otherSpdis = sel.spdisOf(other.entry);
  const spdisConfirmDistinct = sel.matchedSpdis.length > 0 && otherSpdis.length > 0 &&
    !sel.matchedSpdis.some(s => otherSpdis.includes(s));
  return sameTranscript || spdisConfirmDistinct;
}

/** Strongest first: more stars wins, and an asserted Pathogenic beats a Likely pathogenic. */
function strength(record: Ps1Record): number {
  return record.stars * 2 + (assertsPathogenic(record.classification) ? 1 : 0);
}

function judge(candidate: Ps1Candidate): Ps1Record {
  const classification = candidate.entry.germline_classification?.description ?? "";
  const reviewStatus = candidate.entry.germline_classification?.review_status ?? "";
  const stars = clinvarReviewStars(reviewStatus);
  const established = assertsPathogenic(classification);
  const reason = !established
    ? `ClinVar classifies it "${classification || "without a germline classification"}", and PS1 needs a record established as Pathogenic`
    : stars < PS1_MIN_STARS
      ? `ClinVar shows it at ${stars} review stars ("${reviewStatus || "no review status"}"), so no assertion criteria were stated`
      : "";
  return { uid: candidate.id, classification, reviewStatus, stars, counted: reason === "", reason };
}

/**
 * The strongest other record at this residue, or null when there is none to speak of.
 *
 * Only records that are pathogenic-leaning at all are considered: a benign or uncertain record at the
 * same residue says nothing about PS1 and is not worth reporting as a near miss either.
 */
export function selectPs1Record(candidates: Ps1Candidate[], sel: Ps1Selection): Ps1Record | null {
  if (!sel.matchedCoding) return null;
  const considered = candidates
    .filter(c => c.id !== sel.matchedId)
    .filter(c => classifyClinvar(c.entry.germline_classification?.description) === "plp")
    .filter(c => isDistinctAllele(c, sel))
    .map(judge);
  if (considered.length === 0) return null;
  return considered.reduce((best, next) => (strength(next) > strength(best) ? next : best));
}
