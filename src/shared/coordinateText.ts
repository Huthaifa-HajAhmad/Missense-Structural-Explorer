/**
 * coordinateText.ts — the few facts the 3D view reads straight out of a PDB text.
 *
 * Pure and dependency-free (`src/shared` may not import from outside itself), so the viewer, the
 * inspector and their tests read one implementation.
 *
 * WHAT THIS MODULE WILL NOT DO
 * ---------------------------
 * It never decides what the B-factor column MEANS from the numbers in it. The viewer used to: a
 * maximum B between 50 and 100 was taken to be AlphaFold pLDDT, and any "AF-" substring anywhere in
 * the file flagged an AlphaFold model. Crystal structures routinely carry temperature factors of
 * 50–100 Å², so a 2.6 Å entry was coloured and filtered as if its most mobile atoms were its most
 * confident ones. The meaning comes from provenance (which endpoint or engine produced the file);
 * this module only measures. The one exception is `plddtScale`, which reads the SCALE of a column
 * already known to hold pLDDT (the ESM Atlas writes 0–1, AlphaFold DB 0–100).
 */

export interface BFactorScan {
  /** Cα atoms read. */
  count: number;
  min: number | null;
  max: number | null;
  /** Quartile cuts of the Cα B-factors (25th, 50th, 75th percentile), or null when fewer than 4 atoms. */
  quartiles: [number, number, number] | null;
}

/**
 * Calls `visit` for each line of a PDB text with the line's position in `text`. It does not split the text
 * into an array of line strings first: a structure file has tens of thousands of lines. `end` is the
 * position just after the last character, before the "\n" or "\r\n". Return `false` to stop.
 */
export function eachLine(text: string, visit: (start: number, end: number) => boolean | void): void {
  let start = 0;
  while (start < text.length) {
    const newline = text.indexOf("\n", start);
    const stop = newline === -1 ? text.length : newline;
    const end = stop > start && text.charCodeAt(stop - 1) === 13 ? stop - 1 : stop;
    if (visit(start, end) === false) return;
    start = stop + 1;
  }
}

/** Columns `from` to `to` of one line. A short line gives less, never characters of the next line. */
function sliceCol(text: string, start: number, end: number, from: number, to: number): string {
  return start + from >= end ? "" : text.slice(start + from, Math.min(end, start + to));
}

function isAtomLine(text: string, start: number): boolean {
  return text.startsWith("ATOM  ", start) || text.startsWith("HETATM", start);
}

function atomName(text: string, start: number, end: number): string {
  return sliceCol(text, start, end, 12, 16).trim();
}

function resName(text: string, start: number, end: number): string {
  return sliceCol(text, start, end, 17, 20).trim().toUpperCase();
}

function chainId(text: string, start: number, end: number): string {
  return sliceCol(text, start, end, 21, 22).trim().toUpperCase();
}

function resSeq(text: string, start: number, end: number): number {
  return Number.parseInt(sliceCol(text, start, end, 22, 26).trim(), 10);
}

function bFactor(text: string, start: number, end: number): number {
  return Number.parseFloat(sliceCol(text, start, end, 60, 66).trim());
}

function quantile(sorted: number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** Cα B-factor distribution of the FIRST model in a PDB text. mmCIF is not scanned (returns count 0). */
export function scanBFactors(pdbText: string | null | undefined): BFactorScan {
  const empty: BFactorScan = { count: 0, min: null, max: null, quartiles: null };
  if (!pdbText) return empty;
  const values: number[] = [];
  eachLine(pdbText, (start, end) => {
    if (pdbText.startsWith("ENDMDL", start)) return false;
    if (!pdbText.startsWith("ATOM  ", start) || end - start < 66 || atomName(pdbText, start, end) !== "CA") return true;
    const b = bFactor(pdbText, start, end);
    if (Number.isFinite(b)) values.push(b);
    return true;
  });
  if (values.length === 0) return empty;
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    min: sorted[0],
    max: sorted[sorted.length - 1],
    quartiles: sorted.length >= 4 ? [quantile(sorted, 0.25), quantile(sorted, 0.5), quantile(sorted, 0.75)] : null,
  };
}

/**
 * The scale of a column already known to hold pLDDT.
 *
 * The ESM Atlas fold endpoint writes pLDDT as 0–1; AlphaFold DB and ESMFold2 write 0–100. Read with
 * the 50/70/90 bands, every Atlas model came out "very low" and the ≥ 70 filter removed all of it.
 */
export function plddtScale(scan: BFactorScan): 1 | 100 | null {
  if (scan.count === 0 || scan.max === null) return null;
  return scan.max <= 1.0 ? 1 : 100;
}

export interface ResidueAt {
  resName: string;
  chain: string;
  /** Cα B-factor of that residue, or null if the Cα is absent. */
  caBFactor: number | null;
}

/**
 * The residue a PDB text carries at an author residue number (first model, first chain that has it,
 * or `chain` when given). Used to check that the highlighted residue is the variant's residue: an
 * entry numbered differently from UniProt highlights some other amino acid at "position 116".
 */
export function readResidueAt(
  pdbText: string | null | undefined,
  position: number | null | undefined,
  chain?: string | null
): ResidueAt | null {
  if (!pdbText || position === null || position === undefined || !Number.isFinite(position)) return null;
  const wantChain = chain ? chain.toUpperCase() : null;
  let found: ResidueAt | null = null;
  eachLine(pdbText, (start, end) => {
    if (pdbText.startsWith("ENDMDL", start)) return false;
    if (!isAtomLine(pdbText, start) || end - start < 27) return true;
    if (resSeq(pdbText, start, end) !== position) return true;
    const lineChain = chainId(pdbText, start, end);
    if (wantChain && lineChain !== wantChain) return true;
    if (found && lineChain !== found.chain) return false;
    if (!found) found = { resName: resName(pdbText, start, end), chain: lineChain, caBFactor: null };
    if (atomName(pdbText, start, end) === "CA" && end - start >= 66) {
      const b = bFactor(pdbText, start, end);
      found.caBFactor = Number.isFinite(b) ? b : null;
      return false;
    }
    return true;
  });
  return found;
}

/**
 * Positive identification of an AlphaFold DB file from its own header records, or `null`.
 *
 * Only TITLE / HEADER / REMARK / COMPND lines are read, never atom records: the old `"AF-"` test
 * matched any file whose text contained those three characters. `null` means "not identified",
 * never "not AlphaFold".
 */
/**
 * Whether two structures are a wild-type/variant pair at `position`: the same chain, the same
 * residues in the same order, differing only at that position. It catches a paired wild type
 * left over from another variant's run before it is measured against this one.
 */
export function isSitePair(
  wildTypeText: string | null | undefined,
  variantText: string | null | undefined,
  position: number,
  chain?: string | null
): boolean {
  const residues = (text: string | null | undefined) => {
    const out: string[] = [];
    if (!text) return out;
    const wantChain = chain ? chain.toUpperCase() : null;
    eachLine(text, (start, end) => {
      if (text.startsWith("ENDMDL", start)) return false;
      // ATOM only: a calcium ion is a HETATM named "CA" too.
      if (!text.startsWith("ATOM  ", start) || atomName(text, start, end) !== "CA") return true;
      const lineChain = chainId(text, start, end);
      if (wantChain && lineChain !== wantChain) return true;
      out.push(`${lineChain}:${resSeq(text, start, end)}:${resName(text, start, end)}`);
      return true;
    });
    return out;
  };
  const wt = residues(wildTypeText);
  const mt = residues(variantText);
  if (wt.length === 0 || wt.length !== mt.length) return false;
  let siteSeen = false;
  for (let i = 0; i < wt.length; i++) {
    const [wChain, wSeq, wName] = wt[i].split(":");
    const [mChain, mSeq, mName] = mt[i].split(":");
    if (wChain !== mChain || wSeq !== mSeq) return false;
    if (Number(wSeq) === position) {
      siteSeen = true;
      continue;
    }
    if (wName !== mName) return false;
  }
  return siteSeen;
}

export function identifyAlphaFoldHeader(pdbText: string | null | undefined): { version: string | null } | null {
  if (!pdbText) return null;
  const head = pdbText.slice(0, 8000);
  let identified: { version: string | null } | null = null;
  eachLine(head, (start, end) => {
    if (head.startsWith("ATOM  ", start)) return false;
    const line = head.slice(start, end);
    if (!/^(TITLE |HEADER|REMARK|COMPND)/.test(line) || !/ALPHAFOLD/i.test(line)) return true;
    const version = /\bV(\d+(?:\.\d+)?)\b/i.exec(line);
    identified = { version: version ? `v${version[1]}` : null };
    return false;
  });
  return identified;
}

export interface CaTrace {
  residues: number[];
  /** Three-letter residue names, aligned with `residues`. */
  resNames: string[];
  /** x y z per residue. */
  coords: Float64Array;
  /** The Cα B-factor column; its meaning (pLDDT or temperature factor) comes from provenance, not from here. */
  bFactors: Float64Array;
}

/**
 * Cα positions of the first model and first chain of a PDB text, for distance work. Residues with an
 * insertion code or a repeated number are dropped rather than guessed, as in `indexStructureResidues`.
 */
export function readCaTrace(text: string | null | undefined): CaTrace {
  const rows = new Map<number, { resName: string; x: number; y: number; z: number; b: number }>();
  const ambiguous = new Set<number>();
  let chain: string | null = null;
  const pdb = text ?? "";
  eachLine(pdb, (start, end) => {
    if (pdb.startsWith("ENDMDL", start)) return false;
    if (!pdb.startsWith("ATOM  ", start) || end - start < 54 || atomName(pdb, start, end) !== "CA") return true;
    const lineChain = sliceCol(pdb, start, end, 21, 22);
    chain ??= lineChain;
    if (lineChain !== chain) return true;
    const position = resSeq(pdb, start, end);
    if (!Number.isInteger(position) || position < 1) return true;
    if (sliceCol(pdb, start, end, 26, 27).trim() || rows.has(position)) { ambiguous.add(position); return true; }
    const coordinate = (from: number) => Number.parseFloat(sliceCol(pdb, start, end, from, from + 8));
    rows.set(position, {
      resName: resName(pdb, start, end),
      x: coordinate(30), y: coordinate(38), z: coordinate(46),
      b: end - start >= 66 ? bFactor(pdb, start, end) : Number.NaN,
    });
    return true;
  });
  for (const position of ambiguous) rows.delete(position);
  const residues = [...rows.keys()].filter((r) => {
    const v = rows.get(r)!;
    return Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);
  }).sort((a, b) => a - b);
  const coords = new Float64Array(residues.length * 3);
  const bFactors = new Float64Array(residues.length);
  residues.forEach((r, i) => {
    const v = rows.get(r)!;
    coords[3 * i] = v.x; coords[3 * i + 1] = v.y; coords[3 * i + 2] = v.z;
    bFactors[i] = v.b;
  });
  return { residues, resNames: residues.map((r) => rows.get(r)!.resName), coords, bFactors };
}

/** First-model protein Cα atoms only. Ambiguous chains/insertion codes are never linked by number. */
export function indexStructureResidues(text: string | null): ReadonlyMap<number, ResidueAt> {
  const residues = new Map<number, ResidueAt>();
  const ambiguous = new Set<number>();
  const pdb = text ?? "";
  eachLine(pdb, (start, end) => {
    if (pdb.startsWith("ENDMDL", start)) return false;
    if (!pdb.startsWith("ATOM  ", start) || atomName(pdb, start, end) !== "CA") return true;
    const position = resSeq(pdb, start, end);
    if (!Number.isInteger(position) || position < 1) return true;
    const chain = chainId(pdb, start, end);
    const name = resName(pdb, start, end);
    const previous = residues.get(position);
    if (sliceCol(pdb, start, end, 26, 27).trim() || (previous && (previous.chain !== chain || previous.resName !== name))) ambiguous.add(position);
    if (!previous) {
      const b = bFactor(pdb, start, end);
      residues.set(position, { chain, resName: name, caBFactor: Number.isFinite(b) ? b : null });
    }
    return true;
  });
  for (const position of ambiguous) residues.delete(position);
  return residues;
}
