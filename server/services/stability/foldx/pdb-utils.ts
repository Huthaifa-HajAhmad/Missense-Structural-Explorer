import { BACKBONE_ATOMS, SIDE_CHAIN_ATOMS } from "../../structure/residue-atoms.ts";

export function detectBFactorProvenance(wtPdb: string): {
  source: "alphafold" | "experimental" | "unknown";
  semantic: "plddt" | "temperature_factor";
  inherited: boolean;
} {
  const upper = wtPdb.toUpperCase();

  /**
   * An experimental method record decides first. The old test called a file AlphaFold when it
   * contained "AF-" ANYWHERE, or when its first 100 B-factors fell in 0–100 and the text held the
   * word "MODEL" — true of nearly every crystal entry (REMARK 3 names the refinement model, and
   * crystallographic B-factors are almost always under 100). 1R3S, 1SPD, 2C9V and 4HHB all read as
   * AlphaFold, so FoldX skipped RepairPDB on X-ray templates and the tab reported "Not repaired
   * (pLDDT in B-factors)" for a crystal structure (UROD p.Gly318Arg on 1R3S:A).
   */
  if (/^EXPDTA\s+\S/m.test(upper)) {
    return { source: "experimental", semantic: "temperature_factor", inherited: true };
  }

  const isAlphaFoldHeader =
    upper.includes("ALPHAFOLD") ||
    // An AlphaFold DB accession (AF-P06132-F1), not any "AF-" substring.
    /\bAF-[A-Z0-9]+-F\d+/.test(upper) ||
    upper.includes("COMPL_MODEL") ||
    /^REMARK.*\bPLDDT\b/m.test(upper);

  if (isAlphaFoldHeader) {
    return { source: "alphafold", semantic: "plddt", inherited: true };
  }

  if (upper.includes("HEADER") || upper.includes("REMARK")) {
    return { source: "experimental", semantic: "temperature_factor", inherited: true };
  }

  return { source: "unknown", semantic: "temperature_factor", inherited: true };
}

export function injectBFactorsFromWtPdb(wtPdb: string, mutPdb: string): string {
  const wtLines = wtPdb.split(/\r?\n/);
  // Map key: `${atomName}_${resSeq}_${chain}` -> B-factor string (columns 61-66)
  const bFactors = new Map<string, string>();

  for (const line of wtLines) {
    if (line.startsWith("ATOM") || line.startsWith("HETATM")) {
      const atomName = line.slice(12, 16).trim();
      const chain = line.slice(21, 22).trim();
      const resSeqStr = line.slice(22, 26).trim();
      const resSeq = parseInt(resSeqStr, 10);
      const bFactorStr = line.slice(60, 66); // columns 61-66 (0-indexed chars 60 to 66)
      if (!isNaN(resSeq) && bFactorStr) {
        const key = `${atomName}_${resSeq}_${chain}`;
        bFactors.set(key, bFactorStr);
      }
    }
  }

  const mutLines = mutPdb.split(/\r?\n/);
  const updatedLines = mutLines.map(line => {
    if (line.startsWith("ATOM") || line.startsWith("HETATM")) {
      const atomName = line.slice(12, 16).trim();
      const chain = line.slice(21, 22).trim();
      const resSeqStr = line.slice(22, 26).trim();
      const resSeq = parseInt(resSeqStr, 10);
      if (!isNaN(resSeq)) {
        const key = `${atomName}_${resSeq}_${chain}`;
        let bFactorStr = bFactors.get(key);
        if (!bFactorStr) {
          // Fallback to CA atom of the same residue
          const caKey = `CA_${resSeq}_${chain}`;
          bFactorStr = bFactors.get(caKey);
        }
        if (bFactorStr) {
          const paddedB = bFactorStr.trim().padStart(6, " ");
          return line.slice(0, 60) + paddedB + line.slice(66);
        }
      }
    }
    return line;
  });

  return updatedLines.join("\n");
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
  const atomsByResidue = new Map<string, { resName: string; atoms: Set<string> }>();
  for (const line of pdbText.split(/\r?\n/)) {
    if (!line.startsWith("ATOM")) continue;
    const resName = line.slice(17, 20).trim().toUpperCase();
    if (!(resName in SIDE_CHAIN_ATOMS)) continue;
    const key = line.slice(21, 27);
    let residue = atomsByResidue.get(key);
    if (!residue) atomsByResidue.set(key, (residue = { resName, atoms: new Set() }));
    residue.atoms.add(line.slice(12, 16).trim().toUpperCase());
  }
  let incomplete = 0;
  for (const { resName, atoms } of atomsByResidue.values()) {
    if (BACKBONE_ATOMS.some(a => !atoms.has(a)) || SIDE_CHAIN_ATOMS[resName].some(a => !atoms.has(a))) incomplete++;
  }
  return incomplete;
}
