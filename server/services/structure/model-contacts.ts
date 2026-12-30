/**
 * server/services/structure/model-contacts.ts — interface contacts read off a model the reader brought.
 *
 * A Boltz-2 model from LocalFold arrives as coordinates and nothing else: no `interfaceContacts`, no
 * ipTM. The tab's predicted-complex rows are built from contacts, so they are measured here instead of
 * being asked of a service that is not in the loop. One definition, used by every imported model:
 *
 *   a contact is one residue pair with at least one heavy-atom pair within 4.5 Å, across chains.
 *
 * 4.5 Å is the usual definition of a residue–residue interface contact (heavy atoms, no hydrogens); it
 * is stated here rather than tuned per protein so two imports are comparable. Only `ATOM` records
 * count: a `HETATM` ligand or a water touching chain A is not a subunit interface, and folding them in
 * would make a predicted complex look better connected than the protein is.
 *
 * ONE ROW PER RESIDUE PAIR, ACROSS COPIES. A homomer's chain B and chain C can each contact the same
 * residue of chain A; the row keeps the nearest of those and the count is residue pairs, not physical
 * atom pairs. `InterfaceContact` has no chain field, so a second row for the same pair on another copy
 * would render as a duplicate the reader cannot tell apart. Imports of a complex the assembly did not
 * plan are refused by the caller, so B here is always the modelled partner.
 *
 * The search is a hash grid over chain A's atoms (cell = the cutoff, so a ±1 sweep cannot miss a pair
 * inside it), which is linear in atoms rather than quadratic in residues. Three bounds keep a public
 * endpoint from being handed a file that costs minutes and gigabytes: `MAX_MODEL_ATOMS` (above any
 * complex this app plans: 4 × 1,085 heavy atoms is ~35,000), `MAX_MODEL_CONTACTS` (a pathological
 * model in which every residue touches every residue), and `MAX_PAIRS_EXAMINED`, which is checked
 * inside the scan because the first two bound the result rather than the work.
 */

import { AMINO_ACID_3_TO_1 } from "../../../src/shared/aminoAcids.ts";
import type { InterfaceContact } from "../../../src/shared/multimerAssembly.ts";

/** The residue-pair distance that counts as an interface contact, in Ångström. */
export const INTERFACE_CONTACT_CUTOFF = 4.5;

/** Above any complex this app plans, and small enough that a dense file cannot stall the server. */
export const MAX_MODEL_ATOMS = 60_000;

/** A file in which every residue of A touches every residue of B would hold n² rows; refuse it. */
export const MAX_MODEL_CONTACTS = 200_000;

/**
 * How many atom pairs the scan may examine. The caps above bound the RESULT, not the WORK: a file
 * whose coordinates are all at the origin puts every atom in every bucket, so the loop would run for
 * minutes before a result cap ever tripped. Measured on a 4 × 1,085 model with zeroed coordinates,
 * the scan without any work bound blocked the Node event loop for five minutes — on an
 * unauthenticated route. A real fold of the largest complex this app plans (~35,000 atoms) examines
 * tens of millions, so this leaves an order of magnitude of headroom while stopping a pathological
 * file in seconds.
 */
export const MAX_PAIRS_EXAMINED = 300_000_000;

/**
 * The most heavy atoms one 4.5 Å grid cell can hold. A folded protein never puts more than a few
 * hundred there (a 4.5 Å cube holds roughly one to two residues); far more means superimposed or
 * zeroed coordinates, which is refused before the scan starts rather than after it.
 */
export const MAX_CELL_ATOMS = 512;

/** Biased 40-bit residue pair key constants (safe for negative PDB resSeq, no bitwise shifts). */
const RES_BIAS = 524_288;
const RES_STRIDE = 1_048_576;

/** Bounded 51-bit 3D spatial grid key constants; outside [-65_535, 65_534] falls back to string keys. */
const GRID_BIAS = 65_536;
const GRID_STRIDE = 131_072;
const GRID_MIN = -65_535;
const GRID_MAX = 65_534;

const INITIAL_ATOM_CAPACITY = 1_024;
const POW10 = [1, 10, 100, 1_000, 10_000, 100_000, 1_000_000, 10_000_000, 100_000_000] as const;
const ASCII_CHARS: readonly string[] = Array.from({ length: 128 }, (_, i) => String.fromCharCode(i));

function superimposed(cutoff: number): Error {
  return new Error(
    `That model's atoms are superimposed: more than ${MAX_CELL_ATOMS} heavy atoms sit inside a single ` +
    `${cutoff} Å cell. Check that the file holds folded coordinates and not a zeroed or unminimised structure.`
  );
}

export interface ImportedModelContacts {
  /** Polymer chains in the file, A first when present, otherwise alphabetical. */
  chainIds: string[];
  /** Residue numbers per chain, sorted — what the variant's own chain is checked against. */
  residuesByChain: Record<string, number[]>;
  /** Three-letter residue name per chain and number, for the construct check on chain A. */
  residueNames: Record<string, Record<number, string>>;
  /** `resA` on chain A, `resB` on the partner, `distance` the closest heavy-atom pair. */
  contacts: InterfaceContact[];
}

interface ChainMeta {
  resSet: Set<number>;
  names: Record<number, string>;
}

interface ParsedPolymerData {
  atomRecords: number;
  totalAtoms: number;
  chainMeta: Map<string, ChainMeta>;
  aCount: number;
  ax: Float64Array;
  ay: Float64Array;
  az: Float64Array;
  aRes: Int32Array;
  pCount: number;
  px: Float64Array;
  py: Float64Array;
  pz: Float64Array;
  pRes: Int32Array;
}

function growFloat64(arr: Float64Array<ArrayBuffer>, needed: number): Float64Array<ArrayBuffer> {
  let cap = arr.length * 2;
  if (cap < needed) cap = needed;
  if (cap > MAX_MODEL_ATOMS) cap = MAX_MODEL_ATOMS;
  const next = new Float64Array(cap);
  next.set(arr);
  return next;
}

function growInt32(arr: Int32Array<ArrayBuffer>, needed: number): Int32Array<ArrayBuffer> {
  let cap = arr.length * 2;
  if (cap < needed) cap = needed;
  if (cap > MAX_MODEL_ATOMS) cap = MAX_MODEL_ATOMS;
  const next = new Int32Array(cap);
  next.set(arr);
  return next;
}

function colSlice(text: string, lineStart: number, lineEnd: number, startCol: number, endCol: number): string {
  const from = lineStart + startCol;
  if (from >= lineEnd) return "";
  const to = lineStart + endCol;
  return text.slice(from, to < lineEnd ? to : lineEnd);
}

/**
 * Exact element vs blank-element hydrogen check, matching the original column semantics:
 *   - non-blank cols 76..78 trimmed uppercase !== "H" (so "HG" / "HE" survive)
 *   - blank cols 76..78 falls back to !/^\d*H/ on trimmed uppercase cols 12..16
 */
function isHeavyAtom(text: string, lineStart: number, lineEnd: number): boolean {
  let elemStart = lineStart + 76;
  let elemEnd = lineStart + 78;
  if (elemEnd > lineEnd) elemEnd = lineEnd;
  if (elemStart < elemEnd) {
    let asciiOnly = true;
    for (let i = elemStart; i < elemEnd; i += 1) {
      const c = text.charCodeAt(i);
      if (c < 32 || c > 126) {
        asciiOnly = false;
        break;
      }
    }
    if (!asciiOnly) {
      const element = text.slice(elemStart, elemEnd).trim().toUpperCase();
      if (element) return element !== "H";
    } else {
      while (elemStart < elemEnd && text.charCodeAt(elemStart) === 32) elemStart += 1;
      while (elemEnd > elemStart && text.charCodeAt(elemEnd - 1) === 32) elemEnd -= 1;
      if (elemStart < elemEnd) {
        if (elemEnd - elemStart >= 2) return true;
        const c = text.charCodeAt(elemStart);
        return c !== 72 && c !== 104;
      }
    }
  }

  let nameStart = lineStart + 12;
  let nameEnd = lineStart + 16;
  if (nameEnd > lineEnd) nameEnd = lineEnd;
  if (nameStart >= nameEnd) return true;
  for (let i = nameStart; i < nameEnd; i += 1) {
    const c = text.charCodeAt(i);
    if (c < 32 || c > 126) {
      return !/^\d*H/.test(text.slice(nameStart, nameEnd).trim().toUpperCase());
    }
  }
  while (nameStart < nameEnd && text.charCodeAt(nameStart) === 32) nameStart += 1;
  while (nameEnd > nameStart && text.charCodeAt(nameEnd - 1) === 32) nameEnd -= 1;
  while (nameStart < nameEnd) {
    const c = text.charCodeAt(nameStart);
    if (c < 48 || c > 57) break;
    nameStart += 1;
  }
  if (nameStart >= nameEnd) return true;
  const first = text.charCodeAt(nameStart);
  return first !== 72 && first !== 104;
}

function parseChain(text: string, lineStart: number, lineEnd: number): string {
  const idx = lineStart + 21;
  if (idx >= lineEnd) return "";
  const c = text.charCodeAt(idx);
  if (c === 32) return "";
  if (c > 32 && c < 127) return ASCII_CHARS[c];
  return text.slice(idx, idx + 1).trim();
}

function parseResSeq(text: string, lineStart: number, lineEnd: number): number {
  let start = lineStart + 22;
  let end = lineStart + 26;
  if (end > lineEnd) end = lineEnd;
  if (start >= end) return Number.NaN;
  while (start < end && text.charCodeAt(start) === 32) start += 1;
  if (start >= end) return Number.NaN;

  let i = start;
  let neg = false;
  const first = text.charCodeAt(i);
  if (first === 45) {
    neg = true;
    i += 1;
  } else if (first === 43) {
    i += 1;
  }

  let value = 0;
  let digits = 0;
  while (i < end) {
    const c = text.charCodeAt(i);
    if (c >= 48 && c <= 57) {
      value = value * 10 + (c - 48);
      digits += 1;
      i += 1;
    } else {
      break;
    }
  }
  if (digits === 0) return Number.parseInt(colSlice(text, lineStart, lineEnd, 22, 26).trim(), 10);
  while (i < end) {
    if (text.charCodeAt(i) !== 32) {
      return Number.parseInt(colSlice(text, lineStart, lineEnd, 22, 26).trim(), 10);
    }
    i += 1;
  }
  return neg ? (value === 0 ? 0 : -value) : value;
}

/** Exact IEEE-754 decimal parser for PDB coordinate fields, falling back to parseFloat for exponents/other syntax. */
function parseCoord(text: string, lineStart: number, lineEnd: number, startCol: number, endCol: number): number {
  let start = lineStart + startCol;
  let end = lineStart + endCol;
  if (end > lineEnd) end = lineEnd;
  if (start >= end) return Number.NaN;
  while (start < end && text.charCodeAt(start) === 32) start += 1;
  if (start >= end) return Number.NaN;

  let i = start;
  let neg = false;
  const first = text.charCodeAt(i);
  if (first === 45) {
    neg = true;
    i += 1;
  } else if (first === 43) {
    i += 1;
  }

  let mantissa = 0;
  let digits = 0;
  let fracDigits = 0;
  let seenDot = false;
  while (i < end) {
    const c = text.charCodeAt(i);
    if (c >= 48 && c <= 57) {
      mantissa = mantissa * 10 + (c - 48);
      digits += 1;
      if (seenDot) fracDigits += 1;
      i += 1;
    } else if (c === 46 && !seenDot) {
      seenDot = true;
      i += 1;
    } else {
      break;
    }
  }
  if (digits === 0 || fracDigits >= POW10.length || mantissa > 9_007_199_254_740_991) {
    return Number.parseFloat(colSlice(text, lineStart, lineEnd, startCol, endCol));
  }
  while (i < end) {
    if (text.charCodeAt(i) !== 32) {
      return Number.parseFloat(colSlice(text, lineStart, lineEnd, startCol, endCol));
    }
    i += 1;
  }
  const scaled = fracDigits === 0 ? mantissa : mantissa / POW10[fracDigits];
  return neg ? -scaled : scaled;
}

/** Packed 51-bit integer key inside [-65_535, 65_534]³, string key outside so extreme coordinates stay safe. */
function cellKey(cx: number, cy: number, cz: number): number | string {
  if (
    cx >= GRID_MIN && cx <= GRID_MAX &&
    cy >= GRID_MIN && cy <= GRID_MAX &&
    cz >= GRID_MIN && cz <= GRID_MAX
  ) {
    return ((cx + GRID_BIAS) * GRID_STRIDE + (cy + GRID_BIAS)) * GRID_STRIDE + (cz + GRID_BIAS);
  }
  return `${cx},${cy},${cz}`;
}

/** Single-pass zero-split PDB scan keeping chain A atoms and one flat file-order partner array. */
function parsePolymerAtoms(pdbText: string): ParsedPolymerData {
  const len = pdbText.length;
  let atomRecords = 0;
  let totalAtoms = 0;

  const chainMeta = new Map<string, ChainMeta>();
  let lastChain = "";
  let lastMeta: ChainMeta | undefined;
  let lastResSeq = Number.NaN;

  let ax = new Float64Array(INITIAL_ATOM_CAPACITY);
  let ay = new Float64Array(INITIAL_ATOM_CAPACITY);
  let az = new Float64Array(INITIAL_ATOM_CAPACITY);
  let aRes = new Int32Array(INITIAL_ATOM_CAPACITY);
  let aCount = 0;

  let px = new Float64Array(INITIAL_ATOM_CAPACITY);
  let py = new Float64Array(INITIAL_ATOM_CAPACITY);
  let pz = new Float64Array(INITIAL_ATOM_CAPACITY);
  let pRes = new Int32Array(INITIAL_ATOM_CAPACITY);
  let pCount = 0;

  let lineStart = 0;
  while (lineStart <= len) {
    const nl = pdbText.indexOf("\n", lineStart);
    const nextLineStart = nl === -1 ? len + 1 : nl + 1;
    let lineEnd = nl === -1 ? len : nl;
    if (lineEnd > lineStart && pdbText.charCodeAt(lineEnd - 1) === 13) lineEnd -= 1;

    if (
      lineEnd - lineStart >= 4 &&
      pdbText.charCodeAt(lineStart) === 65 &&
      pdbText.charCodeAt(lineStart + 1) === 84 &&
      pdbText.charCodeAt(lineStart + 2) === 79 &&
      pdbText.charCodeAt(lineStart + 3) === 77
    ) {
      atomRecords += 1;
      // LocalFold (and AlphaFold 3) write no altlocs; a file with one keeps its first conformer only,
      // never both, because both would double-count the same atom.
      const altIdx = lineStart + 16;
      if (altIdx < lineEnd) {
        const altCode = pdbText.charCodeAt(altIdx);
        if (altCode !== 32 && altCode !== 65) {
          lineStart = nextLineStart;
          continue;
        }
      }
      if (!isHeavyAtom(pdbText, lineStart, lineEnd)) {
        lineStart = nextLineStart;
        continue;
      }
      const chain = parseChain(pdbText, lineStart, lineEnd);
      if (!chain) {
        lineStart = nextLineStart;
        continue;
      }
      const resSeq = parseResSeq(pdbText, lineStart, lineEnd);
      if (!Number.isInteger(resSeq)) {
        lineStart = nextLineStart;
        continue;
      }
      const x = parseCoord(pdbText, lineStart, lineEnd, 30, 38);
      if (!Number.isFinite(x)) {
        lineStart = nextLineStart;
        continue;
      }
      const y = parseCoord(pdbText, lineStart, lineEnd, 38, 46);
      if (!Number.isFinite(y)) {
        lineStart = nextLineStart;
        continue;
      }
      const z = parseCoord(pdbText, lineStart, lineEnd, 46, 54);
      if (!Number.isFinite(z)) {
        lineStart = nextLineStart;
        continue;
      }

      totalAtoms += 1;
      if (totalAtoms <= MAX_MODEL_ATOMS) {
        const normResSeq = resSeq === 0 ? 0 : resSeq;
        if (chain !== lastChain) {
          lastChain = chain;
          lastMeta = chainMeta.get(chain);
          if (!lastMeta) {
            lastMeta = { resSet: new Set<number>(), names: {} };
            chainMeta.set(chain, lastMeta);
          }
          lastResSeq = Number.NaN;
        }
        if (normResSeq !== lastResSeq && lastMeta) {
          lastResSeq = normResSeq;
          if (!lastMeta.resSet.has(normResSeq)) {
            lastMeta.resSet.add(normResSeq);
            lastMeta.names[normResSeq] = colSlice(pdbText, lineStart, lineEnd, 17, 20).trim().toUpperCase();
          }
        }

        if (chain === "A") {
          if (aCount === ax.length) {
            ax = growFloat64(ax, aCount + 1);
            ay = growFloat64(ay, aCount + 1);
            az = growFloat64(az, aCount + 1);
            aRes = growInt32(aRes, aCount + 1);
          }
          ax[aCount] = x;
          ay[aCount] = y;
          az[aCount] = z;
          aRes[aCount] = normResSeq;
          aCount += 1;
        } else {
          if (pCount === px.length) {
            px = growFloat64(px, pCount + 1);
            py = growFloat64(py, pCount + 1);
            pz = growFloat64(pz, pCount + 1);
            pRes = growInt32(pRes, pCount + 1);
          }
          px[pCount] = x;
          py[pCount] = y;
          pz[pCount] = z;
          pRes[pCount] = normResSeq;
          pCount += 1;
        }
      }
    }

    lineStart = nextLineStart;
  }

  return { atomRecords, totalAtoms, chainMeta, aCount, ax, ay, az, aRes, pCount, px, py, pz, pRes };
}

/** Chain ids, A first, then a stable byte order (locale-free: these are chain letters, not words). */
function orderChains(chainIds: string[]): string[] {
  return chainIds.sort((left, right) =>
    left === right ? 0 : left === "A" ? -1 : right === "A" ? 1 : left < right ? -1 : 1
  );
}

/**
 * Every residue contact between chain A and each other chain of an imported model.
 *
 * @throws when the file holds no usable coordinates or is too large, so the caller can say what is
 *         wrong with the file rather than render an empty interface as "no contacts".
 */
export function interfaceContactsFromPdb(
  pdbText: string,
  { cutoff = INTERFACE_CONTACT_CUTOFF }: { cutoff?: number } = {}
): ImportedModelContacts {
  if (!Number.isFinite(cutoff) || cutoff <= 0) {
    throw new Error(`Invalid interface contact cutoff (${String(cutoff)}): cutoff must be a finite positive distance in Å.`);
  }
  if (/^\s*data_/m.test(pdbText)) {
    throw new Error("That file is mmCIF. LocalFold saves PDB too — use the PDB download, or paste PDB text.");
  }

  const parsed = parsePolymerAtoms(pdbText);
  const { atomRecords, totalAtoms, chainMeta, aCount, ax, ay, az, aRes, pCount, px, py, pz, pRes } = parsed;
  if (totalAtoms === 0) {
    throw new Error(atomRecords > 0
      ? "That file's ATOM records carry no chain identifier, so nothing can be told apart as chain A and a partner."
      : "That file holds no protein coordinates (no ATOM records), so there is no interface to read.");
  }
  if (totalAtoms > MAX_MODEL_ATOMS) {
    throw new Error(
      `That model holds ${totalAtoms.toLocaleString("en-GB")} atoms; this reader takes up to ` +
      `${MAX_MODEL_ATOMS.toLocaleString("en-GB")}. Fold only the chains of this assembly, not a whole entry.`
    );
  }

  const chainIds = orderChains([...chainMeta.keys()]);
  const residuesByChain: Record<string, number[]> = {};
  const residueNames: Record<string, Record<number, string>> = {};
  for (const chain of chainIds) {
    const meta = chainMeta.get(chain)!;
    residuesByChain[chain] = Array.from(meta.resSet).sort((a, b) => a - b);
    residueNames[chain] = meta.names;
  }
  if (!chainMeta.has("A")) {
    throw new Error(`That file has no chain A (it has ${chainIds.join(", ")}), and chain A is the one that carries the variant.`);
  }
  // A one-chain file is not refused here: the caller knows which chains the assembly folds, and its
  // message — "this assembly folds A and B" — is more use than "one chain". Contacts are simply empty.

  // A hash grid over chain A's atoms, so each partner atom tests only its own neighbourhood.
  const grid = new Map<number | string, number[]>();
  for (let i = 0; i < aCount; i += 1) {
    const key = cellKey(Math.floor(ax[i] / cutoff), Math.floor(ay[i] / cutoff), Math.floor(az[i] / cutoff));
    const bucket = grid.get(key);
    if (bucket) {
      bucket.push(i);
      if (bucket.length > MAX_CELL_ATOMS) throw superimposed(cutoff);
    } else {
      grid.set(key, [i]);
    }
  }

  // One row per residue pair, minimum squared distance kept; sqrt runs once per final residue pair.
  const nearest = new Map<number, number>();
  const cutoffSquared = cutoff * cutoff;
  let examined = 0;
  for (let p = 0; p < pCount; p += 1) {
    const x = px[p];
    const y = py[p];
    const z = pz[p];
    const resBOffset = pRes[p] + RES_BIAS;
    const cx = Math.floor(x / cutoff);
    const cy = Math.floor(y / cutoff);
    const cz = Math.floor(z / cutoff);
    for (let dx = -1; dx <= 1; dx += 1) {
      const nx = cx + dx;
      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = cy + dy;
        for (let dz = -1; dz <= 1; dz += 1) {
          const bucket = grid.get(cellKey(nx, ny, cz + dz));
          if (!bucket) continue;
          const bLen = bucket.length;
          for (let k = 0; k < bLen; k += 1) {
            examined += 1;
            // Bounded INSIDE the loop: a result cap checked afterwards is a cap on memory, not time.
            if (examined > MAX_PAIRS_EXAMINED) {
              throw new Error(
                `That model's atoms are superimposed: this reader stopped after examining ` +
                `${MAX_PAIRS_EXAMINED.toLocaleString("en-GB")} atom pairs inside ${cutoff} Å. ` +
                `Check that the file holds folded coordinates and not an unminimised or zeroed structure.`
              );
            }
            const idx = bucket[k];
            const ddx = ax[idx] - x;
            const ddy = ay[idx] - y;
            const ddz = az[idx] - z;
            const squared = ddx * ddx + ddy * ddy + ddz * ddz;
            if (squared > cutoffSquared) continue;
            const pairKey = (aRes[idx] + RES_BIAS) * RES_STRIDE + resBOffset;
            const current = nearest.get(pairKey);
            if (current === undefined) {
              nearest.set(pairKey, squared);
              if (nearest.size > MAX_MODEL_CONTACTS) {
                throw new Error(
                  `That model has more than ${MAX_MODEL_CONTACTS.toLocaleString("en-GB")} interface residue pairs; ` +
                  `this reader does not score a file whose every residue touches every other. ` +
                  `Check that it holds folded coordinates and not a lattice.`
                );
              }
            } else if (squared < current) {
              nearest.set(pairKey, squared);
            }
          }
        }
      }
    }
  }

  const contacts: InterfaceContact[] = new Array<InterfaceContact>(nearest.size);
  let outIdx = 0;
  for (const [pairKey, minSquared] of nearest) {
    const resB = (pairKey % RES_STRIDE) - RES_BIAS;
    const resA = Math.floor(pairKey / RES_STRIDE) - RES_BIAS;
    contacts[outIdx++] = { resA, resB, distance: Math.round(Math.sqrt(minSquared) * 100) / 100 };
  }
  contacts.sort((a, b) => a.resA - b.resA || a.resB - b.resB);
  return { chainIds, residuesByChain, residueNames, contacts };
}

/**
 * The three-letter code of the residue in `chain` at `resSeq`, or null. Used to check that chain A is
 * the construct the job asked for (a PDB of another protein numbered 1..N would otherwise pass on
 * numbering alone).
 */
export function residueNameAt(
  model: Pick<ImportedModelContacts, "residueNames">,
  chain: string,
  resSeq: number
): string | null {
  const name = model.residueNames[chain]?.[resSeq];
  return name ?? null;
}

/** The one-letter code a three-letter name stands for, uppercased, or null when it is not a residue. */
export function oneLetterOf(threeLetter: string | null): string | null {
  if (threeLetter === null) return null;
  return AMINO_ACID_3_TO_1[threeLetter.toUpperCase()] ?? null;
}
