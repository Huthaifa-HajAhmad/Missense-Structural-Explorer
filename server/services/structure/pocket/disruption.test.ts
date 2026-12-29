import { describe, it, expect, vi, afterEach } from "vitest";
import * as sasaRunner from "../sasa-runner.ts";
import { predictStructuralDisruption } from "./disruption.ts";

vi.mock("../sasa-runner.ts", { spy: true });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("predictStructuralDisruption (site measurements)", () => {
  // Minimal synthetic PDB with HELIX and ATOM records
  const mockHelixPdb = [
    "HELIX    1   1 ALA A    1  ALA A    5  1                                   5",
    "ATOM      1  N   ALA A   1       0.000   0.000   0.000  1.00 90.00           N",
    "ATOM      2  CA  ALA A   1       1.458   0.000   0.000  1.00 90.00           C",
    "ATOM      3  C   ALA A   1       2.000   1.400   0.000  1.00 90.00           C",
    "ATOM      4  O   ALA A   1       1.300   2.400   0.000  1.00 90.00           O",
    "ATOM      5  N   ALA A   2       3.300   1.400   0.000  1.00 90.00           N",
    "ATOM      6  CA  ALA A   2       4.000   2.700   0.000  1.00 90.00           C",
    "ATOM      7  N   ALA A   3       5.000   2.700   0.000  1.00 90.00           N",
    "ATOM      8  CA  ALA A   3       6.000   3.700   0.000  1.00 90.00           C"
  ].join("\n");

  it("returns measurements only, with no disruption verdict", async () => {
    const result = await predictStructuralDisruption(mockHelixPdb, 2, "A");
    expect(result.neighborCount).toBe(2);
    expect(result).not.toHaveProperty("level");
    expect(result).not.toHaveProperty("reason");
    expect(result).not.toHaveProperty("unavailableReason");
  }, 15000);

  it("reports an AlphaFold model's B column as pLDDT", async () => {
    const result = await predictStructuralDisruption(mockHelixPdb, 2, "A", "alphafold");
    expect(result.plddt).toBe(90);
    expect(result.bFactorKind).toBe("plddt");
  }, 15000);

  it("never reports a crystal structure's temperature factor as pLDDT", async () => {
    // NAE1 p.Asp116Gly: the inspector printed "pLDDT 94.5 (Very High)" for 1YOV's B-factor.
    const result = await predictStructuralDisruption(mockHelixPdb, 2, "A", "experimental");
    expect(result.plddt).toBeNull();
    expect(result.bFactor).toBe(90);
    expect(result.bFactorKind).toBe("temperature-factor");
  }, 15000);

  it("says why when the target residue is not present in the structure", async () => {
    const result = await predictStructuralDisruption(mockHelixPdb, 99, "A");
    expect(result.unavailableReason).toContain("Target residue not found in structure");
  });

  it("ignores subsequent NMR models after ENDMDL and leaves unmeasured burialStatus undefined", async () => {
    vi.spyOn(sasaRunner, "executeSasaEval").mockResolvedValueOnce({ status: "error", message: "SASA unavailable" });
    const singleResNmrPdb = [
      "MODEL        1",
      "ATOM      1  CA  ALA A   2       1.000   1.000   1.000  1.00 85.00           C",
      "ENDMDL",
      "MODEL        2",
      "ATOM      2  CA  ALA A   2       1.000   1.000   1.000  1.00 10.00           C",
      "ENDMDL"
    ].join("\n");
    const result = await predictStructuralDisruption(singleResNmrPdb, 2, "A", "alphafold");
    expect(result.plddt).toBe(85);
    expect(result.neighborCount).toBe(0);
    expect(result.burialStatus).toBeUndefined();
  }, 15000);

  function formatAtomLine(
    record: "ATOM  " | "HETATM",
    serial: number,
    atomName: string,
    altLoc: string,
    resName: string,
    chain: string,
    resSeq: number,
    insCode: string,
    x: number,
    y: number,
    z: number,
    bFactor: number,
    element: string
  ): string {
    return (
      record +
      String(serial).padStart(5) +
      " " +
      (atomName.length === 4 ? atomName : ` ${atomName.padEnd(3)}`) +
      altLoc +
      resName.padStart(3) +
      " " +
      chain +
      String(resSeq).padStart(4) +
      insCode +
      "   " +
      x.toFixed(3).padStart(8) +
      y.toFixed(3).padStart(8) +
      z.toFixed(3).padStart(8) +
      "  1.00" +
      bFactor.toFixed(2).padStart(6) +
      "          " +
      element.padStart(2)
    );
  }

  it("reads HETATM selenomethionine (MSE) target and neighbor CA atoms", async () => {
    vi.spyOn(sasaRunner, "executeSasaEval").mockResolvedValueOnce({ status: "error", message: "mocked" });
    const pdb = [
      formatAtomLine("HETATM", 1, "CA", " ", "MSE", "A", 10, " ", 0, 0, 0, 82.5, "C"),
      formatAtomLine("HETATM", 2, "CA", " ", "MSE", "A", 11, " ", 3.8, 0, 0, 70.0, "C"),
      formatAtomLine("ATOM  ", 3, "CA", " ", "ALA", "A", 12, " ", 7.6, 0, 0, 65.0, "C"),
      formatAtomLine("HETATM", 4, "CA", " ", "MSE", "A", 99, " ", 25.0, 0, 0, 40.0, "C"),
    ].join("\n");

    const result = await predictStructuralDisruption(pdb, 10, "A", "experimental");
    expect(result.unavailableReason).toBeUndefined();
    expect(result.bFactor).toBe(82.5);
    expect(result.plddt).toBeNull();
    expect(result.neighborCount).toBe(2);
  });

  it("ignores altLoc B and keeps altLoc A and blank when reading CA coordinates and B-factor", async () => {
    vi.spyOn(sasaRunner, "executeSasaEval").mockResolvedValueOnce({ status: "error", message: "mocked" });
    const pdb = [
      // Target altLoc B appears BEFORE altLoc A; B-factor and coords must come from altLoc A.
      formatAtomLine("ATOM  ", 1, "CA", "B", "ALA", "A", 5, " ", 50, 50, 50, 12.5, "C"),
      formatAtomLine("ATOM  ", 2, "CA", "A", "ALA", "A", 5, " ", 0, 0, 0, 88.25, "C"),
      formatAtomLine("ATOM  ", 3, "CA", " ", "VAL", "A", 6, " ", 3.8, 0, 0, 80.0, "C"),
      formatAtomLine("ATOM  ", 4, "CA", "A", "LEU", "A", 7, " ", 5.0, 0, 0, 75.0, "C"),
      formatAtomLine("ATOM  ", 5, "CA", "B", "LEU", "A", 7, " ", 6.0, 0, 0, 20.0, "C"),
      formatAtomLine("ATOM  ", 6, "CA", "B", "GLY", "A", 8, " ", 2.0, 0, 0, 30.0, "C"),
    ].join("\n");

    const result = await predictStructuralDisruption(pdb, 5, "A", "alphafold");
    expect(result.plddt).toBe(88.25);
    expect(result.bFactor).toBe(88.25);
    expect(result.neighborCount).toBe(2);
  });

  it("counts insertion-code neighbors separately while excluding target insertion codes on the same chain", async () => {
    vi.spyOn(sasaRunner, "executeSasaEval").mockResolvedValueOnce({ status: "error", message: "mocked" });
    const pdb = [
      formatAtomLine("ATOM  ", 1, "CA", " ", "ALA", "A", 2, " ", 0, 0, 0, 90.0, "C"),
      formatAtomLine("ATOM  ", 2, "CA", " ", "SER", "A", 2, "A", 3.0, 0, 0, 90.0, "C"),
      formatAtomLine("ATOM  ", 3, "CA", " ", "THR", "A", 100, " ", 5.0, 0, 0, 90.0, "C"),
      formatAtomLine("ATOM  ", 4, "CA", " ", "TYR", "A", 100, "A", 6.0, 0, 0, 90.0, "C"),
      formatAtomLine("ATOM  ", 5, "CA", " ", "GLY", "B", 2, " ", 7.0, 0, 0, 90.0, "C"),
    ].join("\n");

    const result = await predictStructuralDisruption(pdb, 2, "A", "alphafold");
    expect(result.neighborCount).toBe(3);
  });

  it("falls back to the first target atom when the target residue lacks a CA atom", async () => {
    vi.spyOn(sasaRunner, "executeSasaEval").mockResolvedValueOnce({ status: "error", message: "mocked" });
    const pdb = [
      formatAtomLine("ATOM  ", 1, "N", " ", "ALA", "A", 2, " ", 1.0, 2.0, 3.0, 66.0, "N"),
      formatAtomLine("ATOM  ", 2, "CB", " ", "ALA", "A", 2, " ", 30.0, 30.0, 30.0, 55.0, "C"),
      formatAtomLine("ATOM  ", 3, "CA", " ", "VAL", "A", 3, " ", 4.0, 2.0, 3.0, 80.0, "C"),
      formatAtomLine("ATOM  ", 4, "CA", " ", "LEU", "A", 4, " ", 31.0, 30.0, 30.0, 80.0, "C"),
    ].join("\n");

    const result = await predictStructuralDisruption(pdb, 2, "A", "alphafold");
    expect(result.unavailableReason).toBeUndefined();
    expect(result.neighborCount).toBe(1);
    expect(result.plddt).toBeNull();
    expect(result.bFactor).toBeNull();
  });

  it("locks onto the first matching residue chain when chain is omitted, including blank chain", async () => {
    const sasaSpy = vi.spyOn(sasaRunner, "executeSasaEval").mockResolvedValue({ status: "error", message: "mocked" });
    const blankChainPdb = [
      formatAtomLine("ATOM  ", 1, "N", " ", "ALA", " ", 2, " ", 0.0, 0.0, 0.0, 50.0, "N"),
      formatAtomLine("ATOM  ", 2, "CA", " ", "ALA", " ", 2, " ", 1.0, 0.0, 0.0, 77.5, "C"),
      formatAtomLine("ATOM  ", 3, "CA", " ", "GLY", "B", 2, " ", 4.0, 0.0, 0.0, 21.0, "C"),
    ].join("\n");

    const blankResult = await predictStructuralDisruption(blankChainPdb, 2, undefined, "alphafold");
    expect(blankResult.unavailableReason).toBeUndefined();
    expect(blankResult.plddt).toBe(77.5);
    expect(blankResult.neighborCount).toBe(1);
    expect(sasaSpy).toHaveBeenLastCalledWith(blankChainPdb, "A", 2);

    const namedChainPdb = [
      formatAtomLine("ATOM  ", 1, "N", " ", "ALA", "B", 2, " ", 0.0, 0.0, 0.0, 50.0, "N"),
      formatAtomLine("ATOM  ", 2, "CA", " ", "ALA", "B", 2, " ", 1.0, 0.0, 0.0, 91.25, "C"),
      formatAtomLine("ATOM  ", 3, "CA", " ", "GLY", "C", 2, " ", 4.0, 0.0, 0.0, 19.0, "C"),
    ].join("\n");

    const namedResult = await predictStructuralDisruption(namedChainPdb, 2, undefined, "alphafold");
    expect(namedResult.plddt).toBe(91.25);
    expect(namedResult.neighborCount).toBe(1);
    expect(sasaSpy).toHaveBeenLastCalledWith(namedChainPdb, "B", 2);
  });

  it("passes byte-exact LF-normalized firstModelPdb without ENDMDL or Model 2 lines for CRLF NMR inputs", async () => {
    const sasaSpy = vi.spyOn(sasaRunner, "executeSasaEval").mockResolvedValueOnce({ status: "error", message: "mocked" });
    sasaSpy.mockClear();
    const model1Lines = [
      "MODEL        1",
      formatAtomLine("ATOM  ", 1, "CA", " ", "ALA", "A", 2, " ", 1.0, 1.0, 1.0, 85.0, "C"),
      formatAtomLine("ATOM  ", 2, "CA", " ", "VAL", "A", 3, " ", 4.8, 1.0, 1.0, 80.0, "C"),
    ];
    const crlfNmrPdb = [
      ...model1Lines,
      "ENDMDL",
      "MODEL        2",
      formatAtomLine("ATOM  ", 3, "CA", " ", "ALA", "A", 2, " ", 1.0, 1.0, 1.0, 10.0, "C"),
      "ENDMDL",
    ].join("\r\n");

    const result = await predictStructuralDisruption(crlfNmrPdb, 2, "A", "alphafold");
    expect(result.plddt).toBe(85);
    expect(result.neighborCount).toBe(1);
    expect(sasaSpy).toHaveBeenCalledTimes(1);
    const passedPdb = sasaSpy.mock.calls[0][0];
    expect(passedPdb).toBe(model1Lines.join("\n"));
    expect(passedPdb).not.toContain("\r");
    expect(passedPdb).not.toContain("ENDMDL");
    expect(passedPdb).not.toContain("MODEL        2");
  });
});
