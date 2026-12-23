/** Reading and checking the `/generate-mutant` request. */
import { type Response } from "express";
import { z } from "zod";

import { sendError, MUTATION_FOLDX_PATTERN } from "../../../utils.ts";
import { AMINO_ACID_1_TO_3 } from "../../../../src/shared/aminoAcids.ts";

export const generateMutantSchema = z.object({
  wtPdb: z.string().optional(),
  mutation: z.string().min(1).max(50),
  uniprotId: z.string().max(50).optional(),
  pH: z.union([z.number(), z.string()]).optional(),
  temperature: z.union([z.number(), z.string()]).optional(),
  ionicStrength: z.union([z.number(), z.string()]).optional(),
  seed: z.union([z.number(), z.string()]).optional(),
  /** The run's signed numbering proof (`numbering-proof.ts`), sent back unchanged. */
  numberingProof: z.string().max(1024).optional()
});

export type GenerateMutantBody = z.infer<typeof generateMutantSchema>;

/** The parts of a FoldX mutation code (`RA215W`: wild type, chain, position, mutant). */
export interface MutationCode {
  wtLetter: string;
  mutLetter: string;
  chainParam: string;
  posNum: number;
  /** The wild-type residue's three-letter name, when the letter is a standard amino acid. */
  expectedWt3: string | undefined;
}

/** The mutation's parts, or null after answering 400. */
export function readMutationCode(res: Response, mutation: string): MutationCode | null {
  if (!mutation || typeof mutation !== "string" || !MUTATION_FOLDX_PATTERN.test(mutation.trim())) {
    sendError(res, 400, "BAD_REQUEST", "Invalid mutation code: must match FoldX format (e.g., RA215W).");
    return null;
  }

  const mutTrimmed = mutation.trim();
  const wtLetter = mutTrimmed[0].toUpperCase();
  const mutLetter = mutTrimmed[mutTrimmed.length - 1].toUpperCase();
  if (wtLetter === mutLetter) {
    sendError(res, 400, "BAD_REQUEST", "Synonymous mutation detected: WT and mutant residues are identical.");
    return null;
  }

  const mutMatch = mutTrimmed.match(/^([a-zA-Z])([a-zA-Z])(\d+)([a-zA-Z])$/);
  if (!mutMatch) {
    sendError(res, 400, "BAD_REQUEST", "Invalid mutation code format.");
    return null;
  }
  const chainParam = mutMatch[2].toUpperCase();
  const posNum = parseInt(mutMatch[3], 10);
  return { wtLetter, mutLetter, chainParam, posNum, expectedWt3: AMINO_ACID_1_TO_3[wtLetter] };
}

/**
 * The FoldX environment, in FOLDX'S OWN UNITS — temperature in KELVIN, ionic strength in
 * MOLAR (pH is unit-free). They are forwarded verbatim to `--temperature` /
 * `--ionStrength`, and they are part of the mutant cache key, so this route must NOT convert
 * them: the client's Settings panel collects °C and mM and converts at its own boundary
 * (`src/shared/biophysicsConditions.ts`). Converting here as well would double-convert, and
 * converting here *instead* would silently reinterpret every caller that already sends
 * native units.
 */
export function readFoldxOptions({ pH, temperature, ionicStrength, seed }: GenerateMutantBody) {
  const pHVal = pH !== undefined ? parseFloat(String(pH)) : undefined;
  const tempVal = temperature !== undefined ? parseFloat(String(temperature)) : undefined;
  const ionVal = ionicStrength !== undefined ? parseFloat(String(ionicStrength)) : undefined;
  const seedVal = seed !== undefined ? parseInt(String(seed), 10) : undefined;
  return {
    pH: isNaN(pHVal as number) ? undefined : pHVal,
    temperature: isNaN(tempVal as number) ? undefined : tempVal,
    ionicStrength: isNaN(ionVal as number) ? undefined : ionVal,
    seed: isNaN(seedVal as number) ? undefined : seedVal
  };
}

export type FoldxOptions = ReturnType<typeof readFoldxOptions>;
