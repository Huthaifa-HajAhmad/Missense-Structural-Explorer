import { describe, it, expect, afterEach, vi } from "vitest";
import { validateFoldxAgentResult, validateP2RankAgentResult, toolVersionProblem } from "./agent-results.ts";

function atom(serial: number, name: string, res: string, chain: string, seq: number, x: number) {
  return `ATOM  ${String(serial).padStart(5)} ${name.padEnd(4)} ${res} ${chain}${String(seq).padStart(4)}    ${x.toFixed(3).padStart(8)}${"0.000".padStart(8)}${"0.000".padStart(8)}  1.00 50.00           ${name[0]}`;
}
const pdb = (res: string[], chain = "A") => res.flatMap((r, i) => [atom(i * 2 + 1, "N", r, chain, i + 1, i * 3.8), atom(i * 2 + 2, "CA", r, chain, i + 1, i * 3.8 + 1.4)]).join("\n") + "\nEND\n";

function recLine(
  rec: "ATOM  " | "HETATM",
  serial: number,
  atomName4: string,
  altLoc1: string,
  res3: string,
  chain1: string,
  seq: number,
  insCode1 = " ",
  element2 = " C",
) {
  return `${rec}${String(serial).padStart(5)} ${atomName4}${altLoc1}${res3} ${chain1}${String(seq).padStart(4)}${insCode1}   ${"1.000".padStart(8)}${"0.000".padStart(8)}${"0.000".padStart(8)}  1.00 50.00          ${element2}`;
}

const WT = pdb(["ALA", "VAL", "GLY", "LEU"]);
const job = { wtPdb: WT, mutation: "VA2E" };
const ok = (over: Record<string, unknown> = {}) => ({
  status: "success",
  pdb: pdb(["ALA", "GLU", "GLY", "LEU"]),
  ddG: 1.8,
  foldedResidueIndex: 2,
  resolvedChain: "A",
  energetics: { foldxMean: 1.8, rawDdGs: [1.7, 1.9] },
  ...over,
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.AGENT_ACCEPTED_FOLDX_VERSIONS;
});

describe("validateFoldxAgentResult", () => {
  it("accepts a result for the job it was given, and drops fields it does not know", () => {
    const v = validateFoldxAgentResult(job, { ...ok(), injected: "<script>" }, "5.1");
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.result).not.toHaveProperty("injected");
  });

  it.each([
    ["a result for another residue", ok({ foldedResidueIndex: 3 }), /residue 3/],
    ["another chain", ok({ resolvedChain: "B" }), /chain B/],
    ["the wild type at the site", ok({ pdb: WT }), /is VAL, not GLU/],
    ["a structure missing most of the template", ok({ pdb: pdb(["ALA", "GLU"]) }), /keeps 2 of the template's 4/],
    ["an impossible ddG", ok({ ddG: 5000, energetics: { foldxMean: 5000 } }), /ddG/],
    ["a non-number ddG", ok({ ddG: "1.8" }), /ddG/],
    ["a mean that disagrees with ddG", ok({ energetics: { foldxMean: -3 } }), /disagree/],
    ["a soft failure sent as a result", ok({ status: "failed" }), /status/],
  ])("refuses %s", (_label, result, why) => {
    const v = validateFoldxAgentResult(job, result, "5.1");
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reasons.join(" ")).toMatch(why);
  });

  it("checks the tool version, and the admin's allow-list when one is set", () => {
    expect(toolVersionProblem("foldx", "5.1")).toBeNull();
    expect(toolVersionProblem("foldx", "rm -rf /")).toMatch(/not a version/);
    process.env.AGENT_ACCEPTED_FOLDX_VERSIONS = "5.1, 5.2";
    expect(validateFoldxAgentResult(job, ok(), "5.0").ok).toBe(false);
    expect(validateFoldxAgentResult(job, ok(), "5.2").ok).toBe(true);
  });

  describe("repair mode (a different estimator is a different answer)", () => {
    const FIX = "fix-shell:r15-seq14:v1";
    const big = (mutate: boolean) => {
      const res = Array.from({ length: 240 }, (_, i) => (i === 1 && mutate ? "GLU" : i === 1 ? "VAL" : "ALA"));
      return pdb(res);
    };
    const bigJob = { wtPdb: big(false), mutation: "VA2E" };
    const bigOk = (over: Record<string, unknown> = {}) =>
      ok({ pdb: big(true), energetics: { foldxMean: 1.8, rawDdGs: [1.7, 1.9] }, ...over });

    it("accepts the mode the template size asks for, on either side of the threshold", () => {
      expect(validateFoldxAgentResult(job, ok({ energetics: { foldxMean: 1.8, repairMode: "full" } }), "5.1").ok).toBe(true);
      expect(validateFoldxAgentResult(bigJob, bigOk({ energetics: { foldxMean: 1.8, repairMode: FIX } }), "5.1").ok).toBe(true);
    });

    it("refuses a whole-chain result where the template needs the local repair", () => {
      const v = validateFoldxAgentResult(bigJob, bigOk({ energetics: { foldxMean: 1.8, repairMode: "full" } }), "5.1");
      expect(v.ok).toBe(false);
      if (!v.ok) expect(v.reasons.join(" ")).toMatch(/used repair "full", this template needs "fix-shell/);
    });

    it("refuses a result that names no mode when the local repair was required", () => {
      const v = validateFoldxAgentResult(bigJob, bigOk({ energetics: { foldxMean: 1.8 } }), "5.1");
      expect(v.ok).toBe(false);
      if (!v.ok) expect(v.reasons.join(" ")).toMatch(/does not say which repair/);
    });

    it("accepts a disclosed unrepaired result, which the cache refuses to store", () => {
      const v = validateFoldxAgentResult(bigJob, bigOk({ energetics: { foldxMean: 1.8, repairMode: "none" } }), "5.1");
      expect(v.ok).toBe(true);
    });
  });

  it("scans multi-line FoldX and P2Rank PDB strings without calling String.prototype.split on multi-line inputs", () => {
    const resWt = Array.from({ length: 240 }, (_, i) => (i === 1 ? "VAL" : "ALA"));
    const resMut = Array.from({ length: 240 }, (_, i) => (i === 1 ? "GLU" : "ALA"));
    const wtPdb = pdb(resWt);
    const mutPdb = pdb(resMut);
    const pocketPayload = {
      pocketResidues: [{ index: 4, chain: "A", name: "LEU", distance: 3.2, score: 0.4 }],
      pocketScore: 61,
      pocketVolume: 0,
      likelyCofactor: "x",
      status: "success",
      provenance: { engine: "p2rank", scoreSource: "probability", volumeSource: "unavailable" },
    };

    // Warm up Zod v4's JIT schema compilation, which calls String.prototype.split("\n") on first use.
    validateFoldxAgentResult(
      { wtPdb, mutation: "VA2E" },
      {
        ...ok({ pdb: mutPdb }),
        wtReferencePdb: wtPdb,
        energetics: { foldxMean: 1.8, repairMode: "fix-shell:r15-seq14:v1" },
      },
      "5.1",
    );
    validateP2RankAgentResult({ pdbText: WT }, pocketPayload, "2.6-alpha");

    const splitSpy = vi.spyOn(String.prototype, "split");
    const foldxCheck = validateFoldxAgentResult(
      { wtPdb, mutation: "VA2E" },
      {
        ...ok({ pdb: mutPdb }),
        wtReferencePdb: wtPdb,
        energetics: { foldxMean: 1.8, repairMode: "fix-shell:r15-seq14:v1" },
      },
      "5.1",
    );
    const p2rankCheck = validateP2RankAgentResult({ pdbText: WT }, pocketPayload, "2.6-alpha");

    expect(foldxCheck.ok).toBe(true);
    expect(p2rankCheck.ok).toBe(true);
    const multilineSplits = splitSpy.mock.instances.filter((s) => typeof s === "string" && s.includes("\n"));
    expect(multilineSplits).toHaveLength(0);
  });

  it("matches cleanPdbForFoldX parity on blank chain, HETATM MSE, altLoc '1', non-MSE HETATM CA ion, hydrogen element 'H', and ENDMDL", () => {
    const model2Extras = Array.from({ length: 50 }, (_, i) =>
      recLine("ATOM  ", 20 + i, " CA ", " ", "ALA", " ", 5 + i, " ", " C"),
    );
    const trickyWt = [
      "MODEL        1",
      recLine("HETATM", 1, " CA ", " ", "MSE", " ", 1, " ", " C"),
      recLine("ATOM  ", 2, " CA ", "1", "VAL", " ", 2, " ", " C"),
      recLine("ATOM  ", 3, " CA ", " ", "GLY", " ", 3, " ", " C"),
      recLine("ATOM  ", 4, " CA ", " ", "LEU", " ", 4, " ", " C"),
      recLine("HETATM", 5, "CA  ", " ", " CA", "A", 999, " ", "CA"),
      recLine("ATOM  ", 6, " CA ", " ", "ALA", " ", 998, " ", " H"),
      "ENDMDL",
      "MODEL        2",
      ...model2Extras,
      "ENDMDL",
      "END",
    ].join("\r\n") + "\r\n";

    const validMut = pdb(["MET", "GLU", "GLY", "LEU"], "A");
    const accepted = validateFoldxAgentResult(
      { wtPdb: trickyWt, mutation: "VA2E" },
      ok({ pdb: validMut, energetics: { foldxMean: 1.8, repairMode: "full" } }),
      "5.1",
    );
    expect(accepted.ok).toBe(true);

    const missingFourth = pdb(["MET", "GLU", "GLY"], "A");
    const shortCheck = validateFoldxAgentResult(
      { wtPdb: trickyWt, mutation: "VA2E" },
      ok({ pdb: missingFourth, energetics: { foldxMean: 1.8, repairMode: "full" } }),
      "5.1",
    );
    expect(shortCheck.ok).toBe(false);
    if (!shortCheck.ok) expect(shortCheck.reasons.join(" ")).toMatch(/keeps 3 of the template's 4 residues/);
  });

  it("enforces first-CA-wins when duplicate CA records target the mutated residue in pdb or wtReferencePdb", () => {
    const dupMutPdb = [
      recLine("ATOM  ", 1, " CA ", " ", "ALA", "A", 1),
      recLine("ATOM  ", 2, " CA ", " ", "VAL", "A", 2),
      recLine("ATOM  ", 3, " CA ", " ", "GLU", "A", 2),
      recLine("ATOM  ", 4, " CA ", " ", "GLY", "A", 3),
      recLine("ATOM  ", 5, " CA ", " ", "LEU", "A", 4),
      "END",
    ].join("\n") + "\n";

    const mutAttempt = validateFoldxAgentResult(job, ok({ pdb: dupMutPdb }), "5.1");
    expect(mutAttempt.ok).toBe(false);
    if (!mutAttempt.ok) expect(mutAttempt.reasons.join(" ")).toMatch(/is VAL, not GLU/);

    const dupWtRefPdb = [
      recLine("ATOM  ", 1, " CA ", " ", "ALA", "A", 1),
      recLine("ATOM  ", 2, " CA ", " ", "ALA", "A", 2),
      recLine("ATOM  ", 3, " CA ", " ", "VAL", "A", 2),
      recLine("ATOM  ", 4, " CA ", " ", "GLY", "A", 3),
      recLine("ATOM  ", 5, " CA ", " ", "LEU", "A", 4),
      "END",
    ].join("\n") + "\n";

    const wtRefAttempt = validateFoldxAgentResult(job, ok({ wtReferencePdb: dupWtRefPdb }), "5.1");
    expect(wtRefAttempt.ok).toBe(false);
    if (!wtRefAttempt.ok) expect(wtRefAttempt.reasons.join(" ")).toMatch(/paired wild type has ALA at residue 2, not VAL/);
  });
});

describe("validateP2RankAgentResult", () => {
  const job = { pdbText: WT }; // ALA1 VAL2 GLY3 LEU4, chain A
  const pocket = {
    pocketResidues: [{ index: 4, chain: "A", name: "LEU", distance: 3.2, score: 0.4 }],
    pocketScore: 61,
    pocketVolume: 0,
    likelyCofactor: "x",
    status: "success",
    provenance: { engine: "p2rank", scoreSource: "probability", volumeSource: "unavailable" },
  };
  it("accepts P2Rank's answers and refuses anything else", () => {
    expect(validateP2RankAgentResult(job, pocket, "2.6-alpha").ok).toBe(true);
    expect(validateP2RankAgentResult(job, { ...pocket, pocketResidues: [], status: "none_detected", provenance: undefined }, "2.6-alpha").ok).toBe(true);
    expect(validateP2RankAgentResult(job, { ...pocket, provenance: { ...pocket.provenance, engine: "fpocket" } }, "2.6-alpha").ok).toBe(false);
    expect(validateP2RankAgentResult(job, { ...pocket, status: "fallback" }, "2.6-alpha").ok).toBe(false);
    expect(validateP2RankAgentResult(job, { ...pocket, pocketScore: -1 }, "2.6-alpha").ok).toBe(false);
  });

  it("refuses pocket residues that are not in the job's structure", () => {
    const v = validateP2RankAgentResult(job, { ...pocket, pocketResidues: [{ index: 4, chain: "A", name: "TRP", distance: 3, score: 0.4 }] }, "2.6-alpha");
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reasons.join(" ")).toMatch(/not in the job's structure/);
    expect(validateP2RankAgentResult(job, { ...pocket, pocketResidues: [{ index: 99, chain: "A", name: "LEU", distance: 3, score: 0.4 }] }, "2.6-alpha").ok).toBe(false);
  });

  it("preserves sortResiduesMap overwrite precedence for insertion-code and mixed-case chain collisions while rejecting altLoc '1' and post-ENDMDL lines", () => {
    const trickyPdb = [
      recLine("ATOM  ", 1, " CA ", " ", "GLY", "A", 100, "A"),
      recLine("ATOM  ", 2, " CA ", " ", "ALA", "A", 100, " "),
      recLine("ATOM  ", 3, " CA ", " ", "TRP", "A", 100, " "),
      recLine("ATOM  ", 4, " CA ", " ", "CYS", "A", 100, "A"),
      recLine("ATOM  ", 5, " CA ", " ", "PHE", "B", 200, " "),
      recLine("ATOM  ", 6, " CA ", " ", "TYR", "b", 200, " "),
      recLine("ATOM  ", 7, "CA  ", "1", "SER", "A", 101, " "),
      "ENDMDL",
      recLine("ATOM  ", 8, " CA ", " ", "LEU", "A", 102, " "),
      "END",
    ].join("\n") + "\n";

    const checkResidue = (chain: string, index: number, name: string) =>
      validateP2RankAgentResult(
        { pdbText: trickyPdb },
        { ...pocket, pocketResidues: [{ index, chain, name, distance: 3.0, score: 0.5 }] },
        "2.6-alpha",
      );

    expect(checkResidue("A", 100, "GLY").ok).toBe(true);
    expect(checkResidue("A", 100, "ALA").ok).toBe(false);
    expect(checkResidue("B", 200, "PHE").ok).toBe(true);
    expect(checkResidue("B", 200, "TYR").ok).toBe(false);
    expect(checkResidue("A", 101, "SER").ok).toBe(false);
    expect(checkResidue("A", 102, "LEU").ok).toBe(false);
  });
});
