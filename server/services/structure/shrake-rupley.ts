import { BURIAL_RSA_BANDS, type BurialWord } from "../../../src/shared/burialEvidence.ts";

/**
 * Pure TypeScript implementation of Biopython's `Bio.PDB.SASA.ShrakeRupley`
 * (`probe_radius=1.40`, `n_points=100`) and Tien et al. 2013 Gly-X-Gly max SASA
 * normalization (`tools/sasa_eval.py`). Matches Biopython within 0.0001 RSA across standard
 * proteins, altloc conformers, ligands, waters, and insertion codes (microheterogeneity altlocs
 * sharing one residue number with different residue names merge onto one site).
 */

export interface ComputedResidueSasa {
  chain: string;
  resId: number;
  icode: string;
  resName: string;
  sasa: number;
  maxSasa: number;
  rsa: number;
  burialStatus: BurialWord;
}

export interface ComputedStructureSasa {
  /** Standard residues grouped by chain id (as parsed from column 22, typically "A"). */
  byChain: Map<string, ComputedResidueSasa[]>;
  atomCount: number;
}

interface ParsedAtomSlot {
  index: number;
  occupancy: number;
}

interface ResidueRecord {
  chain: string;
  resId: number;
  icode: string;
  resName: string;
}

export type SasaWorkerResponse =
  | { id: number; result: ComputedStructureSasa | { error: string } }
  | { id: number; error: string; stack?: string };

interface SasaWorkerThreadsApi {
  parentPort: {
    on(event: "message", listener: (msg: { id: number; pdbText: string }) => void): void;
    postMessage(value: SasaWorkerResponse): void;
  } | null;
  workerData: { coreMax: number; surfaceMin: number };
}

/**
 * Zero-free-variable factory holding all lookup tables, sphere points, and the Shrake-Rupley
 * algorithm so it can run identically on the main thread and inside an `eval: true` Node Worker
 * across tsx, Vitest SSR, and esbuild CJS bundles without file URLs or external imports.
 */
function createShrakeRupleyKernel(
  coreMax: number,
  surfaceMin: number
): (pdbText: string) => ComputedStructureSasa | { error: string } {
  const PROBE_RADIUS = 1.4;
  const N_SPHERE_POINTS = 100;
  const SPHERE_AREA_CONSTANT = (4 * Math.PI) / N_SPHERE_POINTS;
  const DEFAULT_ATOMIC_RADIUS = 2.0;

  /** Bondi/Mantina vdW radii matching `Bio.PDB.SASA.ATOMIC_RADII`. */
  const ATOMIC_RADII: Readonly<Record<string, number>> = {
    H: 1.2,
    HE: 1.4,
    C: 1.7,
    N: 1.55,
    O: 1.52,
    F: 1.47,
    NA: 2.27,
    MG: 1.73,
    P: 1.8,
    S: 1.8,
    CL: 1.75,
    K: 2.75,
    CA: 2.31,
    NI: 1.63,
    CU: 1.4,
    ZN: 1.39,
    SE: 1.9,
    BR: 1.85,
    CD: 1.58,
    I: 1.98,
    HG: 1.55,
  };

  /** IUPAC chemical elements for element inference fallback matching `Bio.PDB.Atom`. */
  const KNOWN_ELEMENTS = new Set<string>([
    "H", "HE", "LI", "BE", "B", "C", "N", "O", "F", "NE", "NA", "MG", "AL", "SI", "P", "S",
    "CL", "AR", "K", "CA", "SC", "TI", "V", "CR", "MN", "FE", "CO", "NI", "CU", "ZN", "GA",
    "GE", "AS", "SE", "BR", "KR", "RB", "SR", "Y", "ZR", "NB", "MO", "TC", "RU", "RH", "PD",
    "AG", "CD", "IN", "SN", "SB", "TE", "I", "XE", "CS", "BA", "LA", "CE", "PR", "ND", "PM",
    "SM", "EU", "GD", "TB", "DY", "HO", "ER", "TM", "YB", "LU", "HF", "TA", "W", "RE", "OS",
    "IR", "PT", "AU", "HG", "TL", "PB", "BI", "PO", "AT", "RN", "FR", "RA", "AC", "TH", "PA",
    "U", "NP", "PU", "AM", "CM", "BK", "CF", "ES", "FM", "MD", "NO", "LR", "RF", "DB", "SG",
    "BH", "HS", "MT", "DS", "RG", "CN", "NH", "FL", "MC", "LV", "TS", "OG", "D",
  ]);

  /** Tien et al. 2013 theoretical maximum SASA values (Gly-X-Gly tripeptide). */
  const MAX_SASA: Readonly<Record<string, number>> = {
    ALA: 129.0,
    ARG: 274.0,
    ASN: 195.0,
    ASP: 193.0,
    CYS: 167.0,
    GLN: 225.0,
    GLU: 223.0,
    GLY: 104.0,
    HIS: 224.0,
    ILE: 197.0,
    LEU: 201.0,
    LYS: 236.0,
    MET: 224.0,
    PHE: 240.0,
    PRO: 159.0,
    SER: 155.0,
    THR: 172.0,
    TRP: 285.0,
    TYR: 263.0,
    VAL: 174.0,
  };

  const SPHERE_X = new Float32Array(N_SPHERE_POINTS);
  const SPHERE_Y = new Float32Array(N_SPHERE_POINTS);
  const SPHERE_Z = new Float32Array(N_SPHERE_POINTS);
  const dl = Math.PI * (3 - Math.sqrt(5));
  const dz = 2.0 / N_SPHERE_POINTS;
  let longitude = 0;
  let z = 1 - dz / 2;
  for (let k = 0; k < N_SPHERE_POINTS; k++) {
    const r = Math.sqrt(Math.max(0, 1 - z * z));
    SPHERE_X[k] = Math.cos(longitude) * r;
    SPHERE_Y[k] = Math.sin(longitude) * r;
    SPHERE_Z[k] = z;
    z -= dz;
    longitude += dl;
  }

  const inferElement = (fullname: string, name: string, rawElement: string): string => {
    const upper = rawElement.trim().toUpperCase();
    if (upper && KNOWN_ELEMENTS.has(upper)) {
      return upper;
    }
    let putative: string;
    const c0 = fullname[0] ?? " ";
    const tail = fullname.slice(2);
    if (((c0 >= "A" && c0 <= "Z") || (c0 >= "a" && c0 <= "z")) && !/^\d+$/.test(tail)) {
      putative = name.trim().toUpperCase();
    } else if (name.length > 1 && name[0] >= "0" && name[0] <= "9") {
      putative = name[1].toUpperCase();
    } else {
      putative = (name[0] ?? "X").toUpperCase();
    }
    return KNOWN_ELEMENTS.has(putative) ? putative : "X";
  };

  return (pdbText: string): ComputedStructureSasa | { error: string } => {
    const lines = pdbText.split(/\r?\n/);

    const xs: number[] = [];
    const ys: number[] = [];
    const zs: number[] = [];
    const radii: number[] = [];
    const atomResidueIdx: number[] = [];

    const residues: ResidueRecord[] = [];
    const residueSlotByKey = new Map<string, number>();
    const atomSlotByKey = new Map<string, ParsedAtomSlot>();

    let modelOpen = false;
    let sawModel = false;

    for (let li = 0; li < lines.length; li++) {
      const line = lines[li];
      if (line.length < 6) continue;
      const rec = line.slice(0, 6);

      if (rec === "MODEL ") {
        if (sawModel) break;
        modelOpen = true;
        sawModel = true;
        continue;
      }
      if (rec === "ENDMDL") {
        if (modelOpen || xs.length > 0) break;
        continue;
      }
      if (rec !== "ATOM  " && rec !== "HETATM") continue;

      if (!modelOpen) {
        if (sawModel) break;
        modelOpen = true;
        sawModel = true;
      }

      if (line.length < 54) continue;

      const fullname = line.slice(12, 16);
      const trimmedParts = fullname.trim();
      const atomName = /\s/.test(trimmedParts) ? fullname : trimmedParts;
      const altloc = line[16] ?? " ";
      const resName = line.slice(17, 20).trim().toUpperCase();
      const chain = line[21] ?? " ";
      const resSeq = parseInt(line.slice(22, 26).trim(), 10);
      if (Number.isNaN(resSeq)) continue;
      const icode = line[26] ?? " ";

      const xRaw = parseFloat(line.slice(30, 38));
      const yRaw = parseFloat(line.slice(38, 46));
      const zRaw = parseFloat(line.slice(46, 54));
      if (!Number.isFinite(xRaw) || !Number.isFinite(yRaw) || !Number.isFinite(zRaw)) continue;

      // Match Biopython PDBParser storing coords in float32 before float64 upcast in ShrakeRupley.
      const x = Math.fround(xRaw);
      const y = Math.fround(yRaw);
      const z = Math.fround(zRaw);

      const occRaw = line.length >= 60 ? parseFloat(line.slice(54, 60)) : NaN;
      const occupancy = Number.isFinite(occRaw) ? occRaw : -Infinity;

      const rawElement = line.length >= 78 ? line.slice(76, 78) : "";
      const element = inferElement(fullname, atomName, rawElement);
      const radiusWithProbe = (ATOMIC_RADII[element] ?? DEFAULT_ATOMIC_RADIUS) + PROBE_RADIUS;

      const heteroFlag = rec === "HETATM" ? (resName === "HOH" || resName === "WAT" ? "W" : "H") : " ";
      const resKey = heteroFlag + ":" + chain + ":" + resSeq + ":" + icode;

      let resIdx = -1;
      if (heteroFlag === " ") {
        const existingRes = residueSlotByKey.get(resKey);
        if (existingRes !== undefined) {
          resIdx = existingRes;
        } else {
          resIdx = residues.length;
          residueSlotByKey.set(resKey, resIdx);
          residues.push({ chain, resId: resSeq, icode, resName });
        }
      }

      const atomKey = resKey + ":" + atomName;
      const existingAtom = atomSlotByKey.get(atomKey);
      if (existingAtom && altloc !== " ") {
        if (occupancy > existingAtom.occupancy) {
          const idx = existingAtom.index;
          xs[idx] = x;
          ys[idx] = y;
          zs[idx] = z;
          radii[idx] = radiusWithProbe;
          existingAtom.occupancy = occupancy;
        }
        continue;
      }

      const idx = xs.length;
      xs.push(x);
      ys.push(y);
      zs.push(z);
      radii.push(radiusWithProbe);
      atomResidueIdx.push(resIdx);
      atomSlotByKey.set(atomKey, { index: idx, occupancy });
    }

    const nAtoms = xs.length;
    if (nAtoms === 0) {
      return { error: "PDB file contains no models." };
    }

    const ax = new Float64Array(xs);
    const ay = new Float64Array(ys);
    const az = new Float64Array(zs);
    const ar = new Float64Array(radii);
    const arSq = new Float64Array(nAtoms);
    let maxRadius = 0;
    for (let i = 0; i < nAtoms; i++) {
      const r = ar[i];
      arSq[i] = r * r;
      if (r > maxRadius) maxRadius = r;
    }

    // Cell size >= 2 * maxRadius guarantees every overlapping atom lies in the 3x3x3 neighborhood.
    const cellSize = Math.max(1e-6, 2 * maxRadius);
    const invCell = 1 / cellSize;

    // Flat open-addressed spatial hash table with intrusive atom linked lists (zero heap churn).
    let tableCap = 1;
    const targetCap = Math.max(16, nAtoms * 2);
    while (tableCap < targetCap) tableCap <<= 1;
    const tableMask = tableCap - 1;

    const cellKeyX = new Int32Array(tableCap);
    const cellKeyY = new Int32Array(tableCap);
    const cellKeyZ = new Int32Array(tableCap);
    const cellHead = new Int32Array(tableCap);
    cellHead.fill(-1);
    const atomNext = new Int32Array(nAtoms);
    atomNext.fill(-1);

    const hashCell = (gx: number, gy: number, gz: number): number => {
      const h = (Math.imul(gx, 73856093) ^ Math.imul(gy, 19349663) ^ Math.imul(gz, 83492791)) >>> 0;
      return h & tableMask;
    };

    for (let i = 0; i < nAtoms; i++) {
      const gx = Math.floor(ax[i] * invCell);
      const gy = Math.floor(ay[i] * invCell);
      const gz = Math.floor(az[i] * invCell);
      let slot = hashCell(gx, gy, gz);
      while (cellHead[slot] !== -1) {
        if (cellKeyX[slot] === gx && cellKeyY[slot] === gy && cellKeyZ[slot] === gz) {
          break;
        }
        slot = (slot + 1) & tableMask;
      }
      if (cellHead[slot] === -1) {
        cellKeyX[slot] = gx;
        cellKeyY[slot] = gy;
        cellKeyZ[slot] = gz;
      }
      atomNext[i] = cellHead[slot];
      cellHead[slot] = i;
    }

    const residueSasa = new Float64Array(residues.length);
    const neighbors = new Int32Array(nAtoms);
    const sx = SPHERE_X;
    const sy = SPHERE_Y;
    const sz = SPHERE_Z;

    for (let i = 0; i < nAtoms; i++) {
      const resIdx = atomResidueIdx[i];
      // Occluders without a standard residue (waters/ligands) still shield neighbors above,
      // but we only need sphere evaluations for standard amino-acid atoms we report.
      if (resIdx < 0) continue;

      const xi = ax[i];
      const yi = ay[i];
      const zi = az[i];
      const ri = ar[i];
      const gx = Math.floor(xi * invCell);
      const gy = Math.floor(yi * invCell);
      const gz = Math.floor(zi * invCell);

      let candCount = 0;
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dz = -1; dz <= 1; dz++) {
            const cx = gx + dx;
            const cy = gy + dy;
            const cz = gz + dz;
            let slot = hashCell(cx, cy, cz);
            while (cellHead[slot] !== -1) {
              if (cellKeyX[slot] === cx && cellKeyY[slot] === cy && cellKeyZ[slot] === cz) {
                let j = cellHead[slot];
                while (j !== -1) {
                  if (j !== i) {
                    const rx = ax[j] - xi;
                    const ry = ay[j] - yi;
                    const rz = az[j] - zi;
                    const sumR = ri + ar[j];
                    if (rx * rx + ry * ry + rz * rz < sumR * sumR) {
                      neighbors[candCount++] = j;
                    }
                  }
                  j = atomNext[j];
                }
                break;
              }
              slot = (slot + 1) & tableMask;
            }
          }
        }
      }

      let accessible = 0;
      if (candCount === 0) {
        accessible = N_SPHERE_POINTS;
      } else {
        for (let p = 0; p < N_SPHERE_POINTS; p++) {
          const px = xi + ri * sx[p];
          const py = yi + ri * sy[p];
          const pz = zi + ri * sz[p];
          let covered = false;
          for (let c = 0; c < candCount; c++) {
            const j = neighbors[c];
            const qx = px - ax[j];
            const qy = py - ay[j];
            const qz = pz - az[j];
            if (qx * qx + qy * qy + qz * qz <= arSq[j]) {
              covered = true;
              break;
            }
          }
          if (!covered) accessible++;
        }
      }

      if (accessible > 0) {
        residueSasa[resIdx] += accessible * ri * ri * SPHERE_AREA_CONSTANT;
      }
    }

    const byChain = new Map<string, ComputedResidueSasa[]>();
    for (let r = 0; r < residues.length; r++) {
      const rec = residues[r];
      const maxSasa = MAX_SASA[rec.resName];
      if (maxSasa === undefined) continue;
      const sasa = residueSasa[r];
      const rsa = Math.round((sasa / maxSasa) * 10000) / 10000;
      const burialStatus: BurialWord = !Number.isFinite(rsa)
        ? "boundary"
        : rsa <= coreMax
          ? "core"
          : rsa >= surfaceMin
            ? "surface"
            : "boundary";
      let list = byChain.get(rec.chain);
      if (!list) {
        list = [];
        byChain.set(rec.chain, list);
      }
      list.push({
        chain: rec.chain,
        resId: rec.resId,
        icode: rec.icode,
        resName: rec.resName,
        sasa: Math.round(sasa * 100) / 100,
        maxSasa,
        rsa,
        burialStatus,
      });
    }

    return { byChain, atomCount: nAtoms };
  };
}

function sasaWorkerMain(
  wt: SasaWorkerThreadsApi,
  makeKernel: (coreMax: number, surfaceMin: number) => (pdbText: string) => ComputedStructureSasa | { error: string }
): void {
  const port = wt.parentPort;
  if (!port) return;
  const compute = makeKernel(wt.workerData.coreMax, wt.workerData.surfaceMin);
  port.on("message", (msg: { id: number; pdbText: string }) => {
    try {
      port.postMessage({ id: msg.id, result: compute(msg.pdbText) });
    } catch (err) {
      port.postMessage({
        id: msg.id,
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      });
    }
  });
}

const computeOnMainThread = createShrakeRupleyKernel(BURIAL_RSA_BANDS.coreMax, BURIAL_RSA_BANDS.surfaceMin);

/**
 * Parses the first model of a PDB string and computes per-residue SASA + Tien 2013 RSA
 * across all chains using a 3D spatial grid exact to Biopython's `ShrakeRupley`.
 */
export function computeStructureSasa(pdbText: string): ComputedStructureSasa | { error: string } {
  return computeOnMainThread(pdbText);
}

/**
 * Returns self-contained CJS JavaScript source for `new Worker(src, { eval: true, execArgv: [], workerData })`.
 */
export function buildSasaWorkerEvalSource(): string {
  return (
    "const __name=(f)=>f;(" +
    sasaWorkerMain.toString() +
    ')(require("node:worker_threads"),' +
    createShrakeRupleyKernel.toString() +
    ")"
  );
}
