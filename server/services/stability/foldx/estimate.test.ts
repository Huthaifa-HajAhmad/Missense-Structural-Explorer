import { describe, it, expect, vi } from "vitest";
import { countResidues, foldxQueueCostEstimateMs, foldxRunsEmulated } from "./estimate.ts";
import { foldxPriorP50Ms } from "../../../../src/shared/computeRouting.ts";
import { repairFitsBudget } from "./budget.ts";
import { cleanPdbForFoldX, countIncompleteResidues } from "./pdb-utils.ts";

/** A minimal PDB with `n` residues, each a CA (and an N, which must not double-count). */
function pdb(n: number, header = ""): string {
  const lines = header ? [header] : [];
  for (let i = 1; i <= n; i++) {
    const num = String(i).padStart(4);
    lines.push(`ATOM  ${String(2 * i - 1).padStart(5)}  N   ALA A${num}       0.000   0.000   0.000  1.00 90.00           N`);
    lines.push(`ATOM  ${String(2 * i).padStart(5)}  CA  ALA A${num}       1.000   0.000   0.000  1.00 90.00           C`);
  }
  return lines.join("\n") + "\nEND\n";
}

describe("FoldX queue cost estimate", () => {
  it("counts residues by CA, once each", () => {
    expect(countResidues(pdb(154))).toBe(154);
    expect(countResidues("HEADER nothing\nEND\n")).toBe(0);
  });

  it("is the WP-C prior for the structure's size and repair rule", () => {
    const est = foldxQueueCostEstimateMs(pdb(154))!;
    // Whatever this machine is (native here, Box64 on the ARM server), the estimate uses the same flag.
    // The fixture's residues are N + CA only, i.e. all incomplete: under Box64 that is a repair the runner would not start.
    const repair = repairFitsBudget({ residueCount: 154, incompleteResidues: countIncompleteResidues(cleanPdbForFoldX(pdb(154))), emulated: foldxRunsEmulated() });
    expect(est).toBe(foldxPriorP50Ms({ residues: 154, numberOfRuns: 5, repair }, foldxRunsEmulated()));
    expect(est).toBeGreaterThan(0);
  });

  it("charges the same preparation cost for predicted and experimental coordinates", () => {
    expect(foldxQueueCostEstimateMs(pdb(154, "REMARK   1 ALPHAFOLD MODEL"))).toBe(foldxQueueCostEstimateMs(pdb(154)));
  });

  it("has no estimate for a structure with no residues", () => {
    expect(foldxQueueCostEstimateMs("END\n")).toBeNull();
  });

  it("treats predicted and experimental templates the same for repair eligibility", () => {
    // The retired AlphaFold repair bypass was keyed on exactly these header marks; both templates
    // must therefore cost the same under the current preparation policy (doc/FOLDX_REPAIR_RCA_2026-10-29.md).
    expect(foldxQueueCostEstimateMs(pdb(5, "REMARK   1 ALPHAFOLD MODEL"))).toBe(foldxQueueCostEstimateMs(pdb(5, "EXPDTA    X-RAY DIFFRACTION")));
  });

  it("matches un-prepared estimates when given normalizedPdb and residueCount", () => {
    const completePdb = (n: number): string => {
      const lines: string[] = [];
      let atom = 1;
      for (let i = 1; i <= n; i++) {
        const num = String(i).padStart(4);
        lines.push(`ATOM  ${String(atom++).padStart(5)}  N   ALA A${num}       0.000   0.000   0.000  1.00 90.00           N`);
        lines.push(`ATOM  ${String(atom++).padStart(5)}  CA  ALA A${num}       1.000   0.000   0.000  1.00 90.00           C`);
        lines.push(`ATOM  ${String(atom++).padStart(5)}  C   ALA A${num}       2.000   0.000   0.000  1.00 90.00           C`);
        lines.push(`ATOM  ${String(atom++).padStart(5)}  O   ALA A${num}       3.000   0.000   0.000  1.00 90.00           O`);
        lines.push(`ATOM  ${String(atom++).padStart(5)}  CB  ALA A${num}       1.000   1.000   0.000  1.00 90.00           C`);
      }
      return lines.join("\n") + "\nEND\n";
    };

    for (const wtPdb of [pdb(154), completePdb(154), pdb(300)]) {
      const normalizedPdb = cleanPdbForFoldX(wtPdb);
      const residueCount = countResidues(normalizedPdb);
      expect(foldxQueueCostEstimateMs(wtPdb, 5, { normalizedPdb, residueCount })).toBe(
        foldxQueueCostEstimateMs(wtPdb, 5)
      );
    }

    expect(foldxQueueCostEstimateMs(pdb(10), 5, { normalizedPdb: "", residueCount: 0 })).toBeNull();
  });

  it("skips redundant PDB line splits when prepared template metadata is provided", () => {
    const raw300 = pdb(300);
    const norm300 = cleanPdbForFoldX(raw300);
    const prepared300 = { normalizedPdb: norm300, residueCount: countResidues(norm300) };

    const splitSpy300 = vi.spyOn(String.prototype, "split");
    let calls300 = -1;
    let calls300Unprepared = -1;
    try {
      foldxQueueCostEstimateMs(raw300, 5, prepared300);
      calls300 = splitSpy300.mock.calls.length;
      splitSpy300.mockClear();
      foldxQueueCostEstimateMs(raw300, 5);
      calls300Unprepared = splitSpy300.mock.calls.length;
    } finally {
      splitSpy300.mockRestore();
    }
    expect(calls300).toBe(0);
    expect(calls300Unprepared).toBe(1);

    const raw154 = pdb(154);
    const norm154 = cleanPdbForFoldX(raw154);
    const prepared154 = { normalizedPdb: norm154, residueCount: countResidues(norm154) };

    const splitSpy154 = vi.spyOn(String.prototype, "split");
    let calls154 = -1;
    let calls154Unprepared = -1;
    try {
      foldxQueueCostEstimateMs(raw154, 5, prepared154);
      calls154 = splitSpy154.mock.calls.length;
      splitSpy154.mockClear();
      foldxQueueCostEstimateMs(raw154, 5);
      calls154Unprepared = splitSpy154.mock.calls.length;
    } finally {
      splitSpy154.mockRestore();
    }
    expect(calls154).toBe(0);
    expect(calls154Unprepared).toBe(2);
  });
});
