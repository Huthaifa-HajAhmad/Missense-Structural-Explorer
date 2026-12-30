/**
 * protvar-protein.ts — every GRCh38 single-base allele that produces a protein change.
 *
 *   GET https://www.ebi.ac.uk/ProtVar/api/mapping?q=<UniProt accession> <wt><position><mut>
 *
 * ProtVar reads the reference codon on GRCh38 and numbers residues on the UniProt canonical isoform,
 * which is the numbering this platform models. For FGFR3 p.Gly380Arg (codon GGG) it lists G>C and G>A
 * at 4-1804392, each with a CADD score. Unlike MyVariant.info, the ids are already GRCh38, so no
 * lift is needed, and the list comes from the codon itself rather than from a text search.
 *
 * An allele is kept only when it gives exactly the requested change at the requested position on the
 * requested canonical accession. A paged answer that is not the last page is `incomplete`: a partial
 * list must never be read as the complete set of candidates.
 */
import { LRUCache } from "lru-cache";
import { AMINO_ACID_TITLE_3_TO_1 } from "../../../src/shared/aminoAcids.ts";
import { defaultCacheRegistry } from "../infra/cache.ts";
import { fetchWithRetry, type CallerBoundedOptions } from "../infra/http-client.ts";
import { sharedFlight, type SharedFlights } from "../infra/shared-flight.ts";

export interface ProtVarAllele {
  /** GRCh38 gnomAD-style id, "4-1804392-G-C". */
  id: string;
  caddPhred: number | null;
  /** Ensembl transcript of the canonical isoform, when ProtVar names one. */
  transcript: string | null;
  /**
   * The nucleotide change on that transcript, "ENST…:c.1138G>C". Written from ProtVar's own
   * transcript-strand codons, so it is right on a reverse-strand gene too. Null when the codon data
   * is missing or inconsistent: it is never guessed.
   */
  cdna: string | null;
}

export type ProtVarProteinAlleles =
  | { status: "found"; alleles: ProtVarAllele[] }
  | { status: "absent" | "incomplete"; reason: string };

/**
 * The cDNA change from the isoform's codon data. The coding position is the residue's first base plus
 * the position inside the codon; the two bases are read from the same position in each codon.
 */
function cdnaChange(iso: any, transcript: string | null): string | null {
  const ref = typeof iso.refCodon === "string" ? iso.refCodon.toUpperCase() : "";
  const alt = typeof iso.variantCodon === "string" ? iso.variantCodon.toUpperCase() : "";
  const at = iso.codonPosition;
  if (!/^[ACGT]{3}$/.test(ref) || !/^[ACGT]{3}$/.test(alt) || ![1, 2, 3].includes(at) || ref[at - 1] === alt[at - 1]) return null;
  const change = `c.${(iso.isoformPosition - 1) * 3 + at}${ref[at - 1]}>${alt[at - 1]}`;
  return transcript ? `${transcript}:${change}` : change;
}

type FoundProtVarProteinAlleles = Extract<ProtVarProteinAlleles, { status: "found" }>;

const protvarProteinCache = new LRUCache<string, FoundProtVarProteinAlleles>({
  max: 500,
  ttl: 60 * 60 * 1000,
});
defaultCacheRegistry.registerCache("protvarProteinCache", protvarProteinCache, { ttlDesc: "1h" });

type ProteinFlightControl = {
  controller: AbortController;
  waiters: number;
  cappedLeader: boolean;
};

const proteinFlights: SharedFlights<ProtVarProteinAlleles> = new Map();
const proteinControls = new Map<string, ProteinFlightControl>();
let proteinClearEpoch = 0;

/** Clears cached ProtVar protein-allele lookups and resets in-flight state. */
export function clearProtVarProteinCache(): void {
  proteinClearEpoch++;
  protvarProteinCache.clear();
  proteinFlights.clear();
  proteinControls.clear();
}
defaultCacheRegistry.onClear(clearProtVarProteinCache);

// Existing predictor suites reset state via predictorCache.clear() rather than clearAllCaches().
const PROTVAR_PROTEIN_CLEAR_HOOK = Symbol.for("mse.protvarProteinClearHook");
const predictorCacheWithHook = defaultCacheRegistry.predictorCache as unknown as Record<
  symbol,
  (() => void) | undefined
>;
const isWrapped = typeof predictorCacheWithHook[PROTVAR_PROTEIN_CLEAR_HOOK] === "function";
predictorCacheWithHook[PROTVAR_PROTEIN_CLEAR_HOOK] = clearProtVarProteinCache;
if (!isWrapped) {
  const origPredictorCacheClear = defaultCacheRegistry.predictorCache.clear.bind(defaultCacheRegistry.predictorCache);
  defaultCacheRegistry.predictorCache.clear = () => {
    origPredictorCacheClear();
    predictorCacheWithHook[PROTVAR_PROTEIN_CLEAR_HOOK]?.();
  };
}

function cloneFound(result: FoundProtVarProteinAlleles): FoundProtVarProteinAlleles {
  return { status: "found", alleles: result.alleles.map((a) => ({ ...a })) };
}

function cloneOutcome(outcome: ProtVarProteinAlleles): ProtVarProteinAlleles {
  return outcome.status === "found" ? cloneFound(outcome) : outcome;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("This operation was aborted", "AbortError");
}

function deadlineError(): DOMException {
  return new DOMException("Caller deadline exceeded", "TimeoutError");
}

function throwIfCallerLimitExpired(limit: CallerBoundedOptions): void {
  if (limit.signal?.aborted) throw abortReason(limit.signal);
  if (limit.deadlineAt !== undefined && Date.now() >= limit.deadlineAt) throw deadlineError();
}

function awaitWithCallerLimit<T>(
  flightPromise: Promise<T>,
  limit: CallerBoundedOptions,
  onCallerGiveUp: (reason: unknown) => void
): Promise<T> {
  if (limit.signal?.aborted) {
    const reason = abortReason(limit.signal);
    onCallerGiveUp(reason);
    void flightPromise.catch(() => {});
    return Promise.reject(reason);
  }
  if (limit.deadlineAt !== undefined && Date.now() >= limit.deadlineAt) {
    const reason = deadlineError();
    onCallerGiveUp(reason);
    void flightPromise.catch(() => {});
    return Promise.reject(reason);
  }
  if (!limit.signal && limit.deadlineAt === undefined) {
    return flightPromise;
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (limit.signal) {
        limit.signal.removeEventListener("abort", onAbort);
      }
    };
    const giveUp = (reason: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      onCallerGiveUp(reason);
      reject(reason);
    };
    const onAbort = () =>
      giveUp(limit.signal ? abortReason(limit.signal) : new DOMException("This operation was aborted", "AbortError"));

    if (limit.signal) {
      limit.signal.addEventListener("abort", onAbort, { once: true });
    }
    if (limit.deadlineAt !== undefined) {
      const remainingMs = Math.max(0, limit.deadlineAt - Date.now());
      timer = setTimeout(() => giveUp(deadlineError()), remainingMs);
    }
    flightPromise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      }
    );
  });
}

async function executeProteinLookupAttempt(
  accession: string,
  position: number,
  wt: string,
  mut: string,
  query: string,
  limit: CallerBoundedOptions,
  allowCappedRetry: boolean
): Promise<ProtVarProteinAlleles> {
  throwIfCallerLimitExpired(limit);
  const cached = protvarProteinCache.get(query);
  if (cached) return cloneFound(cached);

  const isLeader = !proteinFlights.has(query);
  let ownControl = !isLeader ? proteinControls.get(query) : undefined;
  if (!ownControl) {
    ownControl = {
      controller: new AbortController(),
      waiters: 0,
      cappedLeader: Boolean(limit.deadlineAt !== undefined || limit.cappedByCaller),
    };
    if (isLeader) proteinControls.set(query, ownControl);
  }
  const activeControl = ownControl;
  activeControl.waiters++;
  let released = false;
  let rejectedByOwnLimit = false;
  const releaseWaiter = (giveUpReason?: unknown) => {
    if (released) return;
    released = true;
    activeControl.waiters = Math.max(0, activeControl.waiters - 1);
    if (giveUpReason !== undefined && activeControl.waiters === 0) {
      if (proteinControls.get(query) === activeControl) {
        proteinControls.delete(query);
        proteinFlights.delete(query);
      }
      activeControl.controller.abort(giveUpReason);
    }
  };

  try {
    const clearEpoch = proteinClearEpoch;
    const flightPromise = sharedFlight(proteinFlights, query, async () => {
      try {
        const response = await fetchWithRetry(
          `https://www.ebi.ac.uk/ProtVar/api/mapping?q=${encodeURIComponent(query)}&assembly=GRCh38`,
          { headers: { Accept: "application/json" }, timeout: 10_000, ...limit, signal: activeControl.controller.signal },
          1
        );
        if (!response.ok) throw new Error(`ProtVar mapping answered HTTP ${response.status}`);
        const body = (await response.json()) as any;
        if (body?.content?.last === false) {
          return { status: "incomplete" as const, reason: "ProtVar returned a partial, paged answer" };
        }

        const alleles = new Map<string, ProtVarAllele>();
        for (const input of body?.content?.inputs ?? []) {
          for (const derived of input?.derivedGenomicVariants ?? []) {
            for (const gene of derived?.genes ?? []) {
              const match = (gene?.isoforms ?? []).find(
                (iso: any) =>
                  iso?.canonical === true &&
                  iso.accession === accession &&
                  iso.isoformPosition === position &&
                  AMINO_ACID_TITLE_3_TO_1[iso.refAA] === wt &&
                  AMINO_ACID_TITLE_3_TO_1[iso.variantAA] === mut
              );
              const ref = String(derived.refBase ?? "").toUpperCase();
              const alt = String(derived.altBase ?? "").toUpperCase();
              if (!match || !/^[ACGT]$/.test(ref) || !/^[ACGT]$/.test(alt)) continue;
              const id = `${String(derived.chromosome).replace(/^chr/i, "")}-${derived.position}-${ref}-${alt}`;
              const transcript = match.transcripts?.[0]?.enst ?? null;
              alleles.set(id, {
                id,
                caddPhred: typeof gene.caddScore === "number" && Number.isFinite(gene.caddScore) ? gene.caddScore : null,
                transcript,
                cdna: cdnaChange(match, transcript),
              });
            }
          }
        }
        if (alleles.size === 0) {
          return { status: "absent" as const, reason: `ProtVar lists no GRCh38 allele giving ${wt}${position}${mut} on ${accession}` };
        }
        const found: FoundProtVarProteinAlleles = { status: "found", alleles: [...alleles.values()] };
        // Cache only definitive "found" outcomes; clone so callers cannot mutate cached entries.
        if (clearEpoch === proteinClearEpoch) {
          protvarProteinCache.set(query, cloneFound(found));
        }
        return found;
      } finally {
        if (proteinControls.get(query) === activeControl) {
          proteinControls.delete(query);
        }
      }
    });

    const outcome = await awaitWithCallerLimit(flightPromise, limit, (reason) => {
      rejectedByOwnLimit = true;
      releaseWaiter(reason);
    });
    return cloneOutcome(outcome);
  } catch (err) {
    if (
      !isLeader &&
      activeControl.cappedLeader &&
      !rejectedByOwnLimit &&
      allowCappedRetry &&
      !limit.signal?.aborted &&
      (limit.deadlineAt === undefined || Date.now() < limit.deadlineAt)
    ) {
      releaseWaiter();
      return executeProteinLookupAttempt(accession, position, wt, mut, query, limit, false);
    }
    throw err;
  } finally {
    releaseWaiter();
  }
}

/** Throws on transport failure: an outage is not a fact about the variant. */
export async function fetchProtVarProteinAlleles(
  accession: string,
  position: number,
  wt: string,
  mut: string,
  /** A caller that cannot wait the full 10 s states its own limit here. */
  limit: CallerBoundedOptions = {},
): Promise<ProtVarProteinAlleles> {
  const query = `${accession} ${wt}${position}${mut}`;
  return executeProteinLookupAttempt(accession, position, wt, mut, query, limit, true);
}
