import { describe, it, expect } from "vitest";
import { parseFoldxDifFile } from "./parser.ts";
import { getFoldxExecutionTarget } from "./detector.ts";
import {
  buildWtBFactorMap,
  cleanPdbForFoldX,
  countIncompleteResidues,
  detectBFactorProvenance,
  injectBFactorsFromWtPdb,
  injectBFactorsWithMap,
} from "./pdb-utils.ts";
import { getFoldxCacheKey, repairModeOfCacheKey } from "./cache.ts";

describe("FoldX Modular Engine Tests", () => {
  describe("parser.ts: parseFoldxDifFile", () => {
    it("parses valid FoldX .dif file with WT and 5 mutant runs", () => {
      const mockDif = [
        "PDB\ttotal energy\tBackbone Hbond\tSidechain Hbond\tVan der Waals\tElectrostatics",
        "wt.pdb\t100.0\t-10.0\t-5.0\t15.0\t-8.0",
        "wt_1.pdb\t102.5\t-9.8\t-4.5\t17.5\t-7.5",
        "wt_2.pdb\t102.3\t-9.9\t-4.6\t17.4\t-7.6",
        "wt_3.pdb\t102.7\t-9.7\t-4.4\t17.6\t-7.4",
        "wt_4.pdb\t102.4\t-9.8\t-4.5\t17.5\t-7.5",
        "wt_5.pdb\t102.6\t-9.8\t-4.5\t17.5\t-7.5"
      ].join("\n");

      const res = parseFoldxDifFile(mockDif);
      expect(res.ddG).toBeCloseTo(2.5, 1);
      expect(res.vdw).toBeCloseTo(2.5, 1);
      expect(res.stericClashWarning).toBe(true);
      expect(res.isDegenerate).toBe(false);
    });

    it("throws on empty or invalid file", () => {
      expect(() => parseFoldxDifFile("")).toThrow("empty file");
      expect(() => parseFoldxDifFile("Random text without headers")).toThrow("no header line found");
    });
  });

  describe("detector.ts: getFoldxExecutionTarget", () => {
    it("returns direct binary when not using Box64", () => {
      const target = getFoldxExecutionTarget("foldx.exe", ["--command=BuildModel"]);
      expect(target.file).toBe("foldx.exe");
      expect(target.args).toEqual(["--command=BuildModel"]);
    });
  });

  describe("pdb-utils.ts: cleanPdbForFoldX & detectBFactorProvenance", () => {
    it("cleans alternate locations and hydrogen atoms", () => {
      const dirtyPdb = [
        "ATOM      1  N   ALA A   1      11.104  13.207  10.000  1.00 90.00           N",
        "ATOM      2  H   ALA A   1      11.500  13.500  10.500  1.00 90.00           H",
        "ATOM      3  CA BALA A   1      12.000  14.000  11.000  0.50 90.00           C",
        "TER",
        "END"
      ].join("\n");

      const cleaned = cleanPdbForFoldX(dirtyPdb);
      expect(cleaned).toContain("ATOM      1  N   ALA A   1");
      expect(cleaned).not.toContain("ATOM      2  H");
      expect(cleaned).not.toContain("ATOM      3  CA BALA");
    });

    it("detects AlphaFold headers and pLDDT semantics", () => {
      const afPdb = "HEADER    ALPHAFOLD PREDICTION\nATOM      1  CA  ALA A   1      10.0 10.0 10.0  1.00 85.00           C";
      const prov = detectBFactorProvenance(afPdb);
      expect(prov.source).toBe("alphafold");
      expect(prov.semantic).toBe("plddt");
    });

    it("detects an AlphaFold DB accession, not any 'AF-' substring", () => {
      const afPdb = "DBREF  XXXX A    1   367  UNP    P06132  AF-P06132-F1\nATOM      1  CA  ALA A   1      10.0 10.0 10.0  1.00 85.00           C";
      expect(detectBFactorProvenance(afPdb).source).toBe("alphafold");
    });

    // 1R3S (UROD, X-ray 1.65 Å) read as AlphaFold: B-factors all under 100 plus the word MODEL in
    // REMARK 3, so FoldX skipped RepairPDB and the tab said "pLDDT in B-factors" for a crystal.
    it("reads an X-ray entry as experimental even when its B-factors fall in 0-100 and REMARK 3 names a MODEL", () => {
      const xray = [
        "HEADER    LYASE                                   03-OCT-03   1R3S              ",
        "EXPDTA    X-RAY DIFFRACTION                                                     ",
        "REMARK   3  FIT TO DATA USED IN REFINEMENT. MODEL : RESTRAINED                  ",
        "DBREF  1R3S A    1   367  UNP    P06132   DCUP_HUMAN       1    367             ",
        "ATOM      1  N   PHE A  11      21.425  47.902  66.423  1.00 37.52           N",
        "ATOM      2  CA  PHE A  11      21.112  48.558  65.127  1.00 37.50           C",
      ].join("\n");
      expect(detectBFactorProvenance(xray)).toEqual({ source: "experimental", semantic: "temperature_factor", inherited: true });
    });

    it("reads an NMR or EM entry as experimental", () => {
      for (const method of ["SOLUTION NMR", "ELECTRON MICROSCOPY"]) {
        const pdb = `HEADER    TEST\nEXPDTA    ${method}\nATOM      1  CA  ALA A   1      10.0 10.0 10.0  1.00 50.00           C`;
        expect(detectBFactorProvenance(pdb).source).toBe("experimental");
      }
    });

    it("lets a later EXPDTA record override earlier REMARK/DBREF mentions of AlphaFold or AF- accessions", () => {
      const pdb = [
        "REMARK  99 ALPHAFOLD REFERENCE COMPARISON ONLY",
        "DBREF  XXXX A    1   367  UNP    P06132  AF-P06132-F1",
        "EXPDTA    X-RAY DIFFRACTION",
        "ATOM      1  CA  ALA A   1      10.0 10.0 10.0  1.00 35.00           C",
      ].join("\n");
      expect(detectBFactorProvenance(pdb)).toEqual({
        source: "experimental",
        semantic: "temperature_factor",
        inherited: true,
      });
    });

    it("detects COMPL_MODEL on TITLE and ignores coordinate lines containing header keywords or AlphaFold tokens", () => {
      const titleAf = "TITLE     COMPL_MODEL PREDICTION\nATOM      1  CA  ALA A   1      10.0 10.0 10.0  1.00 85.00           C";
      expect(detectBFactorProvenance(titleAf)).toEqual({
        source: "alphafold",
        semantic: "plddt",
        inherited: true,
      });

      const dbrefAf = "DBREF  XXXX A    1   367  UNP    P06132  AF-P06132-F1\nATOM      1  CA  ALA A   1      10.0 10.0 10.0  1.00 85.00           C";
      expect(detectBFactorProvenance(dbrefAf)).toEqual({
        source: "alphafold",
        semantic: "plddt",
        inherited: true,
      });

      const coordOnly = [
        "ATOM   1234  CA  ALA A   1      10.0 10.0 10.0  1.00 85.00 ALPHAFOLD HEADER",
        "atom   1235  CA  ALA A   2      10.0 10.0 10.0  1.00 85.00 AF-P06132-F1 REMARK",
        "ATOM 100000  CA  ALA A   3      10.0 10.0 10.0  1.00 85.00 COMPL_MODEL",
        "HETATM 1236  CA  LIG A   4      10.0 10.0 10.0  1.00 85.00 ALPHAFOLD",
        "hetatm 1237  CA  LIG A   5      10.0 10.0 10.0  1.00 85.00 HEADER",
        "ANISOU 1238  CA  ALA A   6      100 100 100 100 100 100 REMARK PLDDT",
        "anisou 1239  CA  ALA A   7      100 100 100 100 100 100 COMPL_MODEL",
      ].join("\n");
      expect(detectBFactorProvenance(coordOnly)).toEqual({
        source: "unknown",
        semantic: "temperature_factor",
        inherited: true,
      });
    });
  });

  describe("pdb-utils.ts: countIncompleteResidues", () => {
    const atom = (serial: number, name: string, resName: string, resSeq: number) =>
      `ATOM  ${String(serial).padStart(5)}  ${name.padEnd(3)} ${resName} A${String(resSeq).padStart(4)}      11.104  13.207  10.000  1.00 90.00           ${name[0]}`;

    it("counts residues missing heavy atoms, as FoldX does before it rebuilds them", () => {
      const pdb = [
        // SER 1: complete (N CA C O CB OG)
        ...["N", "CA", "C", "O", "CB", "OG"].map((n, i) => atom(i + 1, n, "SER", 1)),
        // LYS 2: truncated at C-beta, the shape a 3.5 A structure leaves (5 of 9 heavy atoms)
        ...["N", "CA", "C", "O", "CB"].map((n, i) => atom(10 + i, n, "LYS", 2)),
        // GLY 3: complete with no side chain at all
        ...["N", "CA", "C", "O"].map((n, i) => atom(20 + i, n, "GLY", 3)),
        // ALA 4: missing its carbonyl O (backbone gap)
        ...["N", "CA", "C", "CB"].map((n, i) => atom(30 + i, n, "ALA", 4)),
        // a ligand and an unknown residue are not counted
        "HETATM   40  C1  ANP A 900      11.104  13.207  10.000  1.00 90.00           C",
        atom(41, "CA", "UNK", 5),
      ].join("\n");
      expect(countIncompleteResidues(pdb)).toBe(2);
    });

    it("keeps only the first model of an NMR file, so copies of the chain are not stacked on each other", () => {
      const nmr = ["MODEL 1", atom(1, "CA", "ALA", 9), "ENDMDL", "MODEL 2", atom(1, "CA", "ALA", 9), "ENDMDL", "END"].join("\n");
      const cleaned = cleanPdbForFoldX(nmr);
      expect(cleaned.match(/^ATOM/gm)).toHaveLength(1);
      expect(cleaned).toContain("ENDMDL");
    });

    it("keeps selenomethionine as methionine, selenium rewritten as the SD sulfur", () => {
      const pdb = [
        "HETATM   10  CA  MSE A  42      11.000  12.000  13.000  1.00 20.00           C  ",
        "HETATM   11 SE   MSE A  42      12.000  13.000  14.000  1.00 20.00          SE  ",
        "HETATM   12  C1  NAG A 901      15.000  16.000  17.000  1.00 20.00           C  ",
      ].join("\n");
      const lines = cleanPdbForFoldX(pdb).split("\n");
      expect(lines).toHaveLength(2);
      expect(lines[0]).toBe("ATOM     10  CA  MET A  42      11.000  12.000  13.000  1.00 20.00           C  ");
      expect(lines[1]).toBe("ATOM     11  SD  MET A  42      12.000  13.000  14.000  1.00 20.00           S  ");
    });

    it("does not count a C-terminal OXT as a defect", () => {
      const pdb = ["N", "CA", "C", "O", "CB", "OXT"].map((n, i) => atom(i + 1, n, "ALA", 9)).join("\n");
      expect(countIncompleteResidues(pdb)).toBe(0);
    });

    it("detects TYR missing OH and TRP missing CH2, CZ2, or CZ3 without 32-bit shift wrapping", () => {
      const tyrFull = ["N", "CA", "C", "O", "CB", "CG", "CD1", "CD2", "CE1", "CE2", "CZ", "OH"];
      expect(countIncompleteResidues(tyrFull.map((n, i) => atom(i + 1, n, "TYR", 1)).join("\n"))).toBe(0);
      expect(countIncompleteResidues(tyrFull.filter(n => n !== "OH").map((n, i) => atom(i + 1, n, "TYR", 1)).join("\n"))).toBe(1);

      const trpFull = ["N", "CA", "C", "O", "CB", "CG", "CD1", "CD2", "NE1", "CE2", "CE3", "CZ2", "CZ3", "CH2"];
      expect(countIncompleteResidues(trpFull.map((n, i) => atom(i + 1, n, "TRP", 2)).join("\n"))).toBe(0);
      for (const missing of ["CH2", "CZ2", "CZ3"]) {
        expect(
          countIncompleteResidues(trpFull.filter(n => n !== missing).map((n, i) => atom(i + 1, n, "TRP", 2)).join("\n")),
          `TRP missing ${missing}`
        ).toBe(1);
      }
    });

    it("handles CRLF, non-contiguous ATOM lines, and insertion codes (cols 21..27)", () => {
      const atomIns = (serial: number, name: string, resName: string, resSeq: number, insCode = " ") =>
        `ATOM  ${String(serial).padStart(5)}  ${name.padEnd(3)} ${resName} A${String(resSeq).padStart(4)}${insCode}   11.104  13.207  10.000  1.00 90.00           ${name[0]}`;
      const pdb = [
        atomIns(1, "N", "SER", 10, " "),
        atomIns(2, "CA", "SER", 10, " "),
        atomIns(3, "N", "ALA", 10, "A"),
        atomIns(4, "CA", "ALA", 10, "A"),
        atomIns(5, "C", "ALA", 10, "A"),
        atomIns(6, "O", "ALA", 10, "A"),
        atomIns(7, "CB", "ALA", 10, "A"),
        // Non-contiguous completion of SER 10 (blank insCode)
        atomIns(8, "C", "SER", 10, " "),
        atomIns(9, "O", "SER", 10, " "),
        atomIns(10, "CB", "SER", 10, " "),
        atomIns(11, "OG", "SER", 10, " "),
        // Separate insertion code 10B missing CB
        atomIns(12, "N", "ALA", 10, "B"),
        atomIns(13, "CA", "ALA", 10, "B"),
        atomIns(14, "C", "ALA", 10, "B"),
        atomIns(15, "O", "ALA", 10, "B"),
      ].join("\r\n");
      expect(countIncompleteResidues(pdb)).toBe(1);
    });
  });

  describe("pdb-utils.ts: buildWtBFactorMap & injectBFactorsWithMap", () => {
    it("matches injectBFactorsFromWtPdb across mutant and paired-WT structures with last-occurrence-wins, CA fallback, and CRLF normalization", () => {
      const wtPdb = [
        "ATOM      1  CA  ALA A   5      10.000  10.000  10.000  1.00  5.50           C",
        "ATOM      2  CA  ALA A   5      10.000  10.000  10.000  1.00 88.25           C",
        "ATOM      3  CB  ALA A   5      11.000  10.000  10.000  1.00 71.00           C",
        "HETATM    4  O   HOH A   9      12.000  12.000  12.000  1.00 42.75           O",
      ].join("\r\n") + "\r\n";
      const mutPdb = [
        "ATOM      1  CA  TRP A   5      10.000  10.000  10.000  1.00  0.00           C",
        "ATOM      2  CB  TRP A   5      11.000  10.000  10.000  1.00  0.00           C",
        "ATOM      3  CH2 TRP A   5      13.000  10.000  10.000  1.00  0.00           C",
        "HETATM    4  O   HOH A   9      12.000  12.000  12.000  1.00  0.00           O",
      ].join("\r\n") + "\r\n";
      const pairedWtPdb = [
        "ATOM      1  CA  ALA A   5      10.000  10.000  10.000  1.00  0.00           C",
        "ATOM      2  CB  ALA A   5      11.000  10.000  10.000  1.00  0.00           C",
      ].join("\r\n");

      const map = buildWtBFactorMap(wtPdb);
      const mutInjected = injectBFactorsWithMap(map, mutPdb);
      const wtInjected = injectBFactorsWithMap(map, pairedWtPdb);

      expect(mutInjected).toBe(injectBFactorsFromWtPdb(wtPdb, mutPdb));
      expect(wtInjected).toBe(injectBFactorsFromWtPdb(wtPdb, pairedWtPdb));
      expect(mutInjected).not.toContain("\r");
      expect(mutInjected.endsWith("\n")).toBe(true);
      const mutLines = mutInjected.split("\n");
      expect(mutLines[0].slice(60, 66)).toBe(" 88.25");
      expect(mutLines[1].slice(60, 66)).toBe(" 71.00");
      expect(mutLines[2].slice(60, 66)).toBe(" 88.25");
      expect(mutLines[3].slice(60, 66)).toBe(" 42.75");
    });
  });

  describe("cache.ts: getFoldxCacheKey", () => {
    it("generates deterministic cache keys", () => {
      const key1 = getFoldxCacheKey("hash123", "RA215W", { pH: 7.0, temperature: 298, seed: 42, repairMode: "full" });
      const key2 = getFoldxCacheKey("hash123", "RA215W", { pH: 7.0, temperature: 298, seed: 42, repairMode: "full" });
      expect(key1).toBe(key2);
      expect(key1).toContain("hash123_RA215W_pH:7_temp:298_ion:0.05_seed:42_repair:full");
    });

    it("keeps the two repairs apart: the same variant under each is two different results", () => {
      const full = getFoldxCacheKey("h", "RA215W", { repairMode: "full" });
      const local = getFoldxCacheKey("h", "RA215W", { repairMode: "fix-shell:r15-seq14:v1" });
      expect(full).not.toBe(local);
      expect(repairModeOfCacheKey(full)).toBe("full");
      expect(repairModeOfCacheKey(local)).toBe("fix-shell:r15-seq14:v1");
      expect(repairModeOfCacheKey("a_key_without_one")).toBeNull();
    });
  });
});
