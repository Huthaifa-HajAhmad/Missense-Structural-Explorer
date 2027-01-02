/**
 * aligner.ts — Structural superposition, RMSD calculation and PDB coordinate transformation.
 *
 * Delegates all geometry, displacement, PDB rewriting, and secondary interaction metrics to
 * `src/shared/foldxSuperposition.ts` so browser and server share one kernel.
 */
import { type PdbAtom, parseAtomsFromPdbMaybeAsync } from "../pdb-parser.ts";
import { LOCAL_STRUCTURAL_WINDOW } from "../../../../src/shared/thresholds.ts";
import {
  type Displacement,
  type PartnerChange,
  matchCaPairs as sharedMatchCaPairs,
  measureFitDeviations,
  secondaryMetrics,
  selectFitPairs,
  siteChain,
  structuralDiffWindow,
  transformMutantPdb
} from "../../../../src/shared/foldxSuperposition.ts";
import { transpose3x3, getKabschTransform } from "./geometry.ts";
import { calculateClashes, calculateLocalSidechainRmsd } from "./contacts.ts";

export interface StructuralDiffResult {
  rmsd: number;
  localRmsd: number | null;
  windowDisplacements: Displacement[];
  clashes: {
    wtClashCount: number;
    mutClashCount: number;
    diff: number;
  };
}

/** Cα pairing, shared with the browser's FoldX superposition (src/shared/foldxSuperposition.ts). */
export function matchCaPairs(wtCas: PdbAtom[], mutCas: PdbAtom[]): { matchedWt: PdbAtom[]; matchedMut: PdbAtom[] } {
  return sharedMatchCaPairs(wtCas, mutCas);
}

function matchedCaPairsOrThrow(wtAtoms: PdbAtom[], mutAtoms: PdbAtom[]) {
  const wtCas = wtAtoms.filter(a => a.name === "CA");
  const mutCas = mutAtoms.filter(a => a.name === "CA");
  const pairs = matchCaPairs(wtCas, mutCas);
  if (pairs.matchedWt.length === 0) {
    throw new Error("No matching CA atoms found between WT and mutant structures for alignment.");
  }
  return { ...pairs, wtCas, mutCas };
}

export async function computeStructuralDiff(
  wtPdb: string,
  mutPdb: string,
  pos: number,
  chain: string
): Promise<StructuralDiffResult> {
  const wtAtoms = await parseAtomsFromPdbMaybeAsync(wtPdb);
  const mutAtoms = await parseAtomsFromPdbMaybeAsync(mutPdb);
  const { matchedWt, matchedMut } = matchedCaPairsOrThrow(wtAtoms, mutAtoms);

  const globalFit = getKabschTransform(matchedWt, matchedMut);
  const { rmsd, windowDisplacements } = structuralDiffWindow(matchedWt, matchedMut, globalFit, pos, chain);

  // Let other requests run between the heavy steps.
  const yieldToEventLoop = () => new Promise<void>(resolve => setImmediate(resolve));
  await yieldToEventLoop();
  const localRmsd = calculateLocalSidechainRmsd(wtAtoms, mutAtoms, pos, chain);
  await yieldToEventLoop();
  const wtClashes = calculateClashes(wtAtoms);
  await yieldToEventLoop();
  const mutClashes = calculateClashes(mutAtoms);

  return {
    rmsd,
    localRmsd,
    windowDisplacements,
    clashes: {
      wtClashCount: wtClashes,
      mutClashCount: mutClashes,
      diff: mutClashes - wtClashes
    }
  };
}

export interface AlignedStructuralDiffResult {
  alignedMutPdb: string;
  globalRmsd: number;
  localWindowRmsd: number;
  windowRadius: number;
  alignmentScope?: "local" | "global";
  displacements: Displacement[];
  lostContacts: number;
  gainedContacts: number;
  contactChanges: PartnerChange[];
  lostHBonds: number;
  gainedHBonds: number;
  hBondChanges: PartnerChange[];
  wtSasa: number;
  mutSasa: number;
  sasaChange: number;
  wtChi1: number | null;
  mutChi1: number | null;
  chi1Deviation: number | null;
}

export async function alignMutantToWt(
  wtPdb: string,
  mutPdb: string,
  pos: number,
  chain: string,
  alignmentScope: "local" | "global" = "local"
): Promise<AlignedStructuralDiffResult> {
  const wtAtoms = await parseAtomsFromPdbMaybeAsync(wtPdb);
  const mutAtoms = await parseAtomsFromPdbMaybeAsync(mutPdb);
  const { matchedWt, matchedMut, wtCas, mutCas } = matchedCaPairsOrThrow(wtAtoms, mutAtoms);

  const { fitWt, fitMut, appliedScope } = selectFitPairs(matchedWt, matchedMut, pos, alignmentScope);
  const fit = getKabschTransform(fitWt, fitMut);
  const inverseR = transpose3x3(fit.R); // maps mutant -> WT frame

  const { globalRmsd, localWindowRmsd, displacements, displacementByResidue } =
    measureFitDeviations(matchedWt, matchedMut, pos, inverseR, fit);
  const alignedMutPdb = transformMutantPdb(mutPdb, inverseR, fit.centroidTarget, fit.centroidRef, displacementByResidue);

  const wtChain = siteChain(wtCas, pos, chain, chain);
  const mutChain = siteChain(mutCas, pos, wtChain, wtChain);

  return {
    alignedMutPdb,
    globalRmsd,
    localWindowRmsd,
    windowRadius: LOCAL_STRUCTURAL_WINDOW,
    alignmentScope: appliedScope,
    displacements,
    ...secondaryMetrics(wtAtoms, mutAtoms, pos, wtChain, mutChain)
  };
}
