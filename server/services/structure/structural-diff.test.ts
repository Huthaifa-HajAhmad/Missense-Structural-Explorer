import { describe, it, expect } from "vitest";
import {
  svd3,
  getVdwRadius,
  calculateClashes,
  calculateContacts,
  calculateHBonds,
  calculateChi1Deviation,
  calculateResidueSasa,
  getKabschTransform,
  matchCaPairs,
  computeStructuralDiff,
  alignMutantToWt
} from "./structural-diff/index.ts";
import { type PdbAtom, parseAtomsFromPdb } from "./pdb-parser.ts";

describe("Structural Diff Engine Unit Tests (C-5)", () => {
  describe("svd3 (3x3 SVD Jacobi iteration)", () => {
    it("should compute correct SVD for identity matrix", () => {
      const identity: [[number, number, number], [number, number, number], [number, number, number]] = [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1]
      ];
      const res = svd3(identity);
      expect(res.S[0]).toBeCloseTo(1, 4);
      expect(res.S[1]).toBeCloseTo(1, 4);
      expect(res.S[2]).toBeCloseTo(1, 4);
    });

    it("should compute correct SVD for diagonal matrix", () => {
      const diag: [[number, number, number], [number, number, number], [number, number, number]] = [
        [3, 0, 0],
        [0, 2, 0],
        [0, 0, 1]
      ];
      const res = svd3(diag);
      expect(res.S[0]).toBeCloseTo(3, 4);
      expect(res.S[1]).toBeCloseTo(2, 4);
      expect(res.S[2]).toBeCloseTo(1, 4);
    });
  });

  describe("getVdwRadius", () => {
    it("should return correct radius and polarity for standard atom names", () => {
      const c = getVdwRadius("CA");
      expect(c.radius).toBe(1.7);
      expect(c.isPolar).toBe(false);

      const o = getVdwRadius("O");
      expect(o.radius).toBe(1.52);
      expect(o.isPolar).toBe(true);

      const n = getVdwRadius("N");
      expect(n.radius).toBe(1.55);
      expect(n.isPolar).toBe(true);
    });
  });

  describe("calculateClashes", () => {
    it("should report 0 clashes for widely spaced atoms", () => {
      const atoms: PdbAtom[] = [
        { name: "CA", resSeq: 1, x: 0, y: 0, z: 0, chain: "A", resName: "ALA" },
        { name: "CA", resSeq: 5, x: 10, y: 0, z: 0, chain: "A", resName: "ALA" }
      ];
      expect(calculateClashes(atoms)).toBe(0);
    });

    it("should detect clashes when atoms are closer than VDW sum overlap limit", () => {
      // CA radius is 1.7. Two CA atoms at 1.0 A should clash heavily.
      // Use sequence distance of 5 to avoid adjacent residue exclusion.
      const atoms: PdbAtom[] = [
        { name: "CA", resSeq: 1, x: 0, y: 0, z: 0, chain: "A", resName: "ALA" },
        { name: "CA", resSeq: 5, x: 1.0, y: 0, z: 0, chain: "A", resName: "ALA" }
      ];
      expect(calculateClashes(atoms)).toBeGreaterThan(0);
    });

    it("handles negative coordinates (-350 A) including cross-cell boundaries and exclusions", () => {
      const atoms: PdbAtom[] = [
        // Cross-cell clash: -352.1 (cell -89) vs -351.9 (cell -88), dist 0.2 < 2.85
        { name: "CA", resSeq: 1, x: -352.1, y: -350, z: -350, chain: "A", resName: "ALA" },
        { name: "CA", resSeq: 5, x: -351.9, y: -350, z: -350, chain: "A", resName: "ALA" },
        // Adjacent same-chain residue should be excluded
        { name: "CA", resSeq: 2, x: -352.0, y: -350, z: -350, chain: "A", resName: "ALA" },
        // Adjacent resSeq on DIFFERENT chain should clash with both res 1 (dist 0.1) and res 2 (dist 0.0) and res 5 (dist 0.1)
        { name: "CA", resSeq: 2, x: -352.0, y: -350, z: -350, chain: "B", resName: "ALA" },
        // Hydrogen and OXT must be ignored
        { name: "HA", resSeq: 9, x: -352.0, y: -350, z: -350, chain: "A", resName: "ALA" },
        { name: "OXT", resSeq: 10, x: -352.0, y: -350, z: -350, chain: "A", resName: "ALA" }
      ];
      // Clashing pairs: (A:1, A:5), (A:1, B:2), (A:2, A:5), (A:2, B:2), (A:5, B:2). (A:1, A:2) excluded.
      expect(calculateClashes(atoms)).toBe(5);
    });

    it("handles large coordinates (> 2500 A and 32000 A) without 32-bit shift overflow or aliasing", () => {
      // At >= 2048 A, 32-bit gx << 20 overflows/aliases across 4096 A strides.
      const atoms: PdbAtom[] = [
        // SG-SG vdW=1.80, non-polar tol=0.55 => threshold = 3.05 A
        // Cross-cell clash at 2599.0 (cell 649) vs 2602.04 (cell 650), dist 3.04 < 3.05
        { name: "SG", resSeq: 1, x: 2599.0, y: 2600, z: 2600, chain: "A", resName: "CYS" },
        { name: "SG", resSeq: 5, x: 2602.04, y: 2600, z: 2600, chain: "A", resName: "CYS" },
        // Non-clash SG-SG at dist 3.06 > 3.05
        { name: "SG", resSeq: 10, x: 2605.10, y: 2600, z: 2600, chain: "A", resName: "CYS" },
        // Distant atom shifted by exactly 4096 A and 8192 A in x/y/z: must NOT alias with 2599.0
        { name: "CA", resSeq: 15, x: 2599.0 + 4096, y: 2600, z: 2600, chain: "A", resName: "ALA" },
        { name: "CA", resSeq: 20, x: 2599.0 + 8192, y: 2600, z: 2600, chain: "A", resName: "ALA" },
        // Polar-polar N-O clash at 32000 A: 1.55 + 1.52 - 0.70 = 2.37 A (dist 2.36 clashes)
        { name: "N", resSeq: 25, x: 32000, y: -32000, z: 32000, chain: "A", resName: "ALA" },
        { name: "O", resSeq: 30, x: 32002.36, y: -32000, z: 32000, chain: "A", resName: "ALA" },
        // Polar-polar N-O non-clash at dist 2.38 > 2.37
        { name: "O", resSeq: 35, x: 32004.74, y: -32000, z: 32000, chain: "A", resName: "ALA" },
        // Non-polar CA-CA boundary at -350 A: 1.70 + 1.70 - 0.55 = 2.85 A (2.84 clashes, 2.86 does not)
        { name: "CA", resSeq: 40, x: -350, y: 2700, z: -2700, chain: "A", resName: "ALA" },
        { name: "CA", resSeq: 45, x: -350 + 2.84, y: 2700, z: -2700, chain: "A", resName: "ALA" },
        { name: "CA", resSeq: 50, x: -350 + 2.84 + 2.86, y: 2700, z: -2700, chain: "A", resName: "ALA" }
      ];
      // Expected clashes: (1,5), (25,30), (40,45) = 3
      expect(calculateClashes(atoms)).toBe(3);
    });

    it("falls back to string grid keys at x = +-40_000_000 without packed-key double counting", () => {
      const atoms: PdbAtom[] = [
        // Positive extreme: same-cell CA-CA clash (dist 1.0 < 2.85)
        { name: "CA", resSeq: 1, x: 40_000_000.0, y: 0, z: 0, chain: "A", resName: "ALA" },
        { name: "CA", resSeq: 5, x: 40_000_001.0, y: 0, z: 0, chain: "A", resName: "ALA" },
        // Positive extreme: cross-cell SG-SG clash (cell 10_000_002 vs 10_000_003, dist 3.04 < 3.05)
        { name: "SG", resSeq: 10, x: 40_000_011.0, y: 0, z: 0, chain: "A", resName: "CYS" },
        { name: "SG", resSeq: 15, x: 40_000_014.04, y: 0, z: 0, chain: "A", resName: "CYS" },
        // Non-clash SG-SG at dist 3.06 > 3.05
        { name: "SG", resSeq: 20, x: 40_000_017.10, y: 0, z: 0, chain: "A", resName: "CYS" },
        // Negative extreme: same-cell CA-CA clash (dist 1.0 < 2.85)
        { name: "CA", resSeq: 25, x: -40_000_000.0, y: 0, z: 0, chain: "A", resName: "ALA" },
        { name: "CA", resSeq: 30, x: -39_999_999.0, y: 0, z: 0, chain: "A", resName: "ALA" },
        // Negative extreme: cross-cell SG-SG clash (dist 3.04 < 3.05)
        { name: "SG", resSeq: 35, x: -40_000_011.0, y: 0, z: 0, chain: "A", resName: "CYS" },
        { name: "SG", resSeq: 40, x: -40_000_014.04, y: 0, z: 0, chain: "A", resName: "CYS" }
      ];
      // Expected clashes: (1,5), (10,15), (25,30), (35,40) = 4
      expect(calculateClashes(atoms)).toBe(4);
    });

    it("avoids packed-key wrap collisions and preserves exact parity near +-32766/+-32767/+-32768 cell indices", () => {
      // Safe packed-range boundaries (cells -32767/-32766 and 32765/32766)
      const safeBoundaryAtoms: PdbAtom[] = [
        // Cross-cell clash between cell -32767 (y=-131068) and -32766 (y=-131064)
        { name: "CA", resSeq: 1, x: 0, y: -131064.1, z: 0, chain: "A", resName: "ALA" },
        { name: "CA", resSeq: 5, x: 0, y: -131063.9, z: 0, chain: "A", resName: "ALA" },
        // Cross-cell clash between cell 32765 (y=131060) and 32766 (y=131064)
        { name: "CA", resSeq: 10, x: 0, y: 131063.9, z: 0, chain: "A", resName: "ALA" },
        { name: "CA", resSeq: 15, x: 0, y: 131064.1, z: 0, chain: "A", resName: "ALA" }
      ];
      expect(calculateClashes(safeBoundaryAtoms)).toBe(2);

      // Crossing out of the safe packed range (cells -32768 and 32767)
      const overflowBoundaryAtoms: PdbAtom[] = [
        // Cross-cell clash straddling cell -32768 and -32767
        { name: "CA", resSeq: 1, x: 0, y: -131068.1, z: 0, chain: "A", resName: "ALA" },
        { name: "CA", resSeq: 5, x: 0, y: -131067.9, z: 0, chain: "A", resName: "ALA" },
        // Cross-cell clash straddling cell 32766 and 32767
        { name: "CA", resSeq: 10, x: 0, y: 131067.9, z: 0, chain: "A", resName: "ALA" },
        { name: "CA", resSeq: 15, x: 0, y: 131068.1, z: 0, chain: "A", resName: "ALA" }
      ];
      expect(calculateClashes(overflowBoundaryAtoms)).toBe(2);

      // Neighbor-probe wrap collision check: +-1 probes on -32768 / 32767 must never alias across axes
      let wrappedChainReads = 0;
      const decoyAtom = (resSeq: number, x: number, y: number, z: number): PdbAtom => ({
        name: "CA",
        resSeq,
        resName: "ALA",
        x,
        y,
        z,
        get chain() {
          wrappedChainReads++;
          return "B";
        },
        set chain(_v: string) {
          // no-op
        }
      });
      const wrapAtoms: PdbAtom[] = [
        // (0, -32768, 0) probing dy=-1 aliases (-1, 32767, 0) under 16-bit packed keys
        { name: "CA", resSeq: 1, x: 0, y: -131072, z: 0, chain: "A", resName: "ALA" },
        decoyAtom(5, -4, 131068, 0),
        // (10, 32767, 0) probing dy=+1 aliases (11, -32768, 0) under 16-bit packed keys
        { name: "CA", resSeq: 10, x: 40, y: 131068, z: 0, chain: "A", resName: "ALA" },
        decoyAtom(15, 44, -131072, 0),
        // (20, 0, -32768) probing dz=-1 aliases (20, -1, 32767) under 16-bit packed keys
        { name: "CA", resSeq: 20, x: 80, y: 0, z: -131072, chain: "A", resName: "ALA" },
        decoyAtom(25, 80, -4, 131068),
        // (30, 0, 32767) probing dz=+1 aliases (30, 1, -32768) under 16-bit packed keys
        { name: "CA", resSeq: 30, x: 120, y: 0, z: 131068, chain: "A", resName: "ALA" },
        decoyAtom(35, 120, 4, -131072)
      ];
      expect(calculateClashes(wrapAtoms)).toBe(0);
      expect(wrappedChainReads).toBe(0);
    });
  });

  describe("calculateResidueSasa", () => {
    const atom = (name: string, resSeq: number, x: number, y: number, z: number, chain = "A", resName = "ALA"): PdbAtom => ({
      name,
      resSeq,
      x,
      y,
      z,
      chain,
      resName
    });

    it("preserves exact toFixed(2) parity across exposed, partial, and buried residues", () => {
      const exposedSingle = [atom("CA", 1, 0, 0, 0)];
      const exposedMulti = [
        atom("N", 1, 0, 0, 0, "A", "MET"),
        atom("CA", 1, 1.458, 0, 0, "A", "MET"),
        atom("C", 1, 2.009, 1.42, 0, "A", "MET"),
        atom("O", 1, 1.26, 2.38, 0, "A", "MET"),
        atom("CB", 1, 2.05, -0.75, 1.2, "A", "MET"),
        atom("SG", 1, 3.5, -0.5, 1.4, "A", "MET")
      ];
      const partial = [
        atom("CA", 1, 0, 0, 0),
        atom("CB", 1, 1.5, 0, 0),
        atom("CA", 5, 3.8, 0, 0),
        atom("CA", 9, 0, 3.6, 0),
        atom("CA", 13, 0, -3.9, 0)
      ];
      const shellOffsets = [
        [3.0, 0, 0], [-3.0, 0, 0], [0, 3.0, 0], [0, -3.0, 0], [0, 0, 3.0], [0, 0, -3.0],
        [2.1, 2.1, 0], [2.1, -2.1, 0], [-2.1, 2.1, 0], [-2.1, -2.1, 0],
        [2.1, 0, 2.1], [2.1, 0, -2.1], [-2.1, 0, 2.1], [-2.1, 0, -2.1],
        [0, 2.1, 2.1], [0, 2.1, -2.1], [0, -2.1, 2.1], [0, -2.1, -2.1]
      ];
      const buried = [
        atom("CA", 1, 0, 0, 0),
        ...shellOffsets.map(([x, y, z], idx) => atom("CB", 10 + idx, x, y, z))
      ];

      expect(calculateResidueSasa(exposedSingle, 1, "A").toFixed(2)).toBe("120.76");
      expect(calculateResidueSasa(exposedMulti, 1, "A").toFixed(2)).toBe("232.86");
      expect(calculateResidueSasa(partial, 1, "A").toFixed(2)).toBe("62.90");
      expect(calculateResidueSasa(buried, 1, "A").toFixed(2)).toBe("0.00");
    });

    it("preserves exact S/P (vdW 1.80 A) boundary parity near 6.40 A < 8.0 A across shifted coordinates", () => {
      const spPair = (nameA: string, nameB: string, dist: number, shift = 0): PdbAtom[] => [
        atom(nameA, 1, shift, shift, shift, "A", nameA === "P" ? "DA" : "CYS"),
        atom(nameB, 5, shift + dist, shift, shift, "A", nameB === "P" ? "DA" : "CYS")
      ];

      expect(calculateResidueSasa(spPair("SG", "SG", 6.10), 1, "A").toFixed(2)).toBe("125.73");
      expect(calculateResidueSasa(spPair("SG", "SG", 6.35), 1, "A").toFixed(2)).toBe("128.01");
      expect(calculateResidueSasa(spPair("SG", "SG", 6.41), 1, "A").toFixed(2)).toBe("128.68");
      expect(calculateResidueSasa(spPair("SG", "SG", 7.95), 1, "A").toFixed(2)).toBe("128.68");
      expect(calculateResidueSasa(spPair("P", "P", 6.35), 1, "A").toFixed(2)).toBe("128.01");
      expect(calculateResidueSasa(spPair("P", "P", 6.41), 1, "A").toFixed(2)).toBe("128.68");
      expect(calculateResidueSasa(spPair("SG", "SG", 6.35, -350), 1, "A").toFixed(2)).toBe("128.01");
      expect(calculateResidueSasa(spPair("SG", "SG", 6.35, 2800), 1, "A").toFixed(2)).toBe("128.01");
    });

    it("uses an AABB +-8.0 A pre-filter instead of building a whole-protein spatial grid", () => {
      let distantZReads = 0;
      const atoms: PdbAtom[] = [];
      for (let r = 1; r <= 200; r++) {
        const x = r * 10;
        if (r >= 5) {
          let zVal = 0;
          const obj: PdbAtom = {
            name: "CA",
            resSeq: r,
            resName: "ALA",
            chain: "A",
            x,
            y: 0,
            get z() {
              distantZReads++;
              return zVal;
            },
            set z(v: number) {
              zVal = v;
            }
          };
          atoms.push(obj);
        } else {
          atoms.push(atom("CA", r, x, 0, 0));
        }
      }
      expect(calculateResidueSasa(atoms, 1, "A").toFixed(2)).toBe("120.76");
      expect(distantZReads).toBe(0);
    });
  });

  describe("matchCaPairs & insertion-code duplicate handling", () => {
    const insCodePdb = [
      "ATOM      1  CA  ALA A  52       0.000   0.000   0.000  1.00 20.00           C",
      "ATOM      2  CA  VAL A  52A      1.000   0.000   0.000  1.00 20.00           C",
      "ATOM      3  CA  GLY A  52B      2.000   0.000   0.000  1.00 20.00           C",
      "ATOM      4  CA  SER A  53       3.000   1.000   0.000  1.00 20.00           C"
    ].join("\n");

    it("uses first-match wins in Strategy 1 for duplicate (chain, resSeq) insertion-code CA atoms", async () => {
      const wtCas = parseAtomsFromPdb(insCodePdb).filter(a => a.name === "CA");
      expect(wtCas).toHaveLength(4);
      expect(wtCas.slice(0, 3).map(a => a.resSeq)).toEqual([52, 52, 52]);

      const mutInsCodePdb = [
        "ATOM      1  CA  MET A  52      10.000   0.000   0.000  1.00 20.00           C",
        "ATOM      2  CA  LEU A  52A     20.000   0.000   0.000  1.00 20.00           C",
        "ATOM      3  CA  ILE A  52B     30.000   0.000   0.000  1.00 20.00           C",
        "ATOM      4  CA  THR A  53      13.000   1.000   0.000  1.00 20.00           C"
      ].join("\n");
      const mutCas = parseAtomsFromPdb(mutInsCodePdb).filter(a => a.name === "CA");

      const { matchedWt, matchedMut } = matchCaPairs(wtCas, mutCas);
      expect(matchedWt).toHaveLength(4);
      expect(matchedMut.slice(0, 3).map(a => a.resName)).toEqual(["MET", "MET", "MET"]);
      expect(matchedMut.slice(0, 3).map(a => a.x)).toEqual([10, 10, 10]);

      // computeStructuralDiff window lookup for resSeq 52 also picks first matchedWt atom (ALA)
      const diff = await computeStructuralDiff(insCodePdb, mutInsCodePdb, 52, "A");
      const res52 = diff.windowDisplacements.find(d => d.resSeq === 52);
      expect(res52?.resName).toBe("ALA");
    });

    it("consumes duplicate resSeq atoms in FIFO cursor order across chains/insertion codes in Strategy 2", () => {
      const wtCas: PdbAtom[] = [
        { name: "CA", resSeq: 52, resName: "ALA", chain: "A", x: 0, y: 0, z: 0 },
        { name: "CA", resSeq: 52, resName: "VAL", chain: "A", x: 1, y: 0, z: 0 },
        { name: "CA", resSeq: 52, resName: "GLY", chain: "A", x: 2, y: 0, z: 0 },
        { name: "CA", resSeq: 52, resName: "SER", chain: "A", x: 3, y: 0, z: 0 },
        { name: "CA", resSeq: 53, resName: "ASP", chain: "A", x: 4, y: 0, z: 0 }
      ];
      // Different chains (E, F) force Strategy 1 (< 3 matches) to fall back to Strategy 2
      const mutCas: PdbAtom[] = [
        { name: "CA", resSeq: 52, resName: "MET", chain: "E", x: 10, y: 0, z: 0 },
        { name: "CA", resSeq: 52, resName: "LEU", chain: "E", x: 20, y: 0, z: 0 },
        { name: "CA", resSeq: 52, resName: "ILE", chain: "F", x: 30, y: 0, z: 0 },
        { name: "CA", resSeq: 53, resName: "GLU", chain: "F", x: 40, y: 0, z: 0 }
      ];

      const { matchedWt, matchedMut } = matchCaPairs(wtCas, mutCas);
      expect(matchedWt.map(a => a.resName)).toEqual(["ALA", "VAL", "GLY", "ASP"]);
      expect(matchedMut.map(a => `${a.chain}:${a.resName}`)).toEqual(["E:MET", "E:LEU", "F:ILE", "F:GLU"]);
    });

    it("matches mismatched-chain CA atoms in O(N) without quadratic resSeq scans", () => {
      const n = 400;
      let resSeqReads = 0;
      const wtCas: PdbAtom[] = [];
      const mutCas: PdbAtom[] = [];
      for (let i = 1; i <= n; i++) {
        wtCas.push({ name: "CA", resSeq: i, resName: "ALA", chain: "A", x: i, y: 0, z: 0 });
        const mutAtom: PdbAtom = {
          name: "CA",
          get resSeq() {
            resSeqReads++;
            return i;
          },
          resName: "ALA",
          chain: "E",
          x: i + 1,
          y: 0,
          z: 0
        };
        mutCas.push(mutAtom);
      }

      const { matchedWt, matchedMut } = matchCaPairs(wtCas, mutCas);
      expect(matchedWt).toHaveLength(n);
      expect(matchedMut).toHaveLength(n);
      expect(resSeqReads).toBeLessThanOrEqual(4 * n);
    });
  });

  describe("calculateContacts & calculateHBonds", () => {
    it("should compute contacts correctly for close residues", () => {
      const atoms: PdbAtom[] = [
        { name: "CA", resSeq: 1, x: 0, y: 0, z: 0, chain: "A", resName: "ALA" },
        { name: "CA", resSeq: 5, x: 3.5, y: 0, z: 0, chain: "A", resName: "ALA" }
      ];
      const contacts = calculateContacts(atoms, 1, "A", 4.0);
      expect(contacts.has(5)).toBe(true);
    });

    it("should compute H-bonds for polar donor-acceptors within distance", () => {
      const atoms: PdbAtom[] = [
        { name: "N", resSeq: 1, x: 0, y: 0, z: 0, chain: "A", resName: "ALA" },
        { name: "O", resSeq: 5, x: 2.8, y: 0, z: 0, chain: "A", resName: "ALA" }
      ];
      const hbonds = calculateHBonds(atoms, 1, "A", 3.5);
      expect(hbonds.has(5)).toBe(true);
    });
  });

  describe("calculateChi1Deviation", () => {
    it("should compute correct dihedral deviations handling wrap-around", () => {
      // 0 vs 90 -> 90
      expect(calculateChi1Deviation(0, 90)).toBeCloseTo(90, 4);
      // -170 vs 170 -> 20
      expect(calculateChi1Deviation(-170, 170)).toBeCloseTo(20, 4);
      // null checks
      expect(calculateChi1Deviation(null, 10)).toBe(null);
      expect(calculateChi1Deviation(20, null)).toBe(null);
    });
  });

  describe("getKabschTransform", () => {
    it("should compute translation and rotation vectors correctly", () => {
      // Use 4 asymmetric points to ensure stable Jacobi convergence
      const p = [
        { x: 0.1, y: 0.2, z: 0.3 },
        { x: 1.5, y: 0.1, z: 0.2 },
        { x: 0.3, y: 2.4, z: 0.1 },
        { x: 0.2, y: 0.3, z: 3.2 }
      ];
      // exact match should yield correct centroid coordinates and identity rotation
      const transform = getKabschTransform(p, p);
      expect(transform.centroidRef.x).toBeCloseTo(0.525, 3);
      expect(transform.centroidTarget.x).toBeCloseTo(0.525, 3);
      expect(transform.R[0][0]).toBeCloseTo(1, 4);
      expect(transform.R[1][1]).toBeCloseTo(1, 4);
      expect(transform.R[2][2]).toBeCloseTo(1, 4);
    });
  });

  describe("alignMutantToWt", () => {
    const dummyWtPdb = [
      "ATOM      1  N   ALA A   1       0.000   0.000   0.000  1.00 20.00           N",
      "ATOM      2  CA  ALA A   1       1.458   0.000   0.000  1.00 20.00           C",
      "ATOM      3  C   ALA A   1       2.000   1.400   0.000  1.00 20.00           C",
      "ATOM      4  O   ALA A   1       1.200   2.300   0.000  1.00 20.00           O",
      "ATOM      5  N   VAL A   2       3.300   1.500   0.000  1.00 20.00           N",
      "ATOM      6  CA  VAL A   2       4.000   2.800   0.000  1.00 20.00           C",
      "ATOM      7  N   GLY A   3       5.200   3.000   0.000  1.00 20.00           N",
      "ATOM      8  CA  GLY A   3       6.000   4.200   0.000  1.00 20.00           C",
      "ATOM      9  N   SER A   4       7.100   4.500   0.000  1.00 20.00           N",
      "ATOM     10  CA  SER A   4       8.000   5.600   0.000  1.00 20.00           C"
    ].join("\n");

    // Mutant with chain B and shifted coordinates
    const dummyMutPdbChainB = [
      "ATOM      1  N   ALA B   1       0.500   0.000   0.000  1.00 20.00           N",
      "ATOM      2  CA  ALA B   1       1.958   0.000   0.000  1.00 20.00           C",
      "ATOM      3  C   ALA B   1       2.500   1.400   0.000  1.00 20.00           C",
      "ATOM      4  O   ALA B   1       1.700   2.300   0.000  1.00 20.00           O",
      "ATOM      5  N   LEU B   2       3.800   1.500   0.000  1.00 20.00           N",
      "ATOM      6  CA  LEU B   2       4.500   2.800   0.000  1.00 20.00           C",
      "ATOM      7  N   GLY B   3       5.700   3.000   0.000  1.00 20.00           N",
      "ATOM      8  CA  GLY B   3       6.500   4.200   0.000  1.00 20.00           C",
      "ATOM      9  N   SER B   4       7.600   4.500   0.000  1.00 20.00           N",
      "ATOM     10  CA  SER B   4       8.500   5.600   0.000  1.00 20.00           C"
    ].join("\n");

    it("should align successfully across differing chains (chain A vs B) without null dereference", async () => {
      const result = await alignMutantToWt(dummyWtPdb, dummyMutPdbChainB, 2, "A", "local");
      expect(result.alignedMutPdb).toContain("ATOM");
      expect(result.globalRmsd).toBeGreaterThanOrEqual(0);
      expect(result.alignmentScope).toBe("local");
      expect(result.displacements.length).toBeGreaterThan(0);
    });

    it("reports a whole-chain fit when a local fit has too few Cα pairs", async () => {
      // Three residues: below the four pairs a local fit needs, so the whole chain is fitted.
      const wt = dummyWtPdb.split("\n").slice(0, 8).join("\n");
      const mut = dummyMutPdbChainB.split("\n").slice(0, 8).join("\n");
      const result = await alignMutantToWt(wt, mut, 2, "A", "local");
      expect(result.alignmentScope).toBe("global");
    });

    it("should support global alignment scope without crashing", async () => {
      const result = await alignMutantToWt(dummyWtPdb, dummyMutPdbChainB, 2, "A", "global");
      expect(result.alignmentScope).toBe("global");
      expect(result.globalRmsd).toBeGreaterThanOrEqual(0);
    });
  });
});
