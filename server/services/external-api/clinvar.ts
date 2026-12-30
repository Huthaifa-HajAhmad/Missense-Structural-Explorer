import { z } from "zod";
import { normalizeProteinChangeTo1Letter } from "../prediction/acmg/syntax.ts";
import { classifyClinvar } from "../../../src/shared/clinvarClassification.ts";
import { isEligiblePs1Missense } from "../../../src/shared/clinvarPs1.ts";
import {
  isSingleAlleleClinvarEntry,
  normalizeCoordinateToSpdi,
  parseCanonicalSpdi,
  sameNormalizedSpdi,
  selectPs1Record,
  type Ps1Record,
} from "./clinvar-ps1-record.ts";
import { LRUCache } from "lru-cache";
import { clinvarCache, defaultCacheRegistry, getCachedOrFetch, singleFlight } from "../infra/cache.ts";
import { normalizeGeneSymbol, fetchWithRetry } from "../infra/http-client.ts";
import { buildClinvarKey, CACHE_SCHEMA_VERSION } from "../infra/cache-keys.ts";
import { parseVcvConditions, type ClinVarCondition } from "./clinvar-conditions.ts";

/** The exact allele a record must describe. Only a GRCh38 coordinate can be compared with ClinVar's canonical SPDI. */
export interface ClinVarAlleleCoordinate {
  chrom: string;
  pos: number;
  ref: string;
  alt: string;
  assembly?: string | null;
}

/**
 * Whether a summary's variation_set describes exactly this allele (supporting multi-base trimmed GRCh38 SPDI).
 * `null` = the summary states no comparable SPDI (cannot verify); true/false otherwise.
 */
function entryDescribesAllele(
  entry: { variation_set?: Array<{ canonical_spdi?: string }> },
  coordinate: ClinVarAlleleCoordinate
): boolean | null {
  const querySpdi = normalizeCoordinateToSpdi(coordinate);
  if (!querySpdi) return null;
  const set = entry.variation_set ?? [];
  let comparable = false;
  for (const v of set) {
    const parsed = parseCanonicalSpdi(v.canonical_spdi);
    if (!parsed) continue;
    comparable = true;
    if (sameNormalizedSpdi(parsed, querySpdi)) return true;
  }
  return comparable ? false : null;
}

export interface FetchClinVarOptions {
  /**
   * The exact nucleotide allele of this run. A protein change can come from several alleles (FGFR3
   * p.Gly380Arg: G>A is VCV000016327, G>C is VCV000016328), so the protein name alone must never pick
   * the record. Part of the cache key.
   */
  coordinate?: ClinVarAlleleCoordinate | null;
  originalNotation?: string;
  l1Cache?: LRUCache<string, any>;
  bypassSqlite?: boolean;
}

export interface ClinVarData {
  classification: string;
  lastEvaluated: string;
  reviewStatus: string;
  alleleFrequencies: { source: string; value: any }[];
  trait: string;
  conditions?: ClinVarCondition[];
  /** `full-record`: every condition, from ClinVar's variant record. `summary-only`: only those behind the aggregate. */
  conditionsRead?: "full-record" | "summary-only";
  uid: string | null;
  /** True only when a record at this residue met every PS1 condition. See `otherSameAaRecord`. */
  hasOtherPathogenicVariantSameAA?: boolean;
  /**
   * The record PS1 reads: the strongest other record at this residue with a different nucleotide
   * change. Present whether or not it qualified, so a withheld PS1 can state its case. Mirrors
   * `clinVarDataSchema` in `src/shared/contracts/clinvar.ts`; keep the two in step.
   */
  otherSameAaRecord?: Ps1Record;
}

/**
 * esearch's reply. `idlist` is OPTIONAL on purpose: NCBI reports a failure of its own search index as
 * HTTP 200 carrying an `ERROR` string and no list, so a missing list is an outage, not zero hits.
 * Defaulting it to `[]` turned that outage into "ClinVar holds no record", which the service status
 * then read as a confirmed absence and kept for 30 days.
 */
const clinvarSearchResponseSchema = z.object({
  /** NCBI writes the message at the top level for some faults and inside the result for others. */
  ERROR: z.string().optional(),
  esearchresult: z.object({
    ERROR: z.string().optional(),
    idlist: z.array(z.string()).optional()
  }).optional()
});

/**
 * esummary's reply. `result` is OPTIONAL on purpose, for the same reason `idlist` is above: a reply
 * that carries no result payload has not answered about the records the search named, and reading a
 * missing payload as an empty one turned that into "ClinVar holds no record".
 */
const clinvarSummaryResponseSchema = z.object({
  /** NCBI writes a whole-reply failure here for some faults; the wording varies and was not measured. */
  error: z.string().optional(),
  ERROR: z.string().optional(),
  result: z.object({
    uids: z.array(z.string()).optional()
  }).catchall(
    z.object({
      title: z.string().optional(),
      obj_type: z.string().nullable().optional(),
      variation_set: z.array(z.object({ canonical_spdi: z.string().optional() }).passthrough()).optional(),
      germline_classification: z.object({
        description: z.string().optional(),
        last_evaluated: z.string().optional(),
        review_status: z.string().optional(),
        trait_set: z.array(z.object({
          trait_name: z.string().optional(),
          trait_xrefs: z.array(z.object({ db_source: z.string(), db_id: z.string() })).optional()
        })).optional()
      }).optional(),
      allele_freq_set: z.array(z.object({
        source: z.string().optional(),
        value: z.any().optional()
      })).optional(),
      genes: z.array(z.object({
        symbol: z.string().optional(),
        geneid: z.string().optional()
      })).optional(),
      /** An id ClinVar does not hold: esummary answers 200 with `{"uid", "error": "…"}`. */
      error: z.string().optional()
    }).optional()
  ).optional()
});

function entryMatchesQueriedGene(
  entry: { title?: string; genes?: Array<{ symbol?: string }> },
  normGene: string
): boolean {
  if (!normGene) return true;
  const symbols = (entry.genes ?? [])
    .map(g => (g.symbol ? normalizeGeneSymbol(g.symbol) : ""))
    .filter(Boolean);
  if (symbols.length > 0) {
    return symbols.includes(normGene);
  }
  const titleGeneMatch = (entry.title || "").match(/\(([A-Za-z0-9_-]+)\):/);
  if (titleGeneMatch) {
    return normalizeGeneSymbol(titleGeneMatch[1]) === normGene;
  }
  return true;
}

function getCodingNotation(title: string): string | null {
  const match = title.match(/(c\.[^\s()]+)/i);
  return match ? match[1].toLowerCase() : null;
}

/** Extract transcript accession (full and unversioned base) from a query or ClinVar title, ignoring `(GENE)`. */
function getTranscriptAccession(text: string): { full: string; base: string } | null {
  const match = text.match(/\b((?:NM|XM|ENST)\_?\d+(?:\.\d+)?)\b/i);
  if (!match) return null;
  const full = match[1].toUpperCase();
  const base = full.replace(/\.\d+$/, "");
  return { full, base };
}

/** Canonical GRCh38 SPDI strings on a ClinVar summary entry, for comparing distinct genomic alleles. */
function canonicalSpdisOf(entry: { variation_set?: Array<{ canonical_spdi?: string }> }): string[] {
  return (entry.variation_set ?? [])
    .map(v => v.canonical_spdi?.trim().toUpperCase())
    .filter((s): s is string => Boolean(s));
}

interface ClinVarSummaryCacheEntry {
  idList: string[];
  resultObj: Record<string, any>;
}

const clinvarSummaryCache = new LRUCache<string, ClinVarSummaryCacheEntry>({
  max: 250,
  ttl: 10 * 60 * 1000,
});

const clinvarVcvCache = new LRUCache<string, ClinVarCondition[]>({
  max: 500,
  ttl: 7 * 24 * 60 * 60 * 1000,
});

let clinvarClearEpoch = 0;
let nextInjectedCacheId = 1;
const injectedCacheIds = new WeakMap<LRUCache<string, any>, number>();

function getInjectedCacheTag(cache?: LRUCache<string, any>): string {
  if (!cache) return "default";
  let id = injectedCacheIds.get(cache);
  if (id === undefined) {
    id = nextInjectedCacheId;
    nextInjectedCacheId += 1;
    injectedCacheIds.set(cache, id);
  }
  return `custom:${id}`;
}

defaultCacheRegistry.onClear(() => {
  clinvarClearEpoch += 1;
  clinvarSummaryCache.clear();
  clinvarVcvCache.clear();
});

function cloneClinVarConditions(conditions: ClinVarCondition[]): ClinVarCondition[] {
  return conditions.map(c => ({
    ...c,
    xrefs: c.xrefs.map(x => ({ ...x })),
    ...(c.record ? { record: { ...c.record } } : {}),
  }));
}

export async function fetchClinVarData(
  gene: string,
  variant: string,
  optionsOrNotation?: string | FetchClinVarOptions
): Promise<ClinVarData> {
  const options: FetchClinVarOptions = typeof optionsOrNotation === "string"
    ? { originalNotation: optionsOrNotation }
    : (optionsOrNotation || {});

  const normGene = normalizeGeneSymbol(gene);
  const cleanVar = variant.replace(/^p\./i, "").trim();
  const alleleCoordinate = options.coordinate && (options.coordinate.assembly ?? "GRCh38") === "GRCh38" ? options.coordinate : null;
  const cacheKey = buildClinvarKey(gene, variant, options.originalNotation, alleleCoordinate);

  const result = await getCachedOrFetch({
    key: cacheKey,
    source: "NCBI ClinVar API",
    l1Cache: options.l1Cache ?? clinvarCache,
    ttlSeconds: 7 * 24 * 60 * 60,
    bypassSqlite: options.bypassSqlite,
    // A record whose full variant record could not be read is shown honestly but not kept for a week:
    // the next request, after the short in-memory hold, tries again.
    shouldCache: (result: ClinVarData) => result.uid !== null && result.classification !== "Not found in ClinVar" && result.conditionsRead === "full-record",
    fetcher: async () => {
      const outerEpoch = clinvarClearEpoch;
      const defaultRes: ClinVarData = {
        classification: "Not found in ClinVar",
        lastEvaluated: "",
        reviewStatus: "",
        alleleFrequencies: [],
        trait: "",
        uid: null,
        hasOtherPathogenicVariantSameAA: false
      };

  /**
   * A bare ClinVar Variation ID needs no search: esearch's only job for `2582078[Variation ID]`
   * is to confirm the number the caller already typed, and esearch is the E-utilities endpoint
   * whose index degrades under load (measured 2026-11-05: it 500'd two requests in three while
   * esummary for the SAME id answered — so an ID lookup died before esummary was ever asked).
   * esummary by id returns the identical record, so the direct branch asks it first, and the
   * payload the tabs read is unchanged.
   */
  const isDirectIdSearch = /^(?:VCV)?\d+$/i.test(cleanVar);
  let term = "";
  let varId = "";
  if (isDirectIdSearch) {
    // VCV000123456 or 123456 → its numeric id. Leading zeros are not part of the id E-utilities
    // summaries key on, so they are stripped here, not at the summary step.
    varId = cleanVar.replace(/^VCV/i, "").replace(/^0+/, "");
    if (!varId) return defaultRes;
  } else {
    term = `${normGene}[gene] AND (${variant}[variant name] OR ${cleanVar}[variant name])`;
  }

  const apiKey = process.env.NCBI_API_KEY;
  const apiKeyParam = apiKey ? `&api_key=${encodeURIComponent(apiKey)}` : "";
  const summaryKey = isDirectIdSearch
    ? `clinvar_esummary:v1:id:${varId}_schema:${CACHE_SCHEMA_VERSION}`
    : `clinvar_esummary:v1:term:${term}_schema:${CACHE_SCHEMA_VERSION}`;
  const summaryL1Cache: LRUCache<string, ClinVarSummaryCacheEntry> = options.l1Cache ?? clinvarSummaryCache;
  const summaryFlightKey = `${getInjectedCacheTag(options.l1Cache)}:${summaryKey}`;

  let summaryEntry = summaryL1Cache.get(summaryKey);
  if (!summaryEntry) {
    summaryEntry = await singleFlight(summaryFlightKey, async () => {
      const cached = summaryL1Cache.get(summaryKey);
      if (cached) return cached;

      const epoch = clinvarClearEpoch;
      let resolvedIdList: string[];
      if (isDirectIdSearch) {
        resolvedIdList = [varId];
      } else {
        const searchUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=clinvar&term=${encodeURIComponent(term)}&retmode=json${apiKeyParam}`;

        const searchRes = await fetchWithRetry(searchUrl, {
          headers: { "User-Agent": "Missense-Structural-Explorer/1.0" },
          timeout: 15000,
          // NCBI's error page is its own "try the query again" — fast because the fault is in its routing,
          // not because it is refusing this client (see FetchWithRetryOptions.fastFailureIsTransient).
          fastFailureIsTransient: true
        });
        if (!searchRes.ok) {
          throw new Error(`ClinVar search failed (status: ${searchRes.status})`);
        }

        const searchJson = await searchRes.json();
        const searchData = clinvarSearchResponseSchema.parse(searchJson);
        // The search did not answer. Reported like any other ClinVar outage, so the orchestrator marks
        // the source `error` (retryable) instead of deriving `not_found` from "Not found in ClinVar".
        const searchError = searchData.ERROR ?? searchData.esearchresult?.ERROR;
        if (searchError) {
          throw new Error(`ClinVar search failed (HTTP 200 with an error body: ${searchError})`);
        }
        if (!searchData.esearchresult?.idlist) {
          throw new Error("ClinVar search failed (HTTP 200 with no result list).");
        }
        resolvedIdList = searchData.esearchresult.idlist;
        if (resolvedIdList.length === 0) {
          const emptyEntry: ClinVarSummaryCacheEntry = { idList: [], resultObj: {} };
          if (epoch === clinvarClearEpoch) {
            summaryL1Cache.set(summaryKey, emptyEntry, { ttl: 5 * 60 * 1000 });
          }
          return emptyEntry;
        }
      }

      const summaryUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=clinvar&id=${resolvedIdList.join(",")}&retmode=json${apiKeyParam}`;
      const summaryRes = await fetchWithRetry(summaryUrl, {
        headers: { "User-Agent": "Missense-Structural-Explorer/1.0" },
        timeout: 15000,
        fastFailureIsTransient: true
      });
      if (!summaryRes.ok) {
        throw new Error(`ClinVar summary failed (status: ${summaryRes.status})`);
      }

      const summaryJson = await summaryRes.json();
      const summaryData = clinvarSummaryResponseSchema.parse(summaryJson);
      // The summary did not answer. Reported like any other ClinVar outage, so the orchestrator marks the
      // source `error` (retryable) instead of deriving `not_found` from an empty match list below. The
      // search has already named records by this point, so a reply without them is not an absence.
      const summaryError = summaryData.error ?? summaryData.ERROR;
      if (summaryError) {
        throw new Error(`ClinVar summary failed (HTTP 200 with an error body: ${summaryError})`);
      }
      if (!summaryData.result) {
        throw new Error("ClinVar summary failed (HTTP 200 with no result payload).");
      }

      const summaryResult = summaryData.result;
      const isCompleteSummary =
        isDirectIdSearch ||
        resolvedIdList.every(id => {
          if (!Object.prototype.hasOwnProperty.call(summaryResult, id)) return false;
          const record = summaryResult[id];
          return record !== null && typeof record === "object" && !record.error;
        });
      const filledEntry: ClinVarSummaryCacheEntry = {
        idList: resolvedIdList,
        resultObj: summaryResult,
      };
      if (epoch === clinvarClearEpoch && isCompleteSummary) {
        summaryL1Cache.set(summaryKey, filledEntry, { ttl: 10 * 60 * 1000 });
      }
      return filledEntry;
    });
  }

  const { idList, resultObj } = summaryEntry;
  if (idList.length === 0) {
    if (outerEpoch === clinvarClearEpoch) {
      (options.l1Cache ?? clinvarCache).set(cacheKey, defaultRes, { ttl: 5 * 60 * 1000 });
    }
    return defaultRes;
  }
  const queryNorm = normalizeProteinChangeTo1Letter(variant);

  // Match entries to queryNorm first
  const matchingEntries: { id: string; entry: any; cleanTitle: string }[] = [];
  for (const id of idList) {
    const entry = resultObj[id];
    if (!entry) continue;
    /**
     * A summary carries its refusals as a 200 with an `error` body: *"cannot get document summary"*
     * for an id ClinVar does not hold. That is the direct-ID branch's "no such variation", and the
     * empty `matchingEntries` below turns it into the same "Not found" a failed esearch would —
     * never a record with a `uid` but no classification, which a screen could read as evidence.
     */
    if (entry.error) continue;
    if (!entryMatchesQueriedGene(entry, normGene)) continue;

    const title = (entry.title || "").toLowerCase();
    let isMatch = isDirectIdSearch;
    if (!isMatch && queryNorm) {
      const pChangeMatches = title.match(/p\.\(?[a-z]{1,3}\d+[a-z]{1,3}\)?(?![a-z0-9*]|fs)/gi);
      if (pChangeMatches) {
        for (const pMatch of pChangeMatches) {
          if (normalizeProteinChangeTo1Letter(pMatch) === queryNorm) {
            isMatch = true;
            break;
          }
        }
      }
      if (!isMatch) {
        const cleanVariant = variant.replace(/^p\./i, "").toLowerCase();
        const escaped = cleanVariant.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
        const regex = new RegExp(`(?:^|[^a-z0-9])${escaped}(?![a-z0-9*]|fs)`, 'i');
        if (regex.test(title)) {
          isMatch = true;
        }
      }
    }
    if (isMatch) {
      matchingEntries.push({ id, entry, cleanTitle: title });
    }
  }

  // Selecting this allele requires a verified match. Combination records (haplotypes/genotypes/etc.)
  // are excluded before allele binding and PS1 selection on non-direct lookups (#354), while direct
  // Variation ID lookup keeps the record for display without attributing PS1 to a component.
  const queryCodingNotation = options.originalNotation ? getCodingNotation(options.originalNotation) : null;
  const queryTranscript = options.originalNotation ? getTranscriptAccession(options.originalNotation) : null;
  const querySpdi = alleleCoordinate ? normalizeCoordinateToSpdi(alleleCoordinate) : null;
  const ps1Eligible = isEligiblePs1Missense(variant);
  const singleAlleleMatches = matchingEntries.filter(m => isSingleAlleleClinvarEntry(m.entry, m.cleanTitle));
  const bindPool = isDirectIdSearch ? matchingEntries : singleAlleleMatches;

  let alleleEntries = alleleCoordinate
    ? bindPool.filter(({ entry }) => entryDescribesAllele(entry, alleleCoordinate) === true)
    : bindPool;

  // When no GRCh38 coordinate was supplied but the user gave an explicit coding allele (with or
  // without a transcript accession like `NM_000546.6:c.396G>C`), bind to records matching that
  // coding allele (and transcript, ignoring ClinVar's `(GENE)` insertion) rather than falling back
  // to an arbitrary protein match at index 0.
  if (!alleleCoordinate && queryCodingNotation) {
    const codingMatches = alleleEntries.filter(m => getCodingNotation(m.cleanTitle) === queryCodingNotation);
    if (queryTranscript) {
      // If the user supplied an explicit transcript version (e.g. NM_000546.6), require an exact
      // version match rather than silently binding to another transcript version.
      alleleEntries = queryTranscript.full.includes(".")
        ? codingMatches.filter(m => getTranscriptAccession(m.cleanTitle)?.full === queryTranscript.full)
        : codingMatches.filter(m => getTranscriptAccession(m.cleanTitle)?.base === queryTranscript.base);
    } else {
      alleleEntries = codingMatches;
    }
  }

  if (alleleEntries.length === 0) {
    // Novel allele absent from ClinVar (#342): still check single-allele same-AA comparators
    // when the submitted allele itself proves identity (verified GRCh38 SPDI or versioned transcript).
    const canCompareNovelAllele = !isDirectIdSearch && ps1Eligible && Boolean(
      querySpdi || (queryCodingNotation && queryTranscript?.full.includes("."))
    );
    const novelPs1Record = canCompareNovelAllele
      ? selectPs1Record(singleAlleleMatches, {
          matchedCoding: queryCodingNotation,
          matchedTranscript: queryTranscript,
          matchedSpdis: [],
          matchedNormalizedSpdis: querySpdi ? [querySpdi] : [],
          matchedId: null,
          codingOf: getCodingNotation,
          transcriptOf: getTranscriptAccession,
          spdisOf: canonicalSpdisOf,
        }) ?? undefined
      : undefined;
    const unmatchedRes: ClinVarData = {
      ...defaultRes,
      hasOtherPathogenicVariantSameAA: novelPs1Record?.counted === true,
      ...(novelPs1Record ? { otherSameAaRecord: novelPs1Record } : {}),
    };
    if (outerEpoch === clinvarClearEpoch) {
      (options.l1Cache ?? clinvarCache).set(cacheKey, unmatchedRes, { ttl: 5 * 60 * 1000 });
    }
    return unmatchedRes;
  }

  // Find user's specific matched entry
  let matchedIdx = 0;
  if (options.originalNotation) {
    const cleanNotation = options.originalNotation.trim().toLowerCase();
    const escapedNotation = cleanNotation.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
    const exactRegex = new RegExp(`(?:^|[^a-z0-9])${escapedNotation}(?![a-z0-9*]|fs)`, 'i');
    let idx = alleleEntries.findIndex(m => exactRegex.test(m.cleanTitle));
    if (idx === -1) {
      idx = alleleEntries.findIndex(m => m.cleanTitle.includes(cleanNotation));
    }
    if (idx !== -1) {
      matchedIdx = idx;
    }
  }

  const { id: matchedId, entry: matchedEntry } = alleleEntries[matchedIdx];
  const matchedTitle = alleleEntries[matchedIdx].cleanTitle;
  const matchedC = getCodingNotation(matchedTitle);
  const matchedTx = getTranscriptAccession(matchedTitle);
  const matchedSpdis = canonicalSpdisOf(matchedEntry);
  const matchedIsSingleAllele = isSingleAlleleClinvarEntry(matchedEntry, matchedTitle);

  // PS1 asserts a DIFFERENT nucleotide change causing the same amino acid change. Require an
  // eligible non-initiator missense query (#353), a single-allele record (#354), and verified allele
  // identity (GRCh38 coordinate or explicit coding notation matching the selected ClinVar entry).
  const queryAlleleVerifiedForPs1 = ps1Eligible && matchedIsSingleAllele && Boolean(
    alleleCoordinate || (queryCodingNotation && matchedC && queryCodingNotation === matchedC)
  );
  /**
   * Which record at this residue PS1 may lean on, if any (`clinvar-ps1-record.ts`).
   *
   * It is reported even when it does NOT qualify, so the engine can say why PS1 was not applied
   * instead of the criterion quietly not appearing. `hasOtherPathogenicVariantSameAA` is kept as the
   * flag every existing reader knows, and now means exactly "a record that qualified".
   */
  const otherSameAaRecord = queryAlleleVerifiedForPs1
    ? selectPs1Record(singleAlleleMatches, {
        matchedCoding: matchedC,
        matchedTranscript: matchedTx,
        matchedSpdis,
        matchedNormalizedSpdis: querySpdi ? [querySpdi] : undefined,
        matchedId,
        codingOf: getCodingNotation,
        transcriptOf: getTranscriptAccession,
        spdisOf: canonicalSpdisOf,
      }) ?? undefined
    : undefined;
  const hasOtherPathogenicVariantSameAA = otherSameAaRecord?.counted === true;

  const classification = matchedEntry.germline_classification?.description || "Unknown";
  const lastEvaluated = matchedEntry.germline_classification?.last_evaluated || "";
  const reviewStatus = matchedEntry.germline_classification?.review_status || "";
  const traits = (matchedEntry.germline_classification?.trait_set || []).map((t: any) => t.trait_name || "").filter(Boolean).join(", ");
  const summaryConditions: ClinVarCondition[] = (matchedEntry.germline_classification?.trait_set || []).map((t: any) => ({
    label: t.trait_name || '',
    xrefs: (t.trait_xrefs || []).map((xref: { db_source: string; db_id: string }) => ({ source: xref.db_source, id: xref.db_id }))
  }));
  // The summary lists only conditions behind the aggregate classification; the variant record lists all of
  // them, each with its own record. It is best effort and must stay cheap: one attempt, a short timeout
  // that is our cap (not evidence about NCBI, so it never counts toward the shared host breaker). If it
  // fails, the summary conditions stand and the payload says so (`conditionsRead`), so no screen reads a
  // missing condition as an absent one. Whether the record was read comes from the parse, not its size.
  const vcvKey = `clinvar_vcv:v1:${matchedId}_condition-records1_schema:${CACHE_SCHEMA_VERSION}`;
  const vcvUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=clinvar&rettype=vcv&is_variationid=true&from_esearch=true&id=${encodeURIComponent(matchedId)}${apiKeyParam}`;
  const vcvConditions = await getCachedOrFetch<ClinVarCondition[] | null>({
    key: vcvKey,
    source: "NCBI ClinVar VCV API",
    l1Cache: options.l1Cache ?? clinvarVcvCache,
    ttlSeconds: 7 * 24 * 60 * 60,
    bypassSqlite: options.bypassSqlite,
    serveStale: false,
    shouldCache: (v): v is ClinVarCondition[] => Array.isArray(v),
    fetcher: async () =>
      fetchWithRetry(vcvUrl, { headers: { "User-Agent": "Missense-Structural-Explorer/1.0" }, timeout: 6000, cappedByCaller: true }, 1)
        .then(res => (res.ok ? res.text() : null))
        .then(xml => (xml ? parseVcvConditions(xml) : null))
        .catch(() => null),
  }).catch(() => null);
  const conditions = cloneClinVarConditions(vcvConditions ?? summaryConditions);
  const conditionsRead = vcvConditions !== null ? "full-record" as const : "summary-only" as const;

  const alleleFrequencies = (matchedEntry.allele_freq_set || []).map((freq: any) => ({
    source: freq.source || "Unknown",
    value: freq.value !== undefined ? freq.value : null
  }));

      const resVal: ClinVarData = {
        classification,
        lastEvaluated,
        reviewStatus,
        alleleFrequencies,
        trait: traits,
        conditions,
        conditionsRead,
        uid: matchedId,
        hasOtherPathogenicVariantSameAA,
        ...(otherSameAaRecord ? { otherSameAaRecord } : {})
      };
      // Not kept for a week (see `shouldCache`), but kept for a few minutes so a burst of requests for this
      // variant does not repeat the failing request each time.
      if (conditionsRead === "summary-only" && outerEpoch === clinvarClearEpoch) {
        (options.l1Cache ?? clinvarCache).set(cacheKey, resVal, { ttl: 5 * 60 * 1000 });
      }
      return resVal;
    }
  });
  return result.conditions ? { ...result, conditions: cloneClinVarConditions(result.conditions) } : result;
}
