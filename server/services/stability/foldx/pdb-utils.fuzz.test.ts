import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  cleanPdbForFoldX,
  countIncompleteResidues,
  detectBFactorProvenance,
  injectBFactorsFromWtPdb,
} from "./pdb-utils.ts";

function formatAtomLine(opts: {
  record?: "ATOM  " | "HETATM";
  serial: number;
  atom: string;
  altLoc: string;
  resName: string;
  chain: string;
  resSeq: number;
  bFactor: number;
  element: string;
}): string {
  const rec = opts.record ?? "ATOM  ";
  const ser = String(opts.serial).slice(0, 5).padStart(5, " ");
  const atm = opts.atom.padEnd(4, " ").slice(0, 4);
  const alt = (opts.altLoc || " ")[0];
  const res = opts.resName.padEnd(3, " ").slice(0, 3);
  const ch = (opts.chain || " ")[0];
  const seq = String(opts.resSeq).slice(0, 4).padStart(4, " ");
  const coords = "      11.104  13.205  -9.943  1.00";
  const bf = opts.bFactor.toFixed(2).padStart(6, " ").slice(0, 6);
  const elem = opts.element.padStart(12, " ");
  return `${rec}${ser} ${atm}${alt}${res} ${ch}${seq}    ${coords}${bf}${elem}`;
}

describe("FoldX PDB utilities — deterministic fuzzing, idempotence, and multi-model truncation", () => {
  it("is crash-free and strictly idempotent (cleanPdbForFoldX(clean(x)) === clean(x)) over arbitrary inputs", () => {
    const pdbLineArb = fc.oneof(
      fc.string({ maxLength: 100 }),
      fc
        .record({
          record: fc.constantFrom<"ATOM  " | "HETATM">("ATOM  ", "HETATM"),
          serial: fc.integer({ min: 1, max: 9999 }),
          atom: fc.constantFrom(" N  ", " CA ", " C  ", " O  ", " CB ", " SE ", " H  ", "1HB "),
          altLoc: fc.constantFrom(" ", "A", "B", "1", "2"),
          resName: fc.constantFrom("ALA", "GLY", "MSE", "ARG", "HOH"),
          chain: fc.constantFrom(" ", "A", "B"),
          resSeq: fc.integer({ min: -10, max: 999 }),
          bFactor: fc.double({ min: 0, max: 100, noNaN: true }),
          element: fc.constantFrom("N", "C", "O", "SE", "H", ""),
        })
        .map(formatAtomLine),
      fc.constantFrom("MODEL        1", "ENDMDL", "TER", "END", "EXPDTA    X-RAY DIFFRACTION")
    );

    fc.assert(
      fc.property(fc.array(pdbLineArb, { minLength: 0, maxLength: 40 }), (lines) => {
        const raw = lines.join("\n");
        const once = cleanPdbForFoldX(raw);
        const twice = cleanPdbForFoldX(once);
        expect(twice).toBe(once);

        const prov = detectBFactorProvenance(raw);
        expect(["alphafold", "experimental", "unknown"]).toContain(prov.source);

        const incomplete = countIncompleteResidues(once);
        expect(incomplete).toBeGreaterThanOrEqual(0);

        const injected = injectBFactorsFromWtPdb(raw, once);
        expect(typeof injected).toBe("string");
      }),
      { seed: 20261216, numRuns: 300 }
    );
  });

  it("drops all ATOM records after the first ENDMDL, strips hydrogens/altLoc-B, and rewrites MSE to MET", () => {
    const multiModelPdb = [
      "MODEL        1",
      formatAtomLine({ serial: 1, atom: " CA ", altLoc: "A", resName: "ALA", chain: " ", resSeq: 1, bFactor: 88.5, element: "C" }),
      formatAtomLine({ serial: 2, atom: " CA ", altLoc: "B", resName: "ALA", chain: "A", resSeq: 1, bFactor: 40.0, element: "C" }),
      formatAtomLine({ serial: 3, atom: " H  ", altLoc: " ", resName: "ALA", chain: "A", resSeq: 1, bFactor: 50.0, element: "H" }),
      formatAtomLine({ record: "HETATM", serial: 4, atom: " SE ", altLoc: " ", resName: "MSE", chain: "A", resSeq: 2, bFactor: 75.0, element: "SE" }),
      "ENDMDL",
      "MODEL        2",
      formatAtomLine({ serial: 5, atom: " CA ", altLoc: " ", resName: "GLY", chain: "A", resSeq: 99, bFactor: 90.0, element: "C" }),
      "ENDMDL",
    ].join("\n");

    const cleaned = cleanPdbForFoldX(multiModelPdb);
    const outLines = cleaned.split("\n");
    const atomLines = outLines.filter((l) => l.startsWith("ATOM"));

    expect(atomLines).toHaveLength(2);
    // Blank chain defaulted to 'A' and altLoc 'A' cleared to ' '
    expect(atomLines[0][16]).toBe(" ");
    expect(atomLines[0][21]).toBe("A");
    // Selenomethionine rewritten to ATOM + MET + SD + S
    expect(atomLines[1].slice(17, 20)).toBe("MET");
    expect(atomLines[1].slice(12, 16).trim()).toBe("SD");
    expect(atomLines[1].slice(76, 78).trim()).toBe("S");
    // Model 2 residue 99 excluded
    expect(cleaned).not.toContain("GLY A  99");
  });
});
