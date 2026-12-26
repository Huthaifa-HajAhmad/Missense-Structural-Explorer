import { describe, it, expect } from "vitest";
import { selectPs1Record, type Ps1Candidate, type Ps1Selection } from "./clinvar-ps1-record.ts";

/**
 * The overcall this rule exists to stop.
 *
 * PAH p.Arg408Trp is a textbook pathogenic variant, so ClinVar carries several records at residue 408.
 * The old rule counted any of them whose text contained "pathogenic" — including a lone "Likely
 * pathogenic" submission with no stated criteria, ClinVar's zero-star tier. That awarded PS1, which is
 * Strong pathogenic evidence, from one unreviewed opinion.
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

/** The analysed allele: NM_000277.3:c.1222C>T, the record PS1 compares everything against. */
const selection: Ps1Selection = {
  matchedCoding: "c.1222c>t",
  matchedTranscript: { full: "NM_000277.3", base: "NM_000277" },
  matchedSpdis: ["NC_000012.12:102852888:G:A"],
  matchedId: "mine",
  codingOf: coding,
  transcriptOf: transcript,
  spdisOf: spdis,
};

/** Another allele at the same residue, on the same versioned transcript. */
const other = (id: string, description: string, review_status: string): Ps1Candidate => ({
  id,
  cleanTitle: `NM_000277.3(PAH):c.1222C>A (p.Arg408Ser)`,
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

  it("prefers the strongest record when several are at the residue", () => {
    const found = selectPs1Record([
      other("weak", "Likely pathogenic", "no assertion criteria provided"),
      other("strong", "Pathogenic", "reviewed by expert panel"),
      other("middling", "Pathogenic", "criteria provided, single submitter"),
    ], selection);
    expect(found?.uid).toBe("strong");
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
      cleanTitle: "NM_000277.3(PAH):c.1222C>T (p.Arg408Trp)",
      entry: { germline_classification: { description: "Pathogenic", review_status: "practice guideline" } },
    };
    expect(selectPs1Record([same], selection)).toBeNull();
  });

  it("ignores a record whose transcript version cannot be compared and whose SPDI does not settle it", () => {
    const unversioned: Ps1Candidate = {
      id: "unversioned",
      cleanTitle: "NM_000277(PAH):c.1222C>A (p.Arg408Ser)",
      entry: { germline_classification: { description: "Pathogenic", review_status: "practice guideline" } },
    };
    expect(selectPs1Record([unversioned], selection)).toBeNull();
  });

  it("accepts a record on another transcript when the genomic SPDIs prove the alleles differ", () => {
    const bySpdi: Ps1Candidate = {
      id: "spdi",
      cleanTitle: "NM_999999.1(PAH):c.9999C>A (p.Arg408Ser)",
      entry: {
        germline_classification: { description: "Pathogenic", review_status: "criteria provided, single submitter" },
        variation_set: [{ canonical_spdi: "NC_000012.12:102852888:G:T" }],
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
