import { BACKBONE_ATOMS, SIDE_CHAIN_ATOMS } from "../../structure/residue-atoms.ts";

function isCoordinateRecordLine(pdb: string, start: number, end: number): boolean {
  if (end - start < 6) return false;
  const c0 = pdb.charCodeAt(start) | 32;
  const c1 = pdb.charCodeAt(start + 1) | 32;
  const c2 = pdb.charCodeAt(start + 2) | 32;
  const c3 = pdb.charCodeAt(start + 3) | 32;
  const c4 = pdb.charCodeAt(start + 4);
  const c5 = pdb.charCodeAt(start + 5);
  // ATOM  or ATOM <digit> (case-insensitive)
  if (c0 === 97 && c1 === 116 && c2 === 111 && c3 === 109 && c4 === 32 && (c5 === 32 || (c5 >= 48 && c5 <= 57))) {
    return true;
  }
  const c4l = c4 | 32;
  const c5l = c5 | 32;
  // HETATM (case-insensitive)
  if (c0 === 104 && c1 === 101 && c2 === 116 && c3 === 97 && c4l === 116 && c5l === 109) {
    return true;
  }
  // ANISOU (case-insensitive)
  if (c0 === 97 && c1 === 110 && c2 === 105 && c3 === 115 && c4l === 111 && c5l === 117) {
    return true;
  }
  return false;
}

export function detectBFactorProvenance(wtPdb: string): {
  source: "alphafold" | "experimental" | "unknown";
  semantic: "plddt" | "temperature_factor";
  inherited: boolean;
} {
  /**
   * An experimental method record decides first. The old test called a file AlphaFold when it
   * contained "AF-" ANYWHERE, or when its first 100 B-factors fell in 0–100 and the text held the
   * word "MODEL" — true of nearly every crystal entry (REMARK 3 names the refinement model, and
   * crystallographic B-factors are almost always under 100). 1R3S, 1SPD, 2C9V and 4HHB all read as
   * AlphaFold, so FoldX skipped RepairPDB on X-ray templates and the tab reported "Not repaired
   * (pLDDT in B-factors)" for a crystal structure (UROD p.Gly318Arg on 1R3S:A).
   */
  let sawAlphaFold = false;
  let sawExperimentalHeader = false;
  let lineStart = 0;

  while (true) {
    const nlIdx = wtPdb.indexOf("\n", lineStart);
    let lineEnd = nlIdx === -1 ? wtPdb.length : nlIdx;
    if (lineEnd > lineStart && wtPdb.charCodeAt(lineEnd - 1) === 13) lineEnd--;

    if (!isCoordinateRecordLine(wtPdb, lineStart, lineEnd)) {
      const upperLine = wtPdb.slice(lineStart, lineEnd).toUpperCase();
      if (/^EXPDTA\s+\S/.test(upperLine)) {
        return { source: "experimental", semantic: "temperature_factor", inherited: true };
      }
      if (
        !sawAlphaFold &&
        (upperLine.includes("ALPHAFOLD") ||
          // An AlphaFold DB accession (AF-P06132-F1), not any "AF-" substring.
          /\bAF-[A-Z0-9]+-F\d+/.test(upperLine) ||
          upperLine.includes("COMPL_MODEL") ||
          /^REMARK.*\bPLDDT\b/.test(upperLine))
      ) {
        sawAlphaFold = true;
      }
      if (!sawExperimentalHeader && (upperLine.includes("HEADER") || upperLine.includes("REMARK"))) {
        sawExperimentalHeader = true;
      }
    }

    if (nlIdx === -1) break;
    lineStart = nlIdx + 1;
  }

  if (sawAlphaFold) {
    return { source: "alphafold", semantic: "plddt", inherited: true };
  }

  if (sawExperimentalHeader) {
    return { source: "experimental", semantic: "temperature_factor", inherited: true };
  }

  return { source: "unknown", semantic: "temperature_factor", inherited: true };
}

function isAtomOrHetatmLine(pdb: string, start: number, end: number): boolean {
  const len = end - start;
  return (len >= 4 && pdb.startsWith("ATOM", start)) || (len >= 6 && pdb.startsWith("HETATM", start));
}

/**
 * Builds a `${atomName}_${resSeq}_${chain}` -> 6-char B-factor map from `wtPdb` (last occurrence wins).
 * Build once when injecting into both the mutant PDB and FoldX's paired wild type.
 */
export function buildWtBFactorMap(wtPdb: string): Map<string, string> {
  const bFactors = new Map<string, string>();
  let lineStart = 0;

  while (true) {
    const nlIdx = wtPdb.indexOf("\n", lineStart);
    let lineEnd = nlIdx === -1 ? wtPdb.length : nlIdx;
    if (lineEnd > lineStart && wtPdb.charCodeAt(lineEnd - 1) === 13) lineEnd--;

    if (isAtomOrHetatmLine(wtPdb, lineStart, lineEnd) && lineEnd > lineStart + 60) {
      const atomName = wtPdb.slice(lineStart + 12, Math.min(lineEnd, lineStart + 16)).trim();
      const chain = wtPdb.slice(lineStart + 21, Math.min(lineEnd, lineStart + 22)).trim();
      const resSeq = parseInt(wtPdb.slice(lineStart + 22, Math.min(lineEnd, lineStart + 26)).trim(), 10);
      const bFactorStr = wtPdb.slice(lineStart + 60, Math.min(lineEnd, lineStart + 66)); // columns 61-66 (0-indexed chars 60 to 66)
      if (!isNaN(resSeq) && bFactorStr) {
        bFactors.set(`${atomName}_${resSeq}_${chain}`, bFactorStr.trim().padStart(6, " "));
      }
    }

    if (nlIdx === -1) break;
    lineStart = nlIdx + 1;
  }

  return bFactors;
}

export function injectBFactorsWithMap(bFactors: ReadonlyMap<string, string>, mutPdb: string): string {
  const updatedLines: string[] = [];
  let lineStart = 0;

  while (true) {
    const nlIdx = mutPdb.indexOf("\n", lineStart);
    let lineEnd = nlIdx === -1 ? mutPdb.length : nlIdx;
    if (lineEnd > lineStart && mutPdb.charCodeAt(lineEnd - 1) === 13) lineEnd--;

    if (isAtomOrHetatmLine(mutPdb, lineStart, lineEnd)) {
      const lineLen = lineEnd - lineStart;
      const atomName = lineLen > 12 ? mutPdb.slice(lineStart + 12, Math.min(lineEnd, lineStart + 16)).trim() : "";
      const chain = lineLen > 21 ? mutPdb.slice(lineStart + 21, Math.min(lineEnd, lineStart + 22)).trim() : "";
      const resSeq = lineLen > 22 ? parseInt(mutPdb.slice(lineStart + 22, Math.min(lineEnd, lineStart + 26)).trim(), 10) : NaN;
      if (!isNaN(resSeq)) {
        const key = `${atomName}_${resSeq}_${chain}`;
        const bFactorStr = bFactors.get(key) ?? bFactors.get(`CA_${resSeq}_${chain}`);
        if (bFactorStr) {
          const paddedB = bFactorStr.length === 6 ? bFactorStr : bFactorStr.trim().padStart(6, " ");
          const prefix = mutPdb.slice(lineStart, Math.min(lineEnd, lineStart + 60));
          const suffix = lineEnd > lineStart + 66 ? mutPdb.slice(lineStart + 66, lineEnd) : "";
          updatedLines.push(prefix + paddedB + suffix);
        } else {
          updatedLines.push(mutPdb.slice(lineStart, lineEnd));
        }
      } else {
        updatedLines.push(mutPdb.slice(lineStart, lineEnd));
      }
    } else {
      updatedLines.push(mutPdb.slice(lineStart, lineEnd));
    }

    if (nlIdx === -1) break;
    lineStart = nlIdx + 1;
  }

  return updatedLines.join("\n");
}

export function injectBFactorsFromWtPdb(wtPdb: string, mutPdb: string): string {
  return injectBFactorsWithMap(buildWtBFactorMap(wtPdb), mutPdb);
}

/**
 * Rewrites one selenomethionine (MSE) record as methionine. MSE is methionine with selenium in place
 * of sulfur; crystallographers use it to solve the phase problem and deposit it as HETATM. The
 * structure check reads it as Met, so dropping it with the other HETATM records left a hole at
 * every Met, and a variant AT a Met was "not found in the PDB structure".
 */
function selenomethionineToMethionine(line: string): string {
  const met = "ATOM  " + line.slice(6, 17) + "MET" + line.slice(20);
  if (met.slice(12, 16).trim() !== "SE") return met;
  const withSulfur = met.slice(0, 12) + " SD " + met.slice(16);
  return withSulfur.length >= 78 ? withSulfur.slice(0, 76) + " S" + withSulfur.slice(78) : withSulfur;
}

export function cleanPdbForFoldX(pdbContent: string): string {
  const lines = pdbContent.split(/\r?\n/);
  const cleaned: string[] = [];

  for (const record of lines) {
    const line = record.startsWith("HETATM") && record.slice(17, 20) === "MSE" ? selenomethionineToMethionine(record) : record;
    // An NMR file holds many models of one chain. Read as one structure, they stack on top of each other
    // (1N88: 45,936 atoms instead of 1,584), so only the first model is a template.
    if (line.startsWith("ENDMDL")) {
      cleaned.push(line);
      break;
    }
    if (line.startsWith("ATOM")) {
      // 1. Alternate location indicator check (column 17, 0-indexed 16)
      const altLoc = line.length > 16 ? line[16] : " ";
      if (altLoc !== " " && altLoc !== "A" && altLoc !== "1") {
        continue; // Skip alternate conformer 'B', 'C', etc.
      }

      // 2. Strip hydrogen atoms (FoldX 5 internal forcefield rebuilds hydrogens)
      const atomName = line.slice(12, 16).trim();
      const element = line.length >= 78 ? line.slice(76, 78).trim().toUpperCase() : "";
      if (element === "H" || /^([1-3]?H)/i.test(atomName)) {
        continue; // Skip hydrogen atoms
      }

      // 3. Ensure valid chain ID (column 22, 0-indexed 21)
      let lineFormatted = line;
      if (lineFormatted.length > 16 && lineFormatted[16] !== " ") {
        lineFormatted = lineFormatted.slice(0, 16) + " " + lineFormatted.slice(17);
      }
      const chainChar = lineFormatted.length > 21 ? lineFormatted[21] : " ";
      if (chainChar === " ") {
        lineFormatted = lineFormatted.length >= 22
          ? lineFormatted.slice(0, 21) + "A" + lineFormatted.slice(22)
          : lineFormatted.padEnd(21, " ") + "A";
      }

      cleaned.push(lineFormatted);
    } else if (line.startsWith("TER") || line.startsWith("END")) {
      cleaned.push(line);
    }
  }

  return cleaned.join("\n");
}

interface ResidueAtomSpec {
  idx: number;
  fullMask: number;
  bitByAtom: Map<string, number>;
}

// Per-residue bitmasks (max 14 bits for TRP), NOT a global atom index: 36 distinct heavy atom names
// exist across standard residues, so a global 32-bit `1 << k` wraps CZ2, CZ3, CH2 and OH onto bits 0..3.
const RESIDUE_SPECS = new Map<string, ResidueAtomSpec>();
const SPECS_BY_INDEX: ResidueAtomSpec[] = [];
for (const [resName, sideAtoms] of Object.entries(SIDE_CHAIN_ATOMS)) {
  const bitByAtom = new Map<string, number>();
  let bitIdx = 0;
  for (const atom of [...BACKBONE_ATOMS, ...sideAtoms]) {
    const bit = 1 << bitIdx++;
    bitByAtom.set(atom, bit);
    if (atom.length < 4) {
      bitByAtom.set((" " + atom).padEnd(4, " "), bit);
    }
    bitByAtom.set(atom.padEnd(4, " "), bit);
  }
  const spec: ResidueAtomSpec = { idx: SPECS_BY_INDEX.length, fullMask: (1 << bitIdx) - 1, bitByAtom };
  SPECS_BY_INDEX.push(spec);
  RESIDUE_SPECS.set(resName, spec);
}

/**
 * Standard residues missing at least one heavy atom.
 *
 * This is the quantity FoldX itself reports as "number of incomplete residues = N" and then completes
 * one residue at a time, in RepairPDB and again, on an unrepaired template, inside BuildModel. On the
 * OCI ARM host (Box64) that completion cost ~4.7 s per residue: CNNM2's 6N7E chain A (305 residues,
 * 44 truncated at C-beta, typical of a 3.5 A structure) took 211 s to model unrepaired and 5.2 s once
 * repaired, so the count predicts BuildModel's fixed cost where residue count does not.
 *
 * Expects ATOM records after {@link cleanPdbForFoldX}; hydrogens, ligands and non-standard residues are ignored.
 */
export function countIncompleteResidues(pdbText: string): number {
  const seenByResidue = new Map<string, number>();
  let lineStart = 0;

  while (true) {
    const nlIdx = pdbText.indexOf("\n", lineStart);
    let lineEnd = nlIdx === -1 ? pdbText.length : nlIdx;
    if (lineEnd > lineStart && pdbText.charCodeAt(lineEnd - 1) === 13) lineEnd--;

    if (
      lineEnd - lineStart >= 4 &&
      pdbText.charCodeAt(lineStart) === 65 &&
      pdbText.charCodeAt(lineStart + 1) === 84 &&
      pdbText.charCodeAt(lineStart + 2) === 79 &&
      pdbText.charCodeAt(lineStart + 3) === 77 &&
      lineEnd > lineStart + 17
    ) {
      const rawRes = pdbText.slice(lineStart + 17, Math.min(lineEnd, lineStart + 20));
      const lineSpec = RESIDUE_SPECS.get(rawRes) ?? RESIDUE_SPECS.get(rawRes.trim().toUpperCase());
      if (lineSpec) {
        const key = lineEnd > lineStart + 21 ? pdbText.slice(lineStart + 21, Math.min(lineEnd, lineStart + 27)) : "";
        const existing = seenByResidue.get(key);
        const activeSpec = existing === undefined ? lineSpec : SPECS_BY_INDEX[existing >>> 16];
        const rawAtom = lineEnd > lineStart + 12 ? pdbText.slice(lineStart + 12, Math.min(lineEnd, lineStart + 16)) : "";
        const bit = activeSpec.bitByAtom.get(rawAtom) ?? activeSpec.bitByAtom.get(rawAtom.trim().toUpperCase()) ?? 0;
        if (existing === undefined) {
          seenByResidue.set(key, (lineSpec.idx << 16) | bit);
        } else if (bit !== 0 && (existing & bit) === 0) {
          seenByResidue.set(key, existing | bit);
        }
      }
    }

    if (nlIdx === -1) break;
    lineStart = nlIdx + 1;
  }

  let incomplete = 0;
  for (const packed of seenByResidue.values()) {
    if ((packed & 0xffff) !== SPECS_BY_INDEX[packed >>> 16].fullMask) incomplete++;
  }
  return incomplete;
}
