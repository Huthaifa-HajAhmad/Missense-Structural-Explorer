/**
 * foldxSuperposition/contacts.ts — local side-chain RMSD, Shrake–Rupley SASA, residue contacts,
 * hydrogen bonds, and chi1 dihedral angles.
 *
 * Pure shared module (browser + Node): no Node-only or DOM globals.
 */
import { getKabschTransform, transpose3x3 } from "../geometry3.ts";
import { LOCAL_STRUCTURAL_WINDOW } from "../thresholds/constants.ts";
import { getVdwRadius, isHeavyAtom } from "./clashes.ts";
import { applyFit, type StructureAtom, type Vec3 } from "./pdb.ts";

/**
 * Neighbour side-chain RMSD (Å) after a local backbone fit, or null when it cannot be measured.
 *
 * Null, never 0.0: an empty window, too few backbone pairs to fit or no matched side-chain atom
 * used to return 0.0, which every caller then showed as a measured "0.00 Å".
 */
export function calculateLocalSidechainRmsd(wtAtoms: StructureAtom[], mutAtoms: StructureAtom[], pos: number, chain: string): number | null {
  const inWindow = (a: StructureAtom) => Math.abs(a.resSeq - pos) <= LOCAL_STRUCTURAL_WINDOW && a.chain === chain;
  const wtWindowAtoms = wtAtoms.filter(inWindow);
  const mutWindowAtoms = mutAtoms.filter(inWindow);
  if (wtWindowAtoms.length === 0 || mutWindowAtoms.length === 0) return null;

  const wtBackbone: Vec3[] = [];
  const mutBackbone: Vec3[] = [];
  for (let r = pos - LOCAL_STRUCTURAL_WINDOW; r <= pos + LOCAL_STRUCTURAL_WINDOW; r++) {
    for (const name of ["N", "CA", "C"]) {
      const wtB = wtWindowAtoms.find(a => a.resSeq === r && a.name === name);
      const mutB = mutWindowAtoms.find(a => a.resSeq === r && a.name === name);
      if (wtB && mutB) {
        wtBackbone.push(wtB);
        mutBackbone.push(mutB);
      }
    }
  }
  // getKabschTransform throws only for zero points, so three or more cannot fail.
  if (wtBackbone.length < 3) return null;
  const { R, centroidRef, centroidTarget } = getKabschTransform(wtBackbone, mutBackbone);
  const inverseR = transpose3x3(R); // maps mutant -> wild-type frame

  const backboneAtomNames = new Set(["N", "CA", "C", "O", "H", "HA", "HN"]);
  let sumSqDist = 0;
  let count = 0;
  for (const wtA of wtWindowAtoms) {
    if (backboneAtomNames.has(wtA.name)) continue;
    if (wtA.resSeq === pos && wtA.name !== "CB") continue;
    const mutA = mutWindowAtoms.find(a => a.resSeq === wtA.resSeq && a.name === wtA.name);
    if (!mutA) continue;
    const m = applyFit(inverseR, mutA, centroidTarget, centroidRef);
    sumSqDist += Math.pow(wtA.x - m.x, 2) + Math.pow(wtA.y - m.y, 2) + Math.pow(wtA.z - m.z, 2);
    count++;
  }
  if (count === 0) return null;
  return parseFloat(Math.sqrt(sumSqDist / count).toFixed(4));
}

/** Golden-spiral points on the unit sphere, in 64-bit floats so results match the server's to the last digit. */
const SASA_SPHERE_POINTS = 960;
const SPHERE_X = new Float64Array(SASA_SPHERE_POINTS);
const SPHERE_Y = new Float64Array(SASA_SPHERE_POINTS);
const SPHERE_Z = new Float64Array(SASA_SPHERE_POINTS);
{
  const inc = Math.PI * (3.0 - Math.sqrt(5.0));
  const off = 2.0 / SASA_SPHERE_POINTS;
  for (let k = 0; k < SASA_SPHERE_POINTS; k++) {
    const y = k * off - 1.0 + off / 2.0;
    const r = Math.sqrt(1.0 - y * y);
    SPHERE_X[k] = Math.cos(k * inc) * r;
    SPHERE_Y[k] = y;
    SPHERE_Z[k] = Math.sin(k * inc) * r;
  }
}
const SASA_PROBE = 1.4;
/** Farthest an atom can shade another: 2 × 1.80 + 2 × 1.40 = 6.40 Å, inside 8 Å. */
const SASA_NEIGHBOR_CUTOFF = 8.0;

/** Heavy atoms inside the residue's bounding box grown by 8 Å: the only ones that can shade it. */
function atomsNearResidue(atoms: StructureAtom[], residueAtoms: StructureAtom[]): StructureAtom[] {
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const a of residueAtoms) {
    minX = Math.min(minX, a.x); maxX = Math.max(maxX, a.x);
    minY = Math.min(minY, a.y); maxY = Math.max(maxY, a.y);
    minZ = Math.min(minZ, a.z); maxZ = Math.max(maxZ, a.z);
  }
  const c = SASA_NEIGHBOR_CUTOFF;
  return atoms.filter(o =>
    o.x >= minX - c && o.x <= maxX + c && o.y >= minY - c && o.y <= maxY + c && o.z >= minZ - c && o.z <= maxZ + c && isHeavyAtom(o)
  );
}

/** Points on one atom's probe sphere that no neighbour covers. */
function accessiblePoints(atom: StructureAtom, radius: number, near: StructureAtom[], nearLimitSq: Float64Array, neighbors: number[]): number {
  const cutoffSq = SASA_NEIGHBOR_CUTOFF * SASA_NEIGHBOR_CUTOFF;
  neighbors.length = 0;
  for (let j = 0; j < near.length; j++) {
    const o = near[j];
    if (o === atom || (o.chain === atom.chain && o.resSeq === atom.resSeq && o.name === atom.name)) continue;
    const dx = atom.x - o.x, dy = atom.y - o.y, dz = atom.z - o.z;
    if (dx * dx + dy * dy + dz * dz < cutoffSq) neighbors.push(j);
  }
  let open = 0;
  for (let k = 0; k < SASA_SPHERE_POINTS; k++) {
    const px = atom.x + SPHERE_X[k] * radius;
    const py = atom.y + SPHERE_Y[k] * radius;
    const pz = atom.z + SPHERE_Z[k] * radius;
    let blocked = false;
    for (let m = 0; m < neighbors.length; m++) {
      const j = neighbors[m];
      const o = near[j];
      const dx = px - o.x, dy = py - o.y, dz = pz - o.z;
      if (dx * dx + dy * dy + dz * dz < nearLimitSq[j]) {
        blocked = true;
        break;
      }
    }
    if (!blocked) open++;
  }
  return open;
}

/** Solvent-accessible surface of one residue (Å², 2 decimals), Shrake–Rupley with 960 points per atom. */
export function calculateResidueSasa(atoms: StructureAtom[], pos: number, chain: string): number {
  const residueAtoms = atoms.filter(a => a.resSeq === pos && a.chain === chain && isHeavyAtom(a));
  if (residueAtoms.length === 0) return 0.0;
  const near = atomsNearResidue(atoms, residueAtoms);
  const nearLimitSq = new Float64Array(near.length);
  for (let j = 0; j < near.length; j++) {
    const limit = getVdwRadius(near[j].name).radius + SASA_PROBE;
    nearLimitSq[j] = limit * limit;
  }
  let totalSasa = 0;
  const neighbors: number[] = [];
  for (const atom of residueAtoms) {
    const R = getVdwRadius(atom.name).radius + SASA_PROBE;
    totalSasa += 4.0 * Math.PI * R * R * (accessiblePoints(atom, R, near, nearLimitSq, neighbors) / SASA_SPHERE_POINTS);
  }
  return parseFloat(totalSasa.toFixed(2));
}

/** Residue numbers (same chain, more than one residue away) with an atom within `threshold` Å of the site. */
function partnersWithin(siteAtoms: StructureAtom[], otherAtoms: StructureAtom[], threshold: number): Set<number> {
  const partners = new Set<number>();
  for (const rAtom of siteAtoms) {
    for (const oAtom of otherAtoms) {
      const distSq = Math.pow(rAtom.x - oAtom.x, 2) + Math.pow(rAtom.y - oAtom.y, 2) + Math.pow(rAtom.z - oAtom.z, 2);
      if (distSq <= threshold * threshold) partners.add(oAtom.resSeq);
    }
  }
  return partners;
}

export function calculateContacts(atoms: StructureAtom[], pos: number, chain: string, threshold = 4.0): Set<number> {
  const site = atoms.filter(a => a.resSeq === pos && a.chain === chain && isHeavyAtom(a));
  const others = atoms.filter(a => Math.abs(a.resSeq - pos) > 1 && a.chain === chain && isHeavyAtom(a));
  return partnersWithin(site, others, threshold);
}

/** Distance-only hydrogen-bond partners: N, O and S atoms within `threshold` Å. */
export function calculateHBonds(atoms: StructureAtom[], pos: number, chain: string, threshold = 3.5): Set<number> {
  const polarElements = new Set(["N", "O", "S"]);
  const isPolar = (a: StructureAtom) => polarElements.has(a.name.replace(/^\d+/, "").slice(0, 1));
  const site = atoms.filter(a => a.resSeq === pos && a.chain === chain && isPolar(a));
  const others = atoms.filter(a => Math.abs(a.resSeq - pos) > 1 && a.chain === chain && isPolar(a));
  return partnersWithin(site, others, threshold);
}

const cross = (a: Vec3, b: Vec3): Vec3 => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });
const dot = (a: Vec3, b: Vec3) => a.x * b.x + a.y * b.y + a.z * b.z;
const minus = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });

/** The side chain's first dihedral angle, N–CA–CB–(CG/CG1/OG/OG1/SG), in degrees; null when an atom is missing. */
export function calculateChi1Dihedral(atoms: StructureAtom[], resSeq: number, chain: string): number | null {
  const residueAtoms = atoms.filter(a => a.resSeq === resSeq && a.chain === chain);
  const nAtom = residueAtoms.find(a => a.name === "N");
  const caAtom = residueAtoms.find(a => a.name === "CA");
  const cbAtom = residueAtoms.find(a => a.name === "CB");
  if (!nAtom || !caAtom || !cbAtom) return null;
  const cgAtom = residueAtoms.find(a => ["CG", "CG1", "OG", "OG1", "SG"].includes(a.name));
  if (!cgAtom) return null;

  const b1 = minus(caAtom, nAtom);
  const b2 = minus(cbAtom, caAtom);
  const b3 = minus(cgAtom, cbAtom);
  const n1 = cross(b1, b2);
  const n2 = cross(b2, b3);
  const len1 = Math.sqrt(dot(n1, n1));
  const len2 = Math.sqrt(dot(n2, n2));
  if (len1 < 1e-9 || len2 < 1e-9) return null;
  n1.x /= len1; n1.y /= len1; n1.z /= len1;
  n2.x /= len2; n2.y /= len2; n2.z /= len2;

  const lenB2 = Math.sqrt(dot(b2, b2));
  if (lenB2 < 1e-9) return null;
  const b2Unit = { x: b2.x / lenB2, y: b2.y / lenB2, z: b2.z / lenB2 };
  const angleDeg = (Math.atan2(dot(cross(n1, n2), b2Unit), dot(n1, n2)) * 180.0) / Math.PI;
  return parseFloat(angleDeg.toFixed(2));
}

/** Smallest angle between two chi1 values (0–180°), or null when either is missing. */
export function calculateChi1Deviation(wtAngle: number | null, mutAngle: number | null): number | null {
  if (wtAngle === null || mutAngle === null) return null;
  let diff = Math.abs(wtAngle - mutAngle);
  if (diff > 180) diff = 360 - diff;
  return parseFloat(diff.toFixed(2));
}
