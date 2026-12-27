import { describe, expect, it } from "vitest";
import { buildClinvarKey, buildConservationKey, buildCoordinateTranslationKey, CACHE_SCHEMA_VERSION } from "./cache-keys.ts";

describe("buildConservationKey", () => {
  it("does not reuse a conservation record cached while MetaRNN and ClinPred were read", () => {
    // Records cached before the primary-predictor rule carry ClinPred. Served again, they would be
    // saved back into the analysis and mark it stale on every visit, so they get a key of their own.
    const before = `conservation_PAH_Arg408Trp_____unknown_schema:${CACHE_SCHEMA_VERSION}`;
    const now = buildConservationKey("PAH", "p.Arg408Trp");
    expect(now).not.toBe(before);
    expect(now).toContain("_ensemble2_");
  });
});

describe("buildCoordinateTranslationKey", () => {
  it("does not reuse a translation stored before ProtVar's substituted bases were refused", () => {
    const before = `coord_translation_GRCH38_12-102840493-t-a_schema:${CACHE_SCHEMA_VERSION}`;
    expect(buildCoordinateTranslationKey("GRCh38", "12-102840493-T-A")).not.toBe(before);
  });
});

describe("buildClinvarKey", () => {
  it("does not reuse a ClinVar row scored before PS1 required an established Pathogenic record", () => {
    // Rows cached under the oldest rule carry a PS1 flag set from any record containing "pathogenic",
    // and no `otherSameAaRecord` for the engine to check. Served again, one would keep an overcalled
    // PS1 on screen for the row's whole 7-day life, so they get a key of their own.
    const before = `clinvar_PAH_Arg408Trp_noallele_condition-records1_allele2_schema:${CACHE_SCHEMA_VERSION}`;
    const now = buildClinvarKey("PAH", "p.Arg408Trp");
    expect(now).not.toBe(before);
    expect(now).toContain("_ps1stars2_");
  });

  it("does not reuse a row scored under the first PS1 gate, before low penetrance and ranking", () => {
    // `ps1stars1` rows were scored with the star and Pathogenic gates but without the low-penetrance
    // refusal or qualifying-first ranking, so one can hold a PS1 the current rule refuses — or lack a
    // PS1 it would now allow. Keeping the old segment would have served them unchanged.
    const firstGate = `clinvar_PAH_Arg408Trp_noallele_condition-records1_allele2_ps1stars1_schema:${CACHE_SCHEMA_VERSION}`;
    expect(buildClinvarKey("PAH", "p.Arg408Trp")).not.toBe(firstGate);
  });
});
