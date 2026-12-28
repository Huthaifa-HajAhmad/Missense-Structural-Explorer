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

const STANDARD_20_AA_3_TO_1: Record<string, string> = {
  ala: "A", arg: "R", asn: "N", asp: "D", cys: "C",
  gln: "Q", glu: "E", gly: "G", his: "H", ile: "I",
  leu: "L", lys: "K", met: "M", phe: "F", pro: "P",
  ser: "S", thr: "T", trp: "W", tyr: "Y", val: "V",
};
const STANDARD_20_AA_SET = new Set("ACDEFGHIKLMNPQRSTVWY");

/**
 * Returns a plain-English refusal reason when `variantStr` is NOT an eligible non-initiator,
 * standard-20-amino-acid missense substitution for protein-based PS1 (#353), or `null` if eligible.
 */
export function describePs1ProteinIneligibility(variantStr: string | null | undefined): string | null {
  if (!variantStr || typeof variantStr !== "string") {
    return "PS1 requires a confirmed single-amino-acid missense substitution";
  }
  const trimmed = variantStr.trim();
  const parenProtein = /\((p\.(?:\([^()\s]+\)|[^()\s]+))\)\s*$/i.exec(trimmed);
  let token: string;
  if (parenProtein) {
    token = parenProtein[1];
  } else {
    const stripped = trimmed.replace(/^[^:\s]+:(?=p\.)/i, "");
    if (stripped.includes(":") || /^[cgnmr]\./i.test(stripped)) {
      return "PS1 requires a confirmed single-amino-acid missense substitution";
    }
    token = stripped;
  }
  const unwrapped = token.replace(/^p\.\(([^()]+)\)$/i, "p.$1");
  const clean = unwrapped.replace(/^p\./i, "").trim();
  if (!clean) return "PS1 requires a confirmed single-amino-acid missense substitution";

  if (/ext/i.test(clean) || /^(?:ter|\*)\d+/i.test(clean)) {
    return "PS1 applies only to missense substitutions, not stop-loss extensions";
  }
  if (/fs|ter|stop|\*/i.test(clean) || /^[a-z]\d+x$/i.test(clean)) {
    return "PS1 applies only to missense substitutions, not truncating or stop-gain variants";
  }
  if (/del|ins|dup/i.test(clean)) {
    return "PS1 applies only to single-amino-acid missense substitutions, not indels";
  }
  if (clean.includes("=")) {
    return "PS1 applies only to missense substitutions, not synonymous changes";
  }
  if (clean.includes("?")) {
    return "PS1 is not applied when the protein consequence is uncertain";
  }

  let wt: string | null = null;
  let posDigits: string | null = null;
  let mut: string | null = null;

  const match3 = /^([a-z]{3})(\d+)([a-z]{3})$/i.exec(clean);
  if (match3) {
    wt = STANDARD_20_AA_3_TO_1[match3[1].toLowerCase()] ?? null;
    posDigits = match3[2];
    mut = STANDARD_20_AA_3_TO_1[match3[3].toLowerCase()] ?? null;
  } else {
    const match1 = /^([a-z])(\d+)([a-z])$/i.exec(clean);
    if (match1) {
      const w = match1[1].toUpperCase();
      const m = match1[3].toUpperCase();
      wt = STANDARD_20_AA_SET.has(w) ? w : null;
      posDigits = match1[2];
      mut = STANDARD_20_AA_SET.has(m) ? m : null;
    }
  }

  if (!wt || !mut || !posDigits) {
    return "PS1 requires a confirmed single-amino-acid missense substitution between standard amino acids";
  }
  const pos = Number.parseInt(posDigits, 10);
  if (!Number.isInteger(pos) || pos < 1) {
    return "PS1 requires a positive residue position";
  }
  if (pos === 1) {
    return "PS1 is not applied at the translation initiation codon (position 1)";
  }
  if (wt === mut) {
    return "PS1 applies only to missense substitutions, not synonymous changes";
  }
  return null;
}

export function isEligiblePs1Missense(variantStr: string | null | undefined): boolean {
  return describePs1ProteinIneligibility(variantStr) === null;
}

export function recordsUnverifiedPs1(result: Ps1ResultLike | null | undefined): boolean {
  if (!result) return false;
  const hasPs1Code = Boolean(
    result.ruleBasedInsights?.acmgCriteria?.some(c => /^PS1(?:_|$)/i.test(c?.code ?? ""))
  );
  const hasFlag = result.clinvar?.hasOtherPathogenicVariantSameAA === true;
  if (!hasPs1Code && !hasFlag) return false;

  // Retire saved PS1 entries computed for non-missense, initiator, or synonymous changes (#353).
  if (result.metadata?.variant && describePs1ProteinIneligibility(result.metadata.variant) !== null) {
    return true;
  }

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
