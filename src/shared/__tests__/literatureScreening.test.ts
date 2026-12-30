import { describe, expect, it, vi } from "vitest";
import { parseVariantForms, readMentions, type Citation } from "../literatureEvidence";
import {
  LEXICON_VERSION,
  MULTI_VARIANT_THRESHOLD,
  mechanismFit,
  screenPaper,
  whyRead,
} from "../literatureScreening";

const gene = "PAH";
const forms = parseVariantForms("p.Arg408Trp")!;

function citation(abstract: string, extra: Partial<Citation> = {}): Citation {
  return {
    id: "1", title: "PAH study", abstract, authors: "A Author", journal: "Journal", year: 2026, ...extra,
  };
}

function screen(abstract: string, extra: Partial<Citation> = {}) {
  const paper = citation(abstract, extra);
  return screenPaper({ citation: paper, gene, forms, mentions: readMentions(paper, gene, forms) });
}

describe("literature screening synthetic abstracts (proposal §0.3)", () => {
  it("A: puts a variant-anchored patient assay paper first and builds a quote-backed line", () => {
    const result = screen("A patient with PAH p.Arg408Trp had reduced enzyme activity in vitro.");
    expect(result.tier).toBe(1);
    expect(result.tags).toEqual(expect.arrayContaining([
      expect.objectContaining({ tag: "functional-assay", source: "sentence-anchor" }),
      expect.objectContaining({ tag: "clinical-case", source: "sentence-anchor" }),
    ]));
    expect(whyRead(result)).toContain("Variant-anchored");
  });

  it("quotes the observation that earned the tier, not a stronger-sourced tag that did not", () => {
    // A review that names the variant is tier 2 because it names the variant. Its review publication
    // type is a real tag but not the reason, so the line must quote the variant sentence.
    const result = screen("Reported variants include PAH p.Arg408Trp.", { publicationTypes: ["review-article"] });
    expect(result.tier).toBe(2);
    expect(whyRead(result)).toContain("p.Arg408Trp");
    expect(whyRead(result)).not.toContain("review-article");
  });

  it("B: rescues a different one-letter or three-letter substitution at the same residue", () => {
    expect(screen("PAH p.Arg408Gln retained 12% residual activity.").tags).toEqual(
      expect.arrayContaining([expect.objectContaining({ tag: "same-residue" })]),
    );
    expect(screen("PAH R408Q retained 12% residual activity.").tier).toBe(3);
  });

  it("C: keeps abstract-wide false friends out of the variant-anchored tier", () => {
    const result = screen("Patients with PAH variants were diagnosed. We separately measured activity of recombinant enzyme.");
    expect(result.tags.find(tag => tag.tag === "clinical-case")?.source).toBe("lexicon");
    expect(result.tags.find(tag => tag.tag === "functional-assay")?.source).toBe("lexicon");
    expect(result.tier).toBe(4);
  });

  it("D: identifies a variant named among many notations", () => {
    const variants = ["A1V", "C2D", "D3E", "E4F", "F5G", "G6H", "H7I", "I8K", "K9L", "L10M"];
    const result = screen(`PAH p.Arg408Trp was screened alongside ${variants.join(", ")} for activity.`);
    expect(MULTI_VARIANT_THRESHOLD).toBe(10);
    expect(result.tags).toEqual(expect.arrayContaining([expect.objectContaining({ tag: "multi-variant" })]));
    expect(result.tier).toBe(2);
  });

  it("E: compares only loss-of-function terms; gain-of-function is constraint-silent", () => {
    const loss = screen("PAH p.Arg408Trp causes loss-of-function.");
    expect(mechanismFit(loss.mechanismTerms, { pli: null, loeuf: 0.9, missense_z: null, oe_mis: null }))
      .toEqual({ state: "compared", flag: null });
    const gain = screen("PAH p.Arg408Trp causes gain-of-function.");
    expect(mechanismFit(gain.mechanismTerms, { pli: null, loeuf: 0.9, missense_z: null, oe_mis: null }))
      .toEqual({ state: "constraint-silent", flag: null });
    expect(mechanismFit(loss.mechanismTerms, null)).toEqual({ state: "unavailable", flag: null });
  });

  it("H: never infers unseen full text from an empty title/abstract check", () => {
    const result = screen("Aquaculture genome editing methods are reviewed.", { title: "Fish genome editing" });
    expect(result.tags.map(tag => tag.tag)).not.toContain("full-text-only");
    expect(result.tags.map(tag => tag.tag)).not.toContain("names-variant");
    expect(result.tier).toBe(6);
  });
});

describe("lexical boundaries and structured publication types", () => {
  it("keeps reviews without the gene or variant out of the gene-context shortlist", () => {
    const result = screen("This review summarizes fish genome editing.", { title: "Fish editing", publicationTypes: ["Review"] });
    expect(result.tags.map(tag => tag.tag)).toContain("review");
    expect(result.tier).toBe(6);
    expect(screen("This review summarizes PAH biology.", { publicationTypes: ["Review"] }).tier).toBe(4);
  });
  it("uses whole words and recognizes capitalized assay language", () => {
    expect(screen("PAH p.Arg408Trp has inactivity.").tags.map(tag => tag.tag)).not.toContain("functional-assay");
    expect(screen("PAH p.Arg408Trp was non-functional.").tags).toEqual(expect.arrayContaining([
      expect.objectContaining({ tag: "functional-assay", source: "sentence-anchor" }),
    ]));
    expect(screen("PAH p.Arg408Trp Activity was measured.").tags.map(tag => tag.tag)).toContain("functional-assay");
  });

  it("lets a publication type beat the review lexicon and marks preprints from metadata", () => {
    const result = screen("This review discusses PAH p.Arg408Trp.", {
      publicationTypes: ["Review", "Preprint"],
    });
    expect(result.tags).toEqual(expect.arrayContaining([
      expect.objectContaining({ tag: "review", source: "pubtype", quote: "Review" }),
      expect.objectContaining({ tag: "preprint", source: "pubtype", quote: "Preprint" }),
    ]));
    expect(LEXICON_VERSION).toBeGreaterThan(0);
  });
});

describe("review fixes", () => {
  it("anchors on a later sentence when an earlier lexicon hit does not name the variant", () => {
    const result = screen(
      "Patients with PAH deficiency were diagnosed in the cohort. One proband carried PAH p.Arg408Trp and was diagnosed early.",
    );
    expect(result.tags.find(tag => tag.tag === "clinical-case")).toMatchObject({ source: "sentence-anchor" });
    expect(result.tier).toBe(1);
  });

  it("does not call a paper listing many other variants 'variant named'", () => {
    const others = ["R1Q", "R2Q", "R3Q", "R4Q", "R5Q", "R6Q", "R7Q", "R8Q", "R9Q", "R10Q"].map(v => `PAH ${v}`).join(", ");
    const result = screen(`We screened ${others}.`);
    expect(result.tags.some(tag => tag.tag === "multi-variant")).toBe(true);
    expect(result.tags.some(tag => tag.tag === "names-variant")).toBe(false);
    expect(result.tier).toBeGreaterThan(2);
  });
});

// Public reference: PMID 40955044. These assertions test labels, not pathogenicity.
describe("post-merge RGS9 and provenance regressions", () => {
  it("recognizes probands without treating normal retinal structure as a disease mechanism", () => {
    const c = citation("To report clinical features in two probands with bradyopsia harboring RGS9 c.895T>C. Both probands had normal retinal structure.", { title: "RGS9 bradyopsia", publicationTypes: ["Case Reports"] });
    const f = parseVariantForms("p.Cys182Ser")!;
    const result = screenPaper({ citation: c, gene: "RGS9", forms: f, mentions: readMentions(c, "RGS9", f) });
    expect(result.tags.some(t => t.tag === "clinical-case")).toBe(true);
    expect(result.tags.some(t => t.tag === "mechanism")).toBe(false);
    expect(whyRead(result)).toContain("two probands");
    expect(whyRead(result)).toContain("c.895T>C");
  });
  it("uses clinical publication types when the abstract has no clinical lexicon hit", () => {
    expect(screen("PAH R408W was described.", { publicationTypes: ["Case Reports"] }).tags).toContainEqual(expect.objectContaining({ tag: "clinical-case", source: "pubtype" }));
  });
  it("never promotes an explicitly unperformed assay but retains reduced activity results", () => {
    for (const text of ["A functional assay was not performed for PAH p.Arg408Trp.", "No functional studies were available for PAH R408W.", "We did not measure activity for PAH R408W.", "No functional study was performed for PAH R408W.", "A functional study was not performed for PAH R408W."]) {
      const result = screen(text);
      expect(result.tags.some(t => t.tag === "functional-assay")).toBe(false);
      expect(result.tier).toBe(2);
    }
    expect(screen("PAH R408W had no activity in vitro.").tier).toBe(1);
  });
  it("quotes the sentence naming the gene rather than an unrelated opening", () => {
    const result = screen("An unrelated introduction. PAH participates in metabolism.", { title: "Metabolism" });
    expect(result.tags.find(t => t.tag === "names-gene")?.quote).toBe("PAH participates in metabolism.");
  });
  it("distinguishes an inapplicable comparison from missing constraint", () => {
    expect(mechanismFit([{ term: "domain" }], { pli: 0, loeuf: .85, missense_z: .04, oe_mis: null }).state).toBe("inapplicable");
    expect(mechanismFit([{ term: "domain" }], null).state).toBe("inapplicable");
  });
});

describe("precompiled lexicons, dynamic whole-word cache, and single-pass sentence quotes", () => {
  it("compiles at most 5 dynamic regexes across a 50-abstract batch for a fresh gene and variant", () => {
    const batchGene = "GBA1";
    const batchForms = parseVariantForms("p.Asn409Ser")!;
    const inputs = Array.from({ length: 50 }, (_, idx) => {
      const abstract = [
        `Study cohort ${idx + 1} evaluated lysosomal enzyme biology in human cells.`,
        "No functional assays were performed in the preliminary screen.",
        `Biochemical characterization focused on ${batchGene} stability and turnover.`,
        idx % 2 === 0
          ? `One proband carried ${batchGene} p.Asn409Ser with reduced catalytic activity in vitro.`
          : `Patients in cohort ${idx + 1} were diagnosed before biochemical testing.`,
        "Structural modeling mapped the active-site domain and protein interface.",
        "Parallel assays in mouse fibroblasts explored trafficking and misfold behavior.",
        idx % 3 === 0
          ? "Comparative analysis also noted GBA1 p.Asn409Asp at the same residue."
          : "Additional controls examined wild-type ortholog expression.",
        idx % 5 === 0
          ? "We screened A1V, C2D, D3E, E4F, F5G, G6H, H7I, I8K, K9L, L10M in parallel."
          : "Follow-up kinetic measurements used purified recombinant protein.",
        "Clinical phenotypes varied across unrelated families without clear segregation.",
        "Cell-based rescue experiments tested oligomer assembly under stress.",
        "These findings suggest partial loss-of-function rather than constitutive activation.",
        "Overall, the overview outlines priorities for future validation.",
      ].join(" ");
      const paper: Citation = {
        id: `batch-${idx + 1}`,
        title: `Lysosomal variant investigation ${idx + 1}`,
        abstract,
        authors: "A Author",
        journal: "Journal",
        year: 2026,
        publicationTypes: idx % 7 === 0 ? ["Review"] : ["Journal Article"],
      };
      return {
        citation: paper,
        gene: batchGene,
        forms: batchForms,
        mentions: readMentions(paper, batchGene, batchForms),
      };
    });

    const OriginalRegExp = globalThis.RegExp;
    const regExpSpy = vi.spyOn(globalThis, "RegExp").mockImplementation(
      function (pattern: RegExp | string, flags?: string) {
        return new OriginalRegExp(pattern, flags);
      } as unknown as RegExpConstructor,
    );
    try {
      const firstPass = inputs.map(item => screenPaper(item));
      expect(firstPass).toHaveLength(50);
      expect(regExpSpy.mock.calls.length).toBeLessThanOrEqual(5);

      regExpSpy.mockClear();
      const secondPass = inputs.map(item => screenPaper(item));
      expect(secondPass).toEqual(firstPass);
      expect(regExpSpy.mock.calls.length).toBe(0);
    } finally {
      regExpSpy.mockRestore();
    }
  });

  it("preserves LEXICONS.mechanism array-order precedence over character offset", () => {
    const result = screen("Sentence one analyses the catalytic domain. Sentence two demonstrates loss-of-function.");
    expect(result.mechanismTerms.map(m => m.term)).toEqual(["loss-of-function", "domain"]);
    expect(result.tags.find(t => t.tag === "mechanism")?.quote).toBe("Sentence two demonstrates loss-of-function.");
  });

  it("keeps cached whole-word matching stateless across >256 evictions, metacharacters, and case rules", () => {
    const symbols = [
      "SET",
      "CAT",
      "Nae1",
      "__proto__",
      "constructor",
      "A+B(1)",
      ...Array.from({ length: 304 }, (_, idx) => `GENE${idx + 1}`),
    ];
    const firstResults = symbols.map(sym => {
      const paper = citation(`Introductory note. Functional study of ${sym} expression.`, { title: "Expression note" });
      const input = {
        citation: paper,
        gene: sym,
        forms: null,
        mentions: { level: "gene" as const, variantIn: null, matchedForm: null, geneIn: ["abstract"] as const, snippet: null },
      };
      const first = screenPaper(input);
      const second = screenPaper(input);
      expect(second).toEqual(first);
      expect(first.tags.find(t => t.tag === "names-gene")?.quote).toBe(`Functional study of ${sym} expression.`);
      return first;
    });

    for (let i = 0; i < 20; i++) {
      const sym = symbols[i];
      const paper = citation(`Introductory note. Functional study of ${sym} expression.`, { title: "Expression note" });
      const replayed = screenPaper({
        citation: paper,
        gene: sym,
        forms: null,
        mentions: { level: "gene", variantIn: null, matchedForm: null, geneIn: ["abstract"], snippet: null },
      });
      expect(replayed).toEqual(firstResults[i]);
    }

    const lowercaseGenePaper = citation("We observed a set of clinical changes.", { title: "Clinical observations" });
    const lowercaseGeneResult = screenPaper({
      citation: lowercaseGenePaper,
      gene: "SET",
      forms: null,
      mentions: { level: "gene", variantIn: null, matchedForm: null, geneIn: ["abstract"], snippet: null },
    });
    expect(lowercaseGeneResult.tags.find(t => t.tag === "names-gene")).toBeUndefined();

    const lowerVar = screen("Patients with token r408w were noted in the cohort.");
    expect(lowerVar.tags.find(t => t.tag === "clinical-case")?.source).toBe("lexicon");
    const upperVarFirst = screen("Patients with R408W were noted in the cohort.");
    const upperVarSecond = screen("Patients with R408W were noted in the cohort.");
    expect(upperVarFirst.tags.find(t => t.tag === "clinical-case")?.source).toBe("sentence-anchor");
    expect(upperVarSecond).toEqual(upperVarFirst);

    const nonsenseForms = parseVariantForms("p.Arg408*")!;
    const nonsensePaper = citation("Recombinant activity of p.Arg408* was assayed in vitro.");
    const nonsenseFirst = screenPaper({
      citation: nonsensePaper,
      gene,
      forms: nonsenseForms,
      mentions: readMentions(nonsensePaper, gene, nonsenseForms),
    });
    const nonsenseSecond = screenPaper({
      citation: nonsensePaper,
      gene,
      forms: nonsenseForms,
      mentions: readMentions(nonsensePaper, gene, nonsenseForms),
    });
    expect(nonsenseFirst.tags.find(t => t.tag === "functional-assay")?.source).toBe("sentence-anchor");
    expect(nonsenseSecond).toEqual(nonsenseFirst);

    const lowerNonsensePaper = citation("Recombinant activity of r408* was assayed in vitro.");
    const lowerNonsenseResult = screenPaper({
      citation: lowerNonsensePaper,
      gene,
      forms: nonsenseForms,
      mentions: readMentions(lowerNonsensePaper, gene, nonsenseForms),
    });
    expect(lowerNonsenseResult.tags.find(t => t.tag === "functional-assay")?.source).toBe("lexicon");
  });

  it("skips absent-assay sentences before later matches and quotes abstract-only tags from the abstract", () => {
    const lexiconLater = screen(
      "A functional assay was not performed in sentence one. Recombinant activity was measured in sentence two.",
    );
    expect(lexiconLater.tags.find(t => t.tag === "functional-assay")).toEqual({
      tag: "functional-assay",
      source: "lexicon",
      quote: "Recombinant activity was measured in sentence two.",
    });

    const anchoredLater = screen(
      "A functional assay was not performed for PAH p.Arg408Trp. Recombinant activity of PAH p.Arg408Trp was measured in sentence two.",
    );
    expect(anchoredLater.tags.find(t => t.tag === "functional-assay")).toEqual({
      tag: "functional-assay",
      source: "sentence-anchor",
      quote: "Recombinant activity of PAH p.Arg408Trp was measured in sentence two.",
    });

    const abstractLine = "SET regulates chromatin alongside A1V, C2D, D3E, E4F, F5G, G6H, H7I, I8K, K9L, L10M.";
    for (const title of [
      "set of clinical observations",
      "A comprehensive set of clinical observations across an extended multicenter retrospective study cohort",
    ]) {
      const paper = citation(`Introductory sentence. ${abstractLine}`, { title });
      const result = screenPaper({
        citation: paper,
        gene: "SET",
        forms: null,
        mentions: readMentions(paper, "SET", null),
      });
      expect(result.tags.find(t => t.tag === "names-gene")?.quote).toBe(abstractLine);
      expect(result.tags.find(t => t.tag === "multi-variant")?.quote).toBe(abstractLine);
    }
  });
});
