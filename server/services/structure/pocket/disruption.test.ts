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
});
