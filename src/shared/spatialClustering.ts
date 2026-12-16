/**
 * spatialClustering.ts — the 3D proximity reading of Sivley et al. 2018 (AJHG, PMID 29455857), one
 * implementation for the server, the Hotspots subtab and the pre-registered benchmark
 * (`scripts/hotspot_benchmark`, decision in doc/HOTSPOT_3D_DECISION.md), so what was benchmarked is
 * what ships.
 *
 *   • Clustering gate. Univariate K: are the pathogenic residues closer together than random residue
 *     sets of the same structure? Bivariate D(t) = K_P(t) − K_N(t): are they closer together than the
 *     population residues, under label permutation of the pooled positions? Each curve is compared with
 *     its permutation median by the Simpson area between them; p is two-tailed, (k + 1) / (n + 1).
 *   • PathProx. At the distance t where the bivariate Z-score is largest, a residue's score is the
 *     share of pathogenic residues within t of it minus the share of population residues within t of
 *     it, with the residue's own entries left out of both sets.
 *
 * INVARIANTS
 * - Every parameter is an argument; the defaults below are the pre-registered ones and nothing else
 *   picks a number. The deviations from the paper (2,000 permutations, a 40-step grid, one protein so
 *   no cross-protein FDR, an AlphaFold model, residues rather than variants) are recorded with the
 *   result, so a screen can state them.
 * - Seeded: the same input gives the same p-values on every machine.
 * - Pure and dependency-free (`src/shared` imports nothing outside itself).
 */

export const SPATIAL_DEFAULTS = { permutations: 2000, steps: 40, seed: 20261028 } as const;

export interface SpatialInput {
  /** Residue numbers of the structure, in the order of `coords`. */
  residues: readonly number[];
  /** Cα coordinates, x y z per residue (length 3 × residues). */
  coords: ArrayLike<number>;
  /** Residues carrying ≥1 pathogenic variant. Numbers absent from `residues` are ignored. */
  pathogenic: readonly number[];
  /** Residues carrying ≥1 population (neutral reference) variant. A residue may be in both sets. */
  neutral: readonly number[];
  permutations?: number;
  steps?: number;
  seed?: number;
}

export interface ClusteringTest {
  /** Simpson area between the observed curve and the permutation median; positive = clustered. */
  area: number;
  p: number;
}

export interface SpatialResult {
  structureResidues: number;
  pathogenicResidues: number;
  neutralResidues: number;
  permutations: number;
  univariate: ClusteringTest;
  bivariate: ClusteringTest;
  /** Both tests p < 0.05 with a positive area (the pre-registered gate). */
  clustered: boolean;
  /** PathProx distance in Å (the bivariate grid point with the largest Z-score), or null when not computable. */
  threshold: number | null;
  /** PathProx score per structure residue, leave-residue-out; null when either set is empty after leaving out. */
  scores: Map<number, number | null>;
}

/** mulberry32: small, fast, seedable. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(a: Int32Array, rand: () => number): void {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const t = a[i];
    a[i] = a[j];
    a[j] = t;
  }
}

/** The paper's range: minimum observed distance to half the maximum (to the maximum when min > max / 2). */
function grid(distances: Float64Array, steps: number): number[] | null {
  if (!distances.length) return null;
  let lo = Infinity;
  let hi = -Infinity;
  for (const d of distances) {
    if (d < lo) lo = d;
    if (d > hi) hi = d;
  }
  const top = lo < hi / 2 ? hi / 2 : hi;
  if (!(top > lo)) return null;
  return Array.from({ length: steps + 1 }, (_, s) => lo + ((top - lo) * s) / steps);
}

/** Bin of a distance on the grid: the first grid point >= d, or -1 beyond the grid. */
function binOf(d: number, g: number[]): number {
  if (d > g[g.length - 1]) return -1;
  let lo = 0;
  let hi = g.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (g[mid] >= d) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

function writeCumulative(counts: Int32Array, pairs: number, out: Float64Array, outOffset: number): void {
  let run = 0;
  for (let i = 0; i < counts.length; i++) {
    run += counts[i];
    out[outOffset + i] = pairs > 0 ? run / pairs : 0;
  }
}

function writeCumulativeDiff(
  cp: Int32Array,
  pairsP: number,
  cn: Int32Array,
  pairsN: number,
  out: Float64Array,
  outOffset: number
): void {
  let runP = 0;
  let runN = 0;
  for (let i = 0; i < cp.length; i++) {
    runP += cp[i];
    runN += cn[i];
    const kp = pairsP > 0 ? runP / pairsP : 0;
    const kn = pairsN > 0 ? runN / pairsN : 0;
    out[outOffset + i] = kp - kn;
  }
}

function simpson(ys: ArrayLike<number>, h: number): number {
  let n = ys.length;
  if (n < 3) return 0;
  if (n % 2 === 0) n -= 1;
  let s = ys[0] + ys[n - 1];
  for (let i = 1; i < n - 1; i++) s += (i % 2 ? 4 : 2) * ys[i];
  return (h / 3) * s;
}

function medianSorted(values: Float64Array, scratch: Float64Array): number {
  scratch.set(values);
  scratch.sort();
  const m = scratch.length >> 1;
  return scratch.length % 2 ? scratch[m] : (scratch[m - 1] + scratch[m]) / 2;
}

function twoTailed(obs: number, nulls: Float64Array): number {
  let lo = 0;
  let hi = 0;
  for (let i = 0; i < nulls.length; i++) {
    const v = nulls[i];
    if (v <= obs) lo++;
    if (v >= obs) hi++;
  }
  return Math.min(1, (2 * (Math.min(lo, hi) + 1)) / (nulls.length + 1));
}

/** Observed vs permuted K curves -> Simpson-area test. `flatCurves` holds `permutations * len` values. */
function areaTest(
  observed: Float64Array,
  flatCurves: Float64Array,
  permutations: number,
  h: number
): { test: ClusteringTest; med: Float64Array } {
  const len = observed.length;
  const med = new Float64Array(len);
  const column = new Float64Array(permutations);
  const sortScratch = new Float64Array(permutations);
  for (let s = 0; s < len; s++) {
    for (let p = 0; p < permutations; p++) column[p] = flatCurves[p * len + s];
    med[s] = medianSorted(column, sortScratch);
  }
  const diffScratch = new Float64Array(len);
  const nulls = new Float64Array(permutations);
  for (let p = 0; p < permutations; p++) {
    const base = p * len;
    for (let s = 0; s < len; s++) diffScratch[s] = flatCurves[base + s] - med[s];
    nulls[p] = simpson(diffScratch, h);
  }
  for (let s = 0; s < len; s++) diffScratch[s] = observed[s] - med[s];
  const obs = simpson(diffScratch, h);
  return { test: { area: obs, p: twoTailed(obs, nulls) }, med };
}

export function spatialClustering(input: SpatialInput): SpatialResult | null {
  const permutations = input.permutations ?? SPATIAL_DEFAULTS.permutations;
  const steps = input.steps ?? SPATIAL_DEFAULTS.steps;
  const rand = rng(input.seed ?? SPATIAL_DEFAULTS.seed);
  const n = input.residues.length;
  const index = new Map(input.residues.map((r, i) => [r, i]));
  const P = [...new Set(input.pathogenic)].filter((r) => index.has(r)).map((r) => index.get(r)!);
  const N = [...new Set(input.neutral)].filter((r) => index.has(r)).map((r) => index.get(r)!);
  // Sivley 2018 needed >=3 pathogenic positions; fewer cannot form a distance distribution.
  if (P.length < 3 || N.length < 3) return null;

  const D = new Float32Array(n * n);
  const c = input.coords;
  for (let i = 0; i < n; i++) {
    const xi = c[3 * i];
    const yi = c[3 * i + 1];
    const zi = c[3 * i + 2];
    for (let j = i + 1; j < n; j++) {
      const d = Math.hypot(xi - c[3 * j], yi - c[3 * j + 1], zi - c[3 * j + 2]);
      D[i * n + j] = d;
      D[j * n + i] = d;
    }
  }

  // ── Univariate: P against random residue sets of the same size ──
  const pLen = P.length;
  const pPairs = new Float64Array((pLen * (pLen - 1)) / 2);
  for (let a = 0, k = 0; a < pLen; a++) {
    const paBase = P[a] * n;
    for (let b = a + 1; b < pLen; b++) pPairs[k++] = D[paBase + P[b]];
  }
  const ug = grid(pPairs, steps);
  if (!ug) return null;
  const uGridLen = ug.length;
  const uh = ug[1] - ug[0];
  const uBins = new Int16Array(n * n);
  uBins.fill(-1);
  const uTotalPairsBin = new Int32Array(uGridLen);
  const uDeg = new Int32Array(n * uGridLen);
  for (let i = 0; i < n; i++) {
    const row = i * n;
    const degRow = i * uGridLen;
    for (let j = i + 1; j < n; j++) {
      const bin = binOf(D[row + j], ug);
      uBins[row + j] = bin;
      uBins[j * n + i] = bin;
      if (bin >= 0) {
        uTotalPairsBin[bin]++;
        uDeg[degRow + bin]++;
        uDeg[j * uGridLen + bin]++;
      }
    }
  }

  const uUseComplement = pLen > n - pLen;
  const uCounts = new Int32Array(uGridLen);
  const uDegSum = new Int32Array(uGridLen);
  const pairsU = (pLen * (pLen - 1)) / 2;

  const fillUnivariateCurve = (set: ArrayLike<number>, start: number, end: number, out: Float64Array, outOffset: number) => {
    uCounts.fill(0);
    if (!uUseComplement) {
      for (let a = start; a < end; a++) {
        const u = set[a];
        const row = u * n;
        for (let b = a + 1; b < end; b++) {
          const bin = uBins[row + set[b]];
          if (bin >= 0) uCounts[bin]++;
        }
      }
    } else {
      // Complement count when |P| > |V \ P|: exact integer inclusion-exclusion.
      uDegSum.fill(0);
      const compStart = end === n ? 0 : end;
      const compEnd = end === n ? start : n;
      for (let a = compStart; a < compEnd; a++) {
        const u = set[a];
        const row = u * n;
        const degRow = u * uGridLen;
        for (let s = 0; s < uGridLen; s++) uDegSum[s] += uDeg[degRow + s];
        for (let b = a + 1; b < compEnd; b++) {
          const bin = uBins[row + set[b]];
          if (bin >= 0) uCounts[bin]++;
        }
      }
      for (let s = 0; s < uGridLen; s++) {
        uCounts[s] = uTotalPairsBin[s] + uCounts[s] - uDegSum[s];
      }
    }
    writeCumulative(uCounts, pairsU, out, outOffset);
  };

  const all = Int32Array.from({ length: n }, (_, i) => i);
  const uFlatCurves = new Float64Array(permutations * uGridLen);
  for (let p = 0; p < permutations; p++) {
    shuffle(all, rand);
    // Use direct pair count when complement wouldn't use the contiguous prefix without extra copy.
    uCounts.fill(0);
    if (!uUseComplement) {
      for (let a = 0; a < pLen; a++) {
        const row = all[a] * n;
        for (let b = a + 1; b < pLen; b++) {
          const bin = uBins[row + all[b]];
          if (bin >= 0) uCounts[bin]++;
        }
      }
    } else {
      uDegSum.fill(0);
      for (let a = pLen; a < n; a++) {
        const u = all[a];
        const row = u * n;
        const degRow = u * uGridLen;
        for (let s = 0; s < uGridLen; s++) uDegSum[s] += uDeg[degRow + s];
        for (let b = a + 1; b < n; b++) {
          const bin = uBins[row + all[b]];
          if (bin >= 0) uCounts[bin]++;
        }
      }
      for (let s = 0; s < uGridLen; s++) uCounts[s] = uTotalPairsBin[s] + uCounts[s] - uDegSum[s];
    }
    writeCumulative(uCounts, pairsU, uFlatCurves, p * uGridLen);
  }
  const uObs = new Float64Array(uGridLen);
  if (uUseComplement) {
    // Observed P array only has pLen elements, so count directly cleanly in O(|P|^2).
    uCounts.fill(0);
    for (let a = 0; a < pLen; a++) {
      const row = P[a] * n;
      for (let b = a + 1; b < pLen; b++) {
        const bin = uBins[row + P[b]];
        if (bin >= 0) uCounts[bin]++;
      }
    }
    writeCumulative(uCounts, pairsU, uObs, 0);
  } else {
    fillUnivariateCurve(P, 0, pLen, uObs, 0);
  }
  const univariate = areaTest(uObs, uFlatCurves, permutations, uh).test;

  // ── Bivariate: K_P - K_N under label permutation of the pooled positions ──
  const nLen = N.length;
  const pool = Int32Array.from([...P, ...N]);
  const m = pool.length;
  const pooled = new Float64Array((m * (m - 1)) / 2);
  for (let a = 0, k = 0; a < m; a++) {
    const base = pool[a] * n;
    for (let b = a + 1; b < m; b++) pooled[k++] = D[base + pool[b]];
  }
  const bg = grid(pooled, steps);
  if (!bg) return null;
  const bGridLen = bg.length;
  const bh = bg[1] - bg[0];
  const bMat = new Int16Array(m * m);
  bMat.fill(-1);
  const bTotalPairsBin = new Int32Array(bGridLen);
  const bDeg = new Int32Array(m * bGridLen);
  for (let a = 0, k = 0; a < m; a++) {
    const aRow = a * m;
    const aDeg = a * bGridLen;
    for (let b = a + 1; b < m; b++, k++) {
      const bin = binOf(pooled[k], bg);
      bMat[aRow + b] = bin;
      bMat[b * m + a] = bin;
      if (bin >= 0) {
        bTotalPairsBin[bin]++;
        bDeg[aDeg + bin]++;
        bDeg[b * bGridLen + bin]++;
      }
    }
  }

  const pairsP = (pLen * (pLen - 1)) / 2;
  const pairsN = (nLen * (nLen - 1)) / 2;
  const cp = new Int32Array(bGridLen);
  const cn = new Int32Array(bGridLen);
  const bDegSum = new Int32Array(bGridLen);
  const countSmallOnOrder = pLen <= nLen;

  const evalBivariateOnOrder = (ord: ArrayLike<number>, out: Float64Array, outOffset: number) => {
    bDegSum.fill(0);
    if (countSmallOnOrder) {
      cp.fill(0);
      for (let i = 0; i < pLen; i++) {
        const u = ord[i];
        const row = u * m;
        const degRow = u * bGridLen;
        for (let s = 0; s < bGridLen; s++) bDegSum[s] += bDeg[degRow + s];
        for (let j = i + 1; j < pLen; j++) {
          const bin = bMat[row + ord[j]];
          if (bin >= 0) cp[bin]++;
        }
      }
      for (let s = 0; s < bGridLen; s++) {
        cn[s] = bTotalPairsBin[s] + cp[s] - bDegSum[s];
      }
    } else {
      cn.fill(0);
      for (let i = pLen; i < m; i++) {
        const u = ord[i];
        const row = u * m;
        const degRow = u * bGridLen;
        for (let s = 0; s < bGridLen; s++) bDegSum[s] += bDeg[degRow + s];
        for (let j = i + 1; j < m; j++) {
          const bin = bMat[row + ord[j]];
          if (bin >= 0) cn[bin]++;
        }
      }
      for (let s = 0; s < bGridLen; s++) {
        cp[s] = bTotalPairsBin[s] + cn[s] - bDegSum[s];
      }
    }
    writeCumulativeDiff(cp, pairsP, cn, pairsN, out, outOffset);
  };

  // In pooled order [0..m-1], the original label assignment has indices 0..pLen-1 in P and pLen..m-1 in N.
  const order = Int32Array.from({ length: m }, (_, i) => i);
  const dObs = new Float64Array(bGridLen);
  evalBivariateOnOrder(order, dObs, 0);

  const bFlatCurves = new Float64Array(permutations * bGridLen);
  for (let p = 0; p < permutations; p++) {
    shuffle(order, rand);
    // After shuffling `order`, assigning `isP[order[a]] = labels[a]` puts `order[0..pLen-1]` in P
    // and `order[pLen..m-1]` in N identically while preserving the exact RNG sequence on `order`.
    evalBivariateOnOrder(order, bFlatCurves, p * bGridLen);
  }
  const bivariate = areaTest(dObs, bFlatCurves, permutations, bh).test;

  // PathProx t: the grid point with the largest bivariate Z-score.
  let threshold: number | null = null;
  let best = -Infinity;
  for (let s = 0; s < bGridLen; s++) {
    let mean = 0;
    for (let p = 0; p < permutations; p++) mean += bFlatCurves[p * bGridLen + s];
    mean /= permutations;
    let v = 0;
    for (let p = 0; p < permutations; p++) v += (bFlatCurves[p * bGridLen + s] - mean) ** 2;
    const sd = Math.sqrt(v / Math.max(1, permutations - 1));
    if (!(sd > 0)) continue;
    const z = (dObs[s] - mean) / sd;
    if (z > best) {
      best = z;
      threshold = bg[s];
    }
  }

  const scores = new Map<number, number | null>();
  for (let i = 0; i < n; i++) {
    if (threshold === null) {
      scores.set(input.residues[i], null);
      continue;
    }
    let pn = 0;
    let pk = 0;
    let nn = 0;
    let nk = 0;
    for (const j of P) if (j !== i) { pn++; if (D[i * n + j] <= threshold) pk++; }
    for (const j of N) if (j !== i) { nn++; if (D[i * n + j] <= threshold) nk++; }
    scores.set(input.residues[i], pn && nn ? pk / pn - nk / nn : null);
  }

  return {
    structureResidues: n,
    pathogenicResidues: P.length,
    neutralResidues: N.length,
    permutations,
    univariate,
    bivariate,
    clustered: univariate.p < 0.05 && univariate.area > 0 && bivariate.p < 0.05 && bivariate.area > 0,
    threshold,
    scores,
  };
}
