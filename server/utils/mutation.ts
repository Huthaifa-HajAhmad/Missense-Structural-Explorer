import { AMINO_ACID_1_TO_3, AMINO_ACID_3_TO_1 } from "../../src/shared/aminoAcids.ts";

export interface ParsedMutationParam {
  wtLetter: string;
  mutLetter: string;
  posNum: number;
  chainParam: string;
}

export interface PdbResidueEntry {
  resSeq: number;
  chain: string;
  resName3: string;
}

export type PdbWildTypeVerification<T extends PdbResidueEntry = PdbResidueEntry> =
  | {
      ok: true;
      targetResidue: T;
      resolvedChain: string;
      expectedWt3: string;
      canonicalMutation: string;
    }
  | {
      ok: false;
      kind: "missing-residue";
      posNum: number;
      requestedChain: string;
      expectedWt3: string;
    }
  | {
      ok: false;
      kind: "wildtype-mismatch";
      posNum: number;
      wtLetter: string;
      expectedWt3: string;
      actualResName3: string;
      actualWt1: string;
      chain: string;
    };

export function parseMutationParam(mutation: string): ParsedMutationParam | null {
  if (!mutation || typeof mutation !== "string" || mutation.length > 80) return null;
  let clean = mutation;
  const parenMatch = mutation.match(/\((p\.[^)]+)\)/);
  if (parenMatch) {
    clean = parenMatch[1];
  }
  clean = clean.replace(/^p\./i, "").trim();

  // 1. FoldX 4-part format: e.g. RA408W (WT=R, Chain=A, Pos=408, Mut=W)
  const foldxMatch = clean.match(/^([a-zA-Z])([a-zA-Z])(\d+)([a-zA-Z])$/);
  if (foldxMatch) {
    return {
      wtLetter: foldxMatch[1].toUpperCase(),
      chainParam: foldxMatch[2].toUpperCase(),
      posNum: parseInt(foldxMatch[3], 10),
      mutLetter: foldxMatch[4].toUpperCase(),
    };
  }

  // 2. Standard 1-letter missense: e.g. R408W (WT=R, Pos=408, Mut=W)
  const standard1Match = clean.match(/^([a-zA-Z])(\d+)([a-zA-Z])$/);
  if (standard1Match) {
    return {
      wtLetter: standard1Match[1].toUpperCase(),
      chainParam: "",
      posNum: parseInt(standard1Match[2], 10),
      mutLetter: standard1Match[3].toUpperCase(),
    };
  }

  // 3. 3-letter HGVS format: e.g. Arg408Trp
  const standard3Match = clean.match(/^([a-zA-Z]{3})(\d+)([a-zA-Z]{3})$/);
  if (standard3Match) {
    const wtLetter = AMINO_ACID_3_TO_1[standard3Match[1].toUpperCase()];
    const mutLetter = AMINO_ACID_3_TO_1[standard3Match[3].toUpperCase()];
    if (wtLetter && mutLetter) {
      return {
        wtLetter,
        chainParam: "",
        posNum: parseInt(standard3Match[2], 10),
        mutLetter,
      };
    }
  }

  return null;
}

/**
 * Verifies that the target residue at `posNum` (and optional `chainParam`) exists in `pdbResidues`
 * and matches the mutation notation's wild-type amino acid (`wtLetter`).
 *
 * Shared across `/generate-mutant` and `/thermompnn-submit`, and property-tested by `server/invariants.test.ts`.
 */
export function verifyPdbWildTypeResidue<T extends PdbResidueEntry>(
  pdbResidues: readonly T[],
  parsed: ParsedMutationParam,
): PdbWildTypeVerification<T> {
  const wtUpper = parsed.wtLetter.toUpperCase();
  const mutUpper = parsed.mutLetter.toUpperCase();
  const requestedChain = parsed.chainParam.toUpperCase();
  const expectedWt3 = (AMINO_ACID_1_TO_3[wtUpper] ?? "").toUpperCase();

  const targetResidue = pdbResidues.find(
    (r) => r.resSeq === parsed.posNum && (requestedChain === "" || r.chain.toUpperCase() === requestedChain),
  );
  if (!targetResidue) {
    return {
      ok: false,
      kind: "missing-residue",
      posNum: parsed.posNum,
      requestedChain,
      expectedWt3,
    };
  }

  const actualResName3 = targetResidue.resName3.toUpperCase();
  const resolvedChain = targetResidue.chain.toUpperCase() || requestedChain || "A";
  if (expectedWt3 && actualResName3 !== expectedWt3) {
    return {
      ok: false,
      kind: "wildtype-mismatch",
      posNum: parsed.posNum,
      wtLetter: wtUpper,
      expectedWt3,
      actualResName3,
      actualWt1: AMINO_ACID_3_TO_1[actualResName3] ?? "?",
      chain: targetResidue.chain || resolvedChain,
    };
  }

  return {
    ok: true,
    targetResidue,
    resolvedChain,
    expectedWt3,
    canonicalMutation: `${wtUpper}${resolvedChain}${parsed.posNum}${mutUpper}`,
  };
}
