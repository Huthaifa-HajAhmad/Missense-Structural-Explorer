/**
 * server/services/external-api/ppi.ts — partners, mapped binding sites and the binding energy change
 * for one variant (the Interfaces & PPI tab).
 *
 * Two requests, because they cost very different amounts:
 *   • `analyzePpiBinding`  — lookups only: STRING's physical and functional networks, UniProt's
 *     curated partners (SUBUNIT, IntAct) with IntAct's methods and studies, and mapped interaction
 *     sites. Solved-structure interfaces are read once, by the assembly service (`multimer.ts`).
 *   • `analyzeBindingShift` — DDMut-PPI on a WILD-TYPE complex: a solved one where the residue is at
 *     the interface, else (no solved complex at all) a Boltz-2 model of the assembly's chains.
 *
 * Also replaced (doc/INTERFACES_AUDIT.md): STRING cut to its functional top five, so curated partners
 * read "not in STRING's top five" and STRING was never asked about them; IntAct "experiments" shown as
 * replication when they were assay versions in one screen; a predicted wild type when eight solved
 * complexes existed; the binding change blocked until the variant model succeeded.
 *
 * DEFECTS THIS REPLACED (doc/INTERACTIONS_TAB_REVIEW.md)
 *   • DDMut-PPI was handed the Multimer tab's complex as its wild type. That complex carries the
 *     variant on chain A, so the substitution was applied to a residue already substituted.
 *   • The DDMut-PPI value was classed "Interface disruptive" at ≥ 1.0. DDMut-PPI reports reduced
 *     affinity as ΔΔG ≤ 0 (Zhou et al., NAR 2024), so a strongly weakening prediction read as
 *     "Surface neutral". Its authors publish no cut-points; the classes are gone and the sign
 *     convention travels with the value.
 *   • An "OpenBind-0 (Tier 1)" path ran only when the client sent a mutant PDB, which it never did.
 *   • Curated interface residues dropped every `Region` and `Site` feature and then required words
 *     such as "interface" or "subunit", so "Interaction with UBA3" (NAE1 331–344 and 211) was
 *     reported as "no residue-level interface annotation". Ranges were reduced to their start and
 *     the list was capped at five.
 */
import { CONFIG } from "../../config.ts";
import { anySignal } from "../../utils.ts";
import { fetchStringPartnerLists } from "./string.ts";
import { fetchUniprotFeatures, fetchUniprotSequence } from "./uniprot.ts";
import { fetchPdbeInterfaces, observedFor } from "./pdbe-interfaces.ts";
import { fetchEntryExperiment, fetchPdbFormat, locateResidue } from "./pdbe-entries.ts";
import { fetchIntactEvidence } from "./intact.ts";
import { runBoltz2Multimer } from "./japanfold-client.ts";
import { evaluateDdmutPpi } from "../stability/ddmut-ppi.ts";
import { analyzeMultimerStructure, failureSentence } from "../structure/multimer.ts";
import { parseMutationParam } from "../../utils/mutation.ts";
import type {
  IntactEvidence,
  PpiBindingData,
  PpiBindingShift,
  PpiCuratedInteraction,
  PpiInteractionSite,
  PpiLookupStatus,
} from "../../../src/shared/contracts.ts";
import { MAX_MODELLED_CHAINS } from "../../../src/shared/multimerAssembly.ts";

export type PpiBindingAffinityResult = PpiBindingData;
export type { PpiLookupStatus };

/** UniProt feature types that can map a contact with another protein. */
const SITE_TYPES = new Set(["Region", "Site", "Binding site", "Motif"]);

/**
 * "Interaction with UBA3", "Interaction with UBA3 and NEDD8", "Necessary for interaction with X",
 * "Dimer interface". Ligand binding sites ("ATP", "Zn(2+)") name no protein and are not read.
 */
const INTERACTION_NOTE = /\binteraction with\b|\b(?:dimer|subunit|oligomer|homodimer|heterodimer) interface\b|\binterface with\b/i;

function partnersNamed(description: string): string[] {
  const m = /\b(?:interaction|interface) with\s+(.+)$/i.exec(description);
  if (!m) return [];
  const out: string[] = [];
  for (const t of m[1].matchAll(/\b[A-Z][A-Z0-9]{1,9}(?:-[A-Z0-9]{1,4})?\b/g)) {
    if (!/[A-Z0-9]/.test(t[0].slice(1))) continue;
    if (!out.includes(t[0])) out.push(t[0]);
  }
  return out;
}

export function readInteractionSites(
  features: Array<{ type: string; description?: string; start: number; end: number }>,
  position: number | null
): PpiInteractionSite[] {
  return features
    .filter(f => SITE_TYPES.has(f.type) && f.start > 0 && f.end >= f.start && INTERACTION_NOTE.test(f.description ?? ""))
    .map(f => ({
      type: f.type,
      start: f.start,
      end: f.end,
      description: f.description ?? f.type,
      partners: partnersNamed(f.description ?? ""),
      containsVariant: position !== null && position >= f.start && position <= f.end,
    }))
    .sort((a, b) => a.start - b.start);
}

function raceAgainstSignal<T>(
  promise: Promise<T>,
  lookupSignal: AbortSignal | undefined,
  callerSignal: AbortSignal | undefined,
  onDeadline: () => T
): Promise<T> {
  if (callerSignal?.aborted) {
    return Promise.reject(callerSignal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  if (lookupSignal?.aborted) {
    return Promise.resolve(onDeadline());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      lookupSignal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (callerSignal?.aborted) {
        reject(callerSignal.reason ?? new DOMException("Aborted", "AbortError"));
      } else {
        resolve(onDeadline());
      }
    };
    lookupSignal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      }
    );
  });
}

export async function analyzePpiBinding(
  gene: string,
  variant: string,
  uniprotId?: string,
  signal?: AbortSignal
): Promise<PpiBindingAffinityResult> {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  const parsed = parseMutationParam(variant);
  const position = parsed?.posNum && parsed.posNum > 0 ? parsed.posNum : null;

  // Single timer owner (`deadlineController`): aborts underlying STRING/IntAct sockets at `budgetMs`
  // and settles `raceAgainstSignal` (for shared UniProt fills and stalled bodies) without per-task timers.
  // `deadlineAt` is also passed to `fetchWithRetry` so it avoids starting doomed retries past the budget.
  const budgetMs = CONFIG.timeouts.ppiLookupBudgetMs;
  const deadlineAt = Date.now() + budgetMs;
  const deadlineController = new AbortController();
  const deadlineTimer = setTimeout(() => {
    deadlineController.abort(new DOMException(`PPI lookup budget of ${budgetMs}ms exceeded`, "TimeoutError"));
  }, budgetMs);
  const lookupSignal = anySignal([signal, deadlineController.signal]);

  const stringTask = raceAgainstSignal(
    fetchStringPartnerLists(gene, {
      signal: lookupSignal,
      deadlineAt,
      cappedByCaller: true,
    }),
    lookupSignal,
    signal,
    () => null
  ).catch((err: any) => {
    if (signal?.aborted) throw err;
    console.warn(`[PPI Service] STRING lookup threw for ${gene}:`, err?.message);
    return null;
  });

  const uniprotTask = (async () => {
    if (!uniprotId) return { status: "skipped" as PpiLookupStatus, features: null };
    try {
      // Deliberately omit `signal` from `fetchUniprotFeatures`: `getCachedOrFetch` shares
      // one in-flight fill across concurrent callers, so a single client disconnect must not
      // abort another caller's fill. Instead, race the caller's signal and server deadline here.
      const features = await raceAgainstSignal(
        fetchUniprotFeatures(uniprotId),
        lookupSignal,
        signal,
        () => null
      );
      return { status: (features ? "ok" : "failed") as PpiLookupStatus, features };
    } catch (err: any) {
      if (signal?.aborted) throw err;
      console.warn(`[PPI Service] UniProt features failed for ${uniprotId}:`, err?.message);
      return { status: "failed" as PpiLookupStatus, features: null };
    }
  })();

  const intactTask = (async (): Promise<{ status: PpiLookupStatus; byPartner: Map<string, IntactEvidence> }> => {
    if (!uniprotId) return { status: "skipped", byPartner: new Map() };
    const r = await raceAgainstSignal(
      fetchIntactEvidence(uniprotId, {
        signal: lookupSignal,
        deadlineAt,
        cappedByCaller: true,
      }),
      lookupSignal,
      signal,
      () => ({ status: "failed" as const, byPartner: new Map<string, IntactEvidence>() })
    );
    return { status: r.status === "ok" ? "ok" : "failed", byPartner: r.byPartner };
  })();

  let lists: Awaited<typeof stringTask>;
  let uniprotRes: Awaited<typeof uniprotTask>;
  let intactRes: Awaited<typeof intactTask>;
  try {
    [lists, uniprotRes, intactRes] = await Promise.all([stringTask, uniprotTask, intactTask]);
  } finally {
    clearTimeout(deadlineTimer);
  }
  const f = uniprotRes.features;
  const curated: PpiCuratedInteraction[] = (f?.interactionPartners ?? []).map(p => ({
    accession: p.accession,
    gene: p.gene,
    experiments: p.experiments,
    evidence: intactRes.byPartner.get(p.accession.toUpperCase().replace(/-\d+$/, "")) ?? null,
    ...(p.organismDiffer ? { organismDiffer: true } : {}),
  }));

  return {
    status: "success",
    gene,
    variant,
    uniprotId,
    position,
    // The legacy field keeps the functional top five for older readers.
    stringPartners: (lists?.functional ?? []).slice(0, 5),
    string: lists ? { physical: lists.physical, functional: lists.functional, limit: lists.limit, minScore: lists.minScore } : undefined,
    stringVersion: lists?.version ?? null,
    subunitComment: f?.subunitComment ?? null,
    curatedInteractions: curated,
    interactionSites: f ? readInteractionSites(f.features ?? [], position) : [],
    sequenceLength: f?.sequenceLength ?? null,
    lookups: {
      stringPartners: lists?.functional ? "ok" : "failed",
      stringPhysical: lists?.physical ? "ok" : "failed",
      intact: intactRes.status,
      uniprot: uniprotRes.status,
    },
  };
}

export interface BindingShiftChain {
  id: string;
  accession: string;
  gene?: string | null;
}

const DDMUT_PPI = "DDMut-PPI";
/** Solved entries tried, best resolution first, before giving up on an experimental wild type. */
const MAX_ENTRIES_TRIED = 4;

type Experimental =
  | { kind: "found"; pdbText: string; pdbId: string; chain: string; authorResidue: number; method: string | null; resolution: number | null; partners: Array<{ accession: string; name: string }> }
  | { kind: "not-interfacial"; reason: string }
  | { kind: "unverified"; reason: string }
  | { kind: "none"; reason: string }
  /** PDBe or RCSB gave no answer, so whether a solved wild type exists is unknown. Never modelled. */
  | { kind: "failed"; reason: string };

/**
 * The solved complex to score on: an entry in which the variant residue is at the interface with a
 * biological partner (construct tags excluded), observed, carrying the reference residue, and
 * available in PDB format. Best resolution first.
 */
async function experimentalWildType(uniprotId: string, position: number, wtLetter: string, signal?: AbortSignal): Promise<Experimental> {
  const lookup = await fetchPdbeInterfaces(uniprotId, signal);
  if (lookup.status !== "ok") {
    // `none` is PDBe's 404 for the protein, a real absence, and the Boltz-2 model is the documented
    // answer to it. `error` is PDBe not answering: nothing is known, so nothing is modelled either.
    return lookup.status === "none"
      ? { kind: "none", reason: "No solved complex of this protein is in the PDB." }
      : { kind: "failed", reason: `Solved complexes could not be read from PDBe. ${lookup.reason ?? ""}`.trim() };
  }
  /**
   * A fibril, crystal-packing contact or short peptide fragment is not a native binding complex: none
   * is a DDMut-PPI wild type. Telling the first two apart needs RCSB's entry reading, and when that
   * gave no answer EVERY entry arrives without a `context`, so the filter below cannot exclude one.
   * The coverage and peptide checks already refuse on their own outage; this one did not, so an RCSB
   * outage put DDMut-PPI on whatever the entry really is and labelled the result `experimental`.
   */
  if (lookup.entryKinds === "failed") {
    return {
      kind: "failed",
      reason: "RCSB could not say which of the solved entries are amyloid fibrils or crystal-packing contacts, so none of them can be accepted as a native binding complex.",
    };
  }
  const biological = lookup.partners
    .filter(p => !p.artefact && p.context !== "fibril" && p.context !== "crystal" && p.context !== "peptide")
    .map(p => ({ p, view: observedFor(p, uniprotId, position, lookup.coverage) }));
  const hits = biological.filter(x => x.view.variantAtInterface);
  if (!hits.length) {
    const complexes = new Set(biological.flatMap(x => x.p.pdbEntries)).size;
    // Entries without coordinates for the residue say nothing about it (ABCG1 Gly358: in none of 5).
    const modelling = new Set(biological.flatMap(x => x.view.modelledEntries ?? x.p.pdbEntries)).size;
    const any = (n: number) => (n === 1 ? "the one solved complex" : `any of the ${n} solved complexes`);
    // "That model it" is a measured denominator only when PDBe's coverage answered; without it `modelling` is every entry of the pair.
    const covered = lookup.coverage !== null;
    return biological.length
      ? {
          kind: "not-interfacial",
          reason: covered && modelling === 0
            ? `The residue is not modelled in ${any(complexes)}, so there is no solved wild type to score on.`
            : `The residue is not at the interface in ${any(modelling)}${covered ? " that model it" : " (PDBe could not say which of them model it)"}, so no binding change is estimated.`,
        }
      : {
          kind: "none",
          reason: lookup.partners.some(p => (p.context === "fibril" || p.context === "crystal" || p.context === "peptide") && !p.artefact)
            ? "The only interfaces in solved structures are amyloid fibril stacking, crystal-packing contacts, short peptide fragments or non-biological partners, and none is a whole-protein binding complex."
            : "Only construct partners (fusion or crystallisation tags) are in the solved structures.",
        };
  }
  const rawEntries = [...new Set(hits.flatMap(x => x.view.variantEntries))];
  // When PDBe coverage is unavailable, missing the query length, or omits an entry, short peptide
  // fragments cannot be ruled out (advisor sign-off Finding #6): keep only entries verified against
  // a known query length, or refuse scoring.
  const entries = lookup.peptideChecked
    ? rawEntries
    : lookup.coverage && (lookup.coverage.length ?? 0) > 0
      ? rawEntries.filter(id => (lookup.coverage!.entries.get(id)?.length ?? 0) > 0)
      : [];
  if (!entries.length) {
    // Coverage that ANSWERED and does not verify the span is `unverified` ("Not measured" on the
    // panel); coverage that did not answer at all is an outage, and was being shown as the same thing.
    return lookup.coverage === null
      ? {
          kind: "failed",
          reason: "PDBe residue coverage could not be read, so short peptide fragments could not be ruled out before estimating ΔΔG_bind.",
        }
      : {
          kind: "unverified",
          reason: "PDBe residue coverage did not verify the query chain span for these entries, so short peptide fragments could not be ruled out before estimating ΔΔG_bind.",
        };
  }
  /**
   * The entry readings. Each of them answers "this entry does not hold it" with null and "I gave no
   * answer" with a throw, so an outage ends the search as `failed` instead of being counted as one
   * more entry that could not be used.
   */
  let withExp: Array<{ id: string; exp: Awaited<ReturnType<typeof fetchEntryExperiment>> }>;
  try {
    withExp = await Promise.all(entries.map(async id => ({ id, exp: await fetchEntryExperiment(id, signal) })));
  } catch (err: any) {
    if (signal?.aborted || err?.name === "AbortError") throw err;
    return { kind: "failed", reason: `The solved entries could not be read: ${err?.message ?? err}` };
  }
  withExp.sort((a, b) => (a.exp?.resolution ?? 99) - (b.exp?.resolution ?? 99));

  const tried = withExp.slice(0, MAX_ENTRIES_TRIED);
  const locateAbort = new AbortController();
  const locateSignal = anySignal([signal, locateAbort.signal]);
  const locateTasks = tried.map(({ id }) =>
    locateResidue(id, uniprotId, position, locateSignal).then(
      (loc) => ({ ok: true as const, loc }),
      (err: any) => ({ ok: false as const, err }),
    ),
  );
  try {
    for (let i = 0; i < tried.length; i++) {
      const { id, exp } = tried[i];
      const settled = await locateTasks[i];
      if (!settled.ok) {
        if (signal?.aborted || settled.err?.name === "AbortError") throw settled.err;
        return { kind: "failed", reason: `PDB ${id.toUpperCase()} could not be read: ${settled.err?.message ?? settled.err}` };
      }
      const loc = settled.loc;
      // Only an entry that HOLDS the residue, with this reference letter, is worth downloading.
      if (!loc || loc.residueLetter !== wtLetter.toUpperCase()) continue;
      let pdbText: string | null = null;
      try {
        pdbText = await fetchPdbFormat(id, signal);
      } catch (err: any) {
        if (signal?.aborted || err?.name === "AbortError") throw err;
        return { kind: "failed", reason: `PDB ${id.toUpperCase()} could not be read: ${err?.message ?? err}` };
      }
      if (!pdbText) continue;
      return {
        kind: "found",
        pdbText,
        pdbId: id,
        chain: loc.chain,
        authorResidue: loc.authorResidue,
        method: exp?.method ?? null,
        resolution: exp?.resolution ?? null,
        partners: hits.filter(x => x.view.variantEntries.includes(id)).map(x => ({ accession: x.p.accession, name: x.p.name })),
      };
    }
  } finally {
    locateAbort.abort();
  }
  return { kind: "none", reason: `None of the ${entries.length} solved complexes with this residue at the interface could be used (not observed there, a different residue, or only available as mmCIF).` };
}

/**
 * ΔΔG_bind for the substitution, on a WILD-TYPE complex.
 *
 * Wild type, in order:
 *   1. A solved complex in which the residue is at the interface (DDMut-PPI was trained on
 *      experimental wild types). The mutation is written in that entry's AUTHOR numbering.
 *   2. Only when no solved complex of the protein exists: the assembly's chains modelled by Boltz-2,
 *      all wild type (`chains`, or the chains the curated assembly gives).
 * When solved complexes exist and none has the residue at an interface, nothing is estimated: a
 * model would contradict the observation.
 */
export async function analyzeBindingShift(
  gene: string,
  variant: string,
  uniprotId: string,
  chains: BindingShiftChain[],
  signal?: AbortSignal
): Promise<PpiBindingShift> {
  const base: PpiBindingShift = {
    status: "not-applicable",
    gene,
    variant,
    ddgBind: null,
    unit: "kcal/mol",
    signConvention: "negative-weakens",
    predictor: DDMUT_PPI,
    wildType: null,
    mutation: null,
  };
  const parsed = parseMutationParam(variant);
  if (!parsed?.posNum || !parsed.wtLetter || !parsed.mutLetter) {
    return { ...base, reason: "The variant could not be read as a single amino-acid substitution." };
  }
  const wt = parsed.wtLetter.toUpperCase();
  const mut = parsed.mutLetter.toUpperCase();
  const uniprotMutation = `${wt}${parsed.posNum}${mut}`;

  const expAbort = new AbortController();
  const expSignal = anySignal([signal, expAbort.signal]);
  const expPromise = experimentalWildType(uniprotId, parsed.posNum, wt, expSignal);
  void expPromise.catch(() => {});

  const ownSeq = await fetchUniprotSequence(uniprotId).catch(() => "");
  if (!ownSeq) {
    expAbort.abort();
    await expPromise.catch(() => {});
    return { ...base, status: "failed", mutation: uniprotMutation, reason: "The UniProt sequence could not be read." };
  }
  if ((ownSeq[parsed.posNum - 1] ?? "").toUpperCase() !== wt) {
    expAbort.abort();
    await expPromise.catch(() => {});
    return { ...base, mutation: uniprotMutation, reason: "The variant's reference residue does not match the UniProt sequence at that position." };
  }

  // 1. Experimental.
  const exp = await expPromise;
  if (exp.kind === "found") {
    const mutation = `${wt}${exp.authorResidue}${mut}`;
    const wildType: PpiBindingShift["wildType"] = {
      source: "experimental",
      provenance: `PDB ${exp.pdbId.toUpperCase()}${exp.method ? `, ${exp.method.toLowerCase()}` : ""}${exp.resolution ? ` ${exp.resolution.toFixed(2)} Å` : ""}`,
      ipTm: null,
      chains: exp.partners.map(p => ({ id: "", accession: p.accession, gene: p.name })),
      pdbId: exp.pdbId,
      method: exp.method,
      resolution: exp.resolution,
      chain: exp.chain,
      authorResidue: exp.authorResidue,
    };
    const outcome = await evaluateDdmutPpi(exp.pdbText, exp.chain, mutation, 20000, signal);
    if (outcome.status === "done") return { ...base, status: "ok", ddgBind: outcome.result.ddgBind, wildType, mutation, predictor: outcome.result.provenance };
    if (outcome.status === "running") return { ...base, status: "running", wildType, mutation, reason: "DDMut-PPI is still computing. Ask again shortly; the job is kept." };
    return { ...base, status: "failed", wildType, mutation, reason: outcome.reason };
  }
  if (exp.kind === "not-interfacial" || exp.kind === "unverified") return { ...base, mutation: uniprotMutation, reason: exp.reason };
  // A source that gave no answer is not an absence of solved complexes, so the modelled wild type
  // below is not its substitute: the panel reports the outage and the next run asks again.
  if (exp.kind === "failed") return { ...base, status: "failed", mutation: uniprotMutation, reason: exp.reason };

  // 2. Boltz-2, only with no solved complex to use.
  let complex = chains;
  if (complex.length < 2) {
    const assembly = await analyzeMultimerStructure(gene, variant, uniprotId, signal, { model: false });
    complex = (assembly.chains ?? []).map(c => ({ id: c.id, accession: c.accession, gene: c.gene }));
  }
  if (complex.length < 2) {
    return { ...base, mutation: uniprotMutation, reason: `${exp.reason} The curated assembly gives no complex to model instead.` };
  }
  if (complex.length > MAX_MODELLED_CHAINS) {
    return { ...base, mutation: uniprotMutation, reason: `${exp.reason} This app models at most ${MAX_MODELLED_CHAINS} chains.` };
  }
  const own = uniprotId.toUpperCase().replace(/-\d+$/, "");
  if (complex[0].id !== "A" || complex[0].accession.toUpperCase().replace(/-\d+$/, "") !== own) {
    return { ...base, mutation: uniprotMutation, reason: "Chain A of the complex is not the analysed protein." };
  }
  let sequences: string[];
  try {
    sequences = await Promise.all(complex.map((c, i) => (i === 0 ? Promise.resolve(ownSeq) : fetchUniprotSequence(c.accession))));
  } catch {
    return { ...base, status: "failed", mutation: uniprotMutation, reason: "A chain's UniProt sequence could not be read." };
  }
  if (sequences.some(s => !s)) {
    return { ...base, status: "failed", mutation: uniprotMutation, reason: "A chain's UniProt sequence could not be read." };
  }

  const outcome = await runBoltz2Multimer(complex.map((c, i) => ({ chainId: c.id, sequence: sequences[i] })), signal);
  if (outcome.status === "running") {
    return { ...base, status: "running", mutation: uniprotMutation, reason: "The wild-type complex is still being modelled by Boltz-2. Ask again shortly; the job is kept." };
  }
  if (outcome.status === "failed") {
    return { ...base, status: "failed", mutation: uniprotMutation, reason: `The wild-type complex could not be modelled. ${failureSentence(outcome.failure)}` };
  }
  const model = outcome.result;
  const wildType: PpiBindingShift["wildType"] = {
    source: "boltz-2-model",
    provenance: model.provenance,
    ipTm: model.ipTm,
    chains: complex.map(c => ({ id: c.id, accession: c.accession, gene: c.gene ?? null })),
    chain: "A",
    authorResidue: parsed.posNum,
  };
  const ddmut = await evaluateDdmutPpi(model.complexPdb, "A", uniprotMutation, 20000, signal);
  if (ddmut.status === "done") return { ...base, status: "ok", ddgBind: ddmut.result.ddgBind, wildType, mutation: uniprotMutation, predictor: ddmut.result.provenance };
  if (ddmut.status === "running") return { ...base, status: "running", wildType, mutation: uniprotMutation, reason: "DDMut-PPI is still computing. Ask again shortly; the job is kept." };
  return { ...base, status: "failed", wildType, mutation: uniprotMutation, reason: ddmut.reason };
}
