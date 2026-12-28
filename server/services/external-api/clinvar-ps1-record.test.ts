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

  /**
   * A ClinVar haplotype lists the coordinates of every variant it contains. GJB2 c.[101T>C;550C>T]
   * therefore lists the queried c.101T>C among its own, so it does not replace that allele — it
   * contains it, alongside a second change on the same chromosome. Its pathogenicity cannot be
   * attributed to one component, and it is certainly not a second molecular route to the same amino
   * acid change. The coding text differs, which the transcript comparison used to accept as proof.
   *
   * Real records, verified live: 17000 is c.101T>C (Pathogenic, 3 stars) and 3338645 is the haplotype
   * (Pathogenic, 1 star). Today the caller drops the haplotype before selection, because its title
   * carries no `p.` notation — but that is incidental, not a guard, so the selector refuses it itself.
   */
  const gjb2: Ps1Selection = {
    matchedCoding: "c.101t>c",
    matchedTranscript: { full: "NM_004004.6", base: "NM_004004" },
    matchedSpdis: ["NC_000013.11:20189480:A:G"],
    matchedId: "17000",
    codingOf: coding,
    transcriptOf: transcript,
    spdisOf: spdis,
  };

  it("refuses a haplotype that contains the analysed allele", () => {
    const haplotype: Ps1Candidate = {
      id: "3338645",
      cleanTitle: "NM_004004.6(GJB2):c.[101T>C;550C>T]",
      entry: {
        germline_classification: { description: "Pathogenic", review_status: "criteria provided, single submitter" },
        variation_set: [
          { canonical_spdi: "NC_000013.11:20189480:A:G" },
          { canonical_spdi: "NC_000013.11:20189031:G:A" },
        ],
      },
    };
    expect(selectPs1Record([haplotype], gjb2), "the analysed allele is one of its own coordinates").toBeNull();
  });

  it("refuses a shared coordinate wherever it sits in the other record's list", () => {
    const reversed: Ps1Candidate = {
      id: "3338645",
      cleanTitle: "NM_004004.6(GJB2):c.[550C>T;101T>C]",
      entry: {
        germline_classification: { description: "Pathogenic", review_status: "practice guideline" },
        variation_set: [
          { canonical_spdi: "NC_000013.11:20189031:G:A" },
          { canonical_spdi: "NC_000013.11:20189480:A:G" },
        ],
      },
    };
    expect(selectPs1Record([reversed], gjb2)).toBeNull();
  });

  /**
   * RET p.Cys634Arg is the case a cruder rule would break. Records 13917 (c.1900T>C) and 2779200
   * (c.1899_1900delinsTC) overlap at the same nucleotide, but their reference and alternate sequences
   * differ, so they are genuinely different alleles and must still qualify. Refusing overlapping
   * positions, rather than identical coordinates, would have discarded this pair.
   */
  it("keeps a genuinely different allele whose coordinates overlap but do not match", () => {
    const ret: Ps1Selection = {
      ...gjb2,
      matchedCoding: "c.1900t>c",
      matchedTranscript: { full: "NM_020975.6", base: "NM_020975" },
      matchedSpdis: ["NC_000010.11:43114499:T:C"],
      matchedId: "13917",
    };
    const delins: Ps1Candidate = {
      id: "2779200",
      cleanTitle: "NM_020975.6(RET):c.1899_1900delinsTC (p.Cys634Arg)",
      entry: {
        germline_classification: { description: "Pathogenic", review_status: "criteria provided, single submitter" },
        variation_set: [{ canonical_spdi: "NC_000010.11:43114498:CT:TC" }],
      },
    };
    expect(selectPs1Record([delins], ret)?.counted).toBe(true);
  });

  /**
   * A risk allele raises susceptibility rather than establishing the change as causative — the same
   * kind of weaker claim as low penetrance. Owner's decision: show it, do not count it.
   */
  it("refuses a record aggregated with a risk-allele assertion", () => {
    const found = selectPs1Record([other("a", "Pathogenic/Likely risk allele", "criteria provided, multiple submitters, no conflicts")], selection);
    expect(found?.counted).toBe(false);
    expect(found?.reason).toMatch(/risk allele/i);
  });

  it("refuses the hyphenated spelling of low penetrance too", () => {
    const found = selectPs1Record([other("a", "Pathogenic, low-penetrance", "practice guideline")], selection);
    expect(found?.counted, "ClinVar writes it with a space today, but the phrase is what matters").toBe(false);
  });

  /**
   * When no record qualifies, the note names the closest near miss. With equal stars the Pathogenic
   * assertion is what separates them; without that tie-breaker the first record seen would win.
   */
  it("names the Pathogenic near miss over an equally reviewed Likely pathogenic one", () => {
    const found = selectPs1Record([
      other("likely", "Likely pathogenic", "criteria provided, multiple submitters, no conflicts"),
      other("lowpen", "Pathogenic, low penetrance", "criteria provided, multiple submitters, no conflicts"),
    ], selection);
    expect(found?.uid, "both are 2 stars, so the Pathogenic assertion decides").toBe("lowpen");
    expect(found?.counted).toBe(false);
  });

  it("ignores benign, uncertain and conflicting records at the residue", () => {
    const found = selectPs1Record([
      other("b", "Benign", "practice guideline"),
      other("u", "Uncertain significance", "reviewed by expert panel"),
      other("c", "Conflicting classifications of pathogenicity", "criteria provided, conflicting classifications"),
    ], selection);
    expect(found, "none of these says anything about PS1").toBeNull();
  });

  it("finds nothing when the analysed allele has no coding notation and no SPDI to compare", () => {
    const found = selectPs1Record(
      [other("a", "Pathogenic", "practice guideline")],
      { ...selection, matchedCoding: null, matchedSpdis: [] },
    );
    expect(found, "without a proven allele, 'a different nucleotide change' cannot be established").toBeNull();
  });

  it("supports novel alleles with matchedId: null and compares trimmed multi-base SPDIs without requiring coding text (#342)", () => {
    // Identical after stripping shared trailing AA padding: must refuse.
    const paddedSame: Ps1Candidate = {
      id: "pad-same",
      cleanTitle: "no coding string",
      entry: {
        germline_classification: { description: "Pathogenic", review_status: "practice guideline" },
        variation_set: [{ canonical_spdi: "NC_000011.10:100:CAA:AAA" }],
      },
    };
    expect(selectPs1Record([paddedSame], {
      ...selection,
      matchedId: null,
      matchedCoding: null,
      matchedTranscript: null,
      matchedSpdis: ["NC_000011.10:100:C:A"],
    })).toBeNull();

    // Distinct overlapping MNV without coding strings on either side: must count.
    const distinctMnv: Ps1Candidate = {
      id: "mnv-diff",
      cleanTitle: "no coding string",
      entry: {
        germline_classification: { description: "Pathogenic", review_status: "criteria provided, multiple submitters, no conflicts" },
        variation_set: [{ canonical_spdi: "NC_000011.10:100:GT:TC" }],
      },
    };
    const found = selectPs1Record([distinctMnv], {
      ...selection,
      matchedId: null,
      matchedCoding: null,
      matchedTranscript: null,
      matchedSpdis: ["NC_000011.10:101:T:C"],
    });
    expect(found?.counted).toBe(true);
    expect(found?.uid).toBe("mnv-diff");
  });

  it("enforces unambiguous distinctness for transcript-only complex replacements (#342)", () => {
    const hrasSel: Ps1Selection = {
      ...selection,
      matchedId: null,
      matchedTranscript: { full: "NM_005343.4", base: "NM_005343" },
      matchedSpdis: [],
      matchedCoding: "c.64_66delinsaaa",
    };
    const hrasRef = (cdna: string): Ps1Candidate => ({
      id: "12609",
      cleanTitle: `NM_005343.4(HRAS):${cdna} (p.Gln22Lys)`,
      entry: { germline_classification: { description: "Pathogenic/Likely pathogenic", review_status: "criteria provided, multiple submitters, no conflicts" } },
    });

    // Blind delins putting A at c.64 cannot be proven distinct from c.64C>A without reference codon or SPDI.
    expect(selectPs1Record([hrasRef("c.64C>A")], hrasSel)).toBeNull();
    // Blind delins putting T at c.64 is unambiguously distinct from c.64C>A.
    expect(selectPs1Record([hrasRef("c.64C>A")], { ...hrasSel, matchedCoding: "c.64_66delinstta" })?.counted).toBe(true);
    // Explicit del<REF>ins<ALT> trimmed: delCAGinsAAA differs from c.64C>A; delCAAinsAAA equals c.64C>A.
    expect(selectPs1Record([hrasRef("c.64C>A")], { ...hrasSel, matchedCoding: "c.64_66delcaginsaaa" })?.counted).toBe(true);
    expect(selectPs1Record([hrasRef("c.64C>A")], { ...hrasSel, matchedCoding: "c.64_66delcaainsaaa" })).toBeNull();
  });

  it.each([
    "Haplotype",
    "genotype",
    "compound heterozygote",
    "diplotype",
    "phase unknown",
    "distinct chromosomes",
    "complex",
  ])("refuses combination/unknown obj_type %s before judge even with an ordinary substitution title (#354)", (objType) => {
    const combo: Ps1Candidate = {
      id: "combo-1",
      cleanTitle: "NM_000142.5(FGFR3):c.1138G>C (p.Gly380Arg)",
      entry: {
        obj_type: objType,
        germline_classification: { description: "Pathogenic", review_status: "reviewed by expert panel" },
      },
    };
    expect(selectPs1Record([combo], selection)).toBeNull();

    const nearMiss = other("single-near-miss", "Pathogenic", "no assertion criteria provided");
    expect(selectPs1Record([combo, nearMiss], selection)?.uid).toBe("single-near-miss");
  });

  it("refuses candidates with multiple variation_set entries and accepts valid single-allele obj_types (#354)", () => {
    const multiSet: Ps1Candidate = {
      id: "multi",
      cleanTitle: "NM_000142.5(FGFR3):c.1138G>C (p.Gly380Arg)",
      entry: {
        obj_type: "single nucleotide variant",
        variation_set: [
          { canonical_spdi: "NC_000004.12:1804391:G:C" },
          { canonical_spdi: "NC_000004.12:1804392:T:A" },
        ],
        germline_classification: { description: "Pathogenic", review_status: "reviewed by expert panel" },
      },
    };
    expect(selectPs1Record([multiSet], selection)).toBeNull();

    for (const objType of ["single nucleotide variant", "delins", "indel"]) {
      const valid: Ps1Candidate = {
        id: `valid-${objType}`,
        cleanTitle: "NM_000142.5(FGFR3):c.1138G>C (p.Gly380Arg)",
        entry: {
          obj_type: objType,
          germline_classification: { description: "Pathogenic", review_status: "criteria provided, single submitter" },
        },
      };
      expect(selectPs1Record([valid], selection)?.counted, objType).toBe(true);
    }
  });

  it("ignores GRCh37 RefSeq SPDIs, length-changing transcript delins, and no-op SNVs, and tolerates obj_type: null (#342, #354)", () => {
    // GRCh37 RefSeq accession NC_000011.9 must never compare against GRCh38 NC_000011.10.
    const grch37: Ps1Candidate = {
      id: "grch37",
      cleanTitle: "no coding string",
      entry: {
        obj_type: null,
        germline_classification: { description: "Pathogenic", review_status: "practice guideline" },
        variation_set: [{ canonical_spdi: "NC_000011.9:100:G:C" }],
      },
    };
    expect(selectPs1Record([grch37], {
      ...selection,
      matchedId: null,
      matchedCoding: null,
      matchedTranscript: null,
      matchedSpdis: ["NC_000011.10:100:G:A"],
    })).toBeNull();

    // Length-changing transcript-only delins may represent the same repeat-shifted indel.
    const lenChangeSel: Ps1Selection = {
      ...selection,
      matchedId: null,
      matchedSpdis: [],
      matchedTranscript: { full: "NM_005343.4", base: "NM_005343" },
      matchedCoding: "c.61_62delcainscagca",
    };
    const shiftedIndel: Ps1Candidate = {
      id: "shifted",
      cleanTitle: "NM_005343.4(HRAS):c.64_65delCAinsCAGCA (p.Gln22Arg)",
      entry: { germline_classification: { description: "Pathogenic", review_status: "practice guideline" } },
    };
    expect(selectPs1Record([shiftedIndel], lenChangeSel)).toBeNull();

    // No-op SNV is rejected.
    const noop: Ps1Candidate = {
      id: "noop",
      cleanTitle: "NM_005343.4(HRAS):c.64C>C (p.Gln22Gln)",
      entry: { germline_classification: { description: "Pathogenic", review_status: "practice guideline" } },
    };
    expect(selectPs1Record([noop], { ...lenChangeSel, matchedCoding: "c.64c>a" })).toBeNull();

    // `obj_type: null` with empty variation_set is treated as absent (not a crash/error).
    const nullObjType: Ps1Candidate = {
      id: "null-obj",
      cleanTitle: "NM_000142.5(FGFR3):c.1138G>C (p.Gly380Arg)",
      entry: {
        obj_type: null,
        germline_classification: { description: "Pathogenic", review_status: "criteria provided, single submitter" },
      },
    };
    expect(selectPs1Record([nullObjType], selection)?.counted).toBe(true);
  });
});
