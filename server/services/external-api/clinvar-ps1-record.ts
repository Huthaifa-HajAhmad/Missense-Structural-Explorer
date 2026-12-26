/**
 * clinvar-ps1-record.ts — which ClinVar record, if any, supports PS1.
 *
 * PS1 reads: "the same amino acid change as a variant already ESTABLISHED as pathogenic, reached by a
 * different nucleotide change" (Richards et al. 2015). Four things must hold, and the old rule checked
 * only the first:
 *
 *   1. a DIFFERENT nucleotide change from the one being analysed, proven rather than assumed;
 *   2. the record asserts **Pathogenic**, not merely "Likely pathogenic", which is by definition not
 *      established;
 *   3. the assertion is not qualified as **low penetrance** or as a **risk allele**. A low-penetrance
 *      allele does cause disease, but many carriers never develop it; a risk allele only raises
 *      susceptibility. Either way the variant being analysed does not inherit that weaker claim, so it
 *      is not what PS1's Strong weight was written for;
 *   4. the record carries at least **one ClinVar review star**, meaning somebody stated the criteria
 *      they used. A zero-star record ("no assertion criteria provided") is a claim with no shown work.
 *
 * Without 2 to 4, a single unreviewed submission at another allele of the same residue awarded Strong
 * pathogenic evidence. Records that fail 2, 3 or 4 are still returned, marked `counted: false`, so the
 * reason PS1 was not applied can be shown instead of the criterion appearing or vanishing in silence.
 *
 * The caller in `clinvar.ts` has already narrowed the candidates to the same amino acid change; this
 * module never checks the protein change itself.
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
 * Canonical GRCh38 SPDIs are the strongest evidence there is, because they survive every difference in
 * how a change is written. So when both records carry them, they DECIDE — they are not merely one way
 * of confirming distinctness. The two used to be combined with "or", which let differing coding text
 * win an argument the coordinates had already settled: a ClinVar haplotype lists the coordinates of
 * every variant it contains, so GJB2 `c.[101T>C;550C>T]` lists the queried `c.101T>C` among its own.
 * It does not replace that allele, it contains it, yet its coding text differs and so it was accepted
 * as a second route to the same amino acid change.
 *
 * Note that it is an IDENTICAL coordinate that disqualifies, not an overlapping one. RET `c.1900T>C`
 * and `c.1899_1900delinsTC` touch the same nucleotide but spell out different reference and alternate
 * sequences; they are genuinely different alleles and must still qualify.
 *
 * Without coordinates on both sides, a shared and versioned transcript is the only remaining proof:
 * otherwise two different `c.` strings may still name the same genomic change.
 */
function isDistinctAllele(other: Ps1Candidate, sel: Ps1Selection): boolean {
  const otherCoding = sel.codingOf(other.cleanTitle);
  if (!otherCoding || otherCoding === sel.matchedCoding) return false;
  const otherSpdis = sel.spdisOf(other.entry);
  if (sel.matchedSpdis.length > 0 && otherSpdis.length > 0) {
    return !sel.matchedSpdis.some(s => otherSpdis.includes(s));
  }
  const otherTranscript = sel.transcriptOf(other.cleanTitle);
  return Boolean(
    sel.matchedTranscript && otherTranscript &&
    sel.matchedTranscript.full.includes(".") && sel.matchedTranscript.full === otherTranscript.full
  );
}

/**
 * Strongest first.
 *
 * A record that qualifies always outranks one that does not, however well reviewed the other is.
 * Ranking by stars alone let a two-star "Likely pathogenic" beat a one-star "Pathogenic", so PS1 was
 * withheld while the evidence for it sat in the same list. Among records that are all near misses, more
 * stars wins, and an asserted Pathogenic beats a Likely pathogenic, so the note names the closest one.
 */
function strength(record: Ps1Record): number {
  return (record.counted ? 100 : 0) + record.stars * 2 + (assertsPathogenic(record.classification) ? 1 : 0);
}

function judge(candidate: Ps1Candidate): Ps1Record {
  const classification = candidate.entry.germline_classification?.description ?? "";
  const reviewStatus = candidate.entry.germline_classification?.review_status ?? "";
  const stars = clinvarReviewStars(reviewStatus);
  // ClinVar qualifiers that describe a weaker claim than the established-pathogenic one PS1 rests on.
  // Both are matched as a PHRASE, not a whole string, because ClinVar aggregates them in several
  // spellings — "Pathogenic, low penetrance", "Pathogenic/Pathogenic, low penetrance" and
  // "Pathogenic/Likely pathogenic/Pathogenic, low penetrance" all carry a plain Pathogenic assertion
  // alongside the qualifier, and the owner's decision refuses the qualifier wherever it appears.
  const weaker = /low[\s-]+penetrance/i.test(classification)
    ? "a low-penetrance allele is a different clinical claim from the one PS1 rests on"
    : /risk\s+allele/i.test(classification)
      ? "a risk allele raises susceptibility rather than establishing the change as causative"
      : null;
  const reason = !assertsPathogenic(classification)
    ? `ClinVar classifies it "${classification || "without a germline classification"}", and PS1 needs a record established as Pathogenic`
    : weaker
      ? `ClinVar classifies it "${classification}", and ${weaker}`
      : stars < PS1_MIN_STARS
        // Zero stars means either that nobody stated their criteria or that ClinVar used a phrase the
        // star table does not know, so the reason quotes the status rather than asserting which it was.
        ? `ClinVar shows it at ${stars} review stars, its review status being "${reviewStatus || "(none given)"}", and PS1 needs at least one`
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
