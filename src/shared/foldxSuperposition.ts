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
import { getKabschTransform, transpose3x3 } from "./geometry3.ts";
import { LOCAL_STRUCTURAL_WINDOW } from "./thresholds/constants.ts";
import { clashSteps } from "./foldxSuperposition/clashes.ts";
import { calculateLocalSidechainRmsd } from "./foldxSuperposition/contacts.ts";
import { measureFitDeviations, secondaryMetrics, selectFitPairs, siteChain, structuralDiffWindow } from "./foldxSuperposition/metrics.ts";
import { matchCaPairs, parseSteps, transformSteps } from "./foldxSuperposition/pdb.ts";

export type { Displacement, PartnerChange, StructureAtom } from "./foldxSuperposition/pdb.ts";
export { matchCaPairs, parseAtomsFromPdb, transformMutantPdb } from "./foldxSuperposition/pdb.ts";
export { calculateClashes, getVdwRadius } from "./foldxSuperposition/clashes.ts";
export {
  calculateChi1Deviation,
  calculateChi1Dihedral,
  calculateContacts,
  calculateHBonds,
  calculateLocalSidechainRmsd,
  calculateResidueSasa
} from "./foldxSuperposition/contacts.ts";
export {
  measureFitDeviations,
  secondaryMetrics,
  selectFitPairs,
  siteChain,
  structuralDiffWindow
} from "./foldxSuperposition/metrics.ts";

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
