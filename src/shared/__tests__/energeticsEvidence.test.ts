import { describe, expect, it } from "vitest";
import { formatDdg, formatDdgValue } from "../engineStatus";
import { LOCAL_REPAIR_BENCHMARK } from "../foldxRepairBenchmark.generated";
import { computeStabilityConsensus } from "../thresholds";
import { stabilityConsensusFor } from "../stabilityConsensus";
import {
  signedDdgNumber,
  AGREEMENT_CHIP,
  energeticsCaveatDetail,
  LARGE_STRUCTURE_REPAIR_NOTE,
  buildEnergeticsEvidence,
  energeticsAgreementText,
  energeticsSummary,
  signedDdg,
} from "../energeticsEvidence";

/**
 * The Energetics model contract, on the run in the review screenshots: NAE1 p.Asp116Gly
 * (NM_003905.4, Q13564) on experimental structure 1YOV:A.
 *
 * On screen: FoldX +2.62 "± 0.00" on a template not repaired (large structure); DynaMut2 and DDMut
 * "No result"; RaSP "Not covered"; ThermoMPNN −0.36; StabilityOracle −0.06; headline "Calibrated
 * probability of destabilization 24%, 90% conformal interval [20%–29%]", verdict "Moderate Misfolding
 * Risk (Conflicting Stability)". The probability came from hand-typed curves and is gone; what the
 * engines actually say is one of three past its own mark.
 */
const NAE1 = {
  foldx: 2.62,
  foldxMean: 2.62,
  foldxSd: 0,
  foldxRepairFailed: false,
  foldxRepairSkipped: true,
  foldxRepairSkippedReason: "large-structure",
  rasp: null,
  raspReason: "Residue position is not present in the pre-computed database",
  thermompnn: -0.36,
  stabilityoracle: -0.06,
  structureProvenance: {
    source: "experimental",
    pdbId: "1yov",
    chainId: "A",
    resolution: 2.8,
    foldxRuns: 5,
    raspDatasetSnapshot: "2023-Zenodo-6835877",
    vesmModel: "VESM_150M_v1",
  },
};

function nae1(overrides: Record<string, unknown> = {}) {
  return buildEnergeticsEvidence({
    foldingDdG: 2.62,
    foldingStatus: "success",
    foldingEnergetics: NAE1,
    thermompnnStatus: "done",
    isFolding: false,
    plddt: 45,
    ...overrides,
  });
}

describe("energeticsEvidence — the NAE1 p.Asp116Gly reference run", () => {
  it("carries the session-lapse record into the paused outcome", () => {
    // The run remembered which engines its expired session severed (foldxService writes this
    // onto the run's energetics); the evidence model must reflect the cause, not "No result".
    const ev = nae1({
      foldingEnergetics: { ...NAE1, thermompnn: null, stabilityoracle: null, energeticsAuthLapsed: { thermompnn: true } },
      thermompnnStatus: null,
    });
    const thermompnn = ev.readings.find(r => r.key === "thermompnn")!;
    expect(thermompnn.outcome.state).toBe("paused");
    expect(thermompnn.outcome.label).toBe("Paused");
    expect(thermompnn.outcome.reason).toContain("Relink");
    // An engine the session lapse never touched keeps its own truth.
    expect(ev.readings.find(r => r.key === "stabilityoracle")!.outcome.state).toBe("no-result");
  });

  it("counts engines by their own marks instead of averaging a probability", () => {
    const ev = nae1();
    expect(ev.coverage.computed).toBe(3);
    expect(ev.agreement.nCounted).toBe(3);
    expect(ev.agreement.destabilizing.map(r => r.key)).toEqual(["foldx"]);
    expect(ev.agreement.notDestabilizing.map(r => r.key).sort()).toEqual(["stabilityoracle", "thermompnn"]);
    expect(ev.agreement.direction).toBe("split");
    // Median of +2.62, −0.36, −0.06 is −0.06; the range is the full spread.
    expect(ev.agreement.median).toBeCloseTo(-0.06, 5);
    expect(ev.agreement.min).toBeCloseTo(-0.36, 5);
    expect(ev.agreement.max).toBeCloseTo(2.62, 5);
  });

  it("says the engines disagree, names the one past its mark, and discloses the unrepaired template", () => {
    const s = energeticsSummary(nae1());
    expect(s.tone).toBe("warning");
    expect(s.lead).toBe("The engines disagree: FoldX (+2.62 kcal/mol) is past the destabilizing mark; the other 2 are not.");
    expect(s.rest).toContain("3 of 4 engines returned a value.");
    expect(s.rest.join(" ")).toContain("FoldX ran on an unrepaired template");
    expect([s.lead, ...s.rest].join(" ")).not.toMatch(/probab|calibrat|conformal/i);
  });

  it("ignores retired dynamut2 and ddmut fields in legacy saved payloads without counting them", () => {
    const ev = nae1({
      foldingEnergetics: { ...NAE1, dynamut2: -2.9, ddmut: -3.1 },
    });
    expect(ev.readings.map(r => r.key)).not.toContain("dynamut2");
    expect(ev.readings.map(r => r.key)).not.toContain("ddmut");
    expect(ev.coverage.computed).toBe(3);
    expect(ev.coverage.intended).toBe(4);
    expect(ev.agreement.nCounted).toBe(3);
  });

  it("calls a three-quarters majority with one moderate exception 'mostly no destabilization'", () => {
    // Three engines below their supporting mark, ThermoMPNN at +0.60 against its +0.50 moderate mark.
    const ev = buildEnergeticsEvidence({
      foldingEnergetics: {
        foldx: 0.1, foldxMean: 0.1, rasp: -1.4533, thermompnn: 0.6, stabilityoracle: -0.5034,
        stabilityoracleStatus: "done", raspStatus: "done",
      },
      foldingStatus: "success",
      thermompnnStatus: "done",
    });
    expect(ev.agreement.nCounted).toBe(4);
    expect(ev.agreement.moderate.map(r => r.key)).toEqual(["thermompnn"]);
    expect(ev.agreement.direction).toBe("mostly-not-destabilizing");
    expect(ev.agreement.verdict).toBe("No Destabilization Predicted (Most Engines)");
    expect(AGREEMENT_CHIP[ev.agreement.direction].label).toBe("Mostly no destabilization");
    const s = energeticsSummary(ev);
    expect(s.lead).toContain("3 of the 4 counted engines");
    expect(s.lead).toContain("ThermoMPNN (+0.60 kcal/mol)");
    expect(s.lead).toContain("moderately destabilizing band");
    // A majority reading is still something to reconcile.
    expect(s.tone).toBe("warning");
  });

  it("reads a moderate majority with one stronger reading as 'mostly moderate', not 'engines disagree'", () => {
    // Every engine is past its moderate mark; they differ only in how far. A weaker exception
    // already read "mostly moderate", so a stronger one must not read as a contradiction.
    const ev = buildEnergeticsEvidence({
      foldingEnergetics: { foldx: 3.0, rasp: 0.7, thermompnn: 0.7, raspStatus: "done" },
      foldingStatus: "success",
      thermompnnStatus: "done",
    });
    expect(ev.agreement.destabilizing.map(r => r.key)).toEqual(["foldx"]);
    expect(ev.agreement.moderate).toHaveLength(2);
    expect(ev.agreement.direction).toBe("mostly-moderate");
    const s = energeticsSummary(ev);
    expect(s.lead).toContain("2 of the 3 counted engines");
    expect(s.lead).toMatch(/FoldX \(\+3\.0+ kcal\/mol\) is past the destabilizing mark\./);
  });

  it("names an even split between two neighbouring bands instead of 'engines disagree'", () => {
    const ev = buildEnergeticsEvidence({
      foldingEnergetics: { foldx: 3.0, rasp: 0.7, thermompnn: 0.7, stabilityoracle: 3.0, raspStatus: "done", stabilityoracleStatus: "done" },
      foldingStatus: "success",
      thermompnnStatus: "done",
    });
    expect(ev.agreement.direction).toBe("split-moderate-high");
    expect(ev.agreement.verdict).toBe("Moderately Destabilizing to Destabilizing (Engines Split)");
    expect(AGREEMENT_CHIP[ev.agreement.direction].label).toBe("Split: moderate to high");
    const s = energeticsSummary(ev);
    expect(s.tone).toBe("warning");
    expect(s.lead).toMatch(/^The 4 counted engines split between two neighbouring bands: .* past the destabilizing mark; .* moderately destabilizing band\.$/);
  });

  it("keeps a two-sided split when exceptions straddle neutral and destabilizing around moderate", () => {
    const ev = buildEnergeticsEvidence({
      foldingEnergetics: {
        foldx: 3.0, rasp: 0.7, thermompnn: 0.7, stabilityoracle: 0.0,
        raspStatus: "done", stabilityoracleStatus: "done",
      },
      foldingStatus: "success",
      thermompnnStatus: "done",
    });
    expect(ev.agreement.moderate).toHaveLength(2);
    expect(ev.agreement.destabilizing).toHaveLength(1);
    expect(ev.agreement.notDestabilizing).toHaveLength(1);
    expect(ev.agreement.direction).toBe("split");
  });

  it("keeps a genuine contradiction split: one engine past a DESTABILIZING mark is not a majority", () => {
    const ev = buildEnergeticsEvidence({
      foldingEnergetics: { foldx: 2.6, rasp: 0.1, thermompnn: -0.1, stabilityoracle: 0.0, raspStatus: "done", stabilityoracleStatus: "done" },
      foldingStatus: "success",
      thermompnnStatus: "done",
    });
    expect(ev.agreement.nCounted).toBe(4);
    expect(ev.agreement.direction).toBe("split");
    expect(energeticsSummary(ev).lead).toContain("engines disagree");
  });

  it("does not print an ensemble spread of 0.00 as an error bar", () => {
    const foldx = nae1().readings.find(r => r.key === "foldx")!;
    expect(foldx.note).toBe("Mean of 5 BuildModel runs; run-to-run spread 0.00 kcal/mol, not an error bar. " + LARGE_STRUCTURE_REPAIR_NOTE);
    expect(foldx.caveats).toContain("unrepaired-template");
  });

  it("shows the run range when BuildModel's runs disagree, so a bimodal ensemble is visible", () => {
    // SOD1 p.Ala5Val on a repaired template: two rotamer outcomes, three runs near 1.6 and two near 2.9.
    const ev = nae1({ foldingEnergetics: { ...NAE1, foldxMean: 2.12, foldxSd: 0.74, rawDdGs: [2.95, 1.55, 1.61, 2.9, 1.58] } });
    const foldx = ev.readings.find(r => r.key === "foldx")!;
    expect(foldx.note).toBe("Mean of 5 BuildModel runs (+1.55 to +2.95 kcal/mol); run-to-run spread 0.74 kcal/mol, not an error bar. " + LARGE_STRUCTURE_REPAIR_NOTE);
  });

  it("shows the run range in the unit the user chose", () => {
    const ev = nae1({ unit: "kJ/mol", foldingEnergetics: { ...NAE1, foldxMean: 2.12, foldxSd: 0.74, rawDdGs: [2.95, 1.55, 1.61, 2.9, 1.58] } });
    const foldx = ev.readings.find(r => r.key === "foldx")!;
    expect(foldx.note).toContain("(+6.49 to +12.34 kJ/mol)");
    expect(foldx.note).not.toContain("kcal/mol");
  });

  it("does not apply an AlphaFold pLDDT caveat to an experimental structure", () => {
    const ev = nae1();
    expect(ev.lowPlddt).toBeNull();
    expect(ev.readings.flatMap(r => r.caveats)).not.toContain("low-plddt");
    // ...but does on an AlphaFold model.
    const af = nae1({ foldingEnergetics: { ...NAE1, structureProvenance: { source: "alphafold" } } });
    expect(af.lowPlddt).toBe(45);
    expect(af.readings.find(r => r.key === "thermompnn")!.caveats).toContain("low-plddt");
  });

  it("reports RaSP's reported miss as not covered without retired remote engines", () => {
    const ev = nae1();
    const state = (k: string) => ev.readings.find(r => r.key === k)!.outcome.state;
    expect(state("rasp")).toBe("not-covered");
    expect(ev.missing.map(r => r.key).sort()).toEqual(["rasp"]);
  });

  it("names a dataset or model in the sources only when the engine that uses it returned a value", () => {
    const labels = nae1().sources.map(([label]) => label);
    expect(labels).toContain("Template");
    expect(labels).toContain("FoldX runs");
    // RaSP returned nothing, so its table is not a source of anything on screen.
    expect(labels).not.toContain("RaSP table");
    expect(labels.join(" ")).not.toMatch(/embedding|VESM/i);
  });

  it("gives the report and export the same sentence the tab states", () => {
    const text = energeticsAgreementText(NAE1)!;
    expect(text).toContain("The engines disagree");
    expect(text).toContain("Median −0.06 kcal/mol");
    expect(text).not.toMatch(/P =|CI|probab/);
  });
});

describe("energeticsEvidence — edge cases", () => {
  it("normalizes ThermoMPNN and formats signed ΔΔG values uniformly", () => {
    const ev = buildEnergeticsEvidence({ foldingEnergetics: { foldx: null, thermompnn: 1.8 }, thermompnnStatus: "done" });
    const tm = ev.readings.find(r => r.key === "thermompnn")!;
    expect(tm.ddg).toBeCloseTo(1.8, 5);
    expect(tm.callLabel).toBe("Destabilizing");
    expect(signedDdg(tm.ddg)).toBe("+1.80 kcal/mol");
  });

  it("calls a single engine a single engine", () => {
    const ev = buildEnergeticsEvidence({ foldingEnergetics: { foldx: 2.0, foldxMean: 2.0 }, foldingStatus: "success" });
    const s = energeticsSummary(ev);
    expect(ev.agreement.direction).toBe("destabilizing");
    expect(s.lead).toBe("FoldX (+2.00 kcal/mol) is the only counted engine, and it is past its destabilizing mark.");
    expect(s.rest[0]).toContain("too few to read as agreement");
    expect(s.tone).toBe("warning");
  });

  it("shows an excluded FoldX value without counting it", () => {
    const ev = buildEnergeticsEvidence({
      foldingEnergetics: { foldx: 3.1, foldxMean: 3.1, foldxRepairFailed: true, thermompnn: 0.2 },
      foldingStatus: "success",
      thermompnnStatus: "done",
    });
    const foldx = ev.readings.find(r => r.key === "foldx")!;
    expect(foldx.ddg).toBeCloseTo(3.1, 5);
    expect(foldx.counted).toBe(false);
    expect(foldx.callLabel).toBe("Not counted");
    expect(ev.agreement.nCounted).toBe(1);
    expect(ev.agreement.destabilizing).toHaveLength(0);
  });

  it("says nothing has returned while the run is in flight", () => {
    const ev = buildEnergeticsEvidence({ foldingEnergetics: null, isFolding: true });
    expect(ev.agreement.direction).toBe("none");
    expect(energeticsSummary(ev).lead).toBe("No engine has returned a ΔΔG yet.");
    expect(ev.running.length).toBeGreaterThan(0);
  });
});

describe("energeticsEvidence — RaSP coverage and source come from the installed index", () => {
  it("states the index's own coverage when the server sends it", () => {
    const ev = buildEnergeticsEvidence({
      foldingEnergetics: {
        rasp: null,
        raspReason: "Residue position is not present in the pre-computed database",
        raspCoverage: { proteins: 23391, sources: { experimental: 1345, alphafold: 23391 } },
      },
    });
    const rasp = ev.readings.find(r => r.key === "rasp")!;
    expect(rasp.outcome.state).toBe("not-covered");
    expect(rasp.outcome.reason).toContain("cover 23,391 human proteins, including the AlphaFold proteome predictions");
  });

  it("falls back to the default experimental-set statement on older payloads", () => {
    const ev = buildEnergeticsEvidence({
      foldingEnergetics: { rasp: null, raspReason: "Residue position is not present in the pre-computed database" },
    });
    expect(ev.readings.find(r => r.key === "rasp")!.outcome.reason).toContain("1,345 human proteins with experimental structures");
  });

  it("names the table that served a value, and only then", () => {
    const af = buildEnergeticsEvidence({ foldingEnergetics: { rasp: 1.2, raspSource: "alphafold" } });
    expect(af.readings.find(r => r.key === "rasp")!.note).toBe("From the AlphaFold proteome (UP000005640 v2) table.");
    expect(af.sources).toContainEqual(["RaSP table", "AlphaFold proteome (UP000005640 v2)"]);
    const exp = buildEnergeticsEvidence({ foldingEnergetics: { rasp: 1.2, raspSource: "experimental" } });
    expect(exp.readings.find(r => r.key === "rasp")!.note).toContain("structure numbering");
    const legacy = buildEnergeticsEvidence({ foldingEnergetics: { rasp: 1.2 } });
    expect(legacy.readings.find(r => r.key === "rasp")!.note).toBeNull();
  });
});

describe("energeticsEvidence — marks follow the display unit", () => {
  it("converts marks and axis ends to kJ/mol instead of leaving kcal beside kJ values", async () => {
    const { markText, DDG_AXIS } = await import("../energeticsEvidence");
    expect(markText(1.5)).toBe("+1.5");
    expect(markText(-3)).toBe("−3");
    expect(markText(1.5, "kJ/mol")).toBe("+6.3");
    expect(markText(DDG_AXIS.max, "kJ/mol")).toBe("+20.9");
    expect(markText(DDG_AXIS.min, "kJ/mol")).toBe("−12.6");
  });
});

/**
 * ProtVar's precomputed FoldX is FoldX again, on EBI's AlphaFold model: a reference row. It must be
 * visible with its own provenance and never change what the counted engines say.
 */
describe("ProtVar FoldX reference row", () => {
  const withProtvar = (extra: Record<string, unknown> = {}) =>
    buildEnergeticsEvidence({
      foldingStatus: "success",
      foldingEnergetics: {
        foldx: 2.62, foldxMean: 2.62, rasp: 1.9, thermompnn: 1.4,
        protvar: 2.09, protvarStatus: "done", protvarPlddt: 49.5, protvarModel: "AF-P15056-F1",
        ...extra,
      },
    });

  it("shows the value, marked not counted, with its model and pLDDT", () => {
    const row = withProtvar().readings.find(r => r.key === "protvar")!;
    expect(row.ddg).toBe(2.09);
    expect(row.counted).toBe(false);
    expect(row.callLabel).toBe("Not counted");
    expect(row.outcome.risk).toBeNull();
    expect(row.caveats).toEqual(["excluded", "low-plddt"]);
    expect(row.note).toContain("AF-P15056-F1");
    expect(row.note).toContain("pLDDT 49.5");
    // It is FoldX, so it sits in the force-field group beside the local run.
    expect(row.group).toBe("physics");
  });

  it("changes neither the agreement nor the coverage of the counted engines", () => {
    const withIt = withProtvar();
    const without = withProtvar({ protvar: null, protvarStatus: null });
    expect(withIt.agreement).toEqual(without.agreement);
    expect(withIt.coverage.label).toBe("3 of 4 engines");
    expect(withIt.coverage).toEqual(without.coverage);
  });

  it("takes the pLDDT caveat from ProtVar's own model, not this run's template", () => {
    const confident = withProtvar({ protvarPlddt: 92 }).readings.find(r => r.key === "protvar")!;
    expect(confident.caveats).not.toContain("low-plddt");
  });

  it("never holds the run 'running' or reports it missing", () => {
    expect(withProtvar({ protvar: null, protvarStatus: "pending" }).running).toEqual([]);
    const errored = withProtvar({ protvar: null, protvarStatus: "error", protvarError: "ProtVar answered HTTP 503" });
    expect(errored.missing.map(r => r.key)).not.toContain("protvar");
    // …while the row itself still says what happened.
    expect(errored.readings.find(r => r.key === "protvar")!.outcome.state).toBe("upstream-error");
  });

  it("says why there is no value when ProtVar answered without one", () => {
    const row = withProtvar({ protvar: null, protvarReason: "ProtVar's AlphaFold fragment models disagree at this residue" })
      .readings.find(r => r.key === "protvar")!;
    expect(row.ddg).toBeNull();
    expect(row.outcome.state).toBe("not-covered");
  });
});

/**
 * One FoldX reading counts, and two FoldX values are a cross-check. The local run is the FoldX reading
 * whenever it has a value; ProtVar's precomputed value is it only when there is no local value and the
 * template is the AlphaFold model (see FOLDX_STAND_IN_RULE).
 */
describe("FoldX on two templates", () => {
  const experimental = { source: "experimental", pdbId: "1yov", chainId: "A", resolution: 2.8, foldxRuns: 5 };
  const alphafold = { source: "alphafold", foldxRuns: 5 };
  const build = (energetics: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    buildEnergeticsEvidence({
      foldingStatus: "success",
      foldingEnergetics: {
        thermompnn: 0.4,
        protvarStatus: "done", protvarPlddt: 91, protvarModel: "AF-Q13564-F1",
        ...energetics,
      },
      ...extra,
    });

  describe("cross-check (both values exist)", () => {
    it('keeps the summary numerator and denominator on the same engine set when ProtVar is present', () => {
      const ev = build({ foldx: 2.6, foldxMean: 2.6, protvar: 2.4, rasp: 1.7, stabilityoracle: 1.8, structureProvenance: experimental });
      expect(ev.coverage.intended).toBe(4);
      expect(ev.agreement.nCounted).toBe(4);
      expect(energeticsSummary(ev).rest.join(' ')).toContain('4 of 4 engines returned a value');
      expect(energeticsSummary(ev).rest.join(' ')).not.toContain('5 of 4');
    });
    const check = (local: number, protvar: number, structureProvenance: object = experimental) =>
      build({ foldx: local, foldxMean: local, protvar, structureProvenance }).foldxTemplateCheck!;

    it("is consistent when close and in the same band", () => {
      const c = check(1.6, 1.9);
      expect(c.state).toBe("consistent");
      expect(c.delta).toBeCloseTo(0.3);
      expect(c.tone).toBe("neutral");
    });

    it("differs when the gap reaches the local difference mark, or the values land in different bands", () => {
      expect(check(2.6, 1.4).state).toBe("differs"); // 1.2 apart
      expect(check(1.4, 1.6).state).toBe("differs"); // 0.2 apart, but across the destabilizing mark (1.5)
      expect(check(2.6, 1.4).tone).toBe("warning");
    });

    it("is opposite only when the signs differ and both are clear of zero", () => {
      expect(check(1.2, -1.1).state).toBe("opposite");
      expect(check(0.3, -0.2).state).not.toBe("opposite");
    });

    it("names both templates and says a gap is not an error bar", () => {
      const c = check(2.62, 1.12);
      expect(c.localTemplate).toBe("1YOV:A (experimental, 2.8 Å)");
      expect(c.protvarTemplate).toBe("AF-Q13564-F1");
      expect(c.detail).toContain("not an error bar");
      expect(c.sameTemplateKind).toBe(false);
    });

    it("blames the pipeline, not the template, when both ran on an AlphaFold model", () => {
      const c = check(2.0, 0.9, alphafold);
      expect(c.sameTemplateKind).toBe(true);
      expect(c.detail).toContain("pipeline");
    });

    it("never adds a second FoldX vote to the agreement or the coverage", () => {
      const withBoth = build({ foldx: 2.6, foldxMean: 2.6, protvar: 2.4, structureProvenance: experimental });
      const localOnly = build({ foldx: 2.6, foldxMean: 2.6, structureProvenance: experimental });
      expect(withBoth.agreement).toEqual(localOnly.agreement);
      expect(withBoth.coverage).toEqual(localOnly.coverage);
      expect(withBoth.foldxStandIn).toBeNull();
    });

    it("is absent when either value is missing", () => {
      expect(build({ foldx: 2.6, foldxMean: 2.6, structureProvenance: experimental }).foldxTemplateCheck).toBeNull();
      expect(build({ protvar: 2.4, structureProvenance: experimental }).foldxTemplateCheck).toBeNull();
    });

    it("states the gap between FoldX and ProtVar in the chosen unit", () => {
      const ev = build({ foldx: 2.6, foldxMean: 2.6, protvar: 1.2, structureProvenance: experimental }, { unit: "kJ/mol" });
      expect(energeticsSummary(ev).rest.join(" ")).toContain("The two FoldX values differ by 5.86 kJ/mol");
      expect(energeticsSummary(ev).rest.join(" ")).not.toContain("kcal/mol");
    });

    it("puts ProtVar's row straight after FoldX's, and says so in the finding", () => {
      const ev = build({ foldx: 2.6, foldxMean: 2.6, protvar: 1.2, structureProvenance: experimental });
      expect(ev.readings.slice(0, 2).map(r => r.key)).toEqual(["foldx", "protvar"]);
      expect(energeticsSummary(ev).rest.join(" ")).toContain("The two FoldX values differ by 1.40 kcal/mol");
      expect(energeticsSummary(ev).tone).toBe("warning");
    });
  });

  describe("stand-in (no local value)", () => {
    const standIn = (structureProvenance: object, extra: Record<string, unknown> = {}) =>
      build({ foldx: null, foldxMean: null, protvar: 1.9, structureProvenance, ...extra }, { foldingStatus: "failed" });

    it("counts ProtVar as THE FoldX reading when the template is the AlphaFold model", () => {
      const ev = standIn(alphafold, { rasp: 0.8, stabilityoracle: 0.6 });
      const foldx = ev.readings.find(r => r.key === "foldx")!;
      expect(foldx.ddg).toBe(1.9);
      expect(foldx.counted).toBe(true);
      expect(foldx.caveats).toContain("protvar-stand-in");
      expect(foldx.note).toContain("AF-Q13564-F1");
      expect(ev.foldxStandIn).toEqual({ model: "AF-Q13564-F1", plddt: 91 });
      // 4 counted: FoldX (as ProtVar) + RaSP + ThermoMPNN + StabilityOracle. Never 5 engines.
      expect(ev.agreement.nCounted).toBe(4);
      expect(ev.coverage.label).toBe("4 of 4 engines");
    });

    it("shows the value once: ProtVar's own row is not listed a second time", () => {
      expect(standIn(alphafold).readings.map(r => r.key)).not.toContain("protvar");
      expect(standIn(alphafold).foldxTemplateCheck).toBeNull();
    });

    it("is not an excluded value even when the local run's repair failed or its binary is missing", () => {
      const ev = standIn(alphafold, { foldxRepairFailed: true, foldxBinaryMissing: true });
      expect(ev.readings.find(r => r.key === "foldx")!.counted).toBe(true);
    });

    it("still says why there is no local value when the local run failed or could not run", () => {
      const note = (extra: Record<string, unknown>) => standIn(alphafold, extra).readings.find(r => r.key === "foldx")!.note;
      expect(note({ foldxError: "FoldX build expired on 2026-12-31." })).toContain("Why there is no local value: FoldX build expired on 2026-12-31.");
      expect(note({ foldxBinaryMissing: true })).toContain("FoldX is not installed on the server.");
      expect(note({})).not.toContain("Why there is no local value");
    });

    it("does NOT apply on an experimental or homology template: ProtVar would describe another structure", () => {
      for (const source of ["experimental", "homolog", "client-provided"]) {
        const ev = standIn({ source });
        expect(ev.foldxStandIn).toBeNull();
        expect(ev.readings.find(r => r.key === "foldx")!.ddg).toBeNull();
        expect(ev.readings.find(r => r.key === "protvar")!.counted).toBe(false);
      }
    });

    it("does NOT apply while the local FoldX run is still working: ProtVar keeps its own row", () => {
      // ProtVar's table answers within seconds; the local run can take minutes. Until the local run has
      // ended without a value there is nothing for ProtVar to stand in for.
      const ev = build({ foldx: null, foldxMean: null, protvar: 1.9, structureProvenance: alphafold }, { isFolding: true, foldingStatus: null });
      expect(ev.foldxStandIn).toBeNull();
      expect(ev.readings.find(r => r.key === "foldx")!.ddg).toBeNull();
      expect(ev.readings.find(r => r.key === "protvar")!.ddg).toBe(1.9);
    });

    it("applies once the local run has ended without a value, even while other engines still work", () => {
      const ev = build({ foldx: null, foldxMean: null, protvar: 1.9, structureProvenance: alphafold }, { isFolding: true, foldingStatus: "failed" });
      expect(ev.foldxStandIn).not.toBeNull();
    });

    it("does NOT apply when the template is unknown", () => {
      expect(build({ foldx: null, protvar: 1.9 }).foldxStandIn).toBeNull();
    });

    it("never replaces a local value, even an excluded one", () => {
      const ev = build({ foldx: 0.4, foldxMean: 0.4, protvar: 1.9, foldxRepairFailed: true, structureProvenance: alphafold });
      expect(ev.foldxStandIn).toBeNull();
      expect(ev.readings.find(r => r.key === "foldx")!.ddg).toBe(0.4);
    });

    it("gives the stored verdict, the export and the screen the same answer", () => {
      const energetics = { foldx: null, foldxMean: null, protvar: 1.9, rasp: 0.8, stabilityoracle: 0.6, thermompnn: 0.4, structureProvenance: alphafold };
      const screen = buildEnergeticsEvidence({ foldingEnergetics: energetics }).agreement;
      const stored = computeStabilityConsensus(energetics);
      expect(stored.consensusVerdict).toBe(screen.verdict);
      expect(stored.enginesCounted).toBe(screen.nCounted);
      expect(stored.enginesCounted).toBe(4);
    });

    it("gives the same answer while local FoldX is still running: ProtVar is not counted as FoldX on either", () => {
      const energetics = { foldx: null, foldxMean: null, protvar: 1.9, rasp: 0.8, stabilityoracle: 0.6, thermompnn: 0.4, structureProvenance: alphafold };
      const run = { isFolding: true, foldingStatus: null };
      const screen = buildEnergeticsEvidence({ foldingEnergetics: energetics, ...run }).agreement;
      const stored = computeStabilityConsensus(energetics, run);
      expect(stored.enginesCounted).toBe(screen.nCounted);
      expect(stored.consensusVerdict).toBe(screen.verdict);
      expect(stored.enginesCounted).toBe(3);
      const insights = stabilityConsensusFor({ result: {} as any, foldingEnergetics: energetics, ...run });
      expect(insights?.enginesCounted).toBe(3);
    });
  });
});

describe("a run that is still collecting engines is shown as a snapshot", () => {
  const partial = (extra: Record<string, unknown> = {}, over: Record<string, unknown> = {}) =>
    buildEnergeticsEvidence({
      foldingStatus: "success",
      foldingEnergetics: { foldx: 0.58, foldxMean: 0.58, rasp: 0.08, stabilityoracle: 0.1, ...extra },
      thermompnnStatus: "pending",
      ...over,
    });

  it("marks the agreement provisional while a counting engine runs and at least one has reported", () => {
    const ev = partial();
    expect(ev.running.map(r => r.name)).toContain("ThermoMPNN");
    expect(ev.agreement.nCounted).toBeGreaterThan(0);
    expect(ev.provisional).toBe(true);
  });

  it("says which engines are still running, so the reader knows what may change", () => {
    const s = energeticsSummary(partial());
    expect(s.tone).toBe("warning");
    expect(s.rest.join(" ")).toMatch(/ThermoMPNN is still running, so this reading may change\./);
  });

  it("is final once every engine has settled", () => {
    const ev = partial({ thermompnn: 0.37 }, { thermompnnStatus: "done" });
    expect(ev.running).toHaveLength(0);
    expect(ev.provisional).toBe(false);
    expect(energeticsSummary(ev).rest.join(" ")).not.toContain("still running");
  });

  it("is not provisional when nothing has reported yet: there is no reading to qualify", () => {
    const ev = buildEnergeticsEvidence({ foldingEnergetics: {}, thermompnnStatus: "pending", isFolding: true });
    expect(ev.agreement.nCounted).toBe(0);
    expect(ev.provisional).toBe(false);
  });

  it("is not held back by ProtVar, a reference lookup that never votes", () => {
    const ev = partial({ thermompnn: 0.37, protvar: null, protvarStatus: "pending" }, { thermompnnStatus: "done" });
    expect(ev.provisional).toBe(false);
  });
});

describe("which repair the FoldX value rests on", () => {
  const FIX = "fix-shell:r15-seq14:v1";
  const base = { foldx: 0.16, foldxMean: 0.16, foldxSd: 0.03, rasp: 0.3, thermompnn: 0.1, structureProvenance: { source: "alphafold", chainId: "A", foldxRuns: 5 } };
  const run = (extra: Record<string, unknown>) =>
    buildEnergeticsEvidence({ foldingStatus: "success", foldingEnergetics: { ...base, ...extra } });
  const foldx = (ev: ReturnType<typeof run>) => ev.readings.find(r => r.key === "foldx")!;

  it("discloses a local repair on the value, with how much could move", () => {
    const ev = run({ repairMode: FIX, repairModeIntended: FIX, repairShell: { movableResidues: 29, totalResidues: 442, sphereResidues: 11, radiusA: 15, sequenceBuffer: 14, sequenceBufferApplied: true } });
    expect(ev.structure?.repair).toBe("Repaired locally");
    expect(ev.structure?.repairMode).toBe(FIX);
    expect(foldx(ev).caveats).toContain("local-repair");
    expect(foldx(ev).note).toContain("repaired locally: 29 of 442 residues could move");
    expect(energeticsCaveatDetail("local-repair", "kcal/mol")).toMatch(/variants with a measured stability change/);
    expect(energeticsCaveatDetail("local-repair", "kcal/mol")).toContain(`up to ${LOCAL_REPAIR_BENCHMARK.maxGap.toFixed(2)}`);
  });

  it("says nothing about a local repair for a whole-chain one", () => {
    const ev = run({ repairMode: "full", repairModeIntended: "full" });
    expect(ev.structure?.repair).toBe("Repaired");
    expect(foldx(ev).caveats).not.toContain("local-repair");
  });

  it("keeps the older results working: no mode recorded reads exactly as before", () => {
    const ev = run({});
    expect(ev.structure?.repair).toBe("Repaired");
    expect(ev.structure?.repairMode).toBeNull();
    expect(foldx(ev).caveats).not.toContain("local-repair");
  });

  it("a result that got no repair is not called a local one, even if a local one was intended", () => {
    const ev = run({ repairMode: "none", repairModeIntended: FIX, foldxRepairSkipped: true, foldxRepairSkippedReason: "repair-exceeds-budget" });
    expect(ev.structure?.repairState).toBe("unrepaired");
    expect(foldx(ev).caveats).toContain("unrepaired-template");
    expect(foldx(ev).caveats).not.toContain("local-repair");
  });

  it("records the repair, the conditions and the template extent among the sources", () => {
    const ev = run({
      repairMode: FIX,
      conditions: { pH: 7.4, temperature: 298.15, ionicStrength: 0.15 },
      templateExtent: { residueCount: 442, chainId: "A", firstResidue: 1, lastResidue: 442 },
    });
    const sources = Object.fromEntries(ev.sources);
    expect(sources["FoldX repair"]).toBe("Region around the variant repaired");
    expect(sources["FoldX conditions"]).toBe("pH 7.4 · 298.15 K · 0.15 M");
    expect(sources["Template residues"]).toBe("442 (chain A: 1 to 442)");
  });

  it("does not compare a local repair with ProtVar's whole-chain FoldX as if it were the same procedure", () => {
    const ev = run({ repairMode: FIX, protvar: 1.4, protvarStatus: "done", protvarModel: "AF-P43694-F1" });
    expect(ev.foldxTemplateCheck?.detail).toMatch(/repaired only the region around the variant/);
    const whole = run({ repairMode: "full", protvar: 1.4, protvarStatus: "done", protvarModel: "AF-P43694-F1" });
    expect(whole.foldxTemplateCheck?.detail).not.toMatch(/repaired only the region/);
  });
});

describe("signedDdgNumber — a ΔΔG cell that already names its unit", () => {
  it("keeps the sign and the converted value but drops the unit", () => {
    expect(signedDdgNumber(0.16)).toBe("+0.16");
    expect(signedDdgNumber(-0.08)).toBe("−0.08");
    expect(signedDdgNumber(1, "kJ/mol")).toBe("+4.18");
  });

  it("shows a dash when there is no value", () => {
    expect(signedDdgNumber(null)).toBe("—");
  });
});

describe("hiding pending engines — presentation only", () => {
  const run = {
    foldingStatus: "success" as const,
    foldingEnergetics: { foldx: 0.58, foldxMean: 0.58, rasp: 0.08, stabilityoracle: 0.1 },
    thermompnnStatus: "pending" as const,
  };

  it("still reports the hidden engine as running, so the reading stays provisional", () => {
    const shown = buildEnergeticsEvidence(run);
    const hidden = buildEnergeticsEvidence({ ...run, hidePending: true });
    expect(shown.provisional).toBe(true);
    expect(hidden.provisional).toBe(true);
    expect(hidden.running.map(r => r.key)).toEqual(shown.running.map(r => r.key));
    expect(hidden.coverage.running).toEqual(shown.coverage.running);
  });

  it("does not move a hidden engine into the missing list", () => {
    const shown = buildEnergeticsEvidence(run);
    const hidden = buildEnergeticsEvidence({ ...run, hidePending: true });
    expect(hidden.missing.map(r => r.key)).toEqual(shown.missing.map(r => r.key));
    expect(hidden.coverage.missing.map(o => o.id)).toEqual(shown.coverage.missing.map(o => o.id));
  });
});

describe("formatDdgValue — the figure without its unit", () => {
  it("matches formatDdg minus the suffix, in both units", () => {
    expect(formatDdgValue(1.234)).toBe("1.23");
    expect(formatDdgValue(1, "kJ/mol")).toBe("4.18");
    expect(`${formatDdgValue(1.234)} kcal/mol`).toBe(formatDdg(1.234));
  });

  it("shows a dash for a missing or non-finite value", () => {
    expect(formatDdgValue(null)).toBe("—");
    expect(formatDdgValue(Number.NaN)).toBe("—");
  });
});

describe("learned ΔΔG placeholder disclosures", () => {
  it("discloses ThermoMPNN's placeholder mark and StabilityOracle's calibrated one with its evidence", async () => {
    const { THRESHOLDS_METADATA, THRESHOLD_NOTES } = await import("../thresholds");
    expect(THRESHOLDS_METADATA.citations.thermompnn).toMatch(/recalibration/i);
    expect(THRESHOLD_NOTES.thermompnn).toMatch(/recalibration/i);
    // StabilityOracle's +0.2 was chosen on S669 and checked on Ssym; the notes must say so, not "placeholder".
    expect(THRESHOLDS_METADATA.citations.stabilityoracle).toMatch(/S669.*Ssym/);
    expect(THRESHOLD_NOTES.stabilityoracle).toMatch(/\+0\.2 kcal\/mol.*S669.*Ssym/);

    const ev = buildEnergeticsEvidence({
      foldingStatus: "success",
      foldingEnergetics: { foldx: 0.6, thermompnn: 1.2, stabilityoracle: -0.6 },
    });
    const thermo = ev.readings.find(r => r.key === "thermompnn")!;
    const oracle = ev.readings.find(r => r.key === "stabilityoracle")!;
    expect(thermo.note).toMatch(/recalibration/i);
    // The note under the value must name the mark the scale actually draws.
    expect(oracle.note).toMatch(/\+0\.2 kcal\/mol/);
    expect(oracle.note).not.toMatch(/recalibration|\+1\.0/);
  });

  it("keeps internal names out of the text shown beside ThermoMPNN and StabilityOracle", async () => {
    const { THRESHOLDS_METADATA, THRESHOLD_NOTES } = await import("../thresholds");
    const ev = buildEnergeticsEvidence({
      foldingStatus: "success",
      foldingEnergetics: { foldx: 0.6, thermompnn: 1.2, stabilityoracle: -0.6 },
    });
    const shown = [
      THRESHOLDS_METADATA.citations.thermompnn, THRESHOLD_NOTES.thermompnn,
      THRESHOLDS_METADATA.citations.stabilityoracle, THRESHOLD_NOTES.stabilityoracle,
      ...ev.readings.map(r => r.note ?? ""),
    ];
    for (const text of shown) expect(text).not.toMatch(/sidecar|isStabilizing|pred\/2/);
  });
});
