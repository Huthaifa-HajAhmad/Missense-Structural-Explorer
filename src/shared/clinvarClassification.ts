/**
 * clinvarClassification.ts — one reading of a ClinVar germline classification string.
 *
 * A substring test is wrong here: `"Conflicting interpretations of pathogenicity"` (and the newer
 * `"Conflicting classifications of pathogenicity"`) contains "pathogenic". A conflicting record is
 * uncertain evidence, so it is neither pathogenic nor benign for any criterion that reads ClinVar
 * (PS1, the conservative-weighting gate, the landscape context).
 */
export type ClinvarClass = "plp" | "blb" | "other";

export function classifyClinvar(significance: unknown): ClinvarClass {
  const s = String(significance ?? "").toLowerCase();
  if (s.includes("conflicting")) return "other";
  const path = s.includes("pathogenic");
  const benign = s.includes("benign");
  if (path && !benign) return "plp";
  if (benign && !path) return "blb";
  return "other";
}

/** ClinVar's review-status tiers, as the star count ClinVar itself shows beside a record. */
export type ClinvarStars = 0 | 1 | 2 | 3 | 4;

/**
 * Exactly the phrases ClinVar uses, newest wording first where it has changed one.
 *
 * Matched by prefix after trimming and lower-casing, because the field is free text and ClinVar has
 * appended qualifiers to it. Anything unrecognised scores 0: a record whose review we cannot read is
 * not a record we may lean on.
 */
const STAR_TIERS: ReadonlyArray<readonly [string, ClinvarStars]> = [
  ["practice guideline", 4],
  ["reviewed by expert panel", 3],
  ["criteria provided, multiple submitters", 2],
  ["criteria provided, conflicting", 1],
  ["criteria provided, single submitter", 1],
];

/**
 * How well reviewed a ClinVar record is, 0 to 4 stars.
 *
 * Zero means nobody stated how they decided ("no assertion criteria provided"), or the submission is
 * flagged, or ClinVar used a phrase this list does not know. A zero-star record is a claim without
 * shown work, which is why PS1 no longer counts one.
 */
export function clinvarReviewStars(reviewStatus: unknown): ClinvarStars {
  const s = String(reviewStatus ?? "").trim().toLowerCase();
  if (!s) return 0;
  return STAR_TIERS.find(([phrase]) => s.startsWith(phrase))?.[1] ?? 0;
}

/**
 * True when the record asserts Pathogenic, rather than only Likely pathogenic.
 *
 * ACMG's PS1 asks for a variant already ESTABLISHED as pathogenic. "Likely pathogenic" is by
 * definition not established, yet `classifyClinvar` puts both in the same `plp` bucket because the
 * landscape view and the weighting gate want them together. This separates them for PS1 alone.
 *
 * "Pathogenic/Likely pathogenic" passes: that aggregate means some submitters said Pathogenic, so an
 * established assertion is present. The test removes every "likely pathogenic" phrase first and then
 * asks whether a bare "pathogenic" survives.
 */
export function assertsPathogenic(significance: unknown): boolean {
  if (classifyClinvar(significance) !== "plp") return false;
  return String(significance ?? "").toLowerCase().replace(/likely\s+pathogenic/g, "").includes("pathogenic");
}
