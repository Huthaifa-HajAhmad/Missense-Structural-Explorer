import { AuditLogger } from "../../../utils.ts";
import { residueOfRequest } from "../../variant/residue-of-request.ts";
import { type GenerateMutantBody, type MutationCode } from "./request.ts";

/**
 * How the position's numbering was proven, for the audit entry. A structure the caller sent is read
 * in its own numbering, which is not UniProt numbering, so no proof applies to it. Nothing is
 * refused on it yet (doc/VERIFIED_RESIDUE_DESIGN.md §4, step A).
 */
function numberingAuditFields(
  clientPdbValid: boolean,
  { uniprotId, numberingProof }: GenerateMutantBody,
  { wtLetter, mutLetter, posNum }: MutationCode
) {
  if (clientPdbValid || !uniprotId?.trim()) return { numberingProofCheck: "caller-structure" };
  const { residue, rejectedProof } = residueOfRequest({
    token: numberingProof,
    identity: { accession: uniprotId.trim(), position: posNum, wildType: wtLetter, mutant: mutLetter },
  });
  return { numberingProof: residue.proof, ...(rejectedProof ? { numberingProofCheck: rejectedProof } : {}) };
}

export function generateMutantLogger(
  mutation: string,
  clientPdbValid: boolean,
  body: GenerateMutantBody,
  code: MutationCode
) {
  const numberingFields = numberingAuditFields(clientPdbValid, body, code);
  return (served: "queued" | "joined" | "cache-hit") =>
    AuditLogger.log("GENERATE_MUTANT", { mutation, served, ...numberingFields });
}

export type GenerateMutantLog = ReturnType<typeof generateMutantLogger>;
