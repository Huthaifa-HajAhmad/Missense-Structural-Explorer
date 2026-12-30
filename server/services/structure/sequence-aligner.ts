import { LRUCache } from "lru-cache";
import { AMINO_ACID_3_TO_1 } from "../../../src/shared/aminoAcids.ts";
import { defaultCacheRegistry } from "../infra/cache.ts";
import { fetchWithRetry } from "../infra/http-client.ts";
import { sharedFlight, type SharedFlights } from "../infra/shared-flight.ts";

// Standard BLOSUM62 substitution matrix for amino acid alignment
const BLOSUM62_ORDER = "ARNDCQEGHILKMFPSTWYVBZX*";
const BLOSUM62_MATRIX: number[][] = [
  /* A */ [ 4, -1, -2, -2,  0, -1, -1,  0, -2, -1, -1, -1, -1, -2, -1,  1,  0, -3, -2,  0, -2, -1,  0, -4],
  /* R */ [-1,  5,  0, -2, -3,  1,  0, -2,  0, -3, -2,  2, -1, -3, -2, -1, -1, -3, -2, -3, -1,  0, -1, -4],
  /* N */ [-2,  0,  6,  1, -3,  0,  0,  0,  1, -3, -3,  0, -2, -3, -2,  1,  0, -4, -2, -3,  3,  0, -1, -4],
  /* D */ [-2, -2,  1,  6, -3,  0,  2, -1, -1, -3, -4, -1, -3, -3, -1,  0, -1, -4, -3, -3,  4,  1, -1, -4],
  /* C */ [ 0, -3, -3, -3,  9, -3, -4, -3, -3, -1, -1, -3, -1, -2, -3, -1, -1, -2, -2, -1, -3, -3, -2, -4],
  /* Q */ [-1,  1,  0,  0, -3,  5,  2, -2,  0, -3, -2,  1,  0, -3, -1,  0, -1, -2, -1, -2,  0,  3, -1, -4],
  /* E */ [-1,  0,  0,  2, -4,  2,  5, -2,  0, -3, -3,  1, -2, -3, -1,  0, -1, -3, -2, -2,  1,  4, -1, -4],
  /* G */ [ 0, -2,  0, -1, -3, -2, -2,  6, -2, -4, -4, -2, -3, -3, -2,  0, -2, -2, -3, -3, -1, -2, -1, -4],
  /* H */ [-2,  0,  1, -1, -3,  0,  0, -2,  8, -3, -3, -1, -2, -1, -2, -1, -2, -2,  2, -3,  0,  0, -1, -4],
  /* I */ [-1, -3, -3, -3, -1, -3, -3, -4, -3,  4,  2, -3,  1,  0, -3, -2, -1, -3, -1,  3, -3, -3, -1, -4],
  /* L */ [-1, -2, -3, -4, -1, -2, -3, -4, -3,  2,  4, -2,  2,  0, -3, -2, -1, -2, -1,  1, -4, -3, -1, -4],
  /* K */ [-1,  2,  0, -1, -3,  1,  1, -2, -1, -3, -2,  5, -1, -3, -1,  0, -1, -3, -2, -2,  0,  1, -1, -4],
  /* M */ [-1, -1, -2, -3, -1,  0, -2, -3, -2,  1,  2, -1,  5,  0, -2, -1, -1, -1, -1,  1, -3, -1, -1, -4],
  /* F */ [-2, -3, -3, -3, -2, -3, -3, -3, -1,  0,  0, -3,  0,  6, -4, -2, -2,  1,  3, -1, -3, -3, -1, -4],
  /* P */ [-1, -2, -2, -1, -3, -1, -1, -2, -2, -3, -3, -1, -2, -4,  7, -1, -1, -4, -3, -2, -2, -1, -2, -4],
  /* S */ [ 1, -1,  1,  0, -1,  0,  0,  0, -1, -2, -2,  0, -1, -2, -1,  4,  1, -3, -2, -2,  0,  0,  0, -4],
  /* T */ [ 0, -1,  0, -1, -1, -1, -1, -2, -2, -1, -1, -1, -1, -2, -1,  1,  5, -2, -2,  0, -1, -1,  0, -4],
  /* W */ [-3, -3, -4, -4, -2, -2, -3, -2, -2, -3, -2, -3, -1,  1, -4, -3, -2, 11,  2, -3, -4, -3, -2, -4],
  /* Y */ [-2, -2, -2, -3, -2, -1, -2, -3,  2, -1, -1, -2, -1,  3, -3, -2, -2,  2,  7, -1, -3, -2, -1, -4],
  /* V */ [ 0, -3, -3, -3, -1, -2, -2, -3, -3,  3,  1, -2,  1, -1, -2, -2,  0, -3, -1,  4, -3, -2, -1, -4],
  /* B */ [-2, -1,  3,  4, -3,  0,  1, -1,  0, -3, -4,  0, -3, -3, -2,  0, -1, -4, -3, -3,  4,  1, -1, -4],
  /* Z */ [-1,  0,  0,  1, -3,  3,  4, -2,  0, -3, -3,  1, -1, -3, -1,  0, -1, -3, -2, -2,  1,  4, -1, -4],
  /* X */ [ 0, -1, -1, -1, -2, -1, -1, -1, -1, -1, -1, -1, -1, -1, -2,  0,  0, -2, -1, -1, -1, -1, -1, -4],
  /* * */ [-4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4,  1]
];

const BLOSUM62_SIZE = 24;
const BLOSUM62_X_INDEX = 22;
const ASCII_TO_BLOSUM = new Uint8Array(128).fill(BLOSUM62_X_INDEX);
for (let idx = 0; idx < BLOSUM62_ORDER.length; idx++) {
  const ch = BLOSUM62_ORDER[idx];
  ASCII_TO_BLOSUM[ch.charCodeAt(0)] = idx;
  ASCII_TO_BLOSUM[ch.toLowerCase().charCodeAt(0)] = idx;
}

const BLOSUM62_FLAT = new Int8Array(BLOSUM62_SIZE * BLOSUM62_SIZE);
for (let r = 0; r < BLOSUM62_SIZE; r++) {
  const row = BLOSUM62_MATRIX[r];
  const rowOffset = r * BLOSUM62_SIZE;
  for (let c = 0; c < BLOSUM62_SIZE; c++) {
    BLOSUM62_FLAT[rowOffset + c] = row[c];
  }
}

function blosumIndexOf(seq: string, pos: number): number {
  const code = seq.charCodeAt(pos);
  if (code < 128) return ASCII_TO_BLOSUM[code];
  const idx = BLOSUM62_ORDER.indexOf(seq[pos].toUpperCase());
  return idx !== -1 ? idx : BLOSUM62_X_INDEX;
}

export interface PdbResidueItem {
  resSeq: number;
  insCode: string;
  resName3: string;
  resName1: string;
}

export interface PdbChainExtraction {
  sequence: string;
  residues: PdbResidueItem[];
}

/**
 * Modified amino acids that crystallographers deposit as HETATM inside the polymer, with the residue
 * they stand for. Without them a selenomethionine (MSE) chain aligns with a gap at every Met, and its
 * MSE residues keep the authors' numbering while the rest of the chain is renumbered around them.
 */
export const MODIFIED_RESIDUE_PARENT: Record<string, string> = {
  MSE: "M", SEP: "S", TPO: "T", PTR: "Y", CSO: "C", CSD: "C", CME: "C", OCS: "C",
  KCX: "K", MLY: "K", M3L: "K", ALY: "K", HYP: "P", NEP: "H",
};

const WATER_RESIDUES = new Set(["HOH", "WAT", "DOD", "H2O"]);

function startsWithAtom(s: string, pos: number, lineLen: number): boolean {
  return (
    lineLen >= 4 &&
    s.charCodeAt(pos) === 65 &&
    s.charCodeAt(pos + 1) === 84 &&
    s.charCodeAt(pos + 2) === 79 &&
    s.charCodeAt(pos + 3) === 77
  );
}

function startsWithHetatm(s: string, pos: number, lineLen: number): boolean {
  return (
    lineLen >= 6 &&
    s.charCodeAt(pos) === 72 &&
    s.charCodeAt(pos + 1) === 69 &&
    s.charCodeAt(pos + 2) === 84 &&
    s.charCodeAt(pos + 3) === 65 &&
    s.charCodeAt(pos + 4) === 84 &&
    s.charCodeAt(pos + 5) === 77
  );
}

function startsWithTer(s: string, pos: number, lineLen: number): boolean {
  return (
    lineLen >= 3 &&
    s.charCodeAt(pos) === 84 &&
    s.charCodeAt(pos + 1) === 69 &&
    s.charCodeAt(pos + 2) === 82
  );
}

function isDroppedPerAtomRecord(s: string, pos: number, lineLen: number): boolean {
  if (lineLen < 6) return false;
  const c0 = s.charCodeAt(pos);
  if (c0 === 67) {
    // "CONECT"
    return (
      s.charCodeAt(pos + 1) === 79 &&
      s.charCodeAt(pos + 2) === 78 &&
      s.charCodeAt(pos + 3) === 69 &&
      s.charCodeAt(pos + 4) === 67 &&
      s.charCodeAt(pos + 5) === 84
    );
  }
  if (c0 === 65) {
    // "ANISOU"
    return (
      s.charCodeAt(pos + 1) === 78 &&
      s.charCodeAt(pos + 2) === 73 &&
      s.charCodeAt(pos + 3) === 83 &&
      s.charCodeAt(pos + 4) === 79 &&
      s.charCodeAt(pos + 5) === 85
    );
  }
  if (c0 === 83 && s.charCodeAt(pos + 1) === 73 && s.charCodeAt(pos + 2) === 71) {
    const c3 = s.charCodeAt(pos + 3);
    if (c3 === 65) {
      // "SIGATM"
      return s.charCodeAt(pos + 4) === 84 && s.charCodeAt(pos + 5) === 77;
    }
    if (c3 === 85) {
      // "SIGUIJ"
      return s.charCodeAt(pos + 4) === 73 && s.charCodeAt(pos + 5) === 74;
    }
  }
  return false;
}

function trimUpperSlice(s: string, start: number, end: number): string {
  let lo = start;
  let hi = end;
  while (lo < hi && s.charCodeAt(lo) <= 32) lo++;
  while (hi > lo && s.charCodeAt(hi - 1) <= 32) hi--;
  return lo >= hi ? "" : s.slice(lo, hi).toUpperCase();
}

function parseResSeq(s: string, start: number, end: number): number {
  let i = start;
  while (i < end && s.charCodeAt(i) <= 32) i++;
  if (i >= end) return NaN;
  let sign = 1;
  const first = s.charCodeAt(i);
  if (first === 45) {
    sign = -1;
    i++;
  } else if (first === 43) {
    i++;
  }
  let digits = 0;
  let value = 0;
  while (i < end) {
    const code = s.charCodeAt(i);
    if (code < 48 || code > 57) break;
    value = value * 10 + (code - 48);
    digits++;
    i++;
  }
  if (digits === 0) return NaN;
  return value === 0 ? 0 : sign * value;
}

function chainMatches(s: string, pos: number, lineLen: number, upperCode: number, lowerCode: number): boolean {
  if (lineLen <= 21) return false;
  const code = s.charCodeAt(pos + 21);
  return code === upperCode || code === lowerCode;
}

/**
 * Extracts unique amino acid residues and 1-letter sequence from PDB ATOM lines for a target chain,
 * with the modified residues of `MODIFIED_RESIDUE_PARENT` read as their parent amino acid.
 */
export function extractPdbChainSequence(pdbText: string, chainId: string): PdbChainExtraction {
  const targetChain = chainId.trim().toUpperCase();
  if (targetChain.length !== 1) return { sequence: "", residues: [] };

  const upperCode = targetChain.charCodeAt(0);
  const lowerCode = targetChain.toLowerCase().charCodeAt(0);
  const residues: PdbResidueItem[] = [];
  let lastResSeq = Number.NaN;
  let lastInsCode = "";
  const len = pdbText.length;

  for (let pos = 0; pos <= len; ) {
    const nl = pdbText.indexOf("\n", pos);
    const rawEnd = nl === -1 ? len : nl;
    const hasCr = rawEnd > pos && pdbText.charCodeAt(rawEnd - 1) === 13;
    const lineEnd = hasCr ? rawEnd - 1 : rawEnd;
    const lineLen = lineEnd - pos;

    if (chainMatches(pdbText, pos, lineLen, upperCode, lowerCode)) {
      const isAtom = startsWithAtom(pdbText, pos, lineLen);
      let resName3 = "";
      let isPolymer = isAtom;
      if (!isPolymer && startsWithHetatm(pdbText, pos, lineLen)) {
        resName3 = lineLen > 17 ? trimUpperSlice(pdbText, pos + 17, lineLen < 20 ? lineEnd : pos + 20) : "";
        isPolymer = !!MODIFIED_RESIDUE_PARENT[resName3];
      }
      if (isPolymer) {
        const resSeq = lineLen > 22 ? parseResSeq(pdbText, pos + 22, lineLen < 26 ? lineEnd : pos + 26) : NaN;
        if (!Number.isNaN(resSeq)) {
          const insCode = lineLen > 26 && pdbText.charCodeAt(pos + 26) > 32 ? pdbText.charAt(pos + 26) : "";
          if (resSeq !== lastResSeq || insCode !== lastInsCode) {
            lastResSeq = resSeq;
            lastInsCode = insCode;
            if (!resName3) {
              resName3 = lineLen > 17 ? trimUpperSlice(pdbText, pos + 17, lineLen < 20 ? lineEnd : pos + 20) : "";
            }
            const formatted3 = resName3.charAt(0).toUpperCase() + resName3.slice(1).toLowerCase();
            const resName1 = AMINO_ACID_3_TO_1[formatted3] || MODIFIED_RESIDUE_PARENT[resName3] || (resName3.length === 1 ? resName3 : "X");
            residues.push({ resSeq, insCode, resName3, resName1 });
          }
        }
      }
    }

    if (nl === -1) break;
    pos = nl + 1;
  }

  const sequence = residues.map(r => r.resName1).join("");
  return { sequence, residues };
}

export interface AlignmentResult {
  alignedPdb: string;
  alignedUniprot: string;
  score: number;
  identity: number;
  /** Maps PDB residue index in PdbChainExtraction.residues array -> 1-based UniProt position */
  pdbIndexToUniprotPosMap: Map<number, number>;
  /** Maps 1-based UniProt position -> PdbResidueItem */
  uniprotPosToPdbResidueMap: Map<number, PdbResidueItem>;
}

export const MAX_ALIGNMENT_LENGTH = 3000;

/**
 * Needleman-Wunsch Global Alignment with affine gap penalties.
 * Optimized with flat 1D Float32Array memory layout and length safety guard.
 */
export function alignNeedlemanWunsch(
  pdbExtraction: PdbChainExtraction,
  uniprotSequence: string,
  gapOpen = -10,
  gapExtend = -1
): AlignmentResult {
  const s1 = pdbExtraction.sequence;
  const s2 = uniprotSequence;
  const n = s1.length;
  const m = s2.length;

  if (n === 0 || m === 0) {
    return {
      alignedPdb: "",
      alignedUniprot: "",
      score: 0,
      identity: 0,
      pdbIndexToUniprotPosMap: new Map(),
      uniprotPosToPdbResidueMap: new Map()
    };
  }

  // Safety guard against massive sequences (e.g. Titin) causing OOM or event loop lockup
  if (n > MAX_ALIGNMENT_LENGTH || m > MAX_ALIGNMENT_LENGTH) {
    console.warn(`[Needleman-Wunsch Alignment Guard] Sequence size (${n}x${m}) exceeds max threshold (${MAX_ALIGNMENT_LENGTH}). Falling back to canonical structure.`);
    return {
      alignedPdb: "",
      alignedUniprot: "",
      score: 0,
      identity: 0,
      pdbIndexToUniprotPosMap: new Map(),
      uniprotPosToPdbResidueMap: new Map()
    };
  }

  // Rolling Float32Array score rows + compact 4-bit Uint8Array directional traceback matrix:
  // bits 0..1 = M predecessor (0: M, 1: X, 2: Y), bit 2 (4) = X->X, bit 3 (8) = Y->Y.
  const stride = m + 1;
  const totalCells = (n + 1) * stride;
  const NEG_INF = -1e9;

  const s1RowOffsets = new Uint16Array(n);
  for (let k = 0; k < n; k++) s1RowOffsets[k] = blosumIndexOf(s1, k) * BLOSUM62_SIZE;
  const s2Indices = new Uint8Array(m);
  for (let k = 0; k < m; k++) s2Indices[k] = blosumIndexOf(s2, k);

  let prevM = new Float32Array(stride);
  let prevX = new Float32Array(stride);
  let prevY = new Float32Array(stride);
  let currM = new Float32Array(stride);
  let currX = new Float32Array(stride);
  let currY = new Float32Array(stride);
  const trace = new Uint8Array(totalCells);

  prevM.fill(NEG_INF);
  prevX.fill(NEG_INF);
  prevY.fill(NEG_INF);
  prevM[0] = 0;

  for (let j = 1; j <= m; j++) {
    prevY[j] = gapOpen + j * gapExtend;
    if (j >= 2 && Math.abs(prevY[j] - (prevY[j - 1] + gapExtend)) < 1e-4) {
      trace[j] = 8;
    }
  }

  for (let i = 1; i <= n; i++) {
    const rowOffset = i * stride;
    const scoreRowOffset = s1RowOffsets[i - 1];

    // Explicitly reset column 0 every row so row 0's currM[0] === 0 never leaks after swap.
    currM[0] = NEG_INF;
    currX[0] = gapOpen + i * gapExtend;
    currY[0] = NEG_INF;
    if (i >= 2 && Math.abs(currX[0] - (prevX[0] + gapExtend)) < 1e-4) {
      trace[rowOffset] = 4;
    }

    for (let j = 1; j <= m; j++) {
      const matchScore = BLOSUM62_FLAT[scoreRowOffset + s2Indices[j - 1]];
      const diagM = prevM[j - 1];
      const diagX = prevX[j - 1];
      const diagY = prevY[j - 1];
      let bestDiag = diagM;
      if (diagX > bestDiag) bestDiag = diagX;
      if (diagY > bestDiag) bestDiag = diagY;
      const mVal = Math.fround(bestDiag + matchScore);
      currM[j] = mVal;

      const xOpen = prevM[j] + gapOpen + gapExtend;
      const xExt = prevX[j] + gapExtend;
      const xVal = Math.fround(xOpen >= xExt ? xOpen : xExt);
      currX[j] = xVal;

      const yOpen = currM[j - 1] + gapOpen + gapExtend;
      const yExt = currY[j - 1] + gapExtend;
      const yVal = Math.fround(yOpen >= yExt ? yOpen : yExt);
      currY[j] = yVal;

      const targetVal = mVal - matchScore;
      let flags = 0;
      if (Math.abs(targetVal - diagM) < 1e-4) {
        flags = 0;
      } else if (Math.abs(targetVal - diagX) < 1e-4) {
        flags = 1;
      } else {
        flags = 2;
      }
      if (Math.abs(xVal - xExt) < 1e-4) flags |= 4;
      if (Math.abs(yVal - yExt) < 1e-4) flags |= 8;
      trace[rowOffset + j] = flags;
    }

    let tmp = prevM; prevM = currM; currM = tmp;
    tmp = prevX; prevX = currX; currX = tmp;
    tmp = prevY; prevY = currY; currY = tmp;
  }

  // Traceback (strict '>' preserves terminal-state precedence M > X > Y)
  let i = n;
  let j = m;
  let state = 0; // 0: M, 1: X, 2: Y
  let maxScore = prevM[m];
  if (prevX[m] > maxScore) { maxScore = prevX[m]; state = 1; }
  if (prevY[m] > maxScore) { maxScore = prevY[m]; state = 2; }

  const align1Arr: string[] = [];
  const align2Arr: string[] = [];
  const pdbIndexToUniprot = new Map<number, number>();
  const uniprotToPdbResidue = new Map<number, PdbResidueItem>();

  let matches = 0;
  let alignedLength = 0;

  while (i > 0 || j > 0) {
    const flags = trace[i * stride + j];
    if (state === 0) {
      align1Arr.push(s1[i - 1]);
      align2Arr.push(s2[j - 1]);
      if (s1[i - 1] === s2[j - 1]) matches++;
      alignedLength++;

      pdbIndexToUniprot.set(i - 1, j);
      uniprotToPdbResidue.set(j, pdbExtraction.residues[i - 1]);

      state = flags & 3;
      i--;
      j--;
    } else if (state === 1) {
      align1Arr.push(s1[i - 1]);
      align2Arr.push("-");
      alignedLength++;

      state = (flags & 4) !== 0 ? 1 : 0;
      i--;
    } else {
      align1Arr.push("-");
      align2Arr.push(s2[j - 1]);
      alignedLength++;

      state = (flags & 8) !== 0 ? 2 : 0;
      j--;
    }
  }

  const alignedPdb = align1Arr.reverse().join("");
  const alignedUniprot = align2Arr.reverse().join("");
  const identity = alignedLength > 0 ? matches / alignedLength : 0;

  return {
    alignedPdb,
    alignedUniprot,
    score: maxScore,
    identity,
    pdbIndexToUniprotPosMap: pdbIndexToUniprot,
    uniprotPosToPdbResidueMap: uniprotToPdbResidue
  };
}

const SIFTS_TTL_MS = 60 * 60 * 1000;
const SIFTS_MAX_ENTRIES = 200;
const siftsEntryCache = new LRUCache<string, { entry: any | null }>({
  max: SIFTS_MAX_ENTRIES,
  ttl: SIFTS_TTL_MS
});
const siftsEntryFlights: SharedFlights<any | null | undefined> = new Map();
let siftsClearEpoch = 0;

/**
 * Clears memoised SIFTS entries and pending single-flight lookups, bumping the epoch so any
 * still-running request cannot repopulate the cache after settlement.
 */
export function clearSiftsEntryCache(): void {
  siftsClearEpoch++;
  siftsEntryCache.clear();
  siftsEntryFlights.clear();
}

defaultCacheRegistry.registerCache("siftsEntryCache", siftsEntryCache, { ttlDesc: "1h" });
defaultCacheRegistry.onClear(clearSiftsEntryCache);

/**
 * PDBe's UniProt mapping for one entry (`/mappings/uniprot/<pdb>`), memoised for an hour and
 * coalesced across concurrent callers.
 *
 * Resolving one entry asks for its chains and then each chain's mapping; without the memo and
 * single-flight map, a homomer launched one network round trip per chain for the same document.
 * A 404 is cached as `{ entry: null }`; transient HTTP errors, malformed payloads, and thrown
 * failures are not cached.
 */
async function fetchSiftsEntry(pdbId: string): Promise<any | null | undefined> {
  const key = pdbId.toLowerCase();
  const hit = siftsEntryCache.get(key);
  if (hit !== undefined) return hit.entry;
  return sharedFlight(siftsEntryFlights, key, async () => {
    const cached = siftsEntryCache.get(key);
    if (cached !== undefined) return cached.entry;
    const epoch = siftsClearEpoch;
    try {
      const res = await fetchWithRetry(`https://www.ebi.ac.uk/pdbe/api/mappings/uniprot/${key}`, { timeout: 3000 });
      if (res.status === 404) {
        if (epoch === siftsClearEpoch) {
          siftsEntryCache.set(key, { entry: null });
        }
        return null;
      }
      if (!res.ok) return undefined;
      const data: unknown = await res.json();
      if (
        typeof data !== "object" ||
        data === null ||
        Array.isArray(data) ||
        !Object.prototype.hasOwnProperty.call(data, key)
      ) {
        return undefined;
      }
      const entry: unknown = (data as Record<string, unknown>)[key];
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        return undefined;
      }
      if (epoch === siftsClearEpoch) {
        siftsEntryCache.set(key, { entry });
      }
      return entry;
    } catch (err: any) {
      console.warn(`[SIFTS Warning] SIFTS query failed for ${pdbId}:`, err?.message);
      return undefined;
    }
  });
}

/**
 * The chains of an entry that PDBe maps to this UniProt accession, with the UniProt range each
 * covers. `[]` when PDBe knows the entry and maps no chain to the accession (an ortholog's entry
 * is mapped to its own accession); null when the mapping could not be fetched.
 */
export async function querySiftsChains(
  pdbId: string,
  uniprotAccession: string
): Promise<Array<{ chainId: string; unpStart: number; unpEnd: number }> | null> {
  if (!pdbId || !/^[0-9][a-z0-9]{3}$/i.test(pdbId)) return null;
  const entry = await fetchSiftsEntry(pdbId);
  if (entry === undefined) return null;
  const mappings = entry?.UniProt?.[uniprotAccession]?.mappings;
  if (!Array.isArray(mappings)) return [];
  const byChain = new Map<string, { chainId: string; unpStart: number; unpEnd: number }>();
  for (const m of mappings) {
    const chainId = typeof m?.chain_id === "string" ? m.chain_id.trim().toUpperCase() : "";
    if (!chainId || typeof m.unp_start !== "number" || typeof m.unp_end !== "number") continue;
    const seen = byChain.get(chainId);
    byChain.set(chainId, seen
      ? { chainId, unpStart: Math.min(seen.unpStart, m.unp_start), unpEnd: Math.max(seen.unpEnd, m.unp_end) }
      : { chainId, unpStart: m.unp_start, unpEnd: m.unp_end });
  }
  return [...byChain.values()];
}

/**
 * Tier 1: Queries PDBe SIFTS API for authoritative residue-by-residue mappings.
 *
 * Only the requested accession's mapping is used. This used to fall back to the entry's FIRST
 * UniProt mapping when the accession was absent — for an ortholog's entry, or a complex's partner
 * chain, a mapping onto another protein's numbering, then accepted on a one-residue identity check.
 */
export async function querySiftsMapping(
  pdbId: string,
  chainId: string,
  uniprotAccession: string
): Promise<Map<number, { resSeq: number; insCode: string; resName: string }> | null> {
  if (!pdbId || !/^[0-9][a-z0-9]{3}$/i.test(pdbId) || pdbId.toUpperCase() === "1XYZ") {
    return null;
  }
  try {
    const pdbEntry = await fetchSiftsEntry(pdbId);
    if (!pdbEntry || !pdbEntry.UniProt) return null;

    const unpEntry = pdbEntry.UniProt[uniprotAccession] as any;
    if (!unpEntry || !Array.isArray(unpEntry.mappings)) return null;

    const targetChain = chainId.trim().toUpperCase();
    const mappingTable = new Map<number, { resSeq: number; insCode: string; resName: string }>();

    for (const m of unpEntry.mappings) {
      if (m.chain_id && m.chain_id.toUpperCase() === targetChain) {
        if (Array.isArray(m.unp_start) || typeof m.unp_start === "number") {
          // Check if per-residue mappings exist or segment mappings
          const startUnp = m.unp_start;
          const endUnp = m.unp_end;
          const startAuth = m.start?.author_residue_number ?? m.struct_start;
          const shift = startUnp - startAuth;

          // If individual residue mappings are present
          if (Array.isArray(m.residues)) {
            for (const r of m.residues) {
              if (r.unp_num && r.author_residue_number !== undefined) {
                mappingTable.set(r.unp_num, {
                  resSeq: r.author_residue_number,
                  insCode: r.author_insertion_code || "",
                  resName: r.chem_comp_id || ""
                });
              }
            }
          } else if (typeof startUnp === "number" && typeof endUnp === "number" && typeof startAuth === "number") {
            for (let u = startUnp; u <= endUnp; u++) {
              mappingTable.set(u, {
                resSeq: u - shift,
                insCode: "",
                resName: ""
              });
            }
          }
        }
      }
    }

    return mappingTable.size > 0 ? mappingTable : null;
  } catch (err: any) {
    console.warn(`[SIFTS Warning] SIFTS query failed for ${pdbId}:`, err.message);
    return null;
  }
}

export interface CoordinateResolutionResult {
  valid: boolean;
  source: "sifts" | "needleman_wunsch" | "alphafold_fallback";
  pdbText: string | null;
  mappedResSeq: number | null;
  /** Polymer residues with no UniProt position (tags, linkers, insertions), left out of `pdbText`. */
  unmappedResidues?: number;
  reason?: string;
}

/** The largest residue number the PDB format's four columns can hold. */
const MAX_PDB_RESSEQ = 9999;

const residueKey = (resSeq: number, insCode: string) => `${resSeq}|${insCode}`;

/**
 * 3-Tier Coordinate Alignment Resolution:
 * 1. Tier 1: PDBe SIFTS API
 * 2. Tier 2: Needleman-Wunsch sequence alignment (BLOSUM62)
 * 3. Strict Validation Gate: PDB_Residue(pos) === UniProt[pos - 1] === wt1Letter
 * 4. Tier 3: AlphaFold fallback if validation fails
 */
export async function resolvePdbCoordinatesDeterministically(params: {
  pdbId: string;
  chainId: string;
  rawPdbText: string;
  uniprotAccession: string;
  uniprotSequence: string;
  targetPos: number;
  expectedWt1: string;
}): Promise<CoordinateResolutionResult> {
  const {
    pdbId,
    chainId,
    rawPdbText,
    uniprotAccession,
    uniprotSequence,
    targetPos,
    expectedWt1
  } = params;

  const chainUpper = (chainId || "A").toUpperCase();
  const pdbExtraction = extractPdbChainSequence(rawPdbText, chainUpper);

  if (pdbExtraction.sequence.length === 0) {
    return {
      valid: false,
      source: "alphafold_fallback",
      pdbText: null,
      mappedResSeq: null,
      reason: `PDB ${pdbId} chain ${chainUpper} contains 0 ATOM residues.`
    };
  }

  // Tier 1: Try SIFTS API
  const siftsMap = await querySiftsMapping(pdbId, chainUpper, uniprotAccession);
  if (siftsMap && siftsMap.has(targetPos)) {
    const mapped = siftsMap.get(targetPos)!;
    // Find matching residue in extraction
    const targetRes = pdbExtraction.residues.find(
      r => r.resSeq === mapped.resSeq && (!mapped.insCode || r.insCode === mapped.insCode)
    );

    if (targetRes && targetRes.resName1.toUpperCase() === expectedWt1.toUpperCase()) {
      // Valid SIFTS mapping verified. Every residue takes its own UniProt number from the map, so a
      // mapping with several segments is numbered right on each of them, not only on the site's.
      const toUniprot = new Map<string, number>();
      for (const [unpPos, r] of siftsMap) toUniprot.set(residueKey(r.resSeq, r.insCode), unpPos);
      const renumbered = renumberChainToUniprot(rawPdbText, chainUpper, toUniprot);
      if (renumbered) {
        return {
          valid: true,
          source: "sifts",
          pdbText: renumbered.pdbText,
          mappedResSeq: targetPos,
          unmappedResidues: renumbered.unmappedResidues
        };
      }
    }
  }

  // Tier 2: Needleman-Wunsch Alignment Fallback
  const alignment = alignNeedlemanWunsch(pdbExtraction, uniprotSequence);
  const matchedPdbRes = alignment.uniprotPosToPdbResidueMap.get(targetPos);

  // Compute identity over the PDB domain length (handling partial structures)
  let pdbDomainMatches = 0;
  for (let idx = 0; idx < pdbExtraction.residues.length; idx++) {
    const unpPos = alignment.pdbIndexToUniprotPosMap.get(idx);
    if (unpPos !== undefined && unpPos >= 1 && unpPos <= uniprotSequence.length) {
      if (pdbExtraction.residues[idx].resName1.toUpperCase() === uniprotSequence[unpPos - 1].toUpperCase()) {
        pdbDomainMatches++;
      }
    }
  }
  const domainIdentity = pdbExtraction.residues.length > 0 ? pdbDomainMatches / pdbExtraction.residues.length : 0;

  if (
    matchedPdbRes &&
    matchedPdbRes.resName1.toUpperCase() === expectedWt1.toUpperCase() &&
    domainIdentity >= 0.85
  ) {
    // Valid Needleman-Wunsch alignment verified. Each aligned residue takes its own UniProt number.
    const toUniprot = new Map<string, number>();
    alignment.pdbIndexToUniprotPosMap.forEach((unpPos, idx) => {
      const r = pdbExtraction.residues[idx];
      if (r) toUniprot.set(residueKey(r.resSeq, r.insCode), unpPos);
    });
    const renumbered = renumberChainToUniprot(rawPdbText, chainUpper, toUniprot);
    if (renumbered) {
      return {
        valid: true,
        source: "needleman_wunsch",
        pdbText: renumbered.pdbText,
        mappedResSeq: targetPos,
        unmappedResidues: renumbered.unmappedResidues
      };
    }
  }

  // Tier 3: Validation Failed -> Reject and signal AlphaFold fallback
  const actualPdbRes = matchedPdbRes ? `${matchedPdbRes.resName1}${matchedPdbRes.resSeq}` : "missing in ATOM records";
  return {
    valid: false,
    source: "alphafold_fallback",
    pdbText: null,
    mappedResSeq: null,
    reason: `Residue at position ${targetPos} failed sequence validation in PDB ${pdbId} (expected ${expectedWt1}, found ${actualPdbRes}, alignment identity: ${(alignment.identity * 100).toFixed(1)}%).`
  };
}

/** Line slice `[pos, lineEnd)` with residue number `resSeq` and no insertion code (columns 23–27), preserving `\r`. */
function withResidueNumberSpan(
  pdbText: string,
  pos: number,
  lineEnd: number,
  hasCr: boolean,
  resSeq: number
): string {
  const lineLen = lineEnd - pos;
  const head = lineLen < 22 ? pdbText.slice(pos, lineEnd).padEnd(22) : pdbText.slice(pos, pos + 22);
  const tail = lineLen > 27 ? pdbText.slice(pos + 27, lineEnd) : "";
  return head + String(resSeq).padStart(4, " ") + " " + tail + (hasCr ? "\r" : "");
}

/**
 * Rewrites one chain into UniProt numbering, residue by residue, and drops every other chain.
 *
 * It replaced a single shift taken at the variant's position, which numbered a chain correctly only
 * on the site's own segment: past an insertion, a deletion or an engineered linker, every residue
 * carried a neighbour's UniProt number, and contacts, pockets and highlights there landed on the
 * wrong residues. A tag's residues also took UniProt numbers they do not have.
 *
 * - A polymer residue in `toUniprot` (keyed `resSeq|insCode`) takes its UniProt number.
 * - A polymer residue with no UniProt position (tag, linker, insertion) is left out, as a residue
 *   missing from the density would be; the count is returned. It is never given an invented number,
 *   and insertion codes are avoided because FoldX reads templates through this path.
 * - Waters are left out. A ligand or ion keeps its own number unless a mapped residue now carries
 *   it, in which case it moves to the first free number from 9000.
 *
 * Null when a UniProt number does not fit the PDB format's four columns.
 */
export function renumberChainToUniprot(
  pdbText: string,
  chainId: string,
  toUniprot: Map<string, number>
): { pdbText: string; unmappedResidues: number } | null {
  const chain = chainId.trim().toUpperCase();
  for (const unpPos of toUniprot.values()) {
    if (unpPos > MAX_PDB_RESSEQ) return null;
  }

  const hasSingleChain = chain.length === 1;
  const upperCode = hasSingleChain ? chain.charCodeAt(0) : -1;
  const lowerCode = hasSingleChain ? chain.toLowerCase().charCodeAt(0) : -1;
  const mappedNumbers = new Set<number>(toUniprot.values());
  const taken = new Set<number>(mappedNumbers);
  const len = pdbText.length;

  // Pass 1: numbers kept by ligands in the target chain (skipped for invalid multi/empty chain IDs).
  if (hasSingleChain) {
    for (let pos = 0; pos <= len; ) {
      const nl = pdbText.indexOf("\n", pos);
      const rawEnd = nl === -1 ? len : nl;
      const hasCr = rawEnd > pos && pdbText.charCodeAt(rawEnd - 1) === 13;
      const lineEnd = hasCr ? rawEnd - 1 : rawEnd;
      const lineLen = lineEnd - pos;

      if (startsWithHetatm(pdbText, pos, lineLen) && chainMatches(pdbText, pos, lineLen, upperCode, lowerCode)) {
        const resSeq = lineLen > 22 ? parseResSeq(pdbText, pos + 22, lineLen < 26 ? lineEnd : pos + 26) : NaN;
        if (!Number.isNaN(resSeq)) {
          const resName = lineLen > 17 ? trimUpperSlice(pdbText, pos + 17, lineLen < 20 ? lineEnd : pos + 20) : "";
          const insCode = lineLen > 26 && pdbText.charCodeAt(pos + 26) > 32 ? pdbText.charAt(pos + 26) : "";
          if (!WATER_RESIDUES.has(resName) && !MODIFIED_RESIDUE_PARENT[resName] && !toUniprot.has(residueKey(resSeq, insCode))) {
            taken.add(resSeq);
          }
        }
      }

      if (nl === -1) break;
      pos = nl + 1;
    }
  }

  // Pass 2: always run so metadata lines are preserved and dropped per-atom records removed.
  const unmapped = new Set<string>();
  const movedLigands = new Map<string, number>();
  let nextLigandNumber = 9000;
  const out: string[] = [];

  for (let pos = 0; pos <= len; ) {
    const nl = pdbText.indexOf("\n", pos);
    const rawEnd = nl === -1 ? len : nl;
    const hasCr = rawEnd > pos && pdbText.charCodeAt(rawEnd - 1) === 13;
    const lineEnd = hasCr ? rawEnd - 1 : rawEnd;
    const lineLen = lineEnd - pos;

    if (!isDroppedPerAtomRecord(pdbText, pos, lineLen)) {
      const isAtom = startsWithAtom(pdbText, pos, lineLen);
      const isHet = !isAtom && startsWithHetatm(pdbText, pos, lineLen);
      const isTer = !isAtom && !isHet && startsWithTer(pdbText, pos, lineLen);
      if (!isAtom && !isHet && !isTer) {
        out.push(pdbText.slice(pos, rawEnd));
      } else if (hasSingleChain && chainMatches(pdbText, pos, lineLen, upperCode, lowerCode)) {
        const resSeq = lineLen > 22 ? parseResSeq(pdbText, pos + 22, lineLen < 26 ? lineEnd : pos + 26) : NaN;
        if (!Number.isNaN(resSeq)) {
          const insCode = lineLen > 26 && pdbText.charCodeAt(pos + 26) > 32 ? pdbText.charAt(pos + 26) : "";
          const key = residueKey(resSeq, insCode);
          const unpPos = toUniprot.get(key);
          if (unpPos !== undefined) {
            out.push(withResidueNumberSpan(pdbText, pos, lineEnd, hasCr, unpPos));
          } else if (!isTer) {
            const resName = lineLen > 17 ? trimUpperSlice(pdbText, pos + 17, lineLen < 20 ? lineEnd : pos + 20) : "";
            if (isAtom || MODIFIED_RESIDUE_PARENT[resName]) {
              unmapped.add(key);
            } else if (!WATER_RESIDUES.has(resName)) {
              if (!mappedNumbers.has(resSeq)) {
                out.push(pdbText.slice(pos, rawEnd));
              } else {
                let moved = movedLigands.get(key);
                if (moved === undefined) {
                  while (taken.has(nextLigandNumber)) nextLigandNumber++;
                  if (nextLigandNumber <= MAX_PDB_RESSEQ) {
                    moved = nextLigandNumber;
                    taken.add(moved);
                    movedLigands.set(key, moved);
                  }
                }
                if (moved !== undefined) {
                  out.push(withResidueNumberSpan(pdbText, pos, lineEnd, hasCr, moved));
                }
              }
            }
          }
        }
      }
    }

    if (nl === -1) break;
    pos = nl + 1;
  }

  return { pdbText: out.join("\n"), unmappedResidues: unmapped.size };
}
