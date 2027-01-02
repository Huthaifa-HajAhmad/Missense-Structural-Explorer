/**
 * foldxSuperposition/clashes.ts — van der Waals radii and spatial-grid steric clash detection.
 *
 * Pure shared module (browser + Node): no Node-only or DOM globals.
 */
import { runToEnd, type Steps, type StructureAtom } from "./pdb.ts";

/**
 * Van der Waals radius by element (first letter after any leading digits). Only N and O count as
 * polar here, for the wider clash tolerance between two polar atoms; hydrogen-bond partners
 * (`calculateHBonds`) also accept S.
 */
export function getVdwRadius(atomName: string): { radius: number; isPolar: boolean } {
  const name = atomName.replace(/^\d+/, "");
  if (name.startsWith("C")) return { radius: 1.70, isPolar: false };
  if (name.startsWith("N")) return { radius: 1.55, isPolar: true };
  if (name.startsWith("O")) return { radius: 1.52, isPolar: true };
  if (name.startsWith("S") || name.startsWith("P")) return { radius: 1.80, isPolar: false };
  return { radius: 1.70, isPolar: false };
}

export const isHeavyAtom = (a: StructureAtom): boolean => !a.name.startsWith("H") && a.name !== "OXT";

/** 4 Å cells: wider than the largest clash distance (S–S: 1.8 + 1.8 − 0.55 = 3.05 Å). */
const CLASH_CELL_SIZE = 4.0;
const CLASH_GRID_BIAS = 32768;
const CLASH_GRID_STRIDE = 65536;
/** Cell indices in [-32767, 32766] keep every ±1 neighbour inside one packed 16-bit slot. */
const CLASH_GRID_MIN_SAFE = -CLASH_GRID_BIAS + 1;
const CLASH_GRID_MAX_SAFE = CLASH_GRID_BIAS - 2;

/** Three 16-bit cell indices packed in one 48-bit number: exact in a double, no string built per lookup. */
const packedCellKey = (gx: number, gy: number, gz: number): number =>
  ((gx + CLASH_GRID_BIAS) * CLASH_GRID_STRIDE + (gy + CLASH_GRID_BIAS)) * CLASH_GRID_STRIDE + (gz + CLASH_GRID_BIAS);
/** Fallback for coordinates beyond ±131,068 Å, where packed keys would collide. */
const stringCellKey = (gx: number, gy: number, gz: number): string => `${gx},${gy},${gz}`;
const isSafeCell = (g: number) => g >= CLASH_GRID_MIN_SAFE && g <= CLASH_GRID_MAX_SAFE;

interface ClashGrid<K> {
  heavy: StructureAtom[];
  radii: Float64Array;
  polar: Uint8Array;
  cells: Float64Array;
  grid: Map<K, number[]>;
  cellKey: (gx: number, gy: number, gz: number) => K;
}

/** Clashes of atoms `from` … `to` − 1 with later atoms in their own and the 26 neighbouring cells. */
function countClashes<K>({ heavy, radii, polar, cells, grid, cellKey }: ClashGrid<K>, from: number, to: number): number {
  let clashCount = 0;
  for (let i = from; i < to; i++) {
    const atom = heavy[i];
    const gx = cells[i * 3];
    const gy = cells[i * 3 + 1];
    const gz = cells[i * 3 + 2];
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const cellAtoms = grid.get(cellKey(gx + dx, gy + dy, gz + dz));
          if (!cellAtoms) continue;
          for (let c = 0; c < cellAtoms.length; c++) {
            const j = cellAtoms[c];
            if (i >= j) continue;
            const other = heavy[j];
            if (atom.chain === other.chain && Math.abs(atom.resSeq - other.resSeq) <= 1) continue;
            const tolerance = polar[i] === 1 && polar[j] === 1 ? 0.70 : 0.55;
            const threshold = radii[i] + radii[j] - tolerance;
            const ox = atom.x - other.x;
            const oy = atom.y - other.y;
            const oz = atom.z - other.z;
            if (ox * ox + oy * oy + oz * oz < threshold * threshold) clashCount++;
          }
        }
      }
    }
  }
  return clashCount;
}

function* countClashSteps<K>(clashGrid: ClashGrid<K>): Steps<number> {
  const n = clashGrid.heavy.length;
  let clashCount = 0;
  for (let from = 0; from < n; from += 1024) {
    yield;
    clashCount += countClashes(clashGrid, from, Math.min(n, from + 1024));
  }
  return clashCount;
}

function bucketByCell<K>(cells: Float64Array, n: number, cellKey: (gx: number, gy: number, gz: number) => K): Map<K, number[]> {
  const grid = new Map<K, number[]>();
  for (let i = 0; i < n; i++) {
    const key = cellKey(cells[i * 3], cells[i * 3 + 1], cells[i * 3 + 2]);
    const bucket = grid.get(key);
    if (bucket) bucket.push(i);
    else grid.set(key, [i]);
  }
  return grid;
}

/**
 * Pairs of heavy atoms closer than their radii allow (minus 0.55 Å, or 0.70 Å for two polar
 * atoms), skipping pairs in the same or adjacent residues of one chain.
 */
export function* clashSteps(atoms: StructureAtom[]): Steps<number> {
  const heavy = atoms.filter(isHeavyAtom);
  const n = heavy.length;
  if (n < 2) return 0;
  const radii = new Float64Array(n);
  const polar = new Uint8Array(n);
  const cells = new Float64Array(n * 3);
  let packed = true;
  for (let i = 0; i < n; i++) {
    const vdw = getVdwRadius(heavy[i].name);
    radii[i] = vdw.radius;
    polar[i] = vdw.isPolar ? 1 : 0;
    const gx = Math.floor(heavy[i].x / CLASH_CELL_SIZE);
    const gy = Math.floor(heavy[i].y / CLASH_CELL_SIZE);
    const gz = Math.floor(heavy[i].z / CLASH_CELL_SIZE);
    cells[i * 3] = gx;
    cells[i * 3 + 1] = gy;
    cells[i * 3 + 2] = gz;
    if (!isSafeCell(gx) || !isSafeCell(gy) || !isSafeCell(gz)) packed = false;
  }
  if (packed) return yield* countClashSteps({ heavy, radii, polar, cells, grid: bucketByCell(cells, n, packedCellKey), cellKey: packedCellKey });
  return yield* countClashSteps({ heavy, radii, polar, cells, grid: bucketByCell(cells, n, stringCellKey), cellKey: stringCellKey });
}

export function calculateClashes(atoms: StructureAtom[]): number {
  return runToEnd(clashSteps(atoms));
}
