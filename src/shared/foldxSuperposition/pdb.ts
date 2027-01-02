/**
 * foldxSuperposition/pdb.ts — PDB text parsing, coordinate transforms, and Cα pairing.
 *
 * Pure shared module (browser + Node): no Node-only or DOM globals.
 */
import { type Matrix3 } from "../geometry3.ts";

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

export type Vec3 = { x: number; y: number; z: number };
export type Displacement = { resSeq: number; resName: string; displacement: number };
export type PartnerChange = { partner: number; type: "lost" | "gained" };
/** A computation that may pause at each `yield` and finally returns a `T`. */
export type Steps<T> = Generator<void, T, void>;

/** Runs the steps without pausing: the server's synchronous path. */
export function runToEnd<T>(steps: Steps<T>): T {
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
  }
}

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
export function* parseSteps(text: string): Steps<StructureAtom[]> {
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
export function applyFit(R: Matrix3, p: Vec3, from: Vec3, to: Vec3): Vec3 {
  const px = p.x - from.x;
  const py = p.y - from.y;
  const pz = p.z - from.z;
  return {
    x: R[0][0] * px + R[0][1] * py + R[0][2] * pz + to.x,
    y: R[1][0] * px + R[1][1] * py + R[1][2] * pz + to.y,
    z: R[2][0] * px + R[2][1] * py + R[2][2] * pz + to.z
  };
}

export function squaredDistance(a: Vec3, b: Vec3): number {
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
export function* transformSteps(
  mutPdb: string,
  inverseR: Matrix3,
  centroidMut: Vec3,
  centroidWt: Vec3,
  displacementByResidue: Map<string, number>
): Steps<string> {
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

/** Rewrite the mutant PDB in the wild-type frame synchronously. */
export function transformMutantPdb(
  mutPdb: string,
  inverseR: Matrix3,
  centroidMut: Vec3,
  centroidWt: Vec3,
  displacementByResidue: Map<string, number>
): string {
  return runToEnd(transformSteps(mutPdb, inverseR, centroidMut, centroidWt, displacementByResidue));
}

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
