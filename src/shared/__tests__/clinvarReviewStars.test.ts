import { describe, it, expect } from "vitest";
import { clinvarReviewStars, assertsPathogenic } from "../clinvarClassification";

/**
 * PS1 says: the same amino acid change as a variant already ESTABLISHED as pathogenic, reached by a
 * different nucleotide change.
 *
 * "Established" is the word the old rule dropped. It counted any record whose text contained
 * "pathogenic", so a single "Likely pathogenic" submission with no stated criteria — ClinVar's own
 * zero-star tier, meaning nobody said how they decided — awarded Strong pathogenic evidence. These two
 * helpers are what the rule now reads: how well reviewed a record is, and whether it asserts Pathogenic
 * rather than only Likely pathogenic.
 */
describe("clinvarReviewStars", () => {
  it("reads ClinVar's own star tiers", () => {
    expect(clinvarReviewStars("practice guideline")).toBe(4);
    expect(clinvarReviewStars("reviewed by expert panel")).toBe(3);
    expect(clinvarReviewStars("criteria provided, multiple submitters, no conflicts")).toBe(2);
    expect(clinvarReviewStars("criteria provided, single submitter")).toBe(1);
  });

  it("gives one star to a conflicting record, in both ClinVar's wordings", () => {
    // Conflicting records are not PS1 evidence anyway (`classifyClinvar` sends them to "other"), but
    // the star count is shown beside them and must match what ClinVar displays.
    expect(clinvarReviewStars("criteria provided, conflicting classifications")).toBe(1);
    expect(clinvarReviewStars("criteria provided, conflicting interpretations")).toBe(1);
  });

  it("gives no star to a record that states no criteria", () => {
    expect(clinvarReviewStars("no assertion criteria provided")).toBe(0);
    expect(clinvarReviewStars("no classification provided")).toBe(0);
    expect(clinvarReviewStars("no classifications from unflagged records")).toBe(0);
    expect(clinvarReviewStars("no classification for the single variant")).toBe(0);
    expect(clinvarReviewStars("no assertion provided")).toBe(0);
  });

  it("gives no star to a flagged submission or to anything it does not recognise", () => {
    expect(clinvarReviewStars("flagged submission")).toBe(0);
    expect(clinvarReviewStars("")).toBe(0);
    expect(clinvarReviewStars(undefined)).toBe(0);
    expect(clinvarReviewStars(null)).toBe(0);
    expect(clinvarReviewStars("something ClinVar has not used before")).toBe(0);
  });

  it("ignores case and surrounding space, because the field is free text", () => {
    expect(clinvarReviewStars("  Reviewed By Expert Panel ")).toBe(3);
    expect(clinvarReviewStars("CRITERIA PROVIDED, SINGLE SUBMITTER")).toBe(1);
  });
});

describe("assertsPathogenic", () => {
  it("accepts a record that asserts Pathogenic", () => {
    expect(assertsPathogenic("Pathogenic")).toBe(true);
    // An aggregate where some submitters said Pathogenic and others Likely pathogenic still carries an
    // established Pathogenic assertion.
    expect(assertsPathogenic("Pathogenic/Likely pathogenic")).toBe(true);
    expect(assertsPathogenic("Pathogenic, low penetrance")).toBe(true);
  });

  it("refuses a record that only says Likely pathogenic", () => {
    expect(assertsPathogenic("Likely pathogenic")).toBe(false);
    expect(assertsPathogenic("Likely pathogenic, low penetrance")).toBe(false);
  });

  it("refuses everything that is not a pathogenic call", () => {
    expect(assertsPathogenic("Uncertain significance")).toBe(false);
    expect(assertsPathogenic("Benign")).toBe(false);
    expect(assertsPathogenic("Conflicting classifications of pathogenicity")).toBe(false);
    expect(assertsPathogenic("")).toBe(false);
    expect(assertsPathogenic(undefined)).toBe(false);
  });
});
