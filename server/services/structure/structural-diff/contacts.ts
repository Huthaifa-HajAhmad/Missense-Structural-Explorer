/**
 * contacts.ts — VdW Clashes, SASA, Contacts, H-Bonds and Dihedral Geometry
 */
import { type PdbAtom } from "../pdb-parser.ts";
import { getKabschTransform } from "./geometry.ts";
import { LOCAL_STRUCTURAL_WINDOW } from "../../../../src/shared/thresholds.ts";

export function getVdwRadius(atomName: string): { radius: number; isPolar: boolean } {
  const name = atomName.replace(/^\d+/, "");
  if (name.startsWith("C")) {
    return { radius: 1.70, isPolar: false };
  } else if (name.startsWith("N")) {
    return { radius: 1.55, isPolar: true };
  } else if (name.startsWith("O")) {
    return { radius: 1.52, isPolar: true };
  } else if (name.startsWith("S")) {
    return { radius: 1.80, isPolar: false };
  } else if (name.startsWith("P")) {
    return { radius: 1.80, isPolar: false };
  }
  return { radius: 1.70, isPolar: false };
}

const CLASH_CELL_SIZE = 4.0; // slightly larger to accommodate S vdW radius (1.8+1.8-0.55 = 3.05)
const CLASH_GRID_BIAS = 32768;
const CLASH_GRID_STRIDE = 65536;
// Keep atom cell indices in [-32767, 32766] so gx/gy/gz +- 1 neighbor probes stay in [-32768, 32767] (biased [0, 65535]).
const CLASH_GRID_MIN_SAFE = -CLASH_GRID_BIAS + 1;
const CLASH_GRID_MAX_SAFE = CLASH_GRID_BIAS - 2;

// 48-bit IEEE-754 safe integer grid key (valid across [-131,068, 131,068) A including +-1 neighbor probes; avoids 32-bit shift overflow and string allocations).
function clashGridKey(gx: number, gy: number, gz: number): number {
  return ((gx + CLASH_GRID_BIAS) * CLASH_GRID_STRIDE + (gy + CLASH_GRID_BIAS)) * CLASH_GRID_STRIDE + (gz + CLASH_GRID_BIAS);
}

function isSafeClashCell(gx: number, gy: number, gz: number): boolean {
  return (
    gx >= CLASH_GRID_MIN_SAFE && gx <= CLASH_GRID_MAX_SAFE &&
    gy >= CLASH_GRID_MIN_SAFE && gy <= CLASH_GRID_MAX_SAFE &&
    gz >= CLASH_GRID_MIN_SAFE && gz <= CLASH_GRID_MAX_SAFE
  );
}

function calculateClashesWithStringKeys(
  nonHAtoms: PdbAtom[],
  radii: Float64Array,
  polar: Uint8Array
): number {
  const n = nonHAtoms.length;
  const cellX = new Float64Array(n);
  const cellY = new Float64Array(n);
  const cellZ = new Float64Array(n);
  const grid = new Map<string, number[]>();

  for (let i = 0; i < n; i++) {
    const atom = nonHAtoms[i];
    const gx = Math.floor(atom.x / CLASH_CELL_SIZE);
    const gy = Math.floor(atom.y / CLASH_CELL_SIZE);
    const gz = Math.floor(atom.z / CLASH_CELL_SIZE);
    cellX[i] = gx;
    cellY[i] = gy;
    cellZ[i] = gz;
    const key = `${gx},${gy},${gz}`;
    let bucket = grid.get(key);
    if (!bucket) {
      bucket = [];
      grid.set(key, bucket);
    }
    bucket.push(i);
  }

  let clashCount = 0;
  for (let i = 0; i < n; i++) {
    const atom = nonHAtoms[i];
    const ax = atom.x;
    const ay = atom.y;
    const az = atom.z;
    const gx = cellX[i];
    const gy = cellY[i];
    const gz = cellZ[i];
    const radA = radii[i];
    const polarA = polar[i];

    for (let dx = -1; dx <= 1; dx++) {
      const nx = gx + dx;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = gy + dy;
        for (let dz = -1; dz <= 1; dz++) {
          const cellAtoms = grid.get(`${nx},${ny},${gz + dz}`);
          if (!cellAtoms) continue;
          for (let c = 0; c < cellAtoms.length; c++) {
            const j = cellAtoms[c];
            if (i >= j) continue;
            const other = nonHAtoms[j];
            if (atom.chain === other.chain && Math.abs(atom.resSeq - other.resSeq) <= 1) {
              continue;
            }
            const tolerance = polarA === 1 && polar[j] === 1 ? 0.70 : 0.55;
            const threshold = radA + radii[j] - tolerance;

            const ox = ax - other.x;
            const oy = ay - other.y;
            const oz = az - other.z;
            if (ox * ox + oy * oy + oz * oz < threshold * threshold) {
              clashCount++;
            }
          }
        }
      }
    }
  }
  return clashCount;
}

export function calculateClashes(atoms: PdbAtom[]): number {
  const nonHAtoms: PdbAtom[] = [];
  for (let i = 0; i < atoms.length; i++) {
    const atom = atoms[i];
    if (!atom.name.startsWith("H") && atom.name !== "OXT") {
      nonHAtoms.push(atom);
    }
  }
  const n = nonHAtoms.length;
  if (n < 2) return 0;

  const radii = new Float64Array(n);
  const polar = new Uint8Array(n);
  const cellX = new Int32Array(n);
  const cellY = new Int32Array(n);
  const cellZ = new Int32Array(n);
  const grid = new Map<number, number[]>();

  for (let i = 0; i < n; i++) {
    const atom = nonHAtoms[i];
    const vdw = getVdwRadius(atom.name);
    radii[i] = vdw.radius;
    polar[i] = vdw.isPolar ? 1 : 0;
    const gx = Math.floor(atom.x / CLASH_CELL_SIZE);
    const gy = Math.floor(atom.y / CLASH_CELL_SIZE);
    const gz = Math.floor(atom.z / CLASH_CELL_SIZE);
    if (!isSafeClashCell(gx, gy, gz)) {
      for (let k = i + 1; k < n; k++) {
        const vdwK = getVdwRadius(nonHAtoms[k].name);
        radii[k] = vdwK.radius;
        polar[k] = vdwK.isPolar ? 1 : 0;
      }
      return calculateClashesWithStringKeys(nonHAtoms, radii, polar);
    }
    cellX[i] = gx;
    cellY[i] = gy;
    cellZ[i] = gz;
    const key = clashGridKey(gx, gy, gz);
    let bucket = grid.get(key);
    if (!bucket) {
      bucket = [];
      grid.set(key, bucket);
    }
    bucket.push(i);
  }

  let clashCount = 0;
  for (let i = 0; i < n; i++) {
    const atom = nonHAtoms[i];
    const ax = atom.x;
    const ay = atom.y;
    const az = atom.z;
    const gx = cellX[i];
    const gy = cellY[i];
    const gz = cellZ[i];
    const radA = radii[i];
    const polarA = polar[i];

    for (let dx = -1; dx <= 1; dx++) {
      const nx = gx + dx;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = gy + dy;
        for (let dz = -1; dz <= 1; dz++) {
          const cellAtoms = grid.get(clashGridKey(nx, ny, gz + dz));
          if (!cellAtoms) continue;
          for (let c = 0; c < cellAtoms.length; c++) {
            const j = cellAtoms[c];
            if (i >= j) continue;
            const other = nonHAtoms[j];
            if (atom.chain === other.chain && Math.abs(atom.resSeq - other.resSeq) <= 1) {
              continue;
            }
            const tolerance = polarA === 1 && polar[j] === 1 ? 0.70 : 0.55;
            const threshold = radA + radii[j] - tolerance;

            const ox = ax - other.x;
            const oy = ay - other.y;
            const oz = az - other.z;
            if (ox * ox + oy * oy + oz * oz < threshold * threshold) {
              clashCount++;
            }
          }
        }
      }
    }
  }
  return clashCount;
}


/**
 * Neighbour side-chain RMSD (Å) after a local backbone fit, or null when it cannot be measured.
 *
 * Null, never 0.0: an empty window, too few backbone pairs to fit, no matched side-chain atom or a
 * failed fit all used to return 0.0, which every caller then showed as a measured "0.00 Å".
 */
export function calculateLocalSidechainRmsd(wtAtoms: PdbAtom[], mutAtoms: PdbAtom[], pos: number, chain: string): number | null {
  const wtWindowAtoms = wtAtoms.filter(a => Math.abs(a.resSeq - pos) <= LOCAL_STRUCTURAL_WINDOW && a.chain === chain);
  const mutWindowAtoms = mutAtoms.filter(a => Math.abs(a.resSeq - pos) <= LOCAL_STRUCTURAL_WINDOW && a.chain === chain);

  if (wtWindowAtoms.length === 0 || mutWindowAtoms.length === 0) {
    return null;
  }

  const wtBackbone: { x: number; y: number; z: number }[] = [];
  const mutBackbone: { x: number; y: number; z: number }[] = [];
  const backboneNames = ["N", "CA", "C"];

  for (let r = pos - LOCAL_STRUCTURAL_WINDOW; r <= pos + LOCAL_STRUCTURAL_WINDOW; r++) {
    for (const name of backboneNames) {
      const wtB = wtWindowAtoms.find(a => a.resSeq === r && a.name === name);
      const mutB = mutWindowAtoms.find(a => a.resSeq === r && a.name === name);
      if (wtB && mutB) {
        wtBackbone.push(wtB);
        mutBackbone.push(mutB);
      }
    }
  }

  if (wtBackbone.length < 3) return null;

  try {
    const { R, centroidRef, centroidTarget } = getKabschTransform(wtBackbone, mutBackbone);

    let sumSqDist = 0;
    let count = 0;
    const backboneAtomNames = new Set(["N", "CA", "C", "O", "H", "HA", "HN"]);

    for (const wtA of wtWindowAtoms) {
      if (backboneAtomNames.has(wtA.name)) continue;
      if (wtA.resSeq === pos && wtA.name !== "CB") continue;

      const mutA = mutWindowAtoms.find(a => a.resSeq === wtA.resSeq && a.name === wtA.name);
      if (mutA) {
        const dx = mutA.x - centroidTarget.x;
        const dy = mutA.y - centroidTarget.y;
        const dz = mutA.z - centroidTarget.z;
        const mx = R[0][0] * dx + R[0][1] * dy + R[0][2] * dz + centroidRef.x;
        const my = R[1][0] * dx + R[1][1] * dy + R[1][2] * dz + centroidRef.y;
        const mz = R[2][0] * dx + R[2][1] * dy + R[2][2] * dz + centroidRef.z;

        const distSq = Math.pow(wtA.x - mx, 2) + Math.pow(wtA.y - my, 2) + Math.pow(wtA.z - mz, 2);
        sumSqDist += distSq;
        count++;
      }
    }

    if (count === 0) return null;
    return parseFloat(Math.sqrt(sumSqDist / count).toFixed(4));
  } catch (e) {
    return null;
  }
}

const SASA_SPHERE_POINTS = 960;
// Hoisted Golden Spiral unit sphere points in Float64Array (NOT Float32Array) to preserve exact distSq < limit * limit parity.
const SPHERE_X = new Float64Array(SASA_SPHERE_POINTS);
const SPHERE_Y = new Float64Array(SASA_SPHERE_POINTS);
const SPHERE_Z = new Float64Array(SASA_SPHERE_POINTS);
(() => {
  const inc = Math.PI * (3.0 - Math.sqrt(5.0));
  const off = 2.0 / SASA_SPHERE_POINTS;
  for (let k = 0; k < SASA_SPHERE_POINTS; k++) {
    const y = k * off - 1.0 + (off / 2.0);
    const r = Math.sqrt(1.0 - y * y);
    const phi = k * inc;
    SPHERE_X[k] = Math.cos(phi) * r;
    SPHERE_Y[k] = y;
    SPHERE_Z[k] = Math.sin(phi) * r;
  }
})();

export function calculateResidueSasa(atoms: PdbAtom[], pos: number, chain: string): number {
  const residueAtoms: PdbAtom[] = [];
  for (let i = 0; i < atoms.length; i++) {
    const a = atoms[i];
    if (a.resSeq === pos && a.chain === chain && !a.name.startsWith("H") && a.name !== "OXT") {
      residueAtoms.push(a);
    }
  }
  if (residueAtoms.length === 0) return 0.0;

  const probe = 1.4;
  const neighborCutoff = 8.0; // max possible occlusion distance is 2 * 1.80 + 2 * 1.40 = 6.40 A < 8.0 A
  const neighborCutoffSq = neighborCutoff * neighborCutoff;

  let minX = residueAtoms[0].x;
  let maxX = minX;
  let minY = residueAtoms[0].y;
  let maxY = minY;
  let minZ = residueAtoms[0].z;
  let maxZ = minZ;
  for (let i = 1; i < residueAtoms.length; i++) {
    const a = residueAtoms[i];
    if (a.x < minX) minX = a.x;
    if (a.x > maxX) maxX = a.x;
    if (a.y < minY) minY = a.y;
    if (a.y > maxY) maxY = a.y;
    if (a.z < minZ) minZ = a.z;
    if (a.z > maxZ) maxZ = a.z;
  }
  const loX = minX - neighborCutoff;
  const hiX = maxX + neighborCutoff;
  const loY = minY - neighborCutoff;
  const hiY = maxY + neighborCutoff;
  const loZ = minZ - neighborCutoff;
  const hiZ = maxZ + neighborCutoff;

  // Single flat +-8.0 A AABB pre-filter avoids allocating a whole-protein spatial grid.
  const aabbAtoms: PdbAtom[] = [];
  for (let i = 0; i < atoms.length; i++) {
    const other = atoms[i];
    if (
      other.x >= loX && other.x <= hiX &&
      other.y >= loY && other.y <= hiY &&
      other.z >= loZ && other.z <= hiZ &&
      !other.name.startsWith("H") && other.name !== "OXT"
    ) {
      aabbAtoms.push(other);
    }
  }

  const aabbLimitSq = new Float64Array(aabbAtoms.length);
  for (let j = 0; j < aabbAtoms.length; j++) {
    const limit = getVdwRadius(aabbAtoms[j].name).radius + probe;
    aabbLimitSq[j] = limit * limit;
  }

  let totalSasa = 0;
  const neighborIndices: number[] = [];

  for (let r = 0; r < residueAtoms.length; r++) {
    const atom = residueAtoms[r];
    const ax = atom.x;
    const ay = atom.y;
    const az = atom.z;
    const R = getVdwRadius(atom.name).radius + probe;
    let accessiblePoints = 0;

    neighborIndices.length = 0;
    for (let j = 0; j < aabbAtoms.length; j++) {
      const other = aabbAtoms[j];
      if (other === atom || (other.chain === atom.chain && other.resSeq === atom.resSeq && other.name === atom.name)) continue;
      const dx = ax - other.x;
      const dy = ay - other.y;
      const dz = az - other.z;
      if (dx * dx + dy * dy + dz * dz < neighborCutoffSq) {
        neighborIndices.push(j);
      }
    }

    const neighborCount = neighborIndices.length;
    for (let k = 0; k < SASA_SPHERE_POINTS; k++) {
      const px = ax + SPHERE_X[k] * R;
      const py = ay + SPHERE_Y[k] * R;
      const pz = az + SPHERE_Z[k] * R;

      let blocked = false;
      for (let m = 0; m < neighborCount; m++) {
        const j = neighborIndices[m];
        const other = aabbAtoms[j];
        const dx = px - other.x;
        const dy = py - other.y;
        const dz = pz - other.z;
        if (dx * dx + dy * dy + dz * dz < aabbLimitSq[j]) {
          blocked = true;
          break;
        }
      }
      if (!blocked) {
        accessiblePoints++;
      }
    }

    const atomSasa = 4.0 * Math.PI * R * R * (accessiblePoints / SASA_SPHERE_POINTS);
    totalSasa += atomSasa;
  }

  return parseFloat(totalSasa.toFixed(2));
}

export function calculateContacts(atoms: PdbAtom[], pos: number, chain: string, threshold = 4.0): Set<number> {
  const residueAtoms = atoms.filter(a => a.resSeq === pos && a.chain === chain && !a.name.startsWith("H") && a.name !== "OXT");
  const otherAtoms = atoms.filter(a => Math.abs(a.resSeq - pos) > 1 && a.chain === chain && !a.name.startsWith("H") && a.name !== "OXT");

  const contactResidues = new Set<number>();
  for (const rAtom of residueAtoms) {
    for (const oAtom of otherAtoms) {
      const distSq = Math.pow(rAtom.x - oAtom.x, 2) + Math.pow(rAtom.y - oAtom.y, 2) + Math.pow(rAtom.z - oAtom.z, 2);
      if (distSq <= threshold * threshold) {
        contactResidues.add(oAtom.resSeq);
      }
    }
  }
  return contactResidues;
}

export function calculateHBonds(atoms: PdbAtom[], pos: number, chain: string, threshold = 3.5): Set<number> {
  const polarElements = new Set(["N", "O", "S"]);
  const residuePolarAtoms = atoms.filter(a =>
    a.resSeq === pos &&
    a.chain === chain &&
    polarElements.has(a.name.replace(/^\d+/, "").slice(0, 1))
  );

  const otherPolarAtoms = atoms.filter(a =>
    Math.abs(a.resSeq - pos) > 1 &&
    a.chain === chain &&
    polarElements.has(a.name.replace(/^\d+/, "").slice(0, 1))
  );

  const hBondPartners = new Set<number>();
  for (const rAtom of residuePolarAtoms) {
    for (const oAtom of otherPolarAtoms) {
      const distSq = Math.pow(rAtom.x - oAtom.x, 2) + Math.pow(rAtom.y - oAtom.y, 2) + Math.pow(rAtom.z - oAtom.z, 2);
      if (distSq <= threshold * threshold) {
        hBondPartners.add(oAtom.resSeq);
      }
    }
  }
  return hBondPartners;
}

export function calculateChi1Dihedral(atoms: PdbAtom[], resSeq: number, chain: string): number | null {
  const residueAtoms = atoms.filter(a => a.resSeq === resSeq && a.chain === chain);
  const nAtom = residueAtoms.find(a => a.name === "N");
  const caAtom = residueAtoms.find(a => a.name === "CA");
  const cbAtom = residueAtoms.find(a => a.name === "CB");

  if (!nAtom || !caAtom || !cbAtom) return null;

  const cgAtom = residueAtoms.find(a => a.name === "CG" || a.name === "CG1" || a.name === "OG" || a.name === "OG1" || a.name === "SG");
  if (!cgAtom) return null;

  const p1 = nAtom;
  const p2 = caAtom;
  const p3 = cbAtom;
  const p4 = cgAtom;

  const b1 = { x: p2.x - p1.x, y: p2.y - p1.y, z: p2.z - p1.z };
  const b2 = { x: p3.x - p2.x, y: p3.y - p2.y, z: p3.z - p2.z };
  const b3 = { x: p4.x - p3.x, y: p4.y - p3.y, z: p4.z - p3.z };

  const n1 = {
    x: b1.y * b2.z - b1.z * b2.y,
    y: b1.z * b2.x - b1.x * b2.z,
    z: b1.x * b2.y - b1.y * b2.x
  };
  const n2 = {
    x: b2.y * b3.z - b2.z * b3.y,
    y: b2.z * b3.x - b2.x * b3.z,
    z: b2.x * b3.y - b2.y * b3.x
  };

  const len1 = Math.sqrt(n1.x * n1.x + n1.y * n1.y + n1.z * n1.z);
  const len2 = Math.sqrt(n2.x * n2.x + n2.y * n2.y + n2.z * n2.z);
  if (len1 < 1e-9 || len2 < 1e-9) return null;

  n1.x /= len1; n1.y /= len1; n1.z /= len1;
  n2.x /= len2; n2.y /= len2; n2.z /= len2;

  const cosTheta = n1.x * n2.x + n1.y * n2.y + n1.z * n2.z;
  const lenB2 = Math.sqrt(b2.x * b2.x + b2.y * b2.y + b2.z * b2.z);
  if (lenB2 < 1e-9) return null;
  const b2Unit = { x: b2.x / lenB2, y: b2.y / lenB2, z: b2.z / lenB2 };

  const crossNormal = {
    x: n1.y * n2.z - n1.z * n2.y,
    y: n1.z * n2.x - n1.x * n2.z,
    z: n1.x * n2.y - n1.y * n2.x
  };
  const sinTheta = crossNormal.x * b2Unit.x + crossNormal.y * b2Unit.y + crossNormal.z * b2Unit.z;

  const angleRad = Math.atan2(sinTheta, cosTheta);
  const angleDeg = (angleRad * 180.0) / Math.PI;
  return parseFloat(angleDeg.toFixed(2));
}

export function calculateChi1Deviation(wtAngle: number | null, mutAngle: number | null): number | null {
  if (wtAngle === null || mutAngle === null) return null;
  let diff = Math.abs(wtAngle - mutAngle);
  if (diff > 180) {
    diff = 360 - diff;
  }
  return parseFloat(diff.toFixed(2));
}
