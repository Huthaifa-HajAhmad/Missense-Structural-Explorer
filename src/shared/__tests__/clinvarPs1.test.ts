import { describe, expect, it } from "vitest";
import { recordsUnverifiedPs1 } from "../clinvarPs1";

describe("recordsUnverifiedPs1 — saved-analysis staleness guard", () => {
  it("flags a saved unresolved protein-only analysis carrying PS1 as stale", () => {
    const savedK132N = {
      metadata: { variant: "p.Lys132Asn" },
      clinvar: { hasOtherPathogenicVariantSameAA: true },
      predictorData: { gnomadVariantId: null, gnomadVariantAssembly: null, locusResolution: { failureKind: "multiple-candidates" } },
      ruleBasedInsights: { acmgCriteria: [{ code: "PS1" }, { code: "PP3_Moderate" }] },
    };
    expect(recordsUnverifiedPs1(savedK132N)).toBe(true);
  });

  it("accepts a saved analysis with a verified GRCh38 allele or explicit coding notation", () => {
    /*
     * `otherSameAaRecord` is what a current run writes beside a recorded PS1: the one ClinVar record
     * the criterion rests on. These two fixtures had no such field, because none existed when they
     * were written — a shape no run produces today, and one the guard below now reads as stale. It is
     * supplied here so this test keeps testing the half it is about, the verified allele.
     */
    const record = { otherSameAaRecord: { counted: true } };
    const verifiedGrch38 = {
      metadata: { variant: "p.Lys132Asn" },
      clinvar: { hasOtherPathogenicVariantSameAA: true, ...record },
      predictorData: { gnomadVariantId: "17-7675216-C-G", gnomadVariantAssembly: "GRCh38", locusResolution: { failureKind: null } },
      ruleBasedInsights: { acmgCriteria: [{ code: "PS1" }] },
    };
    expect(recordsUnverifiedPs1(verifiedGrch38)).toBe(false);

    const explicitCoding = {
      metadata: { variant: "p.Lys132Asn", originalNotation: "NM_000546.6:c.396G>C" },
      clinvar: { hasOtherPathogenicVariantSameAA: true, ...record },
      predictorData: { gnomadVariantId: null, gnomadVariantAssembly: null },
      ruleBasedInsights: { acmgCriteria: [{ code: "PS1" }] },
    };
    expect(recordsUnverifiedPs1(explicitCoding)).toBe(false);
  });

  /**
   * The second thing a saved PS1 must prove, added with the review-star requirement.
   *
   * The old rule counted any record at the residue containing the word "pathogenic", a single
   * zero-star "Likely pathogenic" submission included. An analysis saved then names no record, and
   * nothing saved says whether the record it used would still qualify — so ClinVar is read again once.
   */
  it("flags a saved analysis that records PS1 without naming the record it rests on", () => {
    const scoredByTheOldRule = {
      metadata: { variant: "p.Arg408Trp", originalNotation: "NM_000277.3:c.1222C>T" },
      clinvar: { hasOtherPathogenicVariantSameAA: true },
      predictorData: { gnomadVariantId: "12-102852888-G-A", gnomadVariantAssembly: "GRCh38", locusResolution: { failureKind: null } },
      ruleBasedInsights: { acmgCriteria: [{ code: "PS1" }] },
    };
    expect(recordsUnverifiedPs1(scoredByTheOldRule)).toBe(true);
  });

  it("ignores saved analyses that do not record PS1", () => {
    expect(recordsUnverifiedPs1({
      metadata: { variant: "p.Lys132Asn" },
      clinvar: { hasOtherPathogenicVariantSameAA: false },
      ruleBasedInsights: { acmgCriteria: [{ code: "PP3_Moderate" }] },
    })).toBe(false);
  });

  it("flags saved PS1 recorded on ineligible non-missense, initiator, or synonymous variants (#353)", () => {
    for (const variant of ["p.Tyr457Ter", "p.(Tyr457Ter)", "p.Met1Val", "NP_000133.1:p.Met1Val", "p.Leu5Leu"]) {
      expect(recordsUnverifiedPs1({
        metadata: { variant },
        clinvar: { hasOtherPathogenicVariantSameAA: true, otherSameAaRecord: { counted: true } },
        predictorData: { gnomadVariantId: "12-102852888-G-A", gnomadVariantAssembly: "GRCh38", locusResolution: { failureKind: null } },
        ruleBasedInsights: { acmgCriteria: [{ code: "PS1" }] },
      }), variant).toBe(true);
    }
    for (const variant of [
      "p.(Gly380Arg)",
      "NP_000133.1:p.Gly380Arg",
      "ENSP00000418960.2:p.(Gly380Arg)",
      "NM_000142.5(FGFR3):c.1138G>A (p.(Gly380Arg))",
    ]) {
      expect(recordsUnverifiedPs1({
        metadata: { variant },
        clinvar: { hasOtherPathogenicVariantSameAA: true, otherSameAaRecord: { counted: true } },
        predictorData: { gnomadVariantId: "4-1804392-G-A", gnomadVariantAssembly: "GRCh38", locusResolution: { failureKind: null } },
        ruleBasedInsights: { acmgCriteria: [{ code: "PS1" }] },
      }), variant).toBe(false);
    }
  });
});
