/**
 * clinvarPs1.ts — shared staleness guard for saved analyses that recorded PS1 before the
 * verified-allele requirement landed (advisor re-review Finding #1).
 *
 * PS1 asserts a DIFFERENT nucleotide change causing the same amino acid change. A saved analysis
 * from an unresolved protein-only query (no verified GRCh38 allele and no explicit `c.` notation)
 * cannot establish that difference and must be recomputed once instead of served from cache.
 */

export interface Ps1ResultLike {
  metadata?: {
    variant?: string | null;
    originalNotation?: string | null;
  } | null;
  clinvar?: {
    hasOtherPathogenicVariantSameAA?: boolean | null;
    /** The record PS1 rests on. Absent on every analysis saved before the review-star requirement. */
    otherSameAaRecord?: { counted?: boolean | null } | null;
  } | null;
  predictorData?: {
    gnomadVariantId?: string | null;
    gnomadVariantAssembly?: string | null;
    locusResolution?: {
      failureKind?: string | null;
    } | null;
  } | null;
  ruleBasedInsights?: {
    acmgCriteria?: ReadonlyArray<{ code?: string | null }> | null;
  } | null;
}

const CODING_RE = /(?:^|[:(\s])c\.[^\s()]+/i;

export function recordsUnverifiedPs1(result: Ps1ResultLike | null | undefined): boolean {
  if (!result) return false;
  const hasPs1Code = Boolean(
    result.ruleBasedInsights?.acmgCriteria?.some(c => /^PS1(?:_|$)/i.test(c?.code ?? ""))
  );
  const hasFlag = result.clinvar?.hasOtherPathogenicVariantSameAA === true;
  if (!hasPs1Code && !hasFlag) return false;

  /**
   * PS1 now rests on one named ClinVar record that asserts Pathogenic and carries at least one review
   * star. An analysis that records PS1 without that record was scored by the old rule, which counted
   * any record containing the word "pathogenic" — a single zero-star "Likely pathogenic" submission
   * included. Nothing saved tells us whether THAT record would still qualify, so the only honest
   * answer is to read ClinVar again, once.
   */
  if (!result.clinvar?.otherSameAaRecord) return true;

  const hasVerifiedGrch38 = Boolean(
    result.predictorData?.gnomadVariantId &&
    result.predictorData.gnomadVariantAssembly === "GRCh38" &&
    !result.predictorData.locusResolution?.failureKind
  );
  if (hasVerifiedGrch38) return false;

  const hasExplicitCoding = Boolean(
    (result.metadata?.originalNotation && CODING_RE.test(result.metadata.originalNotation)) ||
    (result.metadata?.variant && CODING_RE.test(result.metadata.variant))
  );
  return !hasExplicitCoding;
}
