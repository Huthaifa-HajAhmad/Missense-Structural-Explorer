/** Choosing the structure `/generate-mutant` mutates: the caller's own file, or one resolved from UniProt. */
import { parseResiduesFromPdbMaybeAsync } from "../../../services/stability/biophysics.ts";
import { fetchAlphafoldPdb } from "../../../services/external.ts";
import { resolveStructure, type ResolvedStructure } from "../../../services/structure/structure-resolver.ts";
import { type MutationCode } from "./request.ts";

export interface StructureTemplate {
  pdb: string | undefined;
  resolved: ResolvedStructure | null;
  /** True when the caller's own file holds the wild-type residue, so it is the template. */
  clientPdbValid: boolean;
  chain: string;
  chainUpper: string;
  residues?: Awaited<ReturnType<typeof parseResiduesFromPdbMaybeAsync>>;
  residuesPdb?: string;
}

interface ResolvedWildTypeStructure {
  resolved: ResolvedStructure;
  residues?: StructureTemplate["residues"];
  residuesPdb?: string;
}

/** The chain and parsed residues of the caller's file when it holds the matching wild-type residue, or null. */
async function findClientChain(
  wtPdb: string | undefined,
  { posNum, chainParam, expectedWt3 }: MutationCode
): Promise<{ chain: string; residues: NonNullable<StructureTemplate["residues"]> } | null> {
  if (wtPdb && typeof wtPdb === "string" && (wtPdb.includes("ATOM") || wtPdb.includes("HETATM"))) {
    try {
      const residues = await parseResiduesFromPdbMaybeAsync(wtPdb);
      const targetRes = residues.find(r => r.resSeq === posNum && r.chain.toUpperCase() === chainParam);
      if (targetRes && (!expectedWt3 || targetRes.resName3.toUpperCase() === expectedWt3.toUpperCase())) {
        return { chain: targetRes.chain, residues };
      }
    } catch (_) {}
  }
  return null;
}

/** The AlphaFold model in place of a non-AlphaFold structure that lacks the wild-type residue. */
async function alphafoldWhenMismatched(
  resolvedStructure: ResolvedStructure,
  uniprotId: string,
  { wtLetter, posNum, chainParam, expectedWt3 }: MutationCode
): Promise<ResolvedWildTypeStructure> {
  const residues = await parseResiduesFromPdbMaybeAsync(resolvedStructure.pdbText);
  const targetChain = resolvedStructure.provenance.chainId || chainParam;
  const targetRes = residues.find(r => r.resSeq === posNum && r.chain.toUpperCase() === targetChain.toUpperCase());
  const matchesExpected = targetRes && (!expectedWt3 || targetRes.resName3.toUpperCase() === expectedWt3.toUpperCase());

  if (!matchesExpected && resolvedStructure.provenance.source !== "alphafold") {
    console.warn(`[generate-mutant] Resolved structure ${resolvedStructure.provenance.pdbId} lacks matching wild-type ${wtLetter} at position ${posNum} on chain ${targetChain}. Falling back to AlphaFold.`);
    const afData = await fetchAlphafoldPdb(uniprotId);
    if (afData) {
      return {
        resolved: {
          pdbText: afData,
          // Keep the resolution's own disclosures (the wild-type refusal, the version): the
          // screen must still be able to say why the experimental entry is not the template.
          provenance: {
            source: "alphafold",
            ...(resolvedStructure.provenance.afdbVersion ? { afdbVersion: resolvedStructure.provenance.afdbVersion } : {}),
            ...(resolvedStructure.provenance.excludedExperimental ? { excludedExperimental: resolvedStructure.provenance.excludedExperimental } : {})
          }
        },
        residues: undefined,
        residuesPdb: undefined,
      };
    }
  }
  return { resolved: resolvedStructure, residues, residuesPdb: resolvedStructure.pdbText };
}

/** Resolves a structure from PDBe or AlphaFold; on a failure, whatever was resolved before it. */
async function resolveWildTypeStructure(uniprotId: string, code: MutationCode): Promise<ResolvedWildTypeStructure | null> {
  let result: ResolvedWildTypeStructure | null = null;
  // Resolve structure from PDBe / AlphaFold
  try {
    /**
     * FoldX and the remote ΔΔG engines MUTATE this template. An experimental chain that
     * already carries a substitution (UROD 1R3S is the D86G mutant) would be mutated a second
     * time, so the resolver is asked for a wild-type chain and falls to the AlphaFold model
     * when the crystal is not one. The provenance carries which entry was refused and why.
     */
    const resolvedStructure = await resolveStructure(uniprotId, code.posNum, { requireWildType: true });
    if (resolvedStructure) {
      result = { resolved: resolvedStructure };
      result = await alphafoldWhenMismatched(resolvedStructure, uniprotId, code);
    }
  } catch (resolveErr: any) {
    console.warn("[generate-mutant] resolveStructure failed, falling back to client-provided PDB:", resolveErr.message);
  }
  return result;
}

export async function resolveTemplate(
  wtPdb: string | undefined,
  uniprotId: string | undefined,
  code: MutationCode
): Promise<StructureTemplate> {
  // Check if client-provided PDB contains the matching wild-type residue
  const clientMatch = await findClientChain(wtPdb, code);
  const clientPdbValid = clientMatch !== null;
  const resolvedMatch = !clientPdbValid && uniprotId?.trim() ? await resolveWildTypeStructure(uniprotId, code) : null;
  const resolved = resolvedMatch?.resolved ?? null;
  const chain = resolved?.provenance.chainId || clientMatch?.chain || code.chainParam;
  const residues = resolvedMatch ? resolvedMatch.residues : clientMatch?.residues;
  const residuesPdb = resolvedMatch ? resolvedMatch.residuesPdb : (clientMatch ? wtPdb : undefined);
  return {
    pdb: resolved?.pdbText ?? wtPdb,
    resolved,
    clientPdbValid,
    chain,
    chainUpper: chain.toUpperCase() || "A",
    residues,
    residuesPdb,
  };
}

/**
 * Where this request's structure came from. Built once, because a joined PRE-WARM job has no
 * provenance of its own (it was submitted with no reader context) and this request must
 * supply it — the keys matched, so this IS the run's structure.
 */
export function buildStructureProvenance(resolvedStructure: ResolvedStructure | null) {
  return {
    source: resolvedStructure?.provenance.source ?? "client-provided",
    pdbId: resolvedStructure?.provenance.pdbId ?? null,
    chainId: resolvedStructure?.provenance.chainId ?? null,
    resolution: resolvedStructure?.provenance.resolution ?? null,
    method: resolvedStructure?.provenance.method ?? null,
    identity: resolvedStructure?.provenance.identity ?? null,
    ...(resolvedStructure?.provenance.afdbVersion
      ? { afdbVersion: resolvedStructure.provenance.afdbVersion }
      : {}),
    /**
     * Why the screen does not show the experimental entry beside this AlphaFold template:
     * the chain is not the wild type. `sequenceDifferences` is the other side of the same
     * fact — an experimental template that WAS kept (a view) and the residues it departs by.
     */
    ...(resolvedStructure?.provenance.sequenceDifferences
      ? { sequenceDifferences: resolvedStructure.provenance.sequenceDifferences }
      : {}),
    ...(resolvedStructure?.provenance.excludedExperimental
      ? { excludedExperimental: resolvedStructure.provenance.excludedExperimental }
      : {}),
    timestamp: new Date().toISOString()
  };
}

export type MutantStructureProvenance = ReturnType<typeof buildStructureProvenance>;
