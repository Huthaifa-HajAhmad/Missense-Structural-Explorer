/** The checks a chosen structure must pass before any engine runs on it. */
import { type Response } from "express";

import { sendError, verifyPdbWildTypeResidue } from "../../../utils.ts";
import { parseResiduesFromPdbMaybeAsync } from "../../../services/stability/biophysics.ts";
import { type MutationCode } from "./request.ts";
import { type StructureTemplate } from "./structure.ts";

/** The template's PDB text when it is usable, or null after answering with the reason. */
export function usableTemplatePdb(
  res: Response,
  effectiveWtPdb: string | undefined,
  { wtPdb, uniprotId }: { wtPdb?: string; uniprotId?: string },
  posNum: number
): string | null {
  if (!effectiveWtPdb || typeof effectiveWtPdb !== "string" || (!effectiveWtPdb.includes("ATOM") && !effectiveWtPdb.includes("HETATM"))) {
    if (!wtPdb && uniprotId?.trim()) {
      // Nothing was sent, so nothing sent was invalid. The resolver answers null both when no model
      // covers the residue and when a provider failed, so the message claims neither.
      sendError(res, 422, "NO_STRUCTURE", `We could not obtain a usable structure for residue ${posNum} of ${uniprotId.trim()}: no experimental chain or AlphaFold model could be used, or a structure provider did not answer. The structure-based engines did not run; trying again later may help.`);
      return null;
    }
    sendError(res, 400, "BAD_REQUEST", "Invalid PDB content: missing ATOM/HETATM records, and structure could not be resolved from UniProt.");
    return null;
  }
  if (effectiveWtPdb.length > 5 * 1024 * 1024) {
    sendError(res, 400, "BAD_REQUEST", "Resolved or provided PDB file exceeds maximum size of 5MB.");
    return null;
  }
  return effectiveWtPdb;
}

/**
 * The numbering note must match where the structure actually came from: asserting
 * "canonical numbering" for a client-supplied or experimental PDB sends the user
 * looking for an isoform problem when the real cause may be the structure's own
 * construct numbering.
 */
function numberingNoteFor(structureSource: string): string {
  return structureSource === "alphafold"
    ? "The AlphaFold model follows this protein's canonical sequence numbering — if the" +
      " notation came from a different isoform (e.g. MANE Select), re-enter it in" +
      " canonical numbering, and check the wild-type residue."
    : `The ${structureSource === "client-provided" ? "supplied" : structureSource} structure may use its own construct numbering — verify the structure's residue numbering against the notation, and re-enter the substitution in canonical numbering.`;
}

/**
 * 3-Way Fail-Fast Invariant Check (Finding 3.3): false after answering 422. A check that itself
 * fails is logged and lets the request continue.
 */
export async function wildTypeResidueMatches(
  res: Response,
  pdb: string,
  { wtLetter, mutLetter, posNum, expectedWt3 }: MutationCode,
  template: StructureTemplate
): Promise<boolean> {
  const resolvedChainUpper = template.chainUpper;
  try {
    const parsedResidues =
      template.residues && template.residuesPdb === pdb
        ? template.residues
        : await parseResiduesFromPdbMaybeAsync(pdb);
    const check = verifyPdbWildTypeResidue(parsedResidues, {
      wtLetter,
      mutLetter,
      posNum,
      chainParam: resolvedChainUpper,
    });
    if (!check.ok) {
      if (check.kind === "missing-residue") {
        sendError(res, 422, "UNPROCESSABLE_ENTITY", `Target residue position ${posNum} on chain ${resolvedChainUpper} is not found in the PDB structure.`);
        return false;
      }
      const numberingNote = numberingNoteFor(template.resolved?.provenance.source ?? "client-provided");
      sendError(
        res,
        422,
        "UNPROCESSABLE_ENTITY",
        `Wild-type residue mismatch: mutation expects wild-type ${wtLetter} (${expectedWt3 || check.expectedWt3}) at position ${posNum}, but PDB structure contains ${check.actualResName3} on chain ${resolvedChainUpper}. ` +
          numberingNote
      );
      return false;
    }
  } catch (checkErr: any) {
    console.warn("[generate-mutant] Invariant check warning:", checkErr.message);
  }
  return true;
}
