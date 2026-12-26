import { describe, it, expect } from "vitest";
import { selectPs1Record, type Ps1Candidate, type Ps1Selection } from "./clinvar-ps1-record.ts";

/**
 * The overcall this rule exists to stop, and the undercall it must not cause.
 *
 * The worked example is FGFR3 p.Gly380Arg, the achondroplasia variant and a genuine PS1 pair: the
 * glycine codon GGG reaches arginine either as c.1138G>A (AGG) or as c.1138G>C (CGG), so each of the
 * two alleles is "the same amino acid change reached by a different nucleotide change" with respect to
 * the other. Both are in ClinVar.
 *
 * Every candidate below has ALREADY been filtered to the same protein change by the caller in
 * `clinvar.ts`; this module never checks the protein change itself. Its job is the rest of PS1: that
 * the nucleotide change really is a different one, and that the record is established enough to lean on.
 *
 * The old rule counted any record whose text contained "pathogenic" — including a lone "Likely
 * pathogenic" submission at ClinVar's zero-star tier, "no assertion criteria provided". That awarded
 * PS1, which is Strong pathogenic evidence, from one unreviewed opinion.
 */
const coding = (title: string) => title.match(/(c\.[^\s()]+)/i)?.[1]?.toLowerCase() ?? null;
const transcript = (text: string) => {
  const m = text.match(/\b((?:NM|XM|ENST)_?\d+(?:\.\d+)?)\b/i);
  if (!m) return null;
  const full = m[1].toUpperCase();
  return { full, base: full.replace(/\.\d+$/, "") };
};
const spdis = (entry: Ps1Candidate["entry"]) =>
  (entry.variation_set ?? []).map(v => v.canonical_spdi?.trim().toUpperCase()).filter((s): s is string => Boolean(s));

/** The analysed allele: NM_000142.5:c.1138G>A, the record PS1 compares everything against. */
const selection: Ps1Selection = {
  matchedCoding: "c.1138g>a",
  matchedTranscript: { full: "NM_000142.5", base: "NM_000142" },
  matchedSpdis: ["NC_000004.12:1804391:G:A"],
  matchedId: "mine",
  codingOf: coding,
  transcriptOf: transcript,
  spdisOf: spdis,
};

/** The other route to the same amino acid change, on the same versioned transcript. */
const other = (id: string, description: string, review_status: string): Ps1Candidate => ({
  id,
  cleanTitle: `NM_000142.5(FGFR3):c.1138G>C (p.Gly380Arg)`,
  entry: { germline_classification: { description, review_status } },
});

describe("selectPs1Record", () => {
  it("counts a Pathogenic record with stated criteria", () => {
    const found = selectPs1Record([other("a", "Pathogenic", "criteria provided, multiple submitters, no conflicts")], selection);
    expect(found?.counted).toBe(true);
    expect(found?.stars).toBe(2);
    expect(found?.reason).toBe("");
  });

  it("refuses a zero-star record and says why", () => {
    const found = selectPs1Record([other("a", "Pathogenic", "no assertion criteria provided")], selection);
    expect(found?.counted, "nobody stated how they decided").toBe(false);
    expect(found?.reason).toMatch(/0 review stars/);
    expect(found?.uid, "it is still reported, as context").toBe("a");
  });

  it("refuses a record that is only Likely pathogenic, however well reviewed", () => {
    const found = selectPs1Record([other("a", "Likely pathogenic", "reviewed by expert panel")], selection);
    expect(found?.counted, "likely pathogenic is by definition not established").toBe(false);
    expect(found?.reason).toMatch(/established as Pathogenic/);
    expect(found?.stars, "the stars are real and are still reported").toBe(3);
  });

  it("counts an aggregate that carries a Pathogenic assertion", () => {
    const found = selectPs1Record([other("a", "Pathogenic/Likely pathogenic", "criteria provided, single submitter")], selection);
    expect(found?.counted).toBe(true);
  });

  /**
   * A low-penetrance allele does cause disease, but many carriers never develop it. That is a
   * materially different clinical claim from the one PS1 rests on, and the variant being analysed does
   * not inherit the other variant's penetrance. Owner's decision: show it, do not count it.
   */
  it("refuses a low-penetrance Pathogenic record, however well reviewed", () => {
    const found = selectPs1Record([other("a", "Pathogenic, low penetrance", "reviewed by expert panel")], selection);
    expect(found?.counted, "Strong evidence must not come from a reduced-penetrance claim").toBe(false);
    expect(found?.reason).toMatch(/low[- ]penetrance/i);
    expect(found?.uid, "it is still reported, as context").toBe("a");
  });

  it("refuses the mixed low-penetrance spellings ClinVar also uses", () => {
    const found = selectPs1Record(
      [other("a", "Likely pathogenic/Pathogenic, low penetrance", "criteria provided, multiple submitters, no conflicts")],
      selection,
    );
    expect(found?.counted).toBe(false);
    expect(found?.reason).toMatch(/low[- ]penetrance/i);
  });

  it("prefers the strongest record when several are at the residue", () => {
    const found = selectPs1Record([
      other("weak", "Likely pathogenic", "no assertion criteria provided"),
      other("strong", "Pathogenic", "reviewed by expert panel"),
      other("middling", "Pathogenic", "criteria provided, single submitter"),
    ], selection);
    expect(found?.uid).toBe("strong");
    expect(found?.counted).toBe(true);
  });

  /**
   * The bug this guards: ranking by stars alone let a better-reviewed record that cannot support PS1
   * outrank a qualifying one, so PS1 was withheld although the evidence for it was sitting in the same
   * list. Three real queries lost PS1 this way (ATP7B c.3282C>A, BRCA1 c.5523T>A, MFN2 c.720C>A).
   */
  it("prefers a qualifying record over a better-reviewed one that cannot support PS1", () => {
    const found = selectPs1Record([
      other("panel-likely", "Likely pathogenic", "reviewed by expert panel"),
      other("multi-likely", "Likely pathogenic", "criteria provided, multiple submitters, no conflicts"),
      other("qualifies", "Pathogenic", "criteria provided, single submitter"),
    ], selection);
    expect(found?.uid, "a one-star Pathogenic still establishes what PS1 needs").toBe("qualifies");
    expect(found?.counted).toBe(true);
  });

  it("reports the strongest near miss when none qualifies, not the first seen", () => {
    const found = selectPs1Record([
      other("zero", "Pathogenic", "no assertion criteria provided"),
      other("panel", "Likely pathogenic", "reviewed by expert panel"),
    ], selection);
    expect(found?.uid).toBe("panel");
    expect(found?.counted).toBe(false);
  });

  it("ignores the analysed allele's own record", () => {
    const mine = other("mine", "Pathogenic", "practice guideline");
    expect(selectPs1Record([mine], selection)).toBeNull();
  });

  it("ignores a record at the same nucleotide change, because PS1 needs a different one", () => {
    const same: Ps1Candidate = {
      id: "same",
      cleanTitle: "NM_000142.5(FGFR3):c.1138G>A (p.Gly380Arg)",
      entry: { germline_classification: { description: "Pathogenic", review_status: "practice guideline" } },
    };
    expect(selectPs1Record([same], selection)).toBeNull();
  });

  it("ignores a record whose transcript version cannot be compared and whose SPDI does not settle it", () => {
    const unversioned: Ps1Candidate = {
      id: "unversioned",
      cleanTitle: "NM_000142(FGFR3):c.1138G>C (p.Gly380Arg)",
      entry: { germline_classification: { description: "Pathogenic", review_status: "practice guideline" } },
    };
    expect(selectPs1Record([unversioned], selection)).toBeNull();
  });

  it("accepts a record on another transcript when the genomic SPDIs prove the alleles differ", () => {
    const bySpdi: Ps1Candidate = {
      id: "spdi",
      cleanTitle: "NM_999999.1(FGFR3):c.9999G>C (p.Gly380Arg)",
      entry: {
        germline_classification: { description: "Pathogenic", review_status: "criteria provided, single submitter" },
        variation_set: [{ canonical_spdi: "NC_000004.12:1804391:G:C" }],
      },
    };
    expect(selectPs1Record([bySpdi], selection)?.counted).toBe(true);
  });

  it("ignores benign, uncertain and conflicting records at the residue", () => {
    const found = selectPs1Record([
      other("b", "Benign", "practice guideline"),
      other("u", "Uncertain significance", "reviewed by expert panel"),
      other("c", "Conflicting classifications of pathogenicity", "criteria provided, conflicting classifications"),
    ], selection);
    expect(found, "none of these says anything about PS1").toBeNull();
  });

  it("finds nothing when the analysed allele has no coding notation to compare", () => {
    const found = selectPs1Record(
      [other("a", "Pathogenic", "practice guideline")],
      { ...selection, matchedCoding: null },
    );
    expect(found, "without a proven allele, 'a different nucleotide change' cannot be established").toBeNull();
  });
});
