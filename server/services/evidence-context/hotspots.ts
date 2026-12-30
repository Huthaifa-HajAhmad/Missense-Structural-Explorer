/**
 * hotspots.ts — the server half of the Functional domains Hotspots view (src/shared/hotspotEvidence.ts).
 * It reads every hot-spot definition for one gene once, so the screen only renders.
 *
 * INVARIANTS
 * - One gnomAD read. ClinVar and gnomAD rows come from the cache the Landscape context uses
 *   (`fetchGeneMissenseRows`), so two views on one transcript cannot disagree after a ClinVar refresh.
 *   They are read on the run's transcript, the one the model's sequence is numbered on; gnomAD's
 *   gene-level canonical transcript can be another isoform (ABCG1: 666 residues against P45844's 678).
 * - The reference sets follow the pre-registered benchmark (scripts/hotspot_benchmark/thresholds.json):
 *   P = residues with a ClinVar P/LP missense of ≥1 star; N = residues with a gnomAD missense counted in
 *   either callset (AC > 0, no filter flag), excluding ClinVar P/LP and conflicting variants. The PER re-run
 *   uses the paper's own sets instead (every ClinVar P/LP; every counted gnomAD missense).
 * - Numbering is checked, not assumed: the reference residue of every ClinVar and gnomAD HGVSp record is
 *   compared with the model's sequence. One mismatch withholds the 3D reading and unverified PER regions.
 * - The 3D statistic runs in the worker pool; a 2,000-permutation run must not block the event loop.
 * - A failed source is a state on its own rung; the response is never an all-or-nothing error. A degraded
 *   answer is not cached (a retry must be able to repair it); the two expensive computations, the 3D
 *   statistic and the accessibility run, are memoized on their inputs instead, so a CSpec outage does not
 *   make every request redo them.
 */
import { createHash } from "node:crypto";
import { LRUCache } from "lru-cache";
import { fetchWithRetry } from "../infra/http-client.ts";
import { memo } from "../infra/memo.ts";
import { fetchGeneMissenseRows, missenseResidue } from "../prediction/landscape-context.ts";
import { fetchRegionalConstraint } from "../prediction/regional-constraint.ts";
import { classifyClinvar } from "../../../src/shared/clinvarClassification.ts";
import { loadCspecPm1 } from "./cspec.ts";
import { loadPerRegions } from "./perRegions.ts";
import { fetchAlphafoldPdb, getResolvedAlphafoldVersion } from "../structure/structure-fetcher.ts";
import { readCaTrace } from "../../../src/shared/coordinateText.ts";
import { perBurden } from "../../../src/shared/perBurden.ts";
import { AMINO_ACID_3_TO_1 } from "../../../src/shared/aminoAcids.ts";
import { runSpatialClusteringInWorker } from "../stability/biophysics-pool.ts";
import { executeSasaAll } from "../structure/sasa-runner.ts";
import type { HotspotContext } from "../../../src/shared/hotspotEvidence.ts";

/** AlphaFold DB's published "confident" pLDDT band; the benchmark's structure rule. */
const PLDDT_CONFIDENT = 70;
const cache = new LRUCache<string, Promise<HotspotContext>>({ max: 100, ttl: 24 * 60 * 60 * 1000 });
/**
 * The two expensive computations below are memoized on their inputs (`infra/memo.ts`), so a CSpec outage does
 * not make every request redo them. A failure is never remembered.
 */
const memoized = memo;

const AA3 = (three: string) => AMINO_ACID_3_TO_1[three.toUpperCase()] ?? null;
const refOf = (hgvsp: unknown) => (typeof hgvsp === "string" ? AA3(hgvsp.slice(2, 5)) : null);
const onTranscript = (row: any, rowsTranscript: string | null) =>
  !rowsTranscript || !row?.transcript_id || String(row.transcript_id).split(".")[0] === rowsTranscript.split(".")[0];
const counted = (side: { ac?: number; filters?: string[] } | null | undefined) => !!side && (side.ac ?? 0) > 0 && (side.filters ?? []).length === 0;
const round1 = (v: number) => Math.round(v * 10) / 10;

export interface ReferenceSets {
  /** Reference residue (one letter) at each position named by any ClinVar or gnomAD HGVSp, for the numbering check. */
  refAt: Map<number, string>;
  /** ClinVar germline P/LP missense per residue, with the best review status and the changes seen. */
  plp: Map<number, { n: number; maxStars: number | null; changes: string[] }>;
  blb: Map<number, number>;
  /** P/LP residues with at least one review star: the benchmark's P set for the 3D reading. */
  plpStarred: Set<number>;
  /** gnomAD missense per residue: distinct variants, and those counted (AC > 0, no filter flag, either callset). */
  gn: Map<number, { variants: number; pass: number }>;
  /** Every counted gnomAD missense residue: the PER paper's population set. */
  populationAll: Set<number>;
  /** Counted gnomAD residues excluding ClinVar P/LP and conflicting variants: the benchmark's N set. */
  neutral: Set<number>;
}

/**
 * The residue sets every rung reads, from the raw ClinVar and gnomAD rows on the transcript they were read on.
 * Pure, so each rule (which transcript, which classification, what counts as observed) is tested directly.
 * `null` rows (a failed read) give empty sets; the caller reports the failure, never these empties.
 */
export function referenceSets(clinvarRows: any[] | null, gnomadRows: any[] | null, rowsTranscript: string | null): ReferenceSets {
  const refAt = new Map<number, string>();
  const plp = new Map<number, { n: number; maxStars: number | null; changes: string[] }>();
  const blb = new Map<number, number>();
  const plpStarred = new Set<number>();
  const excludeIds = new Set<string>();
  for (const r of clinvarRows ?? []) {
    if (!onTranscript(r, rowsTranscript)) continue;
    const pos = missenseResidue(r.hgvsp);
    if (pos === null) continue;
    const ref = refOf(r.hgvsp);
    if (ref) refAt.set(pos, ref);
    const cls = classifyClinvar(r.clinical_significance);
    const stars = typeof r.gold_stars === "number" ? r.gold_stars : null;
    if (cls === "plp" || /conflicting/i.test(String(r.clinical_significance ?? ""))) excludeIds.add(r.variant_id);
    if (cls === "plp") {
      const cur = plp.get(pos) ?? { n: 0, maxStars: null, changes: [] };
      cur.n++;
      cur.maxStars = stars === null ? cur.maxStars : Math.max(cur.maxStars ?? 0, stars);
      if (!cur.changes.includes(r.hgvsp)) cur.changes.push(r.hgvsp);
      plp.set(pos, cur);
      if ((stars ?? 0) >= 1) plpStarred.add(pos);
    } else if (cls === "blb") blb.set(pos, (blb.get(pos) ?? 0) + 1);
  }
  const gn = new Map<number, { variants: number; pass: number }>();
  const populationAll = new Set<number>();
  const neutral = new Set<number>();
  for (const r of gnomadRows ?? []) {
    if (!onTranscript(r, rowsTranscript) || r.consequence !== "missense_variant") continue;
    const pos = missenseResidue(r.hgvsp);
    if (pos === null) continue;
    const ref = refOf(r.hgvsp);
    if (ref) refAt.set(pos, ref);
    const any = (r.exome?.ac ?? 0) + (r.genome?.ac ?? 0) > 0;
    const pass = counted(r.exome) || counted(r.genome);
    if (!any) continue;
    const cur = gn.get(pos) ?? { variants: 0, pass: 0 };
    cur.variants++;
    if (pass) cur.pass++;
    gn.set(pos, cur);
    if (pass) {
      populationAll.add(pos);
      if (!excludeIds.has(r.variant_id)) neutral.add(pos);
    }
  }
  return { refAt, plp, blb, plpStarred, gn, populationAll, neutral };
}

/**
 * Do the reference residues named by ClinVar and gnomAD HGVSp records sit at the same numbers in the model?
 * One mismatch means the two numberings are not the same protein, and every position-dependent rung is withheld.
 */
export function checkNumbering(refAt: ReadonlyMap<number, string>, modelSeq: ReadonlyMap<number, string> | null): HotspotContext["numbering"] {
  if (!modelSeq) return { status: "unchecked", checked: 0, mismatches: 0 };
  let mismatches = 0;
  for (const [pos, ref] of refAt) if (modelSeq.get(pos) !== ref) mismatches++;
  return { status: mismatches ? "mismatch" : "verified", checked: refAt.size, mismatches };
}

/** Relative accessibility of the residues asked for, from the burial reading's own tool, on chain A of the model. */
async function measureAccessibility(pdb: string, residues: readonly number[], pdbSha1: string): Promise<HotspotContext["accessibility"]> {
  const run = await memoized("sasa", { pdb: pdbSha1 }, () => executeSasaAll(pdb, "A"), (r) => r.status === "success")
    .catch((e: Error) => ({ status: "error" as const, message: e.message }));
  if (run.status === "error") return { status: "unavailable", reason: `The accessibility run failed: ${run.message}`, values: [] };
  const want = new Set(residues);
  return { status: "ok", reason: null, values: run.residues.filter((x) => want.has(x.resId)).map((x): [number, number] => [x.resId, x.rsa]) };
}

/**
 * `fetchAlphafoldPdb` returns null both when AlphaFold DB has no model and when it could not be reached.
 * Only the prediction API's 404 is absence; anything else is a provider failure, never "no model"
 * (SOD1 read "AlphaFold DB serves no model" while the host was refusing connections).
 */
async function alphafoldAbsent(uniprotId: string): Promise<boolean> {
  const res = await fetchWithRetry(`https://alphafold.ebi.ac.uk/api/prediction/${encodeURIComponent(uniprotId)}`,
    { headers: { Accept: "application/json" }, timeout: 15000 }, 1, 500).catch(() => null);
  if (!res) return false;
  await res.body?.cancel();
  return res.status === 404;
}

const readUniprot = (query: Record<string, unknown>): string | null =>
  typeof query.uniprot === "string" && /^[A-Z0-9]{6,10}$/.test(query.uniprot) ? query.uniprot : null;
const readTranscript = (query: Record<string, unknown>): string | null =>
  typeof query.transcript === "string" && /^ENST\d+(\.\d+)?$/.test(query.transcript) ? query.transcript : null;

export function hotspotContextKey(gene: string, query: Record<string, unknown>): string {
  return `${gene.toUpperCase()}::${readUniprot(query) ?? ""}::${readTranscript(query) ?? ""}`;
}

/** Whether the assembled answer for this key is already in the cache, without starting a build.
 * The route's limiter accepts a request that would be served from the cache: a read that costs no
 * build can sit outside the per-minute budget the expensive builds need. */
export function isHotspotContextCached(gene: string, query: Record<string, unknown>): boolean {
  return cache.has(hotspotContextKey(gene, query));
}

export function loadHotspotContext(gene: string, query: Record<string, unknown>): Promise<HotspotContext> {
  const key = hotspotContextKey(gene, query);
  const hit = cache.get(key);
  if (hit) return hit;
  // The response names the gene as requested: the client checks identity against its own symbol.
  const value = build(gene.toUpperCase(), readUniprot(query), readTranscript(query)).then((v) => ({ ...v, gene }));
  cache.set(key, value);
  // A degraded answer is not kept: a retry (the view's Retry button, or the next visit) must be able to repair a
  // transient CSpec, AlphaFold, ClinVar or gnomAD failure, not replay it for the TTL. The expensive parts (the
  // 3D statistic, the accessibility run) are memoized on their inputs above, so repairing one rung does not
  // redo them.
  void value.then((v) => { if (v.errors.length > 0 || v.distribution.status !== "ok") cache.delete(key); }, () => cache.delete(key));
  return value;
}

async function build(gene: string, uniprotId: string | null, transcript: string | null): Promise<HotspotContext> {
  const errors: string[] = [];
  const [[clinvarRes, gnomadRes, rowsTranscript, constraint, constraintError], cspec, pdb] = await Promise.all([
    fetchGeneMissenseRows(gene, transcript).then(async ([cv, gn]) => {
      // Every rung reads residues on the rows' transcript (checked against the model below), so the regional
      // intervals must be projected onto that same transcript. Start the regional lookup as soon as the rows
      // settle instead of waiting behind CSpec or AlphaFold.
      const tx = (cv.status === "fulfilled" ? cv.value?.transcript_id : null)
        ?? (gn.status === "fulfilled" ? gn.value?.transcript_id : null) ?? null;
      let err: string | null = null;
      const reg = await fetchRegionalConstraint(gene, tx ?? transcript).catch((e: Error) => {
        err = `Regional constraint: ${e.message}`;
        return null;
      });
      return [cv, gn, tx, reg, err] as const;
    }),
    loadCspecPm1(gene),
    uniprotId ? fetchAlphafoldPdb(uniprotId).catch(() => null) : Promise.resolve(null),
  ]);
  if (cspec.status === "error") errors.push(`ClinGen CSpec: ${cspec.reason}`);

  // ── Variant rows, on the transcript they were read on (the run's, unless gnomAD does not know it) ──
  const clinvarRows = clinvarRes.status === "fulfilled" && clinvarRes.value ? clinvarRes.value.clinvar_variants ?? [] : null;
  const gnomadRows = gnomadRes.status === "fulfilled" && gnomadRes.value ? gnomadRes.value.variants ?? [] : null;
  if (!clinvarRows) errors.push("ClinVar (via gnomAD) could not be read.");
  const axis = rowsTranscript ?? transcript;
  if (constraintError) errors.push(constraintError);
  else if (constraint?.sourceFailed && constraint.reason) errors.push(constraint.reason);
  if (!gnomadRows) errors.push("gnomAD could not be read.");

  const { refAt, plp, blb, plpStarred, gn, populationAll, neutral } = referenceSets(clinvarRows, gnomadRows, rowsTranscript);

  // ── Model and numbering ──
  const trace = pdb ? readCaTrace(pdb) : null;
  const modelSeq = trace ? new Map(trace.residues.map((r, i) => [r, AA3(trace.resNames[i]) ?? "X"])) : null;
  const numbering = checkNumbering(refAt, modelSeq);
  const mismatches = numbering.mismatches;
  // The length the window grid is built over must be the protein's length, not the last observed
  // variant's residue: gnomAD names no protein end, so without a model there is no verified length.
  // The distribution axis is likewise never invented from a variant position.
  const modelLength = trace ? Math.max(...trace.residues) : 0;

  // ── C: published PER, verified against this protein's residues ──
  // The bundle is read from disk: a missing or corrupt file is a failed source on its own rung, never a
  // rejected request (the route would otherwise return 502 for every rung because one table is absent).
  let per: ReturnType<typeof loadPerRegions> | null = null;
  try { per = loadPerRegions(gene); } catch (error) {
    errors.push(`Published regions: ${error instanceof Error ? error.message : "the bundled table could not be read"}`);
  }
  // The 2019 residues must be this protein's residues at the same numbers, read off the model.
  const perPublished: HotspotContext["perPublished"] = per ? {
    status: per.regions.length ? "ok" : "none", reason: null,
    regions: per.regions.map((g) => {
      let mismatched = 0;
      let checked = 0;
      for (let i = 0; i < g.sequence.length; i++) {
        const ours = modelSeq?.get(g.start + i);
        if (!ours) continue;
        checked++;
        if (ours !== g.sequence[i]) mismatched++;
      }
      return { analysis: g.analysis, family: g.family, tag: g.tag, start: g.start, end: g.end, adjP: g.adjP,
        verified: checked > 0 && checked === g.sequence.length && mismatched === 0, mismatches: mismatched, checked };
    }),
  } : { status: "unavailable", reason: "The bundled published-region table could not be read, so no published region was checked.", regions: [] };

  // ── D: the PER test on today's data ──
  const rowsRead = clinvarRows !== null && gnomadRows !== null;
  const patientAll = new Set(plp.keys());
  // The window grid needs a verified protein length. Without a model the last variant residue would
  // stand in for it: that crops both sets, under-corrects the Bonferroni (fewer tests) and conceals
  // every residue past the last observed variant — so the test is not run at all.
  const rerun = modelLength > 0 && numbering.status !== "mismatch" ? perBurden(patientAll, populationAll, modelLength) : null;
  const perRerun: HotspotContext["perRerun"] = numbering.status === "mismatch"
    // The test's axis is the model's length while its residues are positions on the rows' transcript.
    // On a mismatch those two disagree, so the windows would be drawn on the wrong axis; the 3D reading is
    // withheld for the same reason.
    ? { status: "numbering-mismatch", reason: `${mismatches} of ${refAt.size} ClinVar/gnomAD residue${refAt.size === 1 ? "" : "s"} ${mismatches === 1 ? "differs" : "differ"} from the model's sequence at the same number, so the enrichment test was not run on this axis.`, length: modelLength, windows: 0, patientResidues: 0, populationResidues: 0, regions: [], best: null }
    : !rowsRead
      ? { status: "unavailable", reason: "ClinVar or gnomAD could not be read.", length: modelLength, windows: 0, patientResidues: 0, populationResidues: 0, regions: [], best: null }
      : rerun === null
        ? { status: "unavailable", reason: "No model was read, so the protein's length is not verified (the last observed variant is not its end); the windows would be built on a truncated axis and the enrichment test was not run.", length: 0, windows: 0, patientResidues: 0, populationResidues: 0, regions: [], best: null }
        : patientAll.size < 2
          ? { status: "too-few", reason: `${patientAll.size} residue${patientAll.size === 1 ? "" : "s"} with a ClinVar P/LP missense: too few to test enrichment.`, length: modelLength, windows: rerun.windows, patientResidues: rerun.patientResidues, populationResidues: rerun.populationResidues, regions: [], best: null }
          : rerun.windows === 0
            ? { status: "too-few", reason: `The model spans ${modelLength} residues, too short to hold one 9-residue window; there is nothing to test.`, length: modelLength, windows: rerun.windows, patientResidues: rerun.patientResidues, populationResidues: rerun.populationResidues, regions: [], best: null }
            : { status: "ok", reason: null, length: modelLength, windows: rerun.windows, patientResidues: rerun.patientResidues, populationResidues: rerun.populationResidues, regions: rerun.regions,
                best: rerun.best ? { start: rerun.best.start, end: rerun.best.end, patient: rerun.best.patient, population: rerun.best.population, p: rerun.best.p, adjP: rerun.best.adjP } : null };

  // ── B: regional intervals on the protein axis ──
  const regional: HotspotContext["regional"] = constraint
    ? { status: constraint.status, reason: constraint.reason,
        regions: (constraint.regions ?? []).map((g) => ({ start: g.start, end: g.end, oe: g.oe, pValue: g.pValue })) }
    : { status: "unavailable", reason: "The regional constraint context could not be read.", regions: [] };

  // ── Accessibility of the P/LP residues, in parallel with the 3D statistic ──
  const pdbSha1 = pdb ? createHash("sha1").update(pdb).digest("hex") : null;
  const accessibilityRun: Promise<HotspotContext["accessibility"]> | null = pdb && trace && pdbSha1 && numbering.status !== "mismatch"
    ? measureAccessibility(pdb, [...plp.keys()], pdbSha1)
    : null;

  // ── E: 3D proximity ──
  const version = uniprotId ? getResolvedAlphafoldVersion(uniprotId) ?? null : null;
  const model = trace && uniprotId ? { entryId: `AF-${uniprotId}-F1`, version, url: `https://alphafold.ebi.ac.uk/entry/${uniprotId}` } : null;
  const spatialBase = {
    model, structureResidues: trace?.residues.length ?? 0, confidentResidues: 0, pathogenicResidues: 0, neutralResidues: 0, permutations: 0,
    univariate: null, bivariate: null, thresholdA: null, selfCheck: null, scores: [] as Array<[number, number]>,
    trace: trace ? { residues: trace.residues, coords: Array.from(trace.coords, round1), plddt: Array.from(trace.bFactors, round1) } : null,
  };
  let spatial: HotspotContext["spatial"];
  if (!uniprotId) {
    spatial = { ...spatialBase, status: "no-model", reason: "No UniProt accession, so no model was read." };
  } else if (!trace) {
    if (await alphafoldAbsent(uniprotId)) {
      spatial = { ...spatialBase, status: "no-model", reason: "AlphaFold DB serves no model for this protein (none exist above 2,700 residues), so there is no structure to measure." };
    } else {
      errors.push("AlphaFold DB model could not be read.");
      spatial = { ...spatialBase, status: "error", reason: "The AlphaFold DB model could not be read, so this is not an absence of a model. Re-run the analysis to try again." };
    }
  } else if (numbering.status === "mismatch") {
    spatial = { ...spatialBase, status: "numbering-mismatch", reason: `${mismatches} of ${refAt.size} ClinVar/gnomAD reference residues differ from the model's sequence at the same number, so 3D positions cannot be trusted.` };
  } else {
    const residues: number[] = [];
    const coords: number[] = [];
    for (let i = 0; i < trace.residues.length; i++) {
      if (trace.bFactors[i] >= PLDDT_CONFIDENT) {
        residues.push(trace.residues[i]);
        coords.push(trace.coords[3 * i], trace.coords[3 * i + 1], trace.coords[3 * i + 2]);
      }
    }
    const P = [...plpStarred];
    const N = [...neutral];
    const inModel = new Set(residues);
    const counts = { confidentResidues: residues.length, pathogenicResidues: P.filter((r) => inModel.has(r)).length, neutralResidues: N.filter((r) => inModel.has(r)).length };
    // Check the published method's minimum here, where the counts are, instead of inferring it from a null
    // return: `spatialClustering` also returns null for a degenerate distance grid, and telling a protein
    // with plenty of variants that it has too few is a false statement about its data.
    const enough = counts.pathogenicResidues >= 3 && counts.neutralResidues >= 3;
    const r = rowsRead && enough ? await memoized("spatial", { pdb: pdbSha1, plddt: PLDDT_CONFIDENT, pathogenic: P, neutral: N }, () => runSpatialClusteringInWorker({ residues, coords, pathogenic: P, neutral: N })).catch((e: Error) => { errors.push(`3D reading: ${e.message}`); return undefined; }) : undefined;
    if (!rowsRead) spatial = { ...spatialBase, ...counts, status: "error", reason: "ClinVar or gnomAD could not be read." };
    else if (!enough) spatial = { ...spatialBase, ...counts, status: "too-few", reason: `${counts.pathogenicResidues} P/LP and ${counts.neutralResidues} gnomAD-only residues in the confident model (pLDDT ≥ ${PLDDT_CONFIDENT}); the published method needs at least 3 of each.` };
    else if (r === undefined) spatial = { ...spatialBase, ...counts, status: "error", reason: "The 3D computation failed." };
    else if (r === null) spatial = { ...spatialBase, ...counts, status: "error", reason: "The distance grid is degenerate (no usable bin), so the clustering test could not run on this model. This is not a statement about the protein." };
    else {
      const common = { ...spatialBase, ...counts, permutations: r.permutations, univariate: r.univariate, bivariate: r.bivariate, thresholdA: r.threshold };
      spatial = r.clustered
        ? { ...common, status: "ok", reason: null, selfCheck: r.selfCheck, scores: r.scores.map(([k, v]) => [k, Math.round(v * 1000) / 1000]) }
        : { ...common, status: "not-clustered", reason: "Not shown: pathogenic residues are not significantly clustered in 3D on this model, the pre-registered condition for the score." };
    }
  }

  const accessibility: HotspotContext["accessibility"] = accessibilityRun ? await accessibilityRun
    : numbering.status === "mismatch" ? { status: "numbering-mismatch", reason: "The ClinVar/gnomAD residue numbers do not match the model, so accessibility is not read at those numbers.", values: [] }
    : spatial.status === "no-model" ? { status: "no-model", reason: "There is no model, so accessibility was not measured.", values: [] }
    : { status: "unavailable", reason: "The model could not be read, so accessibility was not measured.", values: [] };
  // A run that failed makes the answer degraded: it is not cached, so the next read can repair it.
  if (accessibilityRun && accessibility.status === "unavailable") errors.push(`Accessibility: ${accessibility.reason}`);

  return {
    gene, status: "ready", uniprotId, transcript: axis,
    clinvarSource: "ClinVar germline classifications via the gnomAD browser API (GRCh38)",
    numbering,
    distribution: {
      status: rowsRead ? "ok" : "unavailable", reason: rowsRead ? null : "ClinVar or gnomAD could not be read.",
      plp: [...plp].map(([pos, v]) => ({ pos, ...v })).sort((a, b) => a.pos - b.pos),
      blb: [...blb].map(([pos, n]) => ({ pos, n })).sort((a, b) => a.pos - b.pos),
      gnomad: [...gn].map(([pos, v]) => ({ pos, ...v })).sort((a, b) => a.pos - b.pos),
      length: modelLength || null,
    },
    cspec, perPublished, perRerun, regional, spatial, errors, accessibility,
  };
}
