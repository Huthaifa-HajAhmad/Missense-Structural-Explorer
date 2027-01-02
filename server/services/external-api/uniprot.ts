import { LRUCache } from "lru-cache";
import { SEQUENCE_LOOKUP_BUDGET_MS } from "../../../src/shared/structureLookupBudgets.ts";
import { uniprotCache, uniprotFeaturesCache, getCachedOrFetch, defaultCacheRegistry } from "../infra/cache.ts";
import { sharedFlight, type SharedFlights } from "../infra/shared-flight.ts";
import { normalizeGeneSymbol, fetchWithRetry } from "../infra/http-client.ts";
import { SourceAnswerError } from "../infra/source-failure.ts";
import {
  buildUniprotFeaturesKey,
  buildUniprotSequenceKey,
  buildUniprotIdKey,
  buildUniprotEntryNameKey,
  buildUniprotEntryReferenceKey,
  buildRefSeqProteinKey,
  buildUniprotIsoformKey,
  buildManeIsoformKey,
  buildDisplayedIsoformKey,
} from "../infra/cache-keys.ts";
// Imported from the module that OWNS the accession grammar (not the `utils.ts` barrel, which would
// make this service part of that barrel's import cycle): the entry-name conversion below must hand
// back exactly what `validateUniProt` accepts, and a second copy of the pattern here would drift.
import { UNIPROT_PATTERN } from "../../utils/validation.ts";
import { parseSubunitAssembly, statesMultimer } from "../../../src/shared/multimerAssembly.ts";
import type { DomainMatch, SecondaryStructureElement, UniprotFeatureEvidence } from "../../../src/shared/contracts.ts";

export interface UniprotCacheOptions {
  l1Cache?: LRUCache<string, any>;
  bypassSqlite?: boolean;
  /**
   * Cancels the underlying request when the caller stops waiting. Do not pass it to a lookup that fills a
   * shared cache entry: other callers wait for the same fill, and would lose their answer too.
   */
  signal?: AbortSignal;
  /**
   * True when the timeout is the CALLER's cap rather than this caller's tolerance for the provider,
   * so a timeout must not be booked against the provider's health.
   */
  cappedByCaller?: boolean;
  /**
   * For a caller that has to answer soon (the numbering check): give up on one attempt after this long
   * and ask once more. Such a timeout is this caller's limit, so it does not count against UniProt's health.
   */
  quickAttemptMs?: number;
}

/**
 * Short-lived shared L1 cache for full `/uniprotkb/{accession}.json` payloads (~0.3–2 MB each) so
 * MANE lookup, transcript mapping, and feature extraction within a single search only download once.
 */
type UniprotEntryJsonResult = { ok: true; status: 200; data: any } | { ok: false; status: number };

const uniprotEntryJsonCache = new LRUCache<string, any>({
  max: 64,
  ttl: 60 * 60 * 1000,
});
defaultCacheRegistry.registerCache("uniprotEntryJsonCache", uniprotEntryJsonCache, {
  ttlDesc: "1h",
});

const uniprotEntryFlights: SharedFlights<UniprotEntryJsonResult> = new Map();
const uniprotEntryControls = new Map<string, { controller: AbortController; waiters: number }>();
let uniprotEntryClearEpoch = 0;
defaultCacheRegistry.onClear(() => {
  uniprotEntryClearEpoch++;
  uniprotEntryJsonCache.clear();
  uniprotEntryFlights.clear();
  uniprotEntryControls.clear();
});

export function clearUniprotEntryJsonCache(): void {
  uniprotEntryClearEpoch++;
  uniprotEntryJsonCache.clear();
  uniprotEntryFlights.clear();
  uniprotEntryControls.clear();
}

export function peekUniprotEntryJson(uniprotId: string): unknown {
  return uniprotEntryJsonCache.get(uniprotId.trim().toUpperCase());
}

export async function fetchUniprotEntryJson(
  uniprotId: string,
  options?: { signal?: AbortSignal }
): Promise<UniprotEntryJsonResult> {
  const key = uniprotId.trim().toUpperCase();
  if (options?.signal?.aborted) {
    throw options.signal.reason ?? new DOMException("This operation was aborted", "AbortError");
  }
  const cached = uniprotEntryJsonCache.get(key);
  if (cached !== undefined) {
    return { ok: true, status: 200, data: cached };
  }

  let control = uniprotEntryControls.get(key);
  if (!control) {
    control = { controller: new AbortController(), waiters: 0 };
    uniprotEntryControls.set(key, control);
  }
  const ownControl = control;
  ownControl.waiters++;
  let released = false;
  let onCallerAbort: (() => void) | undefined;
  const releaseWaiter = (abortReason?: unknown) => {
    if (released) return;
    released = true;
    ownControl.waiters = Math.max(0, ownControl.waiters - 1);
    if (abortReason !== undefined && ownControl.waiters === 0) {
      if (uniprotEntryControls.get(key) === ownControl) {
        uniprotEntryControls.delete(key);
        uniprotEntryFlights.delete(key);
      }
      ownControl.controller.abort(abortReason);
    }
  };

  if (options?.signal) {
    const sig = options.signal;
    onCallerAbort = () => {
      releaseWaiter(sig.reason ?? new DOMException("This operation was aborted", "AbortError"));
    };
    sig.addEventListener("abort", onCallerAbort, { once: true });
  }

  try {
    const clearEpoch = uniprotEntryClearEpoch;
    return await sharedFlight(
      uniprotEntryFlights,
      key,
      async () => {
        try {
          const response = await fetchWithRetry(
            `https://rest.uniprot.org/uniprotkb/${encodeURIComponent(key)}.json`,
            {
              headers: { Accept: "application/json" },
              timeout: 15000,
              signal: ownControl.controller.signal,
            },
            2,
            1200
          );
          if (!response.ok) {
            return { ok: false as const, status: response.status };
          }
          const data = await response.json();
          if (clearEpoch === uniprotEntryClearEpoch && data && typeof data === "object") {
            uniprotEntryJsonCache.set(key, data);
          }
          return { ok: true as const, status: 200 as const, data };
        } finally {
          if (uniprotEntryControls.get(key) === ownControl) {
            uniprotEntryControls.delete(key);
          }
        }
      },
      { signal: options?.signal }
    );
  } finally {
    if (onCallerAbort && options?.signal) {
      options.signal.removeEventListener("abort", onCallerAbort);
    }
    releaseWaiter();
  }
}

export async function resolveGeneToUniprot(gene: string, options?: UniprotCacheOptions): Promise<string | null> {
  const normGene = normalizeGeneSymbol(gene).toUpperCase();

  const geneToUniprotStatic: Record<string, string> = {
    PAH: "P00439",
    FGFR3: "P22607",
    GBA1: "P04062",
    NAE1: "Q13564",
  };

  const cache = options?.l1Cache ?? uniprotCache;

  if (geneToUniprotStatic[normGene]) {
    const staticId = geneToUniprotStatic[normGene];
    cache.set(normGene, staticId);
    cache.set(buildUniprotIdKey(normGene), staticId);
    return staticId;
  }

  return getCachedOrFetch({
    key: buildUniprotIdKey(normGene),
    source: "UniProt Search API",
    l1Cache: cache,
    ttlSeconds: 30 * 24 * 60 * 60,
    bypassSqlite: options?.bypassSqlite,
    fetcher: async () => {
      try {
        const searchUrl = `https://rest.uniprot.org/uniprotkb/search?query=gene_exact:${encodeURIComponent(normGene)}+AND+organism_id:9606+AND+reviewed:true&fields=accession&format=json&size=1`;
        console.log(`[UniProt] Resolving gene symbol ${normGene} via search API...`);
        const res = await fetchWithRetry(searchUrl, {
          headers: { "User-Agent": "Missense-Structural-Explorer/1.0" },
          timeout: 15000,
          // Deliberately no caller `signal` here: this fill is shared by every concurrent caller of
          // the same key (cache-registry dedupes per key), so one request's deadline must not cancel
          // the lookup other callers are waiting on. The route races its own budget instead.
          ...(options?.cappedByCaller ? { cappedByCaller: true } : {}),
        });
        // No answer, so it is not known whether UniProt has an entry for this symbol. Returning null
        // made the route tell the user their gene symbol was wrong.
        if (!res.ok) {
          console.warn(`[UniProt] Gene lookup failed with status: ${res.status}`);
          throw new SourceAnswerError(`UniProt did not answer the gene lookup for ${normGene} (HTTP ${res.status}).`, res.status);
        }
        const data = await res.json() as any;
        if (!data || typeof data !== "object" || !Array.isArray(data.results)) {
          throw new SourceAnswerError(`UniProt returned a malformed gene lookup response for ${normGene}.`);
        }
        if (data.results.length > 0) {
          const uniprotId = data.results[0]?.primaryAccession;
          if (typeof uniprotId !== "string" || uniprotId.trim().length === 0) {
            throw new SourceAnswerError(`UniProt returned a gene lookup entry without a valid primaryAccession for ${normGene}.`);
          }
          return uniprotId;
        }
      } catch (err) {
        console.error(`[UniProt] Gene lookup error:`, err);
        throw err;
      }
      // UniProt answered, with no reviewed human entry for this symbol.
      return null;
    }
  });
}

/**
 * UniProt ENTRY NAME (mnemonic) grammar — `INT11_HUMAN`, `A0A087WXT8_HUMAN`.
 *
 * The underscore is decisive: no UniProt ACCESSION contains one, so this can never misread
 * `Q5TA45` (or an isoform id such as `P04637-2`) as a name.
 */
export const UNIPROT_ENTRY_NAME_PATTERN = /^[A-Z0-9]{1,12}_[A-Z0-9]{1,10}$/;

/** True for a UniProt entry NAME — the identifier form that is NOT an accession. */
export function isUniprotEntryName(value: unknown): boolean {
  return typeof value === "string" && UNIPROT_ENTRY_NAME_PATTERN.test(value.trim().toUpperCase());
}

/**
 * Cached as a wrapper so a definitive "UniProt has no such entry name" is distinguishable from a
 * lookup that never happened — LRUCache's value type excludes null.
 */
export const uniprotEntryNameCache = new LRUCache<string, { accession: string | null }>({ max: 500 });
defaultCacheRegistry.registerCache("uniprotEntryNameCache", uniprotEntryNameCache, {
  ttlDesc: "30d (immutable)",
});

/**
 * Converts a UniProt ENTRY NAME to its ACCESSION (`INT11_HUMAN` -> `Q5TA45`).
 *
 * WHY THIS EXISTS
 * ---------------
 * Ensembl's GRCh37 archive answers VEP's `swissprot` field with the entry NAME, while the GRCh38
 * host answers with the accession — verified live for the SAME locus
 * (`Chr1(GRCh37):g.1256452C>A` -> `swissprot: ["INT11_HUMAN"]`, GRCh38 -> `["Q5TA45.162"]`).
 * The coordinate pipeline forwards `swissprot[0]` as `uniprotId`, so on GRCh37 every missense
 * coordinate whose consequence carried that field was refused with
 * `422 Invalid UniProt accession ID format: "INT11_HUMAN"` — a metadata field killing an otherwise
 * perfectly resolved variant.
 *
 * The query is UniProt's exact `id:` field (the entry name), deliberately NOT a gene lookup: the
 * GRCh37 annotation predates the gene rename and reports `CPSF3L`, the retired symbol, while the
 * entry name itself is unambiguous. The returned accession is re-checked against the accession
 * grammar, so a surprising payload degrades to "no accession" instead of entering the pipeline.
 *
 * Never throws for an unusable name (returns null); provider failures throw so the caller decides
 * whether to degrade or retry, exactly like the other lookups in this module.
 */
export async function resolveUniprotEntryNameToAccession(
  entryName: string,
  options?: UniprotCacheOptions
): Promise<string | null> {
  const key = entryName.trim().toUpperCase();
  if (!isUniprotEntryName(key)) return null;

  const result = await getCachedOrFetch<{ accession: string | null }>({
    key: buildUniprotEntryNameKey(key),
    source: "UniProt Search API (entry name)",
    l1Cache: options?.l1Cache ?? uniprotEntryNameCache,
    ttlSeconds: 30 * 24 * 60 * 60,
    bypassSqlite: options?.bypassSqlite,
    fetcher: async () => {
      const url =
        `https://rest.uniprot.org/uniprotkb/search?query=${encodeURIComponent(`id:${key}`)}` +
        `&fields=accession,id&format=json&size=2`;
      /**
       * ONE attempt under a short cap, because this lookup is METADATA around an answer that is
       * already established: a retry envelope here would spend the request's remaining budget (and
       * the caller's patience) on an optional field. `cappedByCaller` keeps our strict cap from
       * ejecting UniProt for the sequence/isoform fetches that ARE required for the analysis.
       */
      const response = await fetchWithRetry(
        url,
        {
          headers: { "User-Agent": "Missense-Structural-Explorer/1.0" },
          timeout: 4000,
          cappedByCaller: true,
          ...(options?.signal ? { signal: options.signal } : {}),
        },
        1,
        0
      );

      // The provider answered about the REQUEST: this entry name is not one it knows.
      if (response.status === 400 || response.status === 404) return { accession: null };
      if (!response.ok) {
        throw new Error(`UniProt entry-name lookup failed with status ${response.status}`);
      }

      const data = (await response.json()) as any;
      // Match the entry name EXACTLY: `id:` is precise, but a differently-shaped payload must not
      // let a neighbouring hit's accession be attached to this name.
      const hit = (data?.results ?? []).find(
        (entry: any) => String(entry?.uniProtkbId ?? "").toUpperCase() === key
      );
      const accession = String(hit?.primaryAccession ?? "").trim().toUpperCase();
      return { accession: UNIPROT_PATTERN.test(accession) ? accession : null };
    },
  });

  return result.accession;
}

/**
 * One Ensembl transcript's place in UniProt's isoform model.
 *
 * `isoformId` is the id whose residue numbering that transcript's protein follows — the datum
 * VEP supplies as `uniprot_isoform` on current releases and that the GRCh37 archive omits.
 */
export interface UniprotIsoformRef {
  /** Versionless Ensembl transcript id, e.g. `ENST00000540437`. */
  transcriptId: string;
  /** Versionless Ensembl protein id, e.g. `ENSP00000445001`. */
  proteinId?: string;
  /** `Q5TA45` (canonical) or an isoform id such as `Q5TA45-5`. */
  isoformId: string;
}

/** Reference data UniProt states about an entry that a provider's payload can be missing. */
export interface UniprotEntryReferenceData {
  /** HGNC-approved symbol UniProt reports (`INTS11`), when it reports one. */
  geneSymbol?: string;
  /** Every symbol UniProt lists for this entry — primary AND synonyms (`INTS11`, `CPSF3L`, …). */
  geneSymbols: string[];
  /** Ensembl transcript -> isoform assignment, from the entry's Ensembl cross-references. */
  isoforms: UniprotIsoformRef[];
  /**
   * Versionless Ensembl transcript id -> its protein id, versioned when UniProt gives the version.
   * Filled also for single-sequence entries, whose cross-references name no isoform. A link only:
   * it does not say the protein has the entry's sequence.
   */
  transcriptToProtein: Record<string, string>;
}

export const uniprotEntryReferenceCache = new LRUCache<string, UniprotEntryReferenceData>({ max: 500 });
defaultCacheRegistry.registerCache("uniprotEntryReferenceCache", uniprotEntryReferenceCache, {
  ttlDesc: "30d (immutable)",
});

/** `ENST00000540437.5` -> `ENST00000540437`; empty when the value carries no identifier. */
function versionlessId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const id = value.trim().split(".")[0]?.trim().toUpperCase();
  return id || undefined;
}

/**
 * UniProt's gene symbols and per-transcript isoform assignment for an accession.
 *
 * WHY THIS EXISTS
 * ---------------
 * Ensembl's GRCh37 archive answers VEP with an annotation release that predates two fields the
 * pipeline depends on:
 *
 *   - `swissprot` carries the entry NAME (`INT11_HUMAN`) instead of the accession (`Q5TA45.162`);
 *   - `uniprot_isoform` is absent entirely, and the gene symbol is the RETIRED one (`CPSF3L`).
 *
 * Consequences, both measured live on `Chr1(GRCh37):g.1256452C>A`:
 *   - the accession-format mismatch refused a resolvable coordinate with a 422 (see
 *     `resolveUniprotEntryNameToAccession`);
 *   - with the numbering unannotated, the route kept the GRCh37 archive's own canonical transcript
 *     (`ENST00000540437`, numbered on isoform `Q5TA45-5` → `p.Arg23Leu`) while the analysis models
 *     canonical `Q5TA45` (position 23 is `S`), so the pipeline refused the variant with a
 *     wild-type mismatch — or would have modelled the WRONG residue had the letters coincided.
 *
 * UniProt states both facts authoritatively, so they are read here rather than guessed:
 * `genes[].geneName` is the current symbol and `synonyms` name the retired ones; the Ensembl
 * cross-references carry `isoformId` per transcript.
 *
 * Never invents a value: an unknown accession (4xx) yields empty reference data, and a provider
 * failure throws so the caller can keep the answer and disclose the missing basis.
 */
export async function fetchUniprotEntryReferenceData(
  canonicalAccession: string,
  options?: UniprotCacheOptions
): Promise<UniprotEntryReferenceData> {
  const key = canonicalAccession.trim().toUpperCase();
  if (!key) return { geneSymbols: [], isoforms: [], transcriptToProtein: {} };

  return getCachedOrFetch<UniprotEntryReferenceData>({
    key: buildUniprotEntryReferenceKey(key),
    source: "UniProt entry (gene symbols, Ensembl isoform xrefs)",
    l1Cache: options?.l1Cache ?? uniprotEntryReferenceCache,
    ttlSeconds: 30 * 24 * 60 * 60,
    bypassSqlite: options?.bypassSqlite,
    /**
     * A partial or empty payload is not a fact about the protein — the same lesson as the isoform
     * FASTA endpoint, which answers 200 with a zero-byte body for accessions it cannot serve.
     */
    shouldCache: (data) => data.geneSymbols.length > 0 || data.isoforms.length > 0,
    fetcher: async () => {
      const response = await fetchWithRetry(
        `https://rest.uniprot.org/uniprotkb/${encodeURIComponent(key)}.json` +
          `?fields=xref_ensembl,gene_primary,gene_synonym`,
        {
          headers: { Accept: "application/json" },
          // Advisory enrichment around an answer that is already established: one attempt under our
          // own cap, so it cannot eject UniProt for the sequence fetches that ARE required.
          timeout: 8000,
          cappedByCaller: true,
          ...(options?.signal ? { signal: options.signal } : {}),
        },
        1,
        0
      );

      // The provider answered about the REQUEST: UniProt has no entry for this accession.
      if (response.status === 400 || response.status === 404) {
        return { geneSymbols: [], isoforms: [], transcriptToProtein: {} };
      }
      if (!response.ok) {
        throw new Error(`UniProt entry lookup failed with status ${response.status}`);
      }

      const data = (await response.json()) as any;

      const genes: any[] = Array.isArray(data?.genes) ? data.genes : [];
      const primary = typeof genes[0]?.geneName?.value === "string" ? genes[0].geneName.value.trim() : "";
      const symbols: string[] = [];
      for (const value of [
        primary,
        ...genes.flatMap((gene) => (gene?.synonyms ?? []).map((s: any) => s?.value)),
      ]) {
        const symbol = typeof value === "string" ? value.trim().toUpperCase() : "";
        if (symbol && !symbols.includes(symbol)) symbols.push(symbol);
      }

      const xrefs: any[] = Array.isArray(data?.uniProtKBCrossReferences)
        ? data.uniProtKBCrossReferences
        : [];
      const isoforms: UniprotIsoformRef[] = [];
      const transcriptToProtein: Record<string, string> = {};
      for (const xref of xrefs) {
        if (xref?.database !== "Ensembl") continue;
        const isoformId = typeof xref?.isoformId === "string" ? xref.isoformId.trim().toUpperCase() : "";
        // Only this entry's own isoforms: a neighbouring entry's id must never be attached.
        if (isoformId && isoformId !== key && !isoformId.startsWith(`${key}-`)) continue;
        const transcriptId = versionlessId(xref?.id);
        if (!transcriptId) continue;
        const rawProteinId = (xref?.properties ?? []).find((p: any) => p?.key === "ProteinId")?.value;
        const proteinId = versionlessId(rawProteinId);
        if (proteinId) transcriptToProtein[transcriptId] = String(rawProteinId).trim().toUpperCase();
        if (isoformId) isoforms.push({ transcriptId, ...(proteinId ? { proteinId } : {}), isoformId });
      }

      return { ...(primary ? { geneSymbol: primary } : {}), geneSymbols: symbols, isoforms, transcriptToProtein };
    },
  });
}

export const uniprotSeqCache = new LRUCache<string, string>({ max: 500 });
defaultCacheRegistry.registerCache("uniprotSeqCache", uniprotSeqCache, { ttlDesc: "30d" });

/** One annotated isoform of a UniProt entry, with the sequence its residue numbers refer to. */
export interface UniprotIsoform {
  /** Isoform accession: `Q9Y305` (canonical) or `Q9Y305-4`. */
  id: string;
  sequence: string;
  /** Entry mnemonic from the FASTA header (`ACOT9_HUMAN`). Not always the gene symbol: P53_HUMAN is TP53. */
  entryName?: string;
  /** Primary gene name from the header's `GN=` field (`TP53`), when UniProt gives one. */
  geneName?: string;
}

export const uniprotIsoformsCache = new LRUCache<string, UniprotIsoform[]>({ max: 300 });
defaultCacheRegistry.registerCache("uniprotIsoformsCache", uniprotIsoformsCache, {
  ttlDesc: "30d (immutable)",
});

/**
 * Every isoform sequence of a UniProt entry, canonical first.
 *
 * WHY: a protein notation's residue numbers belong to whichever protein the reporting pipeline
 * used, and MANE Select routinely follows a NON-canonical isoform (ACOT9: MANE `NP_001032248.1`
 * = `Q9Y305-4`, whose numbering differs from canonical `Q9Y305` by a 9-residue insertion).
 * Mapping a position onto the canonical sequence requires both sequences, so both are fetched
 * here and cached — they are immutable reference data.
 */
export async function fetchUniprotIsoforms(
  accession: string,
  options?: UniprotCacheOptions
): Promise<UniprotIsoform[]> {
  const key = accession.toUpperCase();
  const cache = options?.l1Cache ?? uniprotIsoformsCache;

  return getCachedOrFetch({
    key: buildUniprotIsoformKey(key),
    source: "UniProt FASTA (isoforms)",
    l1Cache: cache,
    ttlSeconds: 30 * 24 * 60 * 60,
    bypassSqlite: options?.bypassSqlite,
    // An EMPTY record set is not a fact about the protein: this endpoint answers HTTP 200 with a
    // zero-byte body for accessions it cannot serve (verified live for `Q00000`, `Q9Y305-9`).
    // Caching that as "this entry has no sequences" bricked the accession for 30 days in L1+L2.
    shouldCache: (isoforms) => isoforms.length > 0,
    isUsable: (isoforms) => Array.isArray(isoforms) && isoforms.length > 0,
    fetcher: async () => {
      // MUST use a query endpoint: the single-entry `/uniprotkb/{acc}.fasta` endpoint
      // silently IGNORES `includeIsoform=true` and returns only the canonical record, which made
      // every isoform-numbered notation look like an unknown isoform. `search` returned the same
      // records as `stream` for 40 of 40 proteins (at most 37 each, so one page holds them all), and
      // answered a first request in 0.23 s on average against 1.02 s (2027-01-02, 24 proteins each).
      const url =
        `https://rest.uniprot.org/uniprotkb/search?query=accession:${encodeURIComponent(key)}` +
        `&format=fasta&includeIsoform=true&size=500`;
      const quick = options?.quickAttemptMs;
      const response = await fetchWithRetry(url, {
        timeout: quick ?? 20000,
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(quick || options?.cappedByCaller ? { cappedByCaller: true } : {}),
      }, ...(quick ? ([2, 250] as const) : []));
      if (!response.ok) {
        throw new SourceAnswerError(`Failed to fetch UniProt isoforms for ${key} (status ${response.status})`, response.status);
      }
      const text = await response.text();
      const isoforms: UniprotIsoform[] = [];
      let current: UniprotIsoform | null = null;
      for (const rawLine of text.split("\n")) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.startsWith(">")) {
          // `sp|Q9Y305-4|ACOT9_HUMAN ...` -> Q9Y305-4 / ACOT9_HUMAN
          const parts = line.slice(1).split("|");
          const id = parts[1]?.trim();
          const geneName = /\bGN=(\S+)/.exec(line)?.[1];
          current = id ? { id, sequence: "", entryName: parts[2]?.trim().split(" ")[0], ...(geneName ? { geneName } : {}) } : null;
          if (current) isoforms.push(current);
          continue;
        }
        if (current) current.sequence += line;
      }
      const usable = isoforms.filter((iso) => iso.sequence.length > 0);
      if (usable.length === 0) {
        throw new SourceAnswerError(
          `UniProt returned no sequence records for ${key}; treating as a provider failure rather than an empty entry`
        );
      }
      return usable;
    },
  });
}

/** Where a RefSeq protein accession sits in UniProt's isoform model. */
export interface RefSeqProteinMapping {
  /** Parent (canonical) UniProt accession, e.g. `Q9Y305`. */
  accession: string;
  proteinId: string;
  /** Isoform whose sequence that protein is: `Q9Y305-1` for canonical, else e.g. `Q9Y305-4`. */
  isoformId?: string;
  /** Transcript this protein is the product of (`NM_…` for RefSeq, `ENST…` for Ensembl). */
  transcriptId?: string;

  /** HGNC symbol when UniProt reports one. */
  geneSymbol?: string;
}

/**
 * Cached as a wrapper because LRUCache's value type excludes null: a definitive "UniProt has no
 * entry for this accession" is still worth caching, so it is stored as `{ mapping: null }`.
 */
export const refSeqProteinCache = new LRUCache<string, { mapping: RefSeqProteinMapping | null }>({
  max: 500,
});
defaultCacheRegistry.registerCache("refSeqProteinCache", refSeqProteinCache, {
  ttlDesc: "30d (immutable)",
});

/**
 * Result of a RefSeq-protein lookup.
 *
 * A DEFINITIVE negative ("UniProt reviewed-human has no such entry") and a PROVIDER FAILURE must
 * not be the same value: the first is a fact about the user's accession and may be cached; the
 * second is a fact about our connection and must never be. Collapsing them (returning `null` for
 * both) once cached a single transient 4xx as "this accession does not exist" for 30 days, in L1
 * and in SQLite, with a message that blamed the user's input.
 */
export type RefSeqLookupResult =
  | { kind: "found"; mapping: RefSeqProteinMapping }
  | { kind: "absent" };

/**
 * Maps a RefSeq protein accession (`NP_001032248.1`) to its UniProt entry AND isoform.
 *
 * The query is filtered to `reviewed:true` + human on purpose. Without that filter the FIRST
 * ranked hit for an accession is frequently an unreviewed TrEMBL record (measured: 9 of 12
 * sampled accessions, e.g. `NP_005219.2` → `F2YGG7` instead of reviewed `P00533`), and the caller
 * — which must pick a sequence to number against — would model an unreviewed protein while
 * reporting `numberingVerified: true`.
 *
 * Throws on provider failure; 4xx request errors and definitive negatives are reported as
 * `absent`. Callers convert a throw into an upstream-unavailable answer.
 */
export async function resolveRefSeqProtein(
  proteinAccession: string,
  options?: UniprotCacheOptions
): Promise<RefSeqLookupResult> {
  const key = proteinAccession.trim().toUpperCase();
  const cache = options?.l1Cache ?? refSeqProteinCache;
  if (!/^NP_\d+(\.\d+)?$/.test(key)) return { kind: "absent" };

  return getCachedOrFetch<RefSeqLookupResult>({
    key: buildRefSeqProteinKey(key),
    source: "UniProt Search API (RefSeq xref)",
    l1Cache: cache,
    ttlSeconds: 30 * 24 * 60 * 60,
    bypassSqlite: options?.bypassSqlite,
    // Both answers are facts about the accession and are kept for the TTL; failures THROW, so they
    // never reach the cache. (This predicate once admitted only `absent`, which re-asked UniProt for
    // every successful mapping.)
    shouldCache: (result) => result.kind === "found" || result.kind === "absent",
    fetcher: async () => {
      const url =
        `https://rest.uniprot.org/uniprotkb/search?query=` +
        `xref:refseq-${encodeURIComponent(key)}+AND+reviewed:true+AND+organism_id:9606` +
        `&fields=xref_refseq,gene_primary&format=json&size=1`;
      const response = await fetchWithRetry(url, {
        headers: { "User-Agent": "Missense-Structural-Explorer/1.0" },
        timeout: 15000,
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(options?.cappedByCaller ? { cappedByCaller: true } : {}),
      });

      if (response.status === 400 || response.status === 404) {
        // The provider answered about the REQUEST: this accession is not one it knows.
        return { kind: "absent" };
      }
      if (!response.ok) {
        throw new Error(`UniProt RefSeq lookup failed with status ${response.status}`);
      }

      const data = (await response.json()) as any;
      const entry = data?.results?.[0];
      if (!entry?.primaryAccession) return { kind: "absent" };

      const xrefs: any[] = entry.uniProtKBCrossReferences ?? [];
      const versionless = key.split(".")[0];
      const match =
        xrefs.find((x) => x?.database === "RefSeq" && x?.id?.toUpperCase() === key) ??
        xrefs.find(
          (x) => x?.database === "RefSeq" && x?.id?.toUpperCase()?.split(".")[0] === versionless
        );

      const transcriptId = match?.properties?.find(
        (p: any) => p?.key === "NucleotideSequenceId"
      )?.value;

      return {
        kind: "found",
        mapping: {
          accession: String(entry.primaryAccession).toUpperCase(),
          proteinId: match?.id ?? key,
          isoformId: match?.isoformId ? String(match.isoformId).toUpperCase() : undefined,
          transcriptId: transcriptId ? String(transcriptId) : undefined,
          geneSymbol: entry?.genes?.[0]?.geneName?.value,
        },
      };
    },
  });
}

/**
 * Maps an Ensembl protein accession (`ENSP00000493543.1`) to its UniProt entry AND isoform — the
 * Ensembl counterpart of {@link resolveRefSeqProtein}, with the same reviewed-human filter, the
 * same "absent is a fact, failure is not" contract, and the same cache.
 *
 * `isoformId` is set only when UniProt names the isoform, and a cross-reference does not promise
 * identical sequences — so this answers "which ENTRY", and the caller establishes the numbering from
 * the Ensembl protein's own sequence (see `resolveAccessionedProteinNotation`).
 */
export async function resolveEnsemblProtein(
  proteinAccession: string,
  options?: UniprotCacheOptions
): Promise<RefSeqLookupResult> {
  const key = proteinAccession.trim().toUpperCase();
  const cache = options?.l1Cache ?? refSeqProteinCache;
  if (!/^ENSP\d+(\.\d+)?$/.test(key)) return { kind: "absent" };
  const versionless = key.split(".")[0];

  return getCachedOrFetch<RefSeqLookupResult>({
    key: buildRefSeqProteinKey(`ensembl:${key}`),
    source: "UniProt Search API (Ensembl xref)",
    l1Cache: cache,
    ttlSeconds: 30 * 24 * 60 * 60,
    bypassSqlite: options?.bypassSqlite,
    shouldCache: (result) => result.kind === "found" || result.kind === "absent",
    fetcher: async () => {
      const url =
        `https://rest.uniprot.org/uniprotkb/search?query=` +
        `xref:ensembl-${encodeURIComponent(versionless)}+AND+reviewed:true+AND+organism_id:9606` +
        `&fields=xref_ensembl,gene_primary&format=json&size=1`;
      const response = await fetchWithRetry(url, {
        headers: { "User-Agent": "Missense-Structural-Explorer/1.0" },
        timeout: 15000,
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(options?.cappedByCaller ? { cappedByCaller: true } : {}),
      });

      if (response.status === 400 || response.status === 404) return { kind: "absent" };
      if (!response.ok) {
        throw new Error(`UniProt Ensembl lookup failed with status ${response.status}`);
      }

      const data = (await response.json()) as any;
      const entry = data?.results?.[0];
      if (!entry?.primaryAccession) return { kind: "absent" };

      // In UniProt's Ensembl xrefs the id is the TRANSCRIPT; the protein sits in `ProteinId`.
      const xrefs: any[] = entry.uniProtKBCrossReferences ?? [];
      const proteinIdOf = (x: any) =>
        String(x?.properties?.find((p: any) => p?.key === "ProteinId")?.value ?? "").toUpperCase();
      const match =
        xrefs.find((x) => x?.database === "Ensembl" && proteinIdOf(x) === key) ??
        xrefs.find((x) => x?.database === "Ensembl" && proteinIdOf(x).split(".")[0] === versionless);
      if (!match) return { kind: "absent" };

      return {
        kind: "found",
        mapping: {
          accession: String(entry.primaryAccession).toUpperCase(),
          proteinId: proteinIdOf(match) || key,
          isoformId: match.isoformId ? String(match.isoformId).toUpperCase() : undefined,
          transcriptId: typeof match.id === "string" ? match.id : undefined,
          geneSymbol: entry?.genes?.[0]?.geneName?.value,
        },
      };
    },
  });
}

/**
 * The MANE Select protein of an entry, and the UniProt isoform it corresponds to.
 *
 * Needed to scope an AMBIGUITY check to the numberings a notation could plausibly be reported on.
 * A bare protein notation is, in practice, either canonical-numbered or MANE-numbered — labs report
 * the MANE protein — so comparing only those two keeps the refusal set to the real hazard. Measured
 * for ACOT9: 3.4% of positions are ambiguous between canonical and MANE, versus 14.8% once all four
 * isoforms are admitted, and the extra 11.4% comes from isoforms no report would be numbered on.
 */
export async function fetchManeIsoformId(
  uniprotId: string,
  options?: UniprotCacheOptions
): Promise<{ proteinId: string; isoformId?: string } | null> {
  const key = uniprotId.trim().toUpperCase();
  const result = await getCachedOrFetch<{
    mane: { proteinId: string; isoformId?: string } | null;
    /** True only when the response was an entry response for THIS accession. */
    entryConfirmed?: boolean;
  }>({
    key: buildManeIsoformKey(key),
    source: "UniProt entry (MANE-Select xref)",
    l1Cache: options?.l1Cache ?? uniprotIsoformsCache,
    ttlSeconds: 30 * 24 * 60 * 60,
    bypassSqlite: options?.bypassSqlite,
    // Cache the absence ONLY when the payload positively asserts it (an entry response for THIS
    // accession that carries cross-references but no MANE-Select one). A truncated or partial 200
    // cached as "this gene has no MANE protein" produced false ambiguity refusals for a month.
    shouldCache: (value) => Boolean(value?.mane) || value?.entryConfirmed === true,
    fetcher: async () => {
      const entryRes = await fetchUniprotEntryJson(key, {
        signal: options?.signal,
      });
      if (!entryRes.ok) {
        throw new SourceAnswerError(`UniProt entry lookup failed with status ${entryRes.status}`, entryRes.status);
      }
      const data = entryRes.data;
      const xrefs: any[] = data?.uniProtKBCrossReferences ?? [];
      const entryConfirmed =
        String(data?.primaryAccession ?? "").toUpperCase() === key && xrefs.length > 0;
      const maneXref = xrefs.find((x) => x?.database === "MANE-Select");
      const proteinId = maneXref?.properties?.find((p: any) => p?.key === "RefSeqProteinId")?.value;
      if (!proteinId && !maneXref?.isoformId) {
        return { mane: null, entryConfirmed };
      }

      // The MANE-Select xref states the isoform itself (`isoformId: Q9Y305-4`); the RefSeq
      // cross-reference is the fallback for entries that omit it.
      let isoformId = maneXref?.isoformId ? String(maneXref.isoformId).toUpperCase() : undefined;
      if (!isoformId && proteinId) {
        const refSeq = xrefs.find(
          (x) =>
            x?.database === "RefSeq" &&
            String(x?.id ?? "").toUpperCase() === String(proteinId).toUpperCase()
        );
        isoformId = refSeq?.isoformId ? String(refSeq.isoformId).toUpperCase() : undefined;
      }

      return {
        mane: {
          proteinId: proteinId ? String(proteinId).toUpperCase() : key,
          isoformId,
        },
      };
    },
  });
  return result.mane;
}

/**
 * The isoform UniProt DISPLAYS as the entry's canonical sequence (from the ALTERNATIVE PRODUCTS
 * comment: the isoform with `isoformSequenceStatus: "Displayed"`).
 *
 * Needed for entries whose displayed canonical is isoform N≠1 (e.g. `P02458-2` for COL2A1):
 * UniProt's RefSeq xref then names that id, while the FASTA record is labelled with the bare
 * accession — so the id looks unknown unless the two are reconciled. Only consulted when a
 * declared isoform id had no matching record, so the common path pays nothing.
 */
export async function fetchDisplayedIsoformId(
  uniprotId: string,
  options?: UniprotCacheOptions
): Promise<string | undefined> {
  const key = uniprotId.trim().toUpperCase();
  const result = await getCachedOrFetch<{ isoformId: string | null }>({
    key: buildDisplayedIsoformKey(key),
    source: "UniProt entry (alternative products)",
    l1Cache: options?.l1Cache ?? uniprotIsoformsCache,
    ttlSeconds: 30 * 24 * 60 * 60,
    bypassSqlite: options?.bypassSqlite,
    fetcher: async () => {
      const response = await fetchWithRetry(
        `https://rest.uniprot.org/uniprotkb/${encodeURIComponent(key)}.json?fields=cc_alternative_products`,
        { headers: { Accept: "application/json" }, timeout: 15000, ...(options?.signal ? { signal: options.signal } : {}), ...(options?.cappedByCaller ? { cappedByCaller: true } : {}) }
      );
      if (!response.ok) {
        throw new Error(`UniProt entry lookup failed with status ${response.status}`);
      }
      const data = (await response.json()) as any;
      // A 200 that is not an entry (UniProt answers some unknown accessions with an empty body) says
      // nothing about the protein; throwing keeps it out of the 30-day cache.
      if (typeof data?.primaryAccession !== "string") {
        throw new Error(`UniProt returned no entry for ${key}`);
      }
      const comment = (data?.comments ?? []).find(
        (c: any) => c?.commentType === "ALTERNATIVE PRODUCTS"
      );
      const displayed = (comment?.isoforms ?? []).find(
        (iso: any) => iso?.isoformSequenceStatus === "Displayed"
      );
      return {
        isoformId: displayed?.isoformIds?.[0]
          ? String(displayed.isoformIds[0]).toUpperCase()
          : null,
      };
    },
  });
  return result.isoformId ?? undefined;
}

export async function fetchUniprotSequence(uniprotId: string, options?: UniprotCacheOptions): Promise<string> {
  const key = uniprotId.toUpperCase();
  const cache = options?.l1Cache ?? uniprotSeqCache;

  return getCachedOrFetch({
    key: buildUniprotSequenceKey(key),
    source: "UniProt FASTA",
    l1Cache: cache,
    ttlSeconds: 30 * 24 * 60 * 60,
    bypassSqlite: options?.bypassSqlite,
    // An empty sequence is not a fact about the protein (UniProt can answer 200 with an empty body,
    // see `fetchUniprotIsoforms`); it must not be cached for 30 days, nor served if it was.
    shouldCache: (seq) => typeof seq === "string" && seq.length > 0,
    isUsable: (seq) => typeof seq === "string" && seq.length > 0,
    fetcher: async () => {
      const url = `https://rest.uniprot.org/uniprotkb/${key}.fasta`;
      const budgetSignal = AbortSignal.timeout(SEQUENCE_LOOKUP_BUDGET_MS);
      const response = await fetchWithRetry(url, {
        timeout: 15000,
        deadlineAt: Date.now() + SEQUENCE_LOOKUP_BUDGET_MS,
        signal: options?.signal ? AbortSignal.any([options.signal, budgetSignal]) : budgetSignal,
        ...(options?.cappedByCaller ? { cappedByCaller: true } : {}),
      });
      if (!response.ok) {
        throw new SourceAnswerError(`Failed to fetch UniProt sequence for ${key} (status ${response.status})`, response.status);
      }
      const text = await response.text();
      const lines = text.split("\n");
      const sequenceLines = lines.filter(line => !line.startsWith(">") && line.trim() !== "");
      const seq = sequenceLines.join("").replace(/\s/g, "");
      return seq;
    }
  });
}

export interface UniprotFeature {
  type: string;            // e.g. "Active site", "Binding site", "Region", "Domain"
  description: string;
  /**
   * Residue positions (1-indexed, inclusive). For a `Disulfide bond` these are the two bonded
   * cysteines, NOT a covered span: read it with `featureCoversResidue` (src/shared/functionalSites.ts),
   * never with `start <= pos <= end` — that test once gave PM1 to every residue between the cysteines.
   */
  start: number;
  end: number;
  interproId?: string;
  evidence?: UniprotFeatureEvidence[];
  change?: { from: string; to: string[] };
}

export interface UniprotFeaturesResult {
  features: UniprotFeature[];
  /** Gene name as reported by UniProt */
  geneName: string;
  subunitComment?: string | null;
  isMultimer?: boolean;
  sequenceLength?: number;
  /** UniProt's curated binary interactions (IntAct), the only source a heteromer partner's accession is
   *  taken from: a gene symbol named in the SUBUNIT sentence is resolved against this list or not at all. */
  interactionPartners?: UniprotInteractionPartner[];
  reviewed?: boolean;
  entryVersion?: number | null;
  lastAnnotationUpdate?: string | null;
  secondaryStructure?: SecondaryStructureElement[];
  /** The entry's single mature chain, when it has exactly one (see `UniprotFeaturesData.processedChain`). */
  processedChain?: { start: number; end: number } | null;
  domainMatches?: DomainMatch[];
  /**
   * `ok`: UniParc answered. `error`: it did not (a gap in this run, never cached). `unsupported`: the
   * accession is an isoform (`P04637-2`), which UniParc has no entry for and whose matches would be
   * canonical-sequence coordinates anyway; InterPro was not read, and that is stable, so it caches.
   */
  domainMatchesStatus?: "ok" | "error" | "unsupported";
  /** `error`: InterPro did not answer, so the matches carry no `entryType` (never cached). Absent when there are no matches. */
  entryTypesStatus?: "ok" | "error";
  uniparcId?: string | null;
}

export interface UniprotInteractionPartner {
  accession: string;
  gene: string | null;
  experiments: number | null;
  /** UniProt's flag: the partner is from another species. */
  organismDiffer?: boolean;
}

/** Feature types we care about for clinical/functional/domain annotation */
const RELEVANT_FEATURE_TYPES = new Set([
  "Active site",
  "Binding site",
  "Metal binding",
  "Site",
  "Domain",
  "Region",
  "Motif",
  "Repeat",
  "Zinc finger",
  "DNA binding",
  "Transmembrane",
  "Compositional bias",
  "Coiled coil",
  "Disulfide bond",
  "Modified residue",
  "Mutagenesis",
  // Read so the Functional domains tab can say what is annotated rather than silently leave it out:
  // a glycosylated or cross-linked residue, a signal peptide or a membrane topology were dropped here
  // while the tab's absence sentence claimed "no PTM contains residue N".
  "Glycosylation",
  "Cross-link",
  "Lipidation",
  "Signal",
  "Propeptide",
  "Transit peptide",
  "Topological domain",
  "Intramembrane",
  // UniProt's curated disease and polymorphism variants at other residues of the same protein: the
  // most relevant context for hotspot reasoning, and previously discarded.
  "Natural variant",
]);

const SECONDARY_STRUCTURE_KIND: Record<string, SecondaryStructureElement["kind"]> = {
  "Helix": "helix",
  "Beta strand": "strand",
  "Turn": "turn",
};

function readEvidence(f: any): UniprotFeatureEvidence[] {
  const out: UniprotFeatureEvidence[] = [];
  for (const e of Array.isArray(f?.evidences) ? f.evidences : []) {
    if (typeof e?.evidenceCode !== "string") continue;
    out.push({
      code: e.evidenceCode,
      ...(typeof e.source === "string" ? { source: e.source } : {}),
      ...(typeof e.id === "string" ? { id: e.id } : {}),
    });
  }
  return out;
}

/**
 * InterPro entry accession -> entry type (`domain`, `family`, `homologous_superfamily`, `binding_site`...), for one protein.
 *
 * An enrichment, never a gate: `ok: false` means the types are unknown (the tab then routes matches by the member
 * database's convention and says so), not that the protein has none.
 * - `probe: true` skips the shared `www.ebi.ac.uk` circuit breaker's gate and its failure accounting, so a flaky InterPro
 *   cannot open the breaker that PDBe, Europe PMC and IntAct share.
 * - It runs concurrently with the UniParc request (no dependency between them) and with a short cap, so it adds nothing
 *   to the shared features task beyond that cap.
 * - `page_size=200` is InterPro's maximum; a protein with more entries gets types for the first 200 only.
 */
async function fetchInterproEntryTypes(accession: string, options?: UniprotCacheOptions): Promise<{ types: Map<string, string>; ok: boolean }> {
  const types = new Map<string, string>();
  try {
    const resp = await fetchWithRetry(
      `https://www.ebi.ac.uk/interpro/api/entry/interpro/protein/uniprot/${encodeURIComponent(accession)}?page_size=200`,
      { headers: { Accept: "application/json" }, timeout: 4000, cappedByCaller: true, probe: true, ...(options?.signal ? { signal: options.signal } : {}) },
      1, // `retries` is the attempt count: one try, never a retry loop for an enrichment
      0
    );
    if (!resp.ok) return { types, ok: false };
    const json = (await resp.json()) as any;
    for (const r of Array.isArray(json?.results) ? json.results : []) {
      const acc = r?.metadata?.accession;
      const type = r?.metadata?.type;
      if (typeof acc === "string" && typeof type === "string") types.set(acc, type);
    }
    return { types, ok: true };
  } catch {
    return { types, ok: false };
  }
}

/**
 * InterPro member-database matches for an accession's canonical sequence, from UniParc.
 *
 * WHY UNIPARC: UniProtKB's InterPro cross-references carry entry names but no residue ranges, and the
 * tab used to attach an InterPro id to a UniProt "Domain" feature by fuzzy name matching (any substring
 * either way), which could link a domain to a superfamily it merely shares a word with. UniParc's
 * `sequenceFeatures` are the InterProScan matches themselves — database, signature, InterPro entry and
 * locations — on the same host as every other UniProt call. The one thing UniParc lacks, each entry's type, is read from
 * the InterPro API (`fetchInterproEntryTypes`), a second host used only for that.
 */
export async function fetchUniparcDomainMatches(
  accession: string,
  options?: UniprotCacheOptions
): Promise<{ uniparcId: string | null; matches: DomainMatch[]; entryTypesOk: boolean }> {
  // Started first so it overlaps the UniParc request; see fetchInterproEntryTypes.
  const interpro = fetchInterproEntryTypes(accession, options);
  const resp = await fetchWithRetry(
    `https://rest.uniprot.org/uniparc/accession/${encodeURIComponent(accession)}?format=json`,
    {
      headers: { Accept: "application/json" },
      timeout: 10000,
      cappedByCaller: true,
      ...(options?.signal ? { signal: options.signal } : {}),
    },
    1,
    0
  );
  if (!resp.ok) throw new Error(`UniParc lookup failed with status ${resp.status}`);
  const json = (await resp.json()) as any;
  // The entry type (domain, family, binding_site...) decides how a match is drawn. UniParc does not carry it, so it
  // comes from InterPro; a miss leaves `entryType` unset and the tab falls back to the database's own convention.
  const { types: entryTypes, ok: entryTypesOk } = await interpro;
  const matches: DomainMatch[] = [];
  for (const sf of Array.isArray(json?.sequenceFeatures) ? json.sequenceFeatures : []) {
    const database = typeof sf?.database === "string" ? sf.database : null;
    const acc = typeof sf?.databaseId === "string" ? sf.databaseId : null;
    if (!database || !acc) continue;
    const locations = (Array.isArray(sf?.locations) ? sf.locations : [])
      .map((l: any) => ({ start: Number(l?.start), end: Number(l?.end) }))
      .filter((l: { start: number; end: number }) => Number.isFinite(l.start) && Number.isFinite(l.end) && l.start > 0 && l.end >= l.start);
    if (!locations.length) continue;
    const ipr = sf?.interproGroup;
    matches.push({
      database,
      accession: acc,
      interpro: typeof ipr?.id === "string" ? { id: ipr.id, name: typeof ipr.name === "string" ? ipr.name : ipr.id } : null,
      ...(typeof ipr?.id === "string" && entryTypes.has(ipr.id) ? { entryType: entryTypes.get(ipr.id) } : {}),
      locations,
    });
  }
  return { uniparcId: typeof json?.uniParcId === "string" ? json.uniParcId : null, matches, entryTypesOk };
}

export async function fetchUniprotFeatures(
  uniprotId: string,
  options?: UniprotCacheOptions
): Promise<UniprotFeaturesResult | null> {
  const key = uniprotId.toUpperCase();
  const cache = options?.l1Cache ?? uniprotFeaturesCache;

  return getCachedOrFetch({
    key: buildUniprotFeaturesKey(key),
    source: "UniProt Features API",
    l1Cache: cache,
    ttlSeconds: 14 * 24 * 60 * 60,
    bypassSqlite: options?.bypassSqlite,
    // A UniParc miss is a gap in this run, not a fact about the protein: do not keep it for 14 days.
    // The same for the InterPro entry types: without them a family-level Pfam entry can be drawn as a domain, and a
    // transient miss must not decide that for 14 days.
    shouldCache: (data) => data !== null && data !== undefined && data.domainMatchesStatus !== "error" && data.entryTypesStatus !== "error",
    fetcher: async () => {
      try {
        // UniParc answers for a canonical accession only (an isoform id is a 404), and its InterPro
        // locations are on the canonical sequence, so they would mis-locate domains on an isoform.
        const isIsoformAccession = /-\d+$/.test(key);
        const uniparc = isIsoformAccession
          ? Promise.resolve({ ok: false as const, unsupported: true as const })
          : fetchUniparcDomainMatches(key, options).then(
              (value) => ({ ok: true as const, value }),
              (err) => {
                console.warn(`[UniParc] Domain matches for ${key} unavailable:`, err?.message ?? err);
                return { ok: false as const, unsupported: false as const };
              }
            );
        const entryRes = await fetchUniprotEntryJson(key);

        /**
         * Where UniProt puts the line between "no answer" and "answered, nothing here".
         *
         * Checked against the live service: an entry UniProt no longer carries answers 200 with
         * `entryType: "Inactive"`; a merged one answers 303, which `fetch` follows to the new entry;
         * an accession that was never issued answers 404. A 404 is therefore UniProt telling us it
         * holds no entry under this accession — an answer, not an outage. Two callers reach here
         * without having read a sequence first (`ppi.ts`, `multimer.ts`), so a never-issued
         * accession really can arrive, and reporting it as an outage would retry it forever.
         */
        if (entryRes.status === 404) {
          console.warn(`[UniProt Features] ${key} is not an issued UniProt accession (HTTP 404).`);
          return null;
        }
        // Every other non-OK status is UniProt failing to answer, so nothing is known about this protein.
        if (!entryRes.ok) {
          console.warn(`[UniProt Features] API ${entryRes.status} for ${key}`);
          throw new Error(`UniProt did not answer for ${key} (HTTP ${entryRes.status}).`);
        }

        const json = entryRes.data;
        /**
         * A 200 with no `primaryAccession` is NOT an answer about this protein.
         *
         * It carries no entry at all — an empty object, an error envelope, a truncated body. By this
         * project's own rule that is the unanswered state, so it is reported as one. Only a
         * withdrawn entry (`entryType: "Inactive"`, which UniProt serves WITH its accession) is a
         * real "no feature table": the answer the status `not_found` describes.
         */
        if (!json?.primaryAccession) {
          console.warn(`[UniProt Features] ${key} answered 200 with no entry body.`);
          throw new Error(`UniProt did not answer for ${key} (200 with no entry body).`);
        }
        if (json?.entryType === "Inactive") {
          console.warn(`[UniProt Features] ${key} is a withdrawn UniProt entry (${json.entryType}).`);
          return null;
        }
        const rawFeatures: any[] = json?.features ?? [];

        // Extract gene name
        const geneName: string =
          json?.genes?.[0]?.geneName?.value ?? json?.entryType ?? key;

        // Build InterPro cross-reference map for domain annotation enrichment
        const interproMap = new Map<string, string>();
        function normalizeDomainText(str: string): string {
          let s = (str || "").toLowerCase().trim();
          s = s.replace(/[_\-]+/g, " ");
          s = s.replace(/\bprot\b/g, "protein");
          s = s.replace(/\bdom\b/g, "domain");
          s = s.replace(/\bsf\b/g, "superfamily");
          s = s.replace(/\bpk\b/g, "protein kinase");
          s = s.replace(/\bc[- ]?term(inal)?\b/g, "c terminal");
          s = s.replace(/\bn[- ]?term(inal)?\b/g, "n terminal");
          s = s.replace(/\s+c$/g, " c terminal");
          s = s.replace(/\s+n$/g, " n terminal");
          return s.replace(/\s+/g, " ").trim();
        }

        const rawXrefs = json?.uniProtKBCrossReferences ?? [];
        for (const xref of rawXrefs) {
          if (xref?.database === "InterPro" && xref?.id) {
            const entryName = xref.properties?.find((p: any) => p.key === "EntryName")?.value || "";
            if (entryName) {
              interproMap.set(entryName.toLowerCase().trim(), xref.id);
              const normEntry = normalizeDomainText(entryName);
              if (normEntry) {
                interproMap.set(normEntry, xref.id);
              }
            }
          }
        }

        const features: UniprotFeature[] = rawFeatures
          .filter((f: any) => RELEVANT_FEATURE_TYPES.has(f.type))
          .map((f: any) => {
            const ligandInfo = f.ligand?.name ? `Ligand: ${f.ligand.name}` : (f.ligandPart?.name ? `Ligand: ${f.ligandPart.name}` : "");
            const desc = f.description && ligandInfo && !f.description.includes(f.ligand?.name)
              ? `${f.description} (${ligandInfo})`
              : f.description || ligandInfo || "";
            const posVal = f.location?.position?.value;
            const start = f.location?.start?.value ?? posVal ?? 0;
            const end = f.location?.end?.value ?? posVal ?? start;

            let interproId: string | undefined;
            if (f.type === "Domain") {
              const descLower = (f.description || "").toLowerCase().trim();
              const descNorm = normalizeDomainText(f.description || "");
              if (descLower.length >= 2) {
                // Pass 1: Exact or direct suffix match against raw or normalized map
                for (const [iprName, id] of interproMap.entries()) {
                  if (
                    descLower === iprName ||
                    descNorm === iprName ||
                    `${descLower} domain` === iprName ||
                    `${descNorm} domain` === iprName ||
                    descLower === `${iprName} domain` ||
                    descNorm === `${iprName} domain`
                  ) {
                    interproId = id;
                    break;
                  }
                }
                // There is deliberately no second, substring pass: "any shared words" linked domains to
                // superfamilies and families they merely resemble by name. Real ranges now come from
                // UniParc (`domainMatches`); this exact match only labels the UniProt feature.
              }
            }

            const alt = f.alternativeSequence;
            const change =
              typeof alt?.originalSequence === "string" && Array.isArray(alt?.alternativeSequences)
                ? { from: alt.originalSequence, to: alt.alternativeSequences.filter((x: unknown) => typeof x === "string") }
                : undefined;

            return {
              type:        f.type,
              description: desc,
              start,
              end,
              interproId,
              evidence: readEvidence(f),
              ...(change ? { change } : {}),
            };
          })
          .filter((f) => f.start > 0 && f.end > 0);

        // Extract subunit comment and check isMultimer
        // UniProt REST puts a SUBUNIT comment's text at `comment.texts[]`, not `comment.note.texts[]`
        // (the shape of SUBCELLULAR LOCATION notes). Reading `note` returned null for every protein,
        // which the Multimer tab rendered as "a single-chain monomer". `note` is kept as a fallback only.
        const subunitBlocks: any[] = (json?.comments ?? []).filter((c: any) => c?.commentType === "SUBUNIT");
        const subunitTexts: string[] = subunitBlocks
          .flatMap((c: any) => [...(c?.texts ?? []), ...(c?.note?.texts ?? [])])
          .map((t: any) => (typeof t?.value === "string" ? t.value.trim() : ""))
          .filter(Boolean);
        const subunitComment = subunitTexts.length ? subunitTexts.join(" ") : null;
        const isMultimer = statesMultimer(parseSubunitAssembly(subunitComment));

        const interactionPartners: UniprotInteractionPartner[] = [];
        for (const c of (json?.comments ?? []) as any[]) {
          if (c?.commentType !== "INTERACTION") continue;
          for (const it of c?.interactions ?? []) {
            const two = it?.interactantTwo;
            const acc = typeof two?.uniProtKBAccession === "string" ? two.uniProtKBAccession : null;
            if (!acc || acc === key || interactionPartners.some(p => p.accession === acc)) continue;
            interactionPartners.push({
              accession: acc,
              gene: typeof two?.geneName === "string" ? two.geneName : null,
              experiments: Number.isFinite(it?.numberOfExperiments) ? it.numberOfExperiments : null,
              ...(it?.organismDiffer === true ? { organismDiffer: true } : {}),
            });
          }
        }

        const sequenceLength = typeof json?.sequence?.length === "number" ? json.sequence.length : undefined;

        const secondaryStructure: SecondaryStructureElement[] = rawFeatures
          .filter((f: any) => SECONDARY_STRUCTURE_KIND[f?.type])
          .map((f: any) => {
            const pdb = readEvidence(f).find((e) => e.source === "PDB")?.id;
            return {
              kind: SECONDARY_STRUCTURE_KIND[f.type],
              start: Number(f.location?.start?.value),
              end: Number(f.location?.end?.value),
              ...(pdb ? { pdb } : {}),
            };
          })
          .filter((e: SecondaryStructureElement) => Number.isFinite(e.start) && Number.isFinite(e.end) && e.start > 0);

        const reviewed = typeof json?.entryType === "string" ? /reviewed|swiss-prot/i.test(json.entryType) && !/unreviewed/i.test(json.entryType) : undefined;
        const entryVersion = Number.isFinite(json?.entryAudit?.entryVersion) ? json.entryAudit.entryVersion : null;
        const lastAnnotationUpdate = typeof json?.entryAudit?.lastAnnotationUpdateDate === "string" ? json.entryAudit.lastAnnotationUpdateDate : null;

        const uniparcResult = await uniparc;
        const chainFeatures = rawFeatures.filter((f: any) => f?.type === "Chain");
        const processedChain =
          chainFeatures.length === 1 && Number.isFinite(chainFeatures[0]?.location?.start?.value) && Number.isFinite(chainFeatures[0]?.location?.end?.value)
            ? { start: Number(chainFeatures[0].location.start.value), end: Number(chainFeatures[0].location.end.value) }
            : null;

        const result: UniprotFeaturesResult = {
          features, geneName, subunitComment, isMultimer, sequenceLength, interactionPartners,
          ...(reviewed !== undefined ? { reviewed } : {}),
          entryVersion,
          lastAnnotationUpdate,
          secondaryStructure,
          processedChain,
          domainMatches: uniparcResult.ok ? uniparcResult.value.matches : [],
          domainMatchesStatus: uniparcResult.ok ? "ok" : uniparcResult.unsupported ? "unsupported" : "error",
          // Only meaningful when UniParc answered: without matches there is nothing to type.
          ...(uniparcResult.ok ? { entryTypesStatus: uniparcResult.value.entryTypesOk ? ("ok" as const) : ("error" as const) } : {}),
          uniparcId: uniparcResult.ok ? uniparcResult.value.uniparcId : null,
        };
        return result;
      } catch (err: any) {
        // Logged with the accession, which no outer handler has, then passed on: a failure here means
        // UniProt gave no answer, and only the caller can record that as `error`.
        console.error(`[UniProt Features] Error fetching ${key}:`, err.message);
        throw err;
      }
    }
  });
}
