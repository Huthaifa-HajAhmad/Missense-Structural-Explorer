/**
 * foldxSuperposition.ts — superposes a FoldX variant model on its wild type and measures the change.
 *
 * One source for the browser and the server. The browser runs `computeFoldxSuperposition` on the
 * main thread, so the long loops are written as steps that may pause; the server's
 * `structural-diff/contacts.ts` and `aligner.ts` call the same geometry synchronously.
 *
 * How pausing works: each long loop is a generator (a function that can stop at a `yield` and be
 * resumed). It yields every 1024 items. A synchronous caller simply resumes it straight away; the
 * browser caller checks the clock at each yield and, once its time slice is used up, waits for a
 * `setTimeout(0)` so the page can paint and handle input, then checks whether it was cancelled.
 * `setTimeout` is used because `setImmediate` exists only in Node.
 *
 * Only `src/shared` imports and no Node-only or page-only globals, so the file runs in both places.
 */
import { getKabschTransform, transpose3x3, type Matrix3 } from "./geometry3.ts";
import { LOCAL_ALIGNMENT_FIT_WINDOW, LOCAL_STRUCTURAL_WINDOW } from "./thresholds/constants.ts";

/** One atom record of a PDB file, with the fields the structural comparison reads. */
export interface StructureAtom {
  resSeq: number;
  resName: string;
  name: string;
  chain: string;
  x: number;
  y: number;
  z: number;
}

type Vec3 = { x: number; y: number; z: number };
type Displacement = { resSeq: number; resName: string; displacement: number };
type PartnerChange = { partner: number; type: "lost" | "gained" };
/** A computation that may pause at each `yield` and finally returns a `T`. */
type Steps<T> = Generator<void, T, void>;

/** Runs the steps without pausing: the server's synchronous path. */
function runToEnd<T>(steps: Steps<T>): T {
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
  }
}

// ---------------------------------------------------------------------------------------------
// PDB text
// ---------------------------------------------------------------------------------------------

/** Same rules as the server's `parsePdbLine`: ATOM and HETATM, blank or first alternate location. */
function parseAtomLine(line: string): StructureAtom | null {
  const altLoc = line.charAt(16);
  if (altLoc !== " " && altLoc !== "" && altLoc !== "A") return null;
  const resSeq = parseInt(line.slice(22, 26).trim(), 10);
  const x = parseFloat(line.slice(30, 38).trim());
  const y = parseFloat(line.slice(38, 46).trim());
  const z = parseFloat(line.slice(46, 54).trim());
  if (isNaN(resSeq) || isNaN(x) || isNaN(y) || isNaN(z)) return null;
  return { resSeq, resName: line.slice(17, 20).trim(), name: line.slice(12, 16).trim(), chain: line.slice(21, 22).trim(), x, y, z };
}

/**
 * Walks the text with a cursor instead of splitting it into an array of lines. A line break is
 * "\n" or "\r\n"; reading stops at the first ENDMDL, so only the first model is kept.
 */
function* parseSteps(text: string): Steps<StructureAtom[]> {
  const atoms: StructureAtom[] = [];
  const end = text.length;
  let start = 0;
  for (let i = 0; start <= end; i++) {
    if ((i & 1023) === 0) yield;
    const nl = text.indexOf("\n", start);
    const next = nl === -1 ? end + 1 : nl + 1;
    if (text.startsWith("ENDMDL", start)) break;
    if (text.startsWith("ATOM", start) || text.startsWith("HETATM", start)) {
      const lineEnd = nl === -1 ? end : nl > start && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
      const atom = parseAtomLine(text.slice(start, lineEnd));
      if (atom) atoms.push(atom);
    }
    start = next;
  }
  return atoms;
}

export function parseAtomsFromPdb(text: string): StructureAtom[] {
  return runToEnd(parseSteps(text));
}

/** Rotate `p` around the centre `from` with `R`, then place it relative to the centre `to`. */
function applyFit(R: Matrix3, p: Vec3, from: Vec3, to: Vec3): Vec3 {
  const px = p.x - from.x;
  const py = p.y - from.y;
  const pz = p.z - from.z;
  return {
    x: R[0][0] * px + R[0][1] * py + R[0][2] * pz + to.x,
    y: R[1][0] * px + R[1][1] * py + R[1][2] * pz + to.y,
    z: R[2][0] * px + R[2][1] * py + R[2][2] * pz + to.z
  };
}

function squaredDistance(a: Vec3, b: Vec3): number {
  return Math.pow(a.x - b.x, 2) + Math.pow(a.y - b.y, 2) + Math.pow(a.z - b.z, 2);
}

function rewriteAtomLine(line: string, inverseR: Matrix3, centroidMut: Vec3, centroidWt: Vec3, displacementByResidue: Map<string, number>): string {
  const point = { x: parseFloat(line.slice(30, 38).trim()), y: parseFloat(line.slice(38, 46).trim()), z: parseFloat(line.slice(46, 54).trim()) };
  const resSeq = parseInt(line.slice(22, 26).trim(), 10);
  if (isNaN(point.x) || isNaN(point.y) || isNaN(point.z) || isNaN(resSeq)) return line;
  const chainId = line.slice(21, 22).trim();
  const moved = applyFit(inverseR, point, centroidMut, centroidWt);
  const disp = displacementByResidue.get(`${chainId}:${resSeq}`) ?? displacementByResidue.get(`${resSeq}`) ?? 0.0;
  return (
    line.slice(0, 30) +
    moved.x.toFixed(3).padStart(8, " ") +
    moved.y.toFixed(3).padStart(8, " ") +
    moved.z.toFixed(3).padStart(8, " ") +
    line.slice(54, 60) +
    disp.toFixed(2).padStart(6, " ") +
    line.slice(66)
  );
}

/**
 * The mutant PDB moved into the wild-type frame, each residue's Cα displacement written in the
 * B-factor column. ATOM and HETATM lines are rewritten; every other line is kept; line breaks
 * come out as "\n".
 */
function* transformSteps(mutPdb: string, inverseR: Matrix3, centroidMut: Vec3, centroidWt: Vec3, displacementByResidue: Map<string, number>): Steps<string> {
  const out: string[] = [];
  const end = mutPdb.length;
  let start = 0;
  for (let i = 0; start <= end; i++) {
    if ((i & 1023) === 0) yield;
    const nl = mutPdb.indexOf("\n", start);
    const lineEnd = nl === -1 ? end : nl > start && mutPdb.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    const line = mutPdb.slice(start, lineEnd);
    out.push(line.startsWith("ATOM") || line.startsWith("HETATM") ? rewriteAtomLine(line, inverseR, centroidMut, centroidWt, displacementByResidue) : line);
    start = nl === -1 ? end + 1 : nl + 1;
  }
  return out.join("\n");
}

// ---------------------------------------------------------------------------------------------
// Pairing Cα atoms
// ---------------------------------------------------------------------------------------------

/**
 * Pairs wild-type and mutant Cα atoms. 1: same chain and residue number (first match wins).
 * 2: same residue number in any chain, duplicates taken in file order. 3: by position in the list,
 * for renumbered structures. Each strategy is used only when the one before found fewer than 3.
 */
export function matchCaPairs(wtCas: StructureAtom[], mutCas: StructureAtom[]): { matchedWt: StructureAtom[]; matchedMut: StructureAtom[] } {
  let matchedWt: StructureAtom[] = [];
  let matchedMut: StructureAtom[] = [];
  const byChainRes = new Map<string, StructureAtom>();
  // Each atom's `resSeq` is read once per strategy; the server's tests count the reads.
  for (const atom of mutCas) {
    const resSeq = atom.resSeq;
    if (Number.isNaN(resSeq)) continue;
    const key = `${atom.chain}:${resSeq}`;
    if (!byChainRes.has(key)) byChainRes.set(key, atom);
  }
  for (const wtCa of wtCas) {
    const mutCa = byChainRes.get(`${wtCa.chain}:${wtCa.resSeq}`);
    if (mutCa) {
      matchedWt.push(wtCa);
      matchedMut.push(mutCa);
    }
  }
  if (matchedWt.length >= 3) return { matchedWt, matchedMut };

  matchedWt = [];
  matchedMut = [];
  const byResSeq = new Map<number, { list: StructureAtom[]; next: number }>();
  for (const atom of mutCas) {
    const resSeq = atom.resSeq;
    if (Number.isNaN(resSeq)) continue;
    const bucket = byResSeq.get(resSeq);
    if (bucket) bucket.list.push(atom);
    else byResSeq.set(resSeq, { list: [atom], next: 0 });
  }
  for (const wtCa of wtCas) {
    const bucket = byResSeq.get(wtCa.resSeq);
    if (bucket && bucket.next < bucket.list.length) {
      matchedWt.push(wtCa);
      matchedMut.push(bucket.list[bucket.next++]);
    }
  }
  if (matchedWt.length >= 3) return { matchedWt, matchedMut };

  const minLen = Math.min(wtCas.length, mutCas.length);
  return { matchedWt: wtCas.slice(0, minLen), matchedMut: mutCas.slice(0, minLen) };
}

// ---------------------------------------------------------------------------------------------
// Atom contacts: clashes, side-chain RMSD, solvent exposure, contacts, hydrogen bonds, chi1
// ---------------------------------------------------------------------------------------------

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

const isHeavyAtom = (a: StructureAtom) => !a.name.startsWith("H") && a.name !== "OXT";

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
function* clashSteps(atoms: StructureAtom[]): Steps<number> {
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

  const backboneAtomNames = new Set(["N", "CA", "C", "O", "H", "HA", "HN"]);
  let sumSqDist = 0;
  let count = 0;
  for (const wtA of wtWindowAtoms) {
    if (backboneAtomNames.has(wtA.name)) continue;
    if (wtA.resSeq === pos && wtA.name !== "CB") continue;
    const mutA = mutWindowAtoms.find(a => a.resSeq === wtA.resSeq && a.name === wtA.name);
    if (!mutA) continue;
    const m = applyFit(R, mutA, centroidTarget, centroidRef);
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

// ---------------------------------------------------------------------------------------------
// The browser's FoldX superposition: what /structural-diff and /structural-align returned
// ---------------------------------------------------------------------------------------------

type Fit = ReturnType<typeof getKabschTransform>;

/**
 * `/structural-diff`'s window: Cα displacement of residues pos − 5 … pos + 5 on the requested
 * chain, one entry per residue (the first matched Cα), in residue order. The fit maps wild type
 * onto the mutant.
 */
function structuralDiffWindow(matchedWt: StructureAtom[], matchedMut: StructureAtom[], fit: Fit, pos: number, chain: string) {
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
function selectFitPairs(matchedWt: StructureAtom[], matchedMut: StructureAtom[], pos: number, scope: "local" | "global") {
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
function measureFitDeviations(matchedWt: StructureAtom[], matchedMut: StructureAtom[], pos: number, inverseR: Matrix3, fit: Fit) {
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
function secondaryMetrics(wtAtoms: StructureAtom[], mutAtoms: StructureAtom[], pos: number, wtChain: string, mutChain: string) {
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
function siteChain(cas: StructureAtom[], pos: number, preferred: string, fallback: string): string {
  return cas.find(a => a.chain === preferred && a.resSeq === pos)?.chain || cas.find(a => a.resSeq === pos)?.chain || (cas[0]?.chain ?? fallback);
}

interface FoldxSuperpositionParams {
  wtPdb: string;
  mutPdb: string;
  pos: number;
  /** Chain of the site in FoldX's template. Default "A". */
  chain?: string;
  /** "local" fits residues near the site; "global" (default) fits the whole chain. */
  scope?: "local" | "global";
  signal?: AbortSignal;
  /** How long (ms) to work before handing the thread back. Default 8, half a 60 Hz frame. */
  yieldIntervalMs?: number;
}

function* superpositionSteps(params: FoldxSuperpositionParams) {
  const { wtPdb, mutPdb, pos } = params;
  const chain = params.chain ?? "A";
  const wtAtoms = yield* parseSteps(wtPdb);
  const mutAtoms = yield* parseSteps(mutPdb);
  const wtCas = wtAtoms.filter(a => a.name === "CA");
  const mutCas = mutAtoms.filter(a => a.name === "CA");
  const { matchedWt, matchedMut } = matchCaPairs(wtCas, mutCas);
  if (matchedWt.length === 0) throw new Error("No matching CA atoms found between WT and mutant structures for alignment.");

  // What /structural-diff returned.
  const globalFit = getKabschTransform(matchedWt, matchedMut);
  const { rmsd, windowDisplacements } = structuralDiffWindow(matchedWt, matchedMut, globalFit, pos, chain);
  const localRmsd = calculateLocalSidechainRmsd(wtAtoms, mutAtoms, pos, chain);
  const wtClashCount = yield* clashSteps(wtAtoms);
  const mutClashCount = yield* clashSteps(mutAtoms);
  const diff = { rmsd, localRmsd, windowDisplacements, clashes: { wtClashCount, mutClashCount, diff: mutClashCount - wtClashCount } };

  // What /structural-align returned. A whole-chain fit is the same fit as above, so it is reused.
  const { fitWt, fitMut, appliedScope } = selectFitPairs(matchedWt, matchedMut, pos, params.scope ?? "global");
  const fit = appliedScope === "global" ? globalFit : getKabschTransform(fitWt, fitMut);
  const inverseR = transpose3x3(fit.R); // maps mutant -> wild-type frame
  const { displacementByResidue, ...deviations } = measureFitDeviations(matchedWt, matchedMut, pos, inverseR, fit);
  const alignedPdb = yield* transformSteps(mutPdb, inverseR, fit.centroidTarget, fit.centroidRef, displacementByResidue);
  const wtChain = siteChain(wtCas, pos, chain, chain);
  const mutChain = siteChain(mutCas, pos, wtChain, wtChain);
  const secondary = secondaryMetrics(wtAtoms, mutAtoms, pos, wtChain, mutChain);
  const { displacements } = deviations;
  const metrics = {
    globalRmsd: deviations.globalRmsd,
    localWindowRmsd: deviations.localWindowRmsd,
    windowRadius: LOCAL_STRUCTURAL_WINDOW,
    alignmentScope: appliedScope,
    displacements,
    ...secondary,
    // The names older readers use; `packingEvidence` reads `deltaSasa`.
    localBackboneRmsd: deviations.localWindowRmsd,
    maxCaDisplacement: displacements.length > 0 ? Math.max(...displacements.map(d => d.displacement)) : 0,
    deltaSasa: secondary.sasaChange,
    sasaDiff: { delta: secondary.sasaChange },
    hBondsDiff: { lostCount: secondary.lostHBonds, gainedCount: secondary.gainedHBonds },
    contactsDiff: { lostCount: secondary.lostContacts, gainedCount: secondary.gainedContacts }
  };
  return { diff, alignedPdb, metrics };
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The superposition was cancelled.", "AbortError");
}

/**
 * Superposes the FoldX variant on its wild type and returns what `/structural-diff` (`diff`) and
 * `/structural-align` (`alignedPdb`, `metrics`) returned, computed here instead. Each PDB text is
 * parsed once. Pauses every `yieldIntervalMs`; rejects with the signal's AbortError once cancelled.
 */
export async function computeFoldxSuperposition(params: FoldxSuperpositionParams) {
  const { signal } = params;
  if (signal?.aborted) throw abortError(signal);
  const sliceMs = params.yieldIntervalMs ?? 8;
  const steps = superpositionSteps(params);
  let sliceStart = performance.now();
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
    if (performance.now() - sliceStart < sliceMs) continue;
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    if (signal?.aborted) throw abortError(signal);
    sliceStart = performance.now();
  }
}
