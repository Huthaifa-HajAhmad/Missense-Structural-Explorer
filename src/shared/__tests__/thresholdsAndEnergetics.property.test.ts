import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  evaluateAlphaGenomeAvi,
  evaluateCadd,
  evaluatePopEve,
  evaluateSplicePredictor,
  stringConfidenceTier,
} from "../thresholds/evaluators";
import { buildEnergeticsEvidence } from "../energeticsEvidence";

describe("Predictor threshold evaluators — exact zero/missingness boundaries", () => {
  const MISSING_VALUES = [
    null,
    undefined,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ] as const;

  it("treats null, undefined, NaN, and ±Infinity uniformly as missing across every evaluator", () => {
    for (const v of MISSING_VALUES) {
      expect(stringConfidenceTier(v as any)).toBeNull();
      expect(evaluateAlphaGenomeAvi({ aviPhred: v as any })).toBe("unavailable");
      expect(evaluateCadd(v as any)).toBe("unavailable");
      expect(evaluatePopEve(v as any)).toBe("unavailable");
      expect(evaluateSplicePredictor(null, { max_ds: v as any })).toBe("unavailable");
    }
    expect(evaluateAlphaGenomeAvi(null)).toBe("unavailable");
    expect(evaluateAlphaGenomeAvi(undefined)).toBe("unavailable");
    expect(evaluateSplicePredictor(null, null)).toBe("unavailable");
  });

  it("accepts phred === 0 as a valid non-negative score while rejecting negative PHRED values", () => {
    expect(evaluateAlphaGenomeAvi({ aviPhred: 0 })).toBe("vus");
    expect(evaluateAlphaGenomeAvi({ aviPhred: -0.0001 })).toBe("unavailable");

    expect(evaluateCadd(0)).toBe("benign");
    expect(evaluateCadd(-0.0001)).toBe("unavailable");
  });
});

describe("Energetics evidence — pLDDT=70 boundaries, missing-value caveat guards, and consensus properties", () => {
  it("applies low-plddt caveat strictly below 70.0 (not at 70.0) for both template pLDDT and ProtVar pLDDT", () => {
    const at70 = buildEnergeticsEvidence({
      plddt: 70,
      foldingStatus: "success",
      foldingEnergetics: {
        foldxMean: 2.1,
        thermompnn: 1.4,
        protvar: 1.9,
        protvarPlddt: 70,
        structureProvenance: { source: "alphafold" },
      },
    });
    expect(at70.lowPlddt).toBeNull();
    for (const r of at70.readings) {
      expect(r.caveats).not.toContain("low-plddt");
    }

    const below70 = buildEnergeticsEvidence({
      plddt: 69.9,
      foldingStatus: "success",
      foldingEnergetics: {
        foldxMean: 2.1,
        thermompnn: 1.4,
        protvar: 1.9,
        protvarPlddt: 69.9,
        structureProvenance: { source: "alphafold" },
      },
    });
    expect(below70.lowPlddt).toBe(69.9);
    expect(below70.readings.find((r) => r.key === "foldx")?.caveats).toContain("low-plddt");
    expect(below70.readings.find((r) => r.key === "thermompnn")?.caveats).toContain("low-plddt");
    expect(below70.readings.find((r) => r.key === "protvar")?.caveats).toContain("low-plddt");

    // ProtVar stand-in uses protvarPlddt (not local template pLDDT) for its low-plddt boundary.
    const standInAt70 = buildEnergeticsEvidence({
      plddt: 55,
      foldingStatus: "unavailable",
      foldingEnergetics: {
        foldxMean: null,
        foldx: null,
        thermompnn: 1.4,
        protvar: 2.0,
        protvarPlddt: 70,
        structureProvenance: { source: "alphafold" },
      },
    });
    expect(standInAt70.foldxStandIn).not.toBeNull();
    expect(standInAt70.readings.find((r) => r.key === "foldx")?.caveats).toEqual(["protvar-stand-in"]);
    expect(standInAt70.readings.find((r) => r.key === "thermompnn")?.caveats).toContain("low-plddt");
  });

  it("never attaches value caveats, notes, or non-muted callTone to engines without a numeric ΔΔG", () => {
    const emptyWithFlags = buildEnergeticsEvidence({
      plddt: 50,
      foldingStatus: "failed",
      foldingEnergetics: {
        foldxMean: null,
        foldx: null,
        foldxRepairFailed: true,
        thermompnn: null,
        stabilityoracle: null,
        rasp: null,
        protvar: null,
        protvarPlddt: 50,
        structureProvenance: { source: "alphafold" },
      },
    });

    for (const r of emptyWithFlags.readings) {
      expect(r.ddg).toBeNull();
      expect(r.caveats).toEqual([]);
      expect(r.note).toBeNull();
      expect(r.callTone).toBe("muted");
    }
  });

  it("satisfies FOLDX_STAND_IN_RULE, <=4 engine cap, and median bounds across randomized engine panels", () => {
    const optDdg = fc.option(fc.double({ min: -5, max: 10, noNaN: true }), { nil: null });
    const sourceArb = fc.constantFrom("alphafold", "experimental", "homolog", null);

    fc.assert(
      fc.property(
        optDdg,
        optDdg,
        optDdg,
        optDdg,
        optDdg,
        fc.boolean(),
        fc.boolean(),
        sourceArb,
        (foldxMean, rasp, thermompnn, stabilityoracle, protvar, isFolding, repairFailed, source) => {
          const ev = buildEnergeticsEvidence({
            isFolding,
            foldingStatus: isFolding ? null : foldxMean !== null ? "success" : "unavailable",
            foldingEnergetics: {
              foldxMean,
              foldx: foldxMean,
              foldxRepairFailed: repairFailed,
              rasp,
              thermompnn,
              stabilityoracle,
              protvar,
              structureProvenance: source ? { source } : null,
            },
          });

          // ProtVar is reference-only and never adds a 5th vote.
          expect(ev.agreement.nCounted).toBeLessThanOrEqual(4);
          expect(
            ev.agreement.destabilizing.length +
              ev.agreement.moderate.length +
              ev.agreement.notDestabilizing.length
          ).toBe(ev.agreement.nCounted);

          // Stand-in activates iff local FoldX ended with no value AND template is AlphaFold AND protvar exists.
          const expectedStandIn =
            !isFolding && foldxMean === null && protvar !== null && source === "alphafold";
          expect(ev.foldxStandIn !== null).toBe(expectedStandIn);

          if (ev.agreement.nCounted > 0) {
            expect(ev.agreement.median).not.toBeNull();
            expect(ev.agreement.min).not.toBeNull();
            expect(ev.agreement.max).not.toBeNull();
            expect(ev.agreement.median!).toBeGreaterThanOrEqual(ev.agreement.min!);
            expect(ev.agreement.median!).toBeLessThanOrEqual(ev.agreement.max!);
          } else {
            expect(ev.agreement.median).toBeNull();
          }
        }
      ),
      { seed: 20261213, numRuns: 250 }
    );
  });
});
