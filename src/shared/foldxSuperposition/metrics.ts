/**
 * foldxSuperposition/metrics.ts — fit-pair selection, Cα deviation windows, and secondary
 * interaction metrics shared between the browser kernel and server structural-diff routes.
 *
 * Pure shared module (browser + Node): no Node-only or DOM globals.
 */
import { type getKabschTransform, type Matrix3 } from "../geometry3.ts";
import { LOCAL_ALIGNMENT_FIT_WINDOW, LOCAL_STRUCTURAL_WINDOW } from "../thresholds/constants.ts";
import {
  calculateChi1Deviation,
  calculateChi1Dihedral,
  calculateContacts,
  calculateHBonds,
  calculateResidueSasa
} from "./contacts.ts";
import { applyFit, squaredDistance, type Displacement, type PartnerChange, type StructureAtom } from "./pdb.ts";

export type Fit = ReturnType<typeof getKabschTransform>;

/**
 * `/structural-diff`'s window: Cα displacement of residues pos − 5 … pos + 5 on the requested
 * chain, one entry per residue (the first matched Cα), in residue order. The fit maps wild type
 * onto the mutant.
 */
export function structuralDiffWindow(
  matchedWt: StructureAtom[],
  matchedMut: StructureAtom[],
  fit: Fit,
  pos: number,
  chain: string
): { rmsd: number; windowDisplacements: Displacement[] } {
  const fitted = (i: number) => applyFit(fit.R, matchedWt[i], fit.centroidRef, fit.centroidTarget);
  const windowStart = pos - LOCAL_STRUCTURAL_WINDOW;
  const windowEnd = pos + LOCAL_STRUCTURAL_WINDOW;
  const windowIdxByRes = new Map<number, number>();
  let sumSqDist = 0;
  for (let i = 0; i < matchedWt.length; i++) {
    const wtCa = matchedWt[i];
    sumSqDist += squaredDistance(fitted(i), matchedMut[i]);
    if (wtCa.chain === chain && wtCa.resSeq >= windowStart && wtCa.resSeq <= windowEnd && !windowIdxByRes.has(wtCa.resSeq)) {
      windowIdxByRes.set(wtCa.resSeq, i);
    }
  }
  const windowDisplacements: Displacement[] = [];
  for (let r = windowStart; r <= windowEnd; r++) {
    const idx = windowIdxByRes.get(r);
    if (idx === undefined) continue;
    const dist = Math.sqrt(squaredDistance(fitted(idx), matchedMut[idx]));
    windowDisplacements.push({ resSeq: r, resName: matchedWt[idx].resName, displacement: parseFloat(dist.toFixed(4)) });
  }
  return { rmsd: parseFloat(Math.sqrt(sumSqDist / matchedWt.length).toFixed(4)), windowDisplacements };
}

/**
 * The Cα pairs the rotation is fitted on. A local request fits residues within 15 of the site,
 * and only when that holds at least 4 pairs; otherwise the whole chain is used. The metrics
 * report the fit actually applied, not the one requested.
 */
export function selectFitPairs<T extends StructureAtom>(
  matchedWt: T[],
  matchedMut: T[],
  pos: number,
  scope: "local" | "global"
): { fitWt: T[]; fitMut: T[]; appliedScope: "local" | "global" } {
  if (scope === "local") {
    const local: number[] = [];
    for (let i = 0; i < matchedWt.length; i++) if (Math.abs(matchedWt[i].resSeq - pos) <= LOCAL_ALIGNMENT_FIT_WINDOW) local.push(i);
    if (local.length >= 4) return { fitWt: local.map(i => matchedWt[i]), fitMut: local.map(i => matchedMut[i]), appliedScope: "local" as const };
  }
  return { fitWt: matchedWt, fitMut: matchedMut, appliedScope: "global" as const };
}

/**
 * `/structural-align`'s deviations: every matched Cα mapped into the wild-type frame. The
 * displacement list keeps file order and every chain (no chain filter), unlike the window above.
 */
export function measureFitDeviations(
  matchedWt: StructureAtom[],
  matchedMut: StructureAtom[],
  pos: number,
  inverseR: Matrix3,
  fit: Fit
): {
  globalRmsd: number;
  localWindowRmsd: number;
  displacements: Displacement[];
  displacementByResidue: Map<string, number>;
} {
  const displacements: Displacement[] = [];
  const displacementByResidue = new Map<string, number>();
  let sumSqDist = 0;
  let sumSqDistLocal = 0;
  let countLocal = 0;
  for (let i = 0; i < matchedWt.length; i++) {
    const wtCa = matchedWt[i];
    const mutCa = matchedMut[i];
    const sq = squaredDistance(wtCa, applyFit(inverseR, mutCa, fit.centroidTarget, fit.centroidRef));
    const dist = Math.sqrt(sq);
    sumSqDist += sq;
    displacementByResidue.set(`${mutCa.chain}:${mutCa.resSeq}`, dist);
    displacementByResidue.set(`${mutCa.resSeq}`, dist);
    if (Math.abs(wtCa.resSeq - pos) <= LOCAL_STRUCTURAL_WINDOW) {
      displacements.push({ resSeq: wtCa.resSeq, resName: wtCa.resName, displacement: parseFloat(dist.toFixed(4)) });
      sumSqDistLocal += dist * dist;
      countLocal++;
    }
  }
  return {
    globalRmsd: parseFloat(Math.sqrt(sumSqDist / matchedWt.length).toFixed(4)),
    localWindowRmsd: parseFloat((countLocal > 0 ? Math.sqrt(sumSqDistLocal / countLocal) : 0.0).toFixed(4)),
    displacements,
    displacementByResidue
  };
}

function partnerChanges(wtPartners: Set<number>, mutPartners: Set<number>): PartnerChange[] {
  const changes: PartnerChange[] = [];
  for (const r of wtPartners) if (!mutPartners.has(r)) changes.push({ partner: r, type: "lost" });
  for (const r of mutPartners) if (!wtPartners.has(r)) changes.push({ partner: r, type: "gained" });
  return changes;
}
const countOf = (changes: PartnerChange[], type: PartnerChange["type"]) => changes.filter(c => c.type === type).length;

/** Contacts, hydrogen bonds, solvent exposure and chi1 of the site, wild type against mutant. */
export function secondaryMetrics(wtAtoms: StructureAtom[], mutAtoms: StructureAtom[], pos: number, wtChain: string, mutChain: string) {
  const contactChanges = partnerChanges(calculateContacts(wtAtoms, pos, wtChain), calculateContacts(mutAtoms, pos, mutChain));
  const hBondChanges = partnerChanges(calculateHBonds(wtAtoms, pos, wtChain), calculateHBonds(mutAtoms, pos, mutChain));
  const wtSasa = calculateResidueSasa(wtAtoms, pos, wtChain);
  const mutSasa = calculateResidueSasa(mutAtoms, pos, mutChain);
  const wtChi1 = calculateChi1Dihedral(wtAtoms, pos, wtChain);
  const mutChi1 = calculateChi1Dihedral(mutAtoms, pos, mutChain);
  return {
    lostContacts: countOf(contactChanges, "lost"),
    gainedContacts: countOf(contactChanges, "gained"),
    contactChanges,
    lostHBonds: countOf(hBondChanges, "lost"),
    gainedHBonds: countOf(hBondChanges, "gained"),
    hBondChanges,
    wtSasa,
    mutSasa,
    sasaChange: parseFloat((mutSasa - wtSasa).toFixed(2)),
    wtChi1,
    mutChi1,
    chi1Deviation: calculateChi1Deviation(wtChi1, mutChi1)
  };
}

/** The chain holding the site: the preferred chain if it has that residue, else the first chain that does. */
export function siteChain(cas: StructureAtom[], pos: number, preferred: string, fallback: string): string {
  return cas.find(a => a.chain === preferred && a.resSeq === pos)?.chain || cas.find(a => a.resSeq === pos)?.chain || (cas[0]?.chain ?? fallback);
}
