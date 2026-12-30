/**
 * EBI ProtVar's precomputed FoldX ΔΔG, on the AlphaFold DB model of the canonical UniProt sequence.
 *
 *   GET https://www.ebi.ac.uk/ProtVar/api/prediction/foldx/{accession}/{position}
 *   → [{ proteinAcc, position, afId: "F1", afPos, wildType, mutatedType, foldxDdg, plddt, … }, …]
 *
 * WHAT IT IS, AND WHAT IT IS NOT. It is FoldX — the same force field this app runs locally — applied
 * by EBI to the AlphaFold model. It is therefore a REFERENCE value (a cross-check on the template, and
 * the only FoldX number available when the local run cannot finish), never a second vote in the
 * engine agreement: counting it beside local FoldX would count one method twice.
 *
 * WHY SEVERAL ROWS CAN ANSWER ONE SUBSTITUTION. Proteins longer than ~2,700 residues are modelled by
 * AlphaFold DB as overlapping fragments (TTN position 20000 sits in F94 and F100, among others), and
 * each fragment yields its own ΔΔG — measured at +2.11 and +3.22 kcal/mol for the same G→A. Choosing
 * one would report a model nobody selected, so fragments that disagree are reported as such and no
 * value is returned.
 */
import { LRUCache } from "lru-cache";
import { defaultCacheRegistry } from "../infra/cache.ts";
import { sharedFlight, type SharedFlights } from "../infra/shared-flight.ts";
import { AMINO_ACID_TITLE_3_TO_1 } from "../../../src/shared/aminoAcids.ts";
import { fetchWithRetry } from "../infra/http-client.ts";

export type ProtVarFoldxOutcome =
  | {
      status: "found";
      /** ΔΔG in kcal/mol, FoldX sign convention (positive = destabilizing). */
      ddg: number;
      /** AlphaFold pLDDT at this residue in the model FoldX ran on. */
      plddt: number | null;
      /** The AlphaFold DB model, e.g. `AF-P15056-F1`. */
      model: string;
    }
  | { status: "absent"; reason: string };

/** Two fragment ΔΔGs closer than this are the same answer at the precision anyone reads. */
const FRAGMENT_AGREEMENT_KCAL = 0.05;

type ProtVarFoldxPositionPayload =
  | { status: "not_found" }
  | { status: "entries"; entries: ProtVarFoldxEntry[] };

/** Precomputed and versioned with AlphaFold DB, so a month is conservative. */
const protvarFoldxCache = new LRUCache<string, ProtVarFoldxPositionPayload>({
  max: 2_000,
  ttl: 30 * 24 * 60 * 60 * 1000,
});
defaultCacheRegistry.registerCache("protvarFoldxCache", protvarFoldxCache, { ttlDesc: "30d" });

const foldxFlights: SharedFlights<ProtVarFoldxPositionPayload> = new Map();
const foldxControls = new Map<string, { controller: AbortController; waiters: number }>();
let foldxClearEpoch = 0;
defaultCacheRegistry.onClear(() => {
  foldxClearEpoch++;
  protvarFoldxCache.clear();
  foldxFlights.clear();
  foldxControls.clear();
});

interface ProtVarFoldxEntry {
  position?: number;
  afId?: string;
  wildType?: string;
  mutatedType?: string;
  foldxDdg?: number;
  plddt?: number;
}

async function loadProtVarFoldxPosition(
  accession: string,
  position: number,
  signal?: AbortSignal
): Promise<ProtVarFoldxPositionPayload> {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("This operation was aborted", "AbortError");
  }
  const posKey = `${accession}:${position}`;
  const cached = protvarFoldxCache.get(posKey);
  if (cached) return cached;

  const isLeader = !foldxFlights.has(posKey);
  let ownControl = !isLeader ? foldxControls.get(posKey) : undefined;
  if (!ownControl) {
    ownControl = { controller: new AbortController(), waiters: 0 };
    if (isLeader) foldxControls.set(posKey, ownControl);
  }
  const activeControl = ownControl;
  activeControl.waiters++;
  let released = false;
  let onCallerAbort: (() => void) | undefined;
  const releaseWaiter = (abortReason?: unknown) => {
    if (released) return;
    released = true;
    activeControl.waiters = Math.max(0, activeControl.waiters - 1);
    if (abortReason !== undefined && activeControl.waiters === 0) {
      if (foldxControls.get(posKey) === activeControl) {
        foldxControls.delete(posKey);
        foldxFlights.delete(posKey);
      }
      activeControl.controller.abort(abortReason);
    }
  };

  if (signal) {
    onCallerAbort = () => {
      releaseWaiter(signal.reason ?? new DOMException("This operation was aborted", "AbortError"));
    };
    signal.addEventListener("abort", onCallerAbort, { once: true });
  }

  try {
    const clearEpoch = foldxClearEpoch;
    return await sharedFlight(
      foldxFlights,
      posKey,
      async () => {
        try {
          const response = await fetchWithRetry(
            `https://www.ebi.ac.uk/ProtVar/api/prediction/foldx/${encodeURIComponent(accession)}/${position}`,
            { headers: { Accept: "application/json" }, timeout: 10_000, signal: activeControl.controller.signal },
            2
          );
          if (response.status === 404) {
            const notFound: ProtVarFoldxPositionPayload = { status: "not_found" };
            if (clearEpoch === foldxClearEpoch) protvarFoldxCache.set(posKey, notFound);
            return notFound;
          }
          if (!response.ok) throw new Error(`ProtVar answered HTTP ${response.status}`);

          const rawEntries = (await response.json()) as unknown;
          if (!Array.isArray(rawEntries)) {
            throw new Error("ProtVar returned a malformed FoldX response.");
          }
          const posRows = (rawEntries as ProtVarFoldxEntry[]).filter(
            (e) =>
              e?.position === position &&
              typeof e?.foldxDdg === "number" &&
              Number.isFinite(e.foldxDdg)
          );
          // Never cache a position payload containing any row with missing/blank wildType.
          const hasMissingWildType = posRows.some((e) => typeof e.wildType !== "string" || !e.wildType.trim());
          const payload: ProtVarFoldxPositionPayload = { status: "entries", entries: posRows };
          if (!hasMissingWildType && clearEpoch === foldxClearEpoch) {
            protvarFoldxCache.set(posKey, payload);
          }
          return payload;
        } finally {
          if (foldxControls.get(posKey) === activeControl) {
            foldxControls.delete(posKey);
          }
        }
      },
      { signal }
    );
  } finally {
    if (onCallerAbort && signal) {
      signal.removeEventListener("abort", onCallerAbort);
    }
    releaseWaiter();
  }
}

/**
 * ProtVar's FoldX ΔΔG for one substitution on the canonical sequence, or why there is none.
 *
 * Throws when ProtVar cannot be reached (an outage is not a fact about the variant); a 404 or an
 * empty answer is `absent`. `position` must be CANONICAL UniProt numbering, which is what the
 * analysis pipeline verifies before any engine runs.
 */
export async function fetchProtVarFoldx(
  uniprotId: string,
  position: number,
  wt1: string,
  mut1: string,
  signal?: AbortSignal
): Promise<ProtVarFoldxOutcome> {
  const accession = uniprotId.trim().toUpperCase().split("-")[0];
  const wt = wt1.trim().toUpperCase();
  const mut = mut1.trim().toUpperCase();
  const payload = await loadProtVarFoldxPosition(accession, position, signal);
  if (payload.status === "not_found") {
    return { status: "absent", reason: `ProtVar has no FoldX predictions for ${accession} position ${position}` };
  }

  const rows = payload.entries.filter((e) => String(e?.mutatedType ?? "").toUpperCase() === mut);
  if (rows.length === 0) {
    return { status: "absent", reason: `ProtVar has no FoldX prediction for ${wt}${position}${mut}` };
  }

  // ProtVar numbers the canonical sequence; a different wild type means the two are not describing
  // the same residue, and a value for it would be a value for another variant.
  if (rows.some((e) => typeof e.wildType !== "string" || !e.wildType.trim())) {
    // Missing identity is a malformed response, not evidence that this variant is absent.
    // Throw so it is reported as a provider error and is not cached as a month-long absence.
    throw new Error("ProtVar did not report the reference residue, so the FoldX prediction cannot be verified.");
  }
  const otherWt = rows.find((e) => String(e.wildType ?? "").toUpperCase() !== wt);
  if (otherWt) {
    return {
      status: "absent",
      reason: `ProtVar's residue ${position} is ${String(otherWt.wildType).toUpperCase()}, not ${wt}`,
    };
  }

  const ddgs = rows.map((e) => e.foldxDdg as number);
  if (Math.max(...ddgs) - Math.min(...ddgs) > FRAGMENT_AGREEMENT_KCAL) {
    const models = rows.map((e) => `${e.afId} ${(e.foldxDdg as number) >= 0 ? "+" : ""}${(e.foldxDdg as number).toFixed(2)}`);
    return {
      status: "absent",
      reason: `ProtVar's AlphaFold fragment models disagree at this residue (${models.join(", ")} kcal/mol), so no single value is reported`,
    };
  }

  const first = rows[0];
  return {
    status: "found",
    ddg: first.foldxDdg as number,
    plddt: typeof first.plddt === "number" && Number.isFinite(first.plddt) ? first.plddt : null,
    model: `AF-${accession}-${first.afId ?? "F1"}`,
  };
}

/**
 * The run fields a ProtVar lookup writes, in one place, so the queue companion, the cache-hit path
 * and the poll merge cannot drift into carrying different subsets (the whitelist failure
 * `enrichBiophysicalResult` documents for the repair flags).
 */
// A type alias, not an interface, so it is assignable to the queue's `Record<string, unknown>` updates.
export type ProtVarJobFields = {
  protvarStatus: "done" | "error";
  protvarVal: number | null;
  protvarPlddt: number | null;
  protvarModel: string | null;
  protvarReason: string | null;
  protvarError: string | null;
};

export function protvarJobFields(outcome: ProtVarFoldxOutcome): ProtVarJobFields {
  return outcome.status === "found"
    ? { protvarStatus: "done", protvarVal: outcome.ddg, protvarPlddt: outcome.plddt, protvarModel: outcome.model, protvarReason: null, protvarError: null }
    : { protvarStatus: "done", protvarVal: null, protvarPlddt: null, protvarModel: null, protvarReason: outcome.reason, protvarError: null };
}

export function protvarErrorFields(err: unknown): ProtVarJobFields {
  return {
    protvarStatus: "error",
    protvarVal: null,
    protvarPlddt: null,
    protvarModel: null,
    protvarReason: null,
    protvarError: (err as any)?.message ?? "ProtVar lookup failed",
  };
}

/** ProtVar's reading of one GRCh38 SNV on a gene's canonical UniProt isoform, or why there is none. */
export type ProtVarCoordinateMapping =
  | {
      status: "found";
      gene: string;
      /** Canonical UniProt accession; `position` is numbered on it. */
      accession: string;
      position: number;
      /** Single-letter wild type and mutant. */
      wt: string;
      mut: string;
    }
  | { status: "absent"; reason: string };

interface ProtVarMappingIsoform {
  accession?: string;
  canonical?: boolean;
  isoformPosition?: number;
  refAA?: string;
  variantAA?: string;
}

/** The allele ProtVar says it answered for, on an input or on a derived genomic variant. */
interface ProtVarAllele {
  chromosome?: string;
  position?: number;
  refBase?: string;
  altBase?: string;
}

const alleleKey = (a: ProtVarAllele) =>
  `${String(a.chromosome).replace(/^chr/i, "")}-${a.position}-${String(a.refBase)}-${String(a.altBase)}`.toUpperCase();

/**
 * Why ProtVar's answer may be about another allele than the submitted one, or null when it is not.
 *
 * ProtVar does not refuse a wrong reference base: it puts the genome's own base in, answers for that
 * change and only adds a warning. `12-102840493-T-A` came back as PAH p.Arg408Trp, and a GRCh37
 * coordinate read as GRCh38 came back as a change in another gene. Any message, a lift, or an
 * echoed allele that differs from the submitted one therefore rejects the whole answer.
 */
function substitutionReason(body: any, submitted: ProtVarAllele): string | null {
  const inputs: any[] = body?.content?.inputs ?? [];
  const messages = [body, body?.content, ...inputs].flatMap((part) => part?.messages ?? []);
  if (messages.length > 0) {
    return `ProtVar reports: ${messages.map((m: any) => m?.text ?? "an unexplained message").join(" ")}`;
  }
  if (inputs.some((input) => input?.isLiftedFrom37)) return "ProtVar lifted the coordinate from GRCh37";
  const echoed: ProtVarAllele[] = inputs.flatMap((input) => [input, ...(input?.derivedGenomicVariants ?? [])]);
  const wanted = alleleKey(submitted);
  return echoed.every((allele) => alleleKey(allele) === wanted)
    ? null
    : "ProtVar answered for another allele than the one submitted";
}

/**
 * ProtVar's mapping of a GRCh38 SNV (`GET /ProtVar/api/mapping?q=chr-pos-ref-alt`), read on the
 * canonical isoform only. This is the same numbering the analysis pipeline verifies against.
 *
 * Only a missense change on exactly one gene's canonical isoform is `found`. A change that is
 * synonymous on the canonical protein is `absent`, not "not missense": in the concordance study
 * (doc/RESOLVER_CONCORDANCE.md) every such case was missense on a non-canonical transcript, which is
 * a question for the other rungs. Two genes answering is also `absent`, because one record cannot
 * carry that ambiguity, and so is any answer {@link substitutionReason} rejects. Throws on transport failure, since an outage is not a fact about the variant.
 */
export async function fetchProtVarCoordinateMapping(
  chrom: string,
  pos: number,
  ref: string,
  alt: string,
  signal?: AbortSignal,
  options?: { timeoutMs?: number; cappedByCaller?: boolean; deadlineAt?: number }
): Promise<ProtVarCoordinateMapping> {
  const query = `${chrom.replace(/^chr/i, "")}-${pos}-${ref.toUpperCase()}-${alt.toUpperCase()}`;
  const response = await fetchWithRetry(
    `https://www.ebi.ac.uk/ProtVar/api/mapping?q=${encodeURIComponent(query)}&assembly=GRCh38`,
    {
      headers: { Accept: "application/json" },
      timeout: options?.timeoutMs ?? 10_000,
      ...(signal ? { signal } : {}),
      ...(options?.cappedByCaller ? { cappedByCaller: true } : {}),
      ...(options?.deadlineAt ? { deadlineAt: options.deadlineAt } : {}),
    },
    1
  );
  if (!response.ok) throw new Error(`ProtVar mapping answered HTTP ${response.status}`);
  const body = (await response.json()) as any;

  const substituted = substitutionReason(body, { chromosome: chrom, position: pos, refBase: ref, altBase: alt });
  if (substituted) return { status: "absent", reason: substituted };

  const readings: Array<Extract<ProtVarCoordinateMapping, { status: "found" }>> = [];
  for (const input of body?.content?.inputs ?? []) {
    for (const derived of input?.derivedGenomicVariants ?? []) {
      for (const gene of derived?.genes ?? []) {
        for (const iso of (gene?.isoforms ?? []) as ProtVarMappingIsoform[]) {
          const wt = AMINO_ACID_TITLE_3_TO_1[iso.refAA ?? ""];
          const mut = AMINO_ACID_TITLE_3_TO_1[iso.variantAA ?? ""];
          if (!iso.canonical || !wt || !mut || typeof iso.isoformPosition !== "number" || !iso.accession) continue;
          if (wt === mut) continue; // synonymous on the canonical protein
          readings.push({ status: "found", gene: String(gene.geneName ?? ""), accession: iso.accession, position: iso.isoformPosition, wt, mut });
        }
      }
    }
  }
  const distinct = new Map(readings.map(r => [`${r.gene}|${r.accession}|${r.position}|${r.wt}>${r.mut}`, r]));
  if (distinct.size === 1) return [...distinct.values()][0];
  return {
    status: "absent",
    reason: distinct.size === 0
      ? "ProtVar reports no missense change on a canonical isoform at this coordinate"
      : `ProtVar reports ${distinct.size} canonical readings (more than one gene), so none is chosen`,
  };
}
