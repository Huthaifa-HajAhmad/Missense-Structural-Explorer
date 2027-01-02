/**
 * contacts.ts — VdW Clashes, SASA, Contacts, H-Bonds and Dihedral Geometry
 *
 * The geometry lives in src/shared/foldxSuperposition.ts, which the browser also runs for the
 * FoldX superposition; these are the server's synchronous entry points to it.
 */
import { type PdbAtom } from "../pdb-parser.ts";
import * as kernel from "../../../../src/shared/foldxSuperposition.ts";

export function getVdwRadius(atomName: string): { radius: number; isPolar: boolean } {
  return kernel.getVdwRadius(atomName);
}

export function calculateClashes(atoms: PdbAtom[]): number {
  return kernel.calculateClashes(atoms);
}

/** Neighbour side-chain RMSD (Å) after a local backbone fit, or null when it cannot be measured. */
export function calculateLocalSidechainRmsd(wtAtoms: PdbAtom[], mutAtoms: PdbAtom[], pos: number, chain: string): number | null {
  return kernel.calculateLocalSidechainRmsd(wtAtoms, mutAtoms, pos, chain);
}

export function calculateResidueSasa(atoms: PdbAtom[], pos: number, chain: string): number {
  return kernel.calculateResidueSasa(atoms, pos, chain);
}

export function calculateContacts(atoms: PdbAtom[], pos: number, chain: string, threshold = 4.0): Set<number> {
  return kernel.calculateContacts(atoms, pos, chain, threshold);
}

export function calculateHBonds(atoms: PdbAtom[], pos: number, chain: string, threshold = 3.5): Set<number> {
  return kernel.calculateHBonds(atoms, pos, chain, threshold);
}

export function calculateChi1Dihedral(atoms: PdbAtom[], resSeq: number, chain: string): number | null {
  return kernel.calculateChi1Dihedral(atoms, resSeq, chain);
}

export function calculateChi1Deviation(wtAngle: number | null, mutAngle: number | null): number | null {
  return kernel.calculateChi1Deviation(wtAngle, mutAngle);
}
