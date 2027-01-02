import { LRUCache } from "lru-cache";
import { validateUniProt } from "../../utils.ts";
import { HOMOLOG_DISCOVERY_BUDGET_MS } from "../../../src/shared/structureLookupBudgets.ts";
import { fetchWithRetry } from "../infra/http-client.ts";
import { pdbCache, afUrlCache, bestPdbCache, singleFlight, defaultCacheRegistry } from "../infra/cache.ts";
import { sharedFlight, type SharedFlights } from "../infra/shared-flight.ts";
import { fetchUniprotSequence } from "../external-api/uniprot.ts";
import { fetchResidueCoverage } from "../external-api/pdbe-coverage.ts";
import { chainCounts, entryModelsSite, rowsModellingSite } from "./site-coverage.ts";
import { chooseBestChain, type BestStructureRow } from "./best-chain.ts";
import { formatTemplateDifference, templateSequenceDifferences } from "./template-identity.ts";
import { extractAfdbVersion, getRawStructureClearEpoch, loadAlphafoldPdb, loadRcsbPdb } from "./raw-structures.ts";
import { AnalysisDatabase } from "../infra/analysis-db.ts";
import type { PdbHomolog } from "../../../src/shared/contracts.ts";

/**
 * The version of the experimental-chain rule (doc/energetics-release/STRUCTURE_SELECTION_RULE.md). It is
 * stamped on every chain choice, so a choice saved under an earlier rule is recognised and made again.
 */
export const STRUCTURE_SELECTION_VERSION = "select-v5";

export interface PdbBestStructureMapping {
  pdbId: string;
  chainId: string;
  shift: number;
  unpStart: number;
  structStart: number;
  /** The rule version this chain was chosen under; absent on a choice saved before versions were stamped. */
  selection?: string;
}

function singleFlightPdb(key: string, fetcher: () => Promise<string | null>): Promise<string | null> {
  const cached = pdbCache.get(key);
  if (cached) {
    return Promise.resolve(cached);
  }

  return singleFlight(key, async () => {
    const epoch = getRawStructureClearEpoch();
    const pdbText = await fetcher();
    if (pdbText && pdbText.includes("ATOM") && epoch === getRawStructureClearEpoch()) {
      pdbCache.set(key, pdbText);
    }
    return pdbText;
  });
}

/**
 * Per-atom records dropped when a chain is filtered or renumbered.
 *
 * `CONECT` refers to atoms in chains that were deleted. `ANISOU`/`SIGATM`/`SIGUIJ` copy an ATOM
 * line's residue number: kept verbatim beside renumbered ATOM lines they state a second, wrong
 * numbering, and as "metadata" they survived for chains whose ATOM lines were dropped. No
 * downstream reader takes them from this path.
 */
const PER_ATOM_RECORDS_DROPPED = new Set(["ANISOU", "SIGATM", "SIGUIJ"]);

export async function fetchAlphafoldPdb(uniprotId: string): Promise<string | null> {
  const validatedUniprot = validateUniProt(uniprotId);
  const key = `af_pdb_${validatedUniprot}`;
  // The release label (v4, v6) is known only from the file's URL, kept in `afUrlCache` for 24 h,
  // while `pdbCache` keeps the text with no time limit. When the label has expired, load the model
  // again (the stored copy, or a new download) so both come back together. The file's own TITLE
  // line cannot replace the URL: it names the AlphaFold software version (V2.0), not the release.
  if (!afUrlCache.has(validatedUniprot)) pdbCache.delete(key);
  return singleFlightPdb(key, () => loadAlphafoldPdb(validatedUniprot));
}

export function getResolvedAlphafoldVersion(uniprotId: string): string | undefined {
  try {
    const validatedUniprot = validateUniProt(uniprotId);
    const cachedUrl = afUrlCache.get(validatedUniprot);
    if (cachedUrl) {
      return extractAfdbVersion(cachedUrl);
    }
  } catch (_) {}
  return undefined;
}

/** UniProt:position pairs whose last chain examination could not complete; their fallback must not be remembered. */
const incompleteSelections = new Set<string>();

/** Why no experimental chain was offered, kept so the model used instead can say so. */
export type SelectionRefusal =
  /** The first chain refused as not the wild type when no examined chain qualified. */
  | {
      pdbId: string;
      chainId: string;
      differences: string[];
      /** The other examined chains, none of which qualified either. */
      otherChainsRefused: number;
    }
  /** No entry whose range spans the residue has coordinates for it; `entries` counts those entries. */
  | { unmodelledResidue: number; entries: number };

/** UniProt:position pairs whose last examination found no chain that qualifies, with the reason. */
const refusedSelections = new Map<string, SelectionRefusal>();

/** Why no experimental chain was offered for this variant, when the last examination refused them all. */
export function selectionRefusal(uniprotId: string, pos: number | undefined): SelectionRefusal | null {
  return pos === undefined ? null : refusedSelections.get(`${uniprotId.toUpperCase()}:${pos}`) ?? null;
}

/** Whether the last chain examination for this variant could not complete (see `rankByLocalQuality`). */
export function selectionWasIncomplete(uniprotId: string, pos: number | undefined): boolean {
  return pos !== undefined && incompleteSelections.has(`${uniprotId.toUpperCase()}:${pos}`);
}

/**
 * The covering row with the best local quality at `pos` (doc/energetics-release/STRUCTURE_SELECTION_RULE.md).
 *
 * - `{ kind: "chosen", row, partialOutage }`: the chain to use (`partialOutage` when another chain
 *   failed to download from RCSB, so the choice must not be cached for 24 h / 6 h).
 * - `none`: the examination completed and no chain qualified.
 * - `incomplete`: the examination ran but settled nothing — no examined chain could be verified, or the
 *   queried position lies past the end of the sequence. Not remembered, so the next request examines
 *   again, but it does not hold the analysis open: an entry that RCSB serves only as mmCIF answers 404
 *   for its `.pdb` file every time, and calling that an outage would re-run the analysis forever.
 * - `unreachable-sequence`: it could not start, because UniProt did not answer with the sequence. An outage.
 * - `unreachable-rcsb`: no chain qualified and at least one RCSB coordinate download failed. An outage.
 */
type RankOutcome =
  | { kind: "chosen"; row: BestStructureRow; partialOutage: boolean }
  | "none"
  | "incomplete"
  | "unreachable-sequence"
  | "unreachable-rcsb";

async function rankByLocalQuality(uniprotId: string, pos: number, rows: BestStructureRow[]): Promise<RankOutcome> {
  const sequence = await fetchUniprotSequence(uniprotId).catch(() => null);
  const wildType = sequence?.[pos - 1];
  // No sequence means UniProt gave no answer, so the examination could not even start: an outage.
  if (!sequence) return "unreachable-sequence";
  // A sequence we DID read that is shorter than the queried position is a settled fact about the
  // query, not a provider failure. Asking again would get the same answer.
  if (!wildType) return "incomplete";
  let downloadOutage: Error | null = null;
  const outcome = await chooseBestChain(
    rows, pos, wildType,
    async row => {
      try {
        return (await fetchVerifiedExperimentalChain(row.pdb_id.toLowerCase(), row.chain_id, uniprotId, pos, row.unp_start, row.start))?.pdbText ?? null;
      } catch (err: any) {
        downloadOutage ??= err instanceof Error ? err : new Error(String(err));
        return null;
      }
    },
    // An engineered construct (stabilising mutations elsewhere in the chain) is not the wild type.
    (row, pdbText) => templateSequenceDifferences(pdbText, row.chain_id, sequence).map(formatTemplateDifference)
  );
  const counts = `examined ${outcome.examined}, not the wild type ${outcome.notWildType}, did not verify ${outcome.unverified}, not examined ${outcome.omitted}`;
  if (outcome.best) {
    const q = outcome.best.quality;
    console.log(
      `[PDB Prioritizer] ${uniprotId} ${pos}: chose ${q.pdbId.toUpperCase()} chain ${q.chainId} by local quality ` +
      `(target ${q.targetComplete ? "complete" : "incomplete"}, neighbours ${q.neighbourFraction === null ? "none" : `${Math.round(q.neighbourFraction * 100)}% complete`}, ` +
      `resolution ${q.resolution ?? "not reported"}); ${counts}.`
    );
    if (downloadOutage) {
      console.warn(
        `[PDB Prioritizer] ${uniprotId} ${pos}: chose ${q.pdbId.toUpperCase()} chain ${q.chainId} while another chain failed to download ` +
        `(${(downloadOutage as Error).message}); skipping cache so the next request retries (#361).`
      );
    }
    return { kind: "chosen", row: outcome.best.row, partialOutage: downloadOutage !== null };
  }
  if (downloadOutage) {
    console.warn(`[PDB Prioritizer] ${uniprotId} ${pos}: RCSB download failed while examining chains (${(downloadOutage as Error).message}); treating as unreachable.`);
    return "unreachable-rcsb";
  }
  if (outcome.examined > 0 && outcome.unverified === outcome.examined) {
    console.warn(`[PDB Prioritizer] ${uniprotId} ${pos}: no examined chain could be verified (${counts}); not remembered, the next request checks again.`);
    return "incomplete";
  }
  console.log(`[PDB Prioritizer] ${uniprotId} ${pos}: AlphaFold model used. None of the ${outcome.examined} experimental chains examined met the selection rule (${counts}).`);
  const refused = outcome.firstNotWildType;
  const selectionKey = `${uniprotId.toUpperCase()}:${pos}`;
  if (!refused) refusedSelections.delete(selectionKey);
  else {
    refusedSelections.set(selectionKey, {
      pdbId: refused.row.pdb_id.toUpperCase(),
      chainId: refused.row.chain_id,
      differences: refused.differences,
      otherChainsRefused: outcome.examined - 1,
    });
  }
  return "none";
}

interface PdbeBestStructureRow extends BestStructureRow {
  experimental_method?: string | null;
  tax_id?: number | null;
  end?: number | null;
}

const MAX_DIRECT_PDBE_ENTRIES = 4;

type PdbeBestStructuresCacheEntry =
  | { status: 200; rows: PdbeBestStructureRow[] }
  | { status: 404; rows: null };

type PdbeBestStructuresFetchResult =
  | PdbeBestStructuresCacheEntry
  | { status: number; rows: PdbeBestStructureRow[] | null };

const pdbeBestStructuresCache = new LRUCache<
  string,
  { status: 200; rows: PdbeBestStructureRow[] } | { status: 404; rows: null }
>({
  max: 500,
  ttl: 24 * 60 * 60 * 1000,
});
defaultCacheRegistry.registerCache("pdbeBestStructuresCache", pdbeBestStructuresCache, {
  ttlDesc: "24h",
});

const pdbeBestRowsFlights: SharedFlights<PdbeBestStructuresFetchResult> = new Map();
const bestPdbFlights: SharedFlights<PdbBestStructureMapping | null> = new Map();
const homologsFlights: SharedFlights<PdbHomolog[]> = new Map();
let pdbeBestClearEpoch = 0;

export function clearPdbeBestStructuresCache(): void {
  pdbeBestClearEpoch += 1;
  pdbeBestStructuresCache.clear();
  pdbeBestRowsFlights.clear();
  bestPdbFlights.clear();
  homologsFlights.clear();
}
defaultCacheRegistry.onClear(clearPdbeBestStructuresCache);

function isValidPdbeBestStructureRow(row: unknown): row is PdbeBestStructureRow {
  if (typeof row !== "object" || row === null) return false;
  const candidate = row as Record<string, unknown>;
  return (
    typeof candidate.pdb_id === "string" &&
    candidate.pdb_id.trim().length > 0 &&
    typeof candidate.chain_id === "string" &&
    candidate.chain_id.trim().length > 0 &&
    typeof candidate.unp_start === "number" &&
    Number.isFinite(candidate.unp_start) &&
    typeof candidate.unp_end === "number" &&
    Number.isFinite(candidate.unp_end)
  );
}

/**
 * Queries PDBe's direct UniProt→PDB best-structures mapping with a per-gene L1 cache
 * (`pdbeBestStructuresCache`: 24h positive, 1h definitive 404 negative) and `sharedFlight`
 * coalescing. Transient failures (0, 403, 429, 5xx) and malformed 200 bodies are never cached
 * (WP-I2 cache hygiene).
 */
async function fetchPdbeBestStructuresRows(
  validatedUniprot: string,
  rawUniprot?: string
): Promise<PdbeBestStructuresFetchResult> {
  const hit = pdbeBestStructuresCache.get(validatedUniprot);
  if (hit !== undefined) return hit;

  const url = `https://www.ebi.ac.uk/pdbe/graph-api/mappings/best_structures/${validatedUniprot}`;
  return sharedFlight(pdbeBestRowsFlights, validatedUniprot, async () => {
    const epoch = pdbeBestClearEpoch;
    const hitInner = pdbeBestStructuresCache.get(validatedUniprot);
    if (hitInner !== undefined) return hitInner;
    try {
      const response = await fetchWithRetry(url, {
        headers: { "User-Agent": "Missense-Structural-Explorer/1.0" },
        timeout: 15000
      });
      if (!response.ok) {
        if (response.status === 404) {
          const notFound: PdbeBestStructuresCacheEntry = { status: 404, rows: null };
          if (epoch === pdbeBestClearEpoch) {
            pdbeBestStructuresCache.set(validatedUniprot, notFound, { ttl: 60 * 60 * 1000 });
          }
          return notFound;
        }
        return { status: response.status, rows: null };
      }
      const data = (await response.json()) as any;
      const structures =
        data?.[validatedUniprot] ||
        (rawUniprot ? data?.[rawUniprot.toUpperCase()] ?? data?.[rawUniprot] : undefined);
      /**
       * A 200 whose body does not carry this accession at all answered nothing about it — an error
       * envelope, a truncated body, a proxy's own page. Reported as `status: 0`, the state this
       * function already uses for "the answer never arrived", so the caller does not remember it as
       * "this protein has no solved structure". An empty ARRAY is different: that is PDBe saying so.
       */
      if (!Array.isArray(structures)) {
        console.warn(`[PDBe Best Structures] ${validatedUniprot}: 200 without this accession in the body.`);
        return { status: 0, rows: null };
      }
      if (structures.length > 0 && !structures.every(isValidPdbeBestStructureRow)) {
        console.warn(`[PDBe Best Structures] ${validatedUniprot}: 200 with malformed structure row.`);
        return { status: 0, rows: null };
      }
      const rows = structures as PdbeBestStructureRow[];
      if (response.status === 200) {
        const okEntry: PdbeBestStructuresCacheEntry = { status: 200, rows };
        if (epoch === pdbeBestClearEpoch) {
          pdbeBestStructuresCache.set(validatedUniprot, okEntry);
        }
        return okEntry;
      }
      return { status: response.status, rows };
    } catch (err: any) {
      console.warn(`[PDBe Best Structures] Error querying ${validatedUniprot}:`, err?.message || err);
      return { status: 0, rows: null };
    }
  });
}

/**
 * Of the rows whose range spans `pos`, those worth examining: `unp_start..unp_end` is the construct's
 * range, not the residues with coordinates (ABCG1's five cryo-EM entries span 1-678 and none models
 * Gly358). Leaving those out keeps them from using up the download cap or turning a finished answer into
 * "incomplete". When none is left, the reason is recorded. Without PDBe's coverage every row is kept, and
 * the local-quality rule (which needs atoms at the site) decides.
 */
async function examinableRows(uniprotId: string, pos: number, rows: BestStructureRow[]): Promise<BestStructureRow[]> {
  const coverage = await fetchResidueCoverage(uniprotId);
  if (!coverage) return rows;
  const kept = rowsModellingSite(rows, coverage, pos);
  if (!kept.length) {
    const entries = chainCounts(rows).size;
    refusedSelections.set(`${uniprotId.toUpperCase()}:${pos}`, { unmodelledResidue: pos, entries });
    console.log(`[PDB Prioritizer] ${uniprotId} ${pos}: none of the ${entries} entries whose range spans the residue has coordinates for it; AlphaFold model used.`);
  }
  return kept;
}

export async function fetchBestPdbStructure(
  uniprotId: string,
  pos?: number,
  options?: { signal?: AbortSignal }
): Promise<PdbBestStructureMapping | null> {
  if (options?.signal?.aborted) {
    throw options.signal.reason ?? new DOMException("This operation was aborted", "AbortError");
  }
  const validatedUniprot = validateUniProt(uniprotId);
  const cacheKey = `${validatedUniprot}:${pos ?? "any"}`;
  const cached = bestPdbCache.get(cacheKey);
  if (cached !== undefined) return cached;

  return sharedFlight(
    bestPdbFlights,
    cacheKey,
    async () => {
      const epoch = pdbeBestClearEpoch;
      const cachedInner = bestPdbCache.get(cacheKey);
      if (cachedInner !== undefined) return cachedInner;
      // A new lookup replaces what an earlier examination found. If this one cannot examine any chain
      // (PDBe unreachable), no refusal is reported for an examination that did not happen.
      if (pos !== undefined) refusedSelections.delete(`${validatedUniprot.toUpperCase()}:${pos}`);

      try {
        console.log(`[PDB Prioritizer] Querying best structures for UniProt accession ${validatedUniprot}...`);
        const { status, rows: structures } = await fetchPdbeBestStructuresRows(validatedUniprot, uniprotId);
        if (!structures) {
          // PDBe answers 404 for an accession with no experimental structure: definitive. A 429 or 5xx
          // is asked again next time (WP-I2: no negative caching of errors).
          if (status === 404 || (status >= 200 && status < 300)) {
            if (epoch === pdbeBestClearEpoch) {
              bestPdbCache.set(cacheKey, null, { ttl: 60 * 60 * 1000 });
            }
            return null;
          }
          // PDBe gave no answer, so it is not known whether this protein has a solved structure. A run
          // that reads this as "none" quietly models the AlphaFold prediction instead, and that choice
          // also decides which structure the stability engines measure.
          // `status: 0` covers a dropped connection, a timeout and a body that would not parse — all of
          // them reasons the answer never arrived.
          console.warn(`[PDB Prioritizer] PDBe gave no answer for ${validatedUniprot} (status: ${status})`);
          throw new Error(
            `PDBe did not answer for ${validatedUniprot} (${status ? `HTTP ${status}` : "no readable answer"}).`
          );
        }
        const spanning = structures.filter((item: any) =>
          item.pdb_id && item.chain_id && (pos === undefined || (pos >= item.unp_start && pos <= item.unp_end)));
        const covering = pos !== undefined && spanning.length ? await examinableRows(validatedUniprot, pos, spanning) : spanning;
        // With a variant position, only a chain that passes the local-quality rule is offered. When none of the
        // examined chains does (TP53: the best-resolved chains are all engineered constructs), no experimental
        // chain is returned and every caller uses the predicted model instead of PDBe's first row.
        const ranked = pos === undefined || !spanning.length ? null : covering.length ? await rankByLocalQuality(validatedUniprot, pos, covering) : "none";
        const partialOutage = typeof ranked === "object" && ranked !== null && ranked.partialOutage;
        if (pos !== undefined) {
          const selectionKey = `${validatedUniprot.toUpperCase()}:${pos}`;
          if (ranked === "incomplete" || ranked === "unreachable-sequence" || ranked === "unreachable-rcsb" || partialOutage) {
            incompleteSelections.add(selectionKey);
          } else {
            incompleteSelections.delete(selectionKey);
          }
        }
        // UniProt did not answer with the sequence, so the examination could not start: no chain was ruled
        // out and none was chosen. Nothing is known, which is an outage and not "this protein has no usable
        // chain" — and the choice it would have made decides which structure the stability engines measure.
        if (ranked === "unreachable-sequence") {
          throw new Error(`PDBe chain examination for ${validatedUniprot} ${pos} could not start: UniProt gave no sequence.`);
        }
        if (ranked === "unreachable-rcsb") {
          throw new Error(`PDBe chain examination for ${validatedUniprot} ${pos} could not complete: RCSB coordinate download failed.`);
        }
        // The examination ran and settled nothing. Not an outage and not an absence: nothing is cached, so
        // the next request examines again, and this run falls back to the predicted model as it did before.
        if (ranked === "incomplete") {
          return null;
        }
        if (ranked === "none") {
          if (epoch === pdbeBestClearEpoch) {
            bestPdbCache.set(cacheKey, null, { ttl: 60 * 60 * 1000 });
          }
          return null;
        }
        for (const item of ranked ? [ranked.row] : covering) {
          const shift = item.unp_start - item.start;
          console.log(`[PDB Prioritizer] Found suitable experimental structure: ${item.pdb_id} chain ${item.chain_id} (Resolution: ${item.resolution}Å, Coverage: ${item.coverage}, Shift: ${shift})`);
          const mapping: PdbBestStructureMapping = {
            pdbId: item.pdb_id.toLowerCase(),
            chainId: item.chain_id,
            shift,
            unpStart: item.unp_start,
            structStart: item.start,
            selection: STRUCTURE_SELECTION_VERSION
          };
          if (!partialOutage && epoch === pdbeBestClearEpoch) bestPdbCache.set(cacheKey, mapping);
          return mapping;
        }
        if (epoch === pdbeBestClearEpoch) {
          bestPdbCache.set(cacheKey, null, { ttl: 60 * 60 * 1000 });
        }
        return null;
      } catch (err: any) {
        // Logged with the accession, which no outer handler has, then passed on: only the caller can
        // record a failure here as `error`.
        console.error("[PDB Prioritizer] Error finding best PDB structure:", err.message || err);
        throw err;
      }
    },
    { signal: options?.signal }
  );
}

export function extractChainFromPdb(pdbText: string, chainId: string, shift = 0): string {
  const lines = pdbText.split("\n");
  const filteredLines: string[] = [];
  const targetChain = chainId.trim().toUpperCase();

  for (const line of lines) {
    const recordType = line.substring(0, 6).trim();

    if (recordType === "ATOM" || recordType === "HETATM") {
      // Chain identifier is at index 21 (0-indexed)
      const lineChain = line.length > 21 ? line.charAt(21).toUpperCase() : "";
      if (lineChain === targetChain) {
        if (shift !== 0 && line.length >= 26) {
          const resSeq = parseInt(line.substring(22, 26).trim(), 10);
          if (!isNaN(resSeq)) {
            const newResSeq = resSeq + shift;
            const newResSeqStr = String(newResSeq).padStart(4, " ");
            filteredLines.push(line.substring(0, 22) + newResSeqStr + line.substring(26));
            continue;
          }
        }
        filteredLines.push(line);
      }
    } else if (recordType === "TER") {
      const lineChain = line.length > 21 ? line.charAt(21).toUpperCase() : "";
      if (!lineChain || lineChain === targetChain) {
        if (shift !== 0 && line.length >= 26) {
          const resSeq = parseInt(line.substring(22, 26).trim(), 10);
          if (!isNaN(resSeq)) {
            const newResSeq = resSeq + shift;
            const newResSeqStr = String(newResSeq).padStart(4, " ");
            filteredLines.push(line.substring(0, 22) + newResSeqStr + line.substring(26));
            continue;
          }
        }
        filteredLines.push(line);
      }
    } else if (recordType === "CONECT") {
      // Skip connect records as they might refer to atoms in other chains we deleted
      continue;
    } else if (PER_ATOM_RECORDS_DROPPED.has(recordType)) {
      // ANISOU/SIGATM/SIGUIJ repeat an ATOM's residue number. Kept beside a shifted chain they
      // would state the authors' numbering while the ATOM lines state UniProt's (and they would
      // survive for chains whose ATOM lines were dropped entirely). They are not read downstream.
      continue;
    } else {
      // Keep metadata lines (HEADER, TITLE, REMARK, HELIX, SHEET, etc.)
      filteredLines.push(line);
    }
  }
  return filteredLines.join("\n");
}

function parseFirstResidueSeq(pdbText: string, chainId: string): number | null {
  const lines = pdbText.split("\n");
  const targetChain = chainId.trim().toUpperCase();
  for (const line of lines) {
    if (line.startsWith("ATOM")) {
      const lineChain = line.length > 21 ? line.charAt(21).toUpperCase() : "";
      if (lineChain === targetChain) {
        const resSeq = parseInt(line.substring(22, 26).trim(), 10);
        if (!isNaN(resSeq)) {
          return resSeq;
        }
      }
    }
  }
  return null;
}

export async function fetchFullPdbEntry(pdbId: string): Promise<string | null> {
  const upper = pdbId.trim().toUpperCase();
  const cacheKey = `pdb_full_${upper.toLowerCase()}`;

  return singleFlightPdb(cacheKey, () => loadRcsbPdb(upper));
}

/** A PDB entry as the 3D view loads it: the chain that maps to the protein, in UniProt numbering if verified. */
export interface EntryForVariant {
  pdbText: string;
  numbering: "uniprot" | "author";
  chainId: string | null;
  mapping: "sifts" | "needleman_wunsch" | null;
  /** Residues of the chain with no UniProt position (tags, linkers, insertions), left out; null when not renumbered. */
  unmappedResidues: number | null;
  /** Why the entry keeps its own numbering, when it does. */
  reason: string | null;
}

/** Protein chains in ATOM records, largest first, so a partner or peptide chain is tried last. */
function proteinChainsBySize(pdbText: string): string[] {
  const residues = new Map<string, Set<string>>();
  for (const line of pdbText.split("\n")) {
    if (line.startsWith("ENDMDL")) break;
    if (!line.startsWith("ATOM  ") || line.length < 27) continue;
    const chain = line.charAt(21).toUpperCase();
    if (!chain.trim()) continue;
    if (!residues.has(chain)) residues.set(chain, new Set());
    residues.get(chain)!.add(line.substring(22, 27));
  }
  return [...residues.entries()]
    .filter(([, set]) => set.size >= 20)
    .sort((a, b) => b[1].size - a[1].size)
    .map(([chain]) => chain);
}

const MAX_ENTRY_CHAINS_TRIED = 12;

/**
 * Loads a PDB entry for the 3D view in the variant's own numbering.
 *
 * The entries list offers any RCSB hit for the protein, and an entry loaded whole keeps its
 * authors' numbering and every chain: the site highlight then landed on whatever residue carried
 * the variant's number. Here the chain PDBe maps to the accession (or, failing that, any protein
 * chain that aligns at ≥85% identity) is renumbered to UniProt residue by residue, through the same deterministic
 * resolver FoldX's templates pass, and only when the wild-type residue sits at the variant's
 * position. Otherwise the whole entry is returned in its own numbering, with the reason.
 */
export async function fetchEntryForVariant(
  pdbId: string,
  uniprotId: string,
  pos: number,
  wt1: string
): Promise<EntryForVariant | null> {
  const full = await fetchFullPdbEntry(pdbId);
  if (!full) return null;
  const author = (reason: string): EntryForVariant => ({ pdbText: full, numbering: "author", chainId: null, mapping: null, unmappedResidues: null, reason });

  let sequence: string | null = null;
  try {
    sequence = await fetchUniprotSequence(uniprotId);
  } catch (_) {}
  if (!sequence) return author(`The UniProt sequence of ${uniprotId} could not be fetched to match the entry's numbering.`);

  const { querySiftsChains, resolvePdbCoordinatesDeterministically } = await import("./sequence-aligner.ts");
  const sifts = await querySiftsChains(pdbId, uniprotId);
  const inEntry = proteinChainsBySize(full);
  // PDBe's chains for this accession first, those covering the site before the rest; then, for an
  // ortholog or an unmapped entry, every protein chain, which the alignment tier must still accept.
  const mapped = (sifts ?? [])
    .filter(c => inEntry.includes(c.chainId))
    .sort((a, b) => Number(pos >= b.unpStart && pos <= b.unpEnd) - Number(pos >= a.unpStart && pos <= a.unpEnd))
    .map(c => c.chainId);
  const candidates = [...new Set([...mapped, ...inEntry])].slice(0, MAX_ENTRY_CHAINS_TRIED);

  for (const chainId of candidates) {
    const resolved = await resolvePdbCoordinatesDeterministically({
      pdbId,
      chainId,
      rawPdbText: full,
      uniprotAccession: uniprotId,
      uniprotSequence: sequence,
      targetPos: pos,
      expectedWt1: wt1,
    });
    if (resolved.valid && resolved.pdbText && resolved.source !== "alphafold_fallback") {
      return { pdbText: resolved.pdbText, numbering: "uniprot", chainId, mapping: resolved.source, unmappedResidues: resolved.unmappedResidues ?? 0, reason: null };
    }
  }
  return author(
    candidates.length === 0
      ? `${pdbId.toUpperCase()} has no protein chain to match to ${uniprotId}.`
      : `No chain of ${pdbId.toUpperCase()} carries ${wt1}${pos} under a verified mapping to ${uniprotId}.`
  );
}

export async function fetchPdbFromRcsb(
  pdbId: string,
  chainId?: string,
  unpStart?: number,
  structStart?: number,
  validationContext?: {
    uniprotId?: string;
    sequence?: string;
    pos?: number;
    expectedWt1?: string;
  }
): Promise<string | null> {
  const chainUpper = (chainId || "A").toUpperCase();
  const cacheKey = `pdb_rcsb_${pdbId.toLowerCase()}_chain_${chainUpper}_unp_${unpStart || 0}_struct_${structStart || 0}_pos_${validationContext?.pos || 0}_acc_${validationContext?.uniprotId || ""}_wt_${validationContext?.expectedWt1 || ""}`;

  return singleFlightPdb(cacheKey, async () => {
    // Propagate RCSB download outages (#361) rather than returning null (which signifies real absence).
    const fullText = await loadRcsbPdb(pdbId);
    if (!fullText) return null;

    // 3-Tier Deterministic Alignment & Validation (No Heuristics)
    if (
      validationContext?.uniprotId &&
      validationContext?.sequence &&
      validationContext?.pos !== undefined &&
      validationContext?.expectedWt1
    ) {
      const { resolvePdbCoordinatesDeterministically } = await import("./sequence-aligner.ts");
      const resolution = await resolvePdbCoordinatesDeterministically({
        pdbId,
        chainId: chainUpper,
        rawPdbText: fullText,
        uniprotAccession: validationContext.uniprotId,
        uniprotSequence: validationContext.sequence,
        targetPos: validationContext.pos,
        expectedWt1: validationContext.expectedWt1
      });

      if (resolution.valid && resolution.pdbText) {
        console.log(`[RCSB PDB Alignment] Successfully verified deterministic alignment via ${resolution.source} for ${pdbId} chain ${chainUpper} at pos ${validationContext.pos}`);
        return resolution.pdbText;
      } else {
        console.warn(`[RCSB PDB Alignment Warning] Deterministic validation rejected PDB ${pdbId}: ${resolution.reason || 'Residue mismatch'}. Falling back to 1:1 AlphaFold canonical structure.`);
        return null;
      }
    }

    // Fallback if no sequence validation context provided:
    // Verify whether the raw PDB text is already UniProt-numbered before applying shift.
    // E.g. PDB 6N7E already starts at residue 431 (~unpStart 429); adding shift (427) doubly offsets residues to 858+.
    let shift = 0;
    if (unpStart !== undefined && structStart !== undefined && unpStart !== structStart) {
      const firstRes = parseFirstResidueSeq(fullText, chainUpper);
      const candidateShift = unpStart - structStart;
      // Check if the PDB coordinates are already numbered in UniProt space.
      // A crystal construct authored with UniProt residue numbers will have its first residue in the
      // neighborhood of unpStart (e.g. 6N7E starts at 431, unpStart=429, structStart=1).
      // Conversely, a crystallographically-numbered PDB with missing N-terminal residues (e.g. firstRes=60,
      // structStart=1, unpStart=429) is far below unpStart and must be shifted.
      const isAlreadyUniProtNumbered = firstRes !== null && (
        firstRes >= (unpStart - 5) && structStart <= 15
      );
      if (isAlreadyUniProtNumbered) {
        console.log(`[RCSB PDB] Structure ${pdbId} chain ${chainUpper} is already UniProt-numbered (first residue: ${firstRes}, unpStart: ${unpStart}, structStart: ${structStart}). Skipping redundant shift of ${candidateShift}.`);
        shift = 0;
      } else {
        shift = candidateShift;
      }
    }
    const chainPdb = extractChainFromPdb(fullText, chainUpper, shift);
    return chainPdb;
  });
}

/** A chain proven, residue by residue, to be in UniProt numbering. */
export interface VerifiedExperimentalChain {
  pdbText: string;
  /** The UniProt position the mapping was validated at (the variant site, or the mapping's start). */
  validatedAt: number;
}

/**
 * Tier-1 experimental chain, offered ONLY after it verifies against the UniProt sequence.
 *
 * The PDBe best-structures mapping is a segment pair (`unp_start`/`start`), so the single shift
 * derived from it numbers a construct correctly only until its first insertion or deletion; past
 * one, every residue carries a neighbour's UniProt number while the response still says
 * `experimental`. This runs the same deterministic, residue-by-residue resolver FoldX's templates
 * pass (PDBe SIFTS per-residue map, else the Needleman-Wunsch alignment) and returns null unless the
 * wild-type residue at the site matches — so a caller falls through to the predicted tiers instead
 * of serving mis-numbered experimental coordinates as if they were UniProt-numbered.
 *
 * The site is the variant position when one is given, otherwise the mapping's own `unpStart`: with
 * no variant to place, validating the start of the declared range is enough to confirm the mapping.
 * Null when the sequence cannot be fetched, the site is outside it, or the entry does not verify.
 */
export async function fetchVerifiedExperimentalChain(
  pdbId: string,
  chainId: string,
  uniprotId: string,
  pos?: number,
  unpStart?: number,
  structStart?: number
): Promise<VerifiedExperimentalChain | null> {
  let sequence: string | null = null;
  try {
    sequence = await fetchUniprotSequence(uniprotId);
  } catch (err: any) {
    console.warn(`[RCSB PDB Verify] Could not fetch the UniProt sequence for ${uniprotId}:`, err?.message);
    sequence = null;
  }
  if (!sequence || sequence.length === 0) return null;

  const inRange = (n: number | undefined): n is number =>
    typeof n === "number" && Number.isFinite(n) && n >= 1 && n <= sequence!.length;
  const site = inRange(pos) ? pos : inRange(unpStart) ? unpStart : null;
  if (site === null) return null;

  const expectedWt1 = sequence[site - 1];
  const pdbText = await fetchPdbFromRcsb(pdbId, chainId, unpStart, structStart, {
    uniprotId,
    sequence,
    pos: site,
    expectedWt1,
  });
  return pdbText ? { pdbText, validatedAt: site } : null;
}


interface RawHomologCandidate {
  pdbId: string;
  /** RCSB's search relevance score (0–1, normalised to the top hit). NOT sequence identity. */
  score: number;
  /** Sequence identity (%) from the alignment's match context; null when the search did not return one. */
  identity: number | null;
  /** Aligned length as % of the query; null when not reported. */
  coverage: number | null;
  title: string;
  organism: string;
  isHuman: boolean;
  method: string;
  resolution: number | null;
  /**
   * The author chain the search's matching polymer ENTITY occupies, when RCSB named one.
   *
   * The search matches an ENTITY (`5V3M_3`), not a chain, and an entry's chain A is often a partner,
   * a nanobody or a second copy. Without this the Tier-3 loader fell back to chain A and could serve
   * a different molecule's coordinates. Absent when the entity could not be matched, in which case
   * the resolver refuses the candidate rather than assuming a chain.
   */
  chainId?: string;
  querySeqFrom?: number;
  querySeqTo?: number;
}

async function fetchRawHomologCandidates(validatedUniprot: string): Promise<{ candidates: RawHomologCandidate[]; degraded: boolean }> {
  // v3: the entity -> author chain mapping (`chainId`) is new; entries cached under v2 carry none,
  // so a Tier-3 resolution would have to refuse every homolog until they expired.
  const cacheKey = `raw_homologs_v3_${validatedUniprot}`;
  const cached = pdbCache.get(cacheKey);
  if (cached) {
    try {
      return { candidates: JSON.parse(cached), degraded: false };
    } catch (_) {}
  }

  // Check persistent SQLite cache
  try {
    const db = AnalysisDatabase.getInstance();
    const sqliteEntry = await db.getExternalCacheAsync<RawHomologCandidate[]>(cacheKey);
    if (sqliteEntry && Array.isArray(sqliteEntry.data)) {
      pdbCache.set(cacheKey, JSON.stringify(sqliteEntry.data));
      return { candidates: sqliteEntry.data, degraded: false };
    }
  } catch (_) {}

  const persistRaw = async (candidates: RawHomologCandidate[]) => {
    pdbCache.set(cacheKey, JSON.stringify(candidates));
    try {
      const db = AnalysisDatabase.getInstance();
      await db.saveExternalCacheAsync(cacheKey, candidates, "RCSB Homologs", 7 * 24 * 60 * 60);
    } catch (_) {}
  };

  return singleFlight(cacheKey, async () => {
    const cachedAgain = pdbCache.get(cacheKey);
    if (cachedAgain) {
      try {
        return { candidates: JSON.parse(cachedAgain), degraded: false };
      } catch (_) {}
    }

    // Bound total RCSB candidate discovery to at most 18 seconds
    const timeoutSignal = AbortSignal.timeout(HOMOLOG_DISCOVERY_BUDGET_MS);

    try {
      const sequence = await fetchUniprotSequence(validatedUniprot);
      if (!sequence) {
        console.warn(`[RCSB Homolog Search] UniProt returned no sequence for ${validatedUniprot}; marking degraded (#363).`);
        return { candidates: [], degraded: true };
      }
      if (sequence.length < 25) {
        return { candidates: [], degraded: false };
      }
      const searchRes = await fetchWithRetry(
        "https://search.rcsb.org/rcsbsearch/v2/query",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            query: {
              type: "terminal",
              service: "sequence",
              parameters: {
                evalue_cutoff: 1.0,
                identity_cutoff: 0.22,
                sequence_type: "protein",
                value: sequence
              }
            },
            request_options: {
              /**
               * "verbose" is what returns each hit's `match_context` (sequence identity, aligned
               * range). The default ("compact") returns identifiers and a relevance score only, so the
               * old parser fell back to the SCORE as "identity" and to 80% of the query as "coverage":
               * the inspector listed 9QN5 at "5% ID" under a search whose own identity cut-off is 22%.
               */
              results_verbosity: "verbose",
              results_content_type: ["experimental"],
              paginate: {
                start: 0,
                rows: 50
              }
            },
            return_type: "polymer_entity"
          }),
          timeout: 10000,
          signal: timeoutSignal
        },
        1 // 1 attempt total (0 retries) to strictly enforce the 18s timeout guard
      );

      // RCSB Search API returns 204 No Content when a sequence query genuinely matches zero entries (#363).
      if (searchRes.status === 204) {
        await persistRaw([]);
        return { candidates: [], degraded: false };
      }

      if (!searchRes.ok) {
        const errText = await searchRes.text().catch(() => "");
        console.warn(`[RCSB Homolog Search] Query returned status ${searchRes.status}: ${errText}`);
        return { candidates: [], degraded: true };
      }

      const searchData = await searchRes.json() as any;
      const hits = searchData?.result_set;
      if (!Array.isArray(hits)) {
        console.warn(`[RCSB Homolog Search] Malformed search payload for ${validatedUniprot}: missing result_set array.`);
        return { candidates: [], degraded: true };
      }
      if (hits.length === 0) {
        await persistRaw([]);
        return { candidates: [], degraded: false };
      }

      const topHits = hits.slice(0, 30);
      const hitInfoMap = new Map<string, { score: number; entityId: string; rawHit: any }>();
      const entryIdsToFetch = new Set<string>();

      for (const h of topHits) {
        const rawId = h.identifier as string;
        if (!rawId) continue;
        const [pdbId, entityId] = rawId.split("_");
        if (!pdbId) continue;
        const upperPdb = pdbId.toUpperCase();
        if (!hitInfoMap.has(upperPdb)) {
          hitInfoMap.set(upperPdb, { score: h.score ?? 0, entityId: entityId || "1", rawHit: h });
          entryIdsToFetch.add(upperPdb);
        }
      }

      const idsArray = Array.from(entryIdsToFetch);
      if (idsArray.length === 0) {
        console.warn(`[RCSB Homolog Search] Search returned ${hits.length} hit(s) for ${validatedUniprot} with no parseable identifiers.`);
        return { candidates: [], degraded: true };
      }

      const gqlQuery = `
        query getEntries($ids: [String!]!) {
          entries(entry_ids: $ids) {
            rcsb_id
            struct {
              title
            }
            rcsb_entry_info {
              experimental_method
              resolution_combined
            }
            polymer_entities {
              rcsb_polymer_entity_container_identifiers {
                entity_id
                asym_ids
                auth_asym_ids
              }
              rcsb_entity_source_organism {
                ncbi_scientific_name
              }
            }
          }
        }
      `;

      const gqlRes = await fetchWithRetry(
        "https://data.rcsb.org/graphql",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query: gqlQuery, variables: { ids: idsArray } }),
          timeout: 8000,
          signal: timeoutSignal
        },
        1 // 1 attempt total (0 retries) to strictly enforce the 18s timeout guard
      );

      if (!gqlRes.ok) {
        console.warn(`[RCSB Homolog Search] GraphQL metadata fetch failed: status ${gqlRes.status}`);
        return { candidates: [], degraded: true };
      }

      const gqlData = await gqlRes.json() as any;
      if (Array.isArray(gqlData?.errors) && gqlData.errors.length > 0) {
        console.warn(`[RCSB Homolog Search] GraphQL returned errors for ${validatedUniprot}.`);
        return { candidates: [], degraded: true };
      }
      const entries = gqlData?.data?.entries;
      if (!Array.isArray(entries)) {
        return { candidates: [], degraded: true };
      }

      const entryMap = new Map<string, any>();
      for (const e of entries) {
        if (e && e.rcsb_id) {
          entryMap.set(e.rcsb_id.toUpperCase(), e);
        }
      }

      const seqLen = sequence.length;
      const candidates: RawHomologCandidate[] = [];

      for (const [pdbId, info] of hitInfoMap.entries()) {
        const entryMeta = entryMap.get(pdbId);
        if (!entryMeta) continue;

        const title = entryMeta.struct?.title || "Experimental structure homolog";
        const method = entryMeta.rcsb_entry_info?.experimental_method || "Experimental";
        const resolution = entryMeta.rcsb_entry_info?.resolution_combined?.[0] || null;
        const organism = entryMeta.polymer_entities?.[0]?.rcsb_entity_source_organism?.[0]?.ncbi_scientific_name || "Unknown";

        // The search hit names a polymer ENTITY; map it to the author chain(s) that entity occupies.
        // The FIRST auth chain of the MATCHED entity is the one the sequence search aligned, so a
        // multi-copy entry or a complex does not hand back a partner's chain A.
        const entities: any[] = Array.isArray(entryMeta.polymer_entities) ? entryMeta.polymer_entities : [];
        const matchedEntity = entities.find(
          (e: any) => String(e?.rcsb_polymer_entity_container_identifiers?.entity_id ?? "") === String(info.entityId)
        );
        const authChains: unknown[] = matchedEntity?.rcsb_polymer_entity_container_identifiers?.auth_asym_ids ?? [];
        const chainId =
          typeof authChains[0] === "string" && authChains[0].trim() ? (authChains[0].trim().toUpperCase()) : undefined;

        // Only the alignment's own match context may supply identity, coverage or range; absent, they
        // stay null rather than being filled from the relevance score or a guessed 80%.
        const mc = info.rawHit.services?.[0]?.nodes?.[0]?.match_context?.[0];
        const rawIdentity: number | null = typeof mc?.sequence_identity === "number" ? mc.sequence_identity : null;
        const alignedLen: number | null = typeof mc?.alignment_length === "number" ? mc.alignment_length : null;

        const identityPercent = rawIdentity === null ? null : Math.min(100, Math.round(rawIdentity > 1 ? rawIdentity : rawIdentity * 100));
        const coveragePercent = alignedLen === null ? null : Math.min(100, Math.round((alignedLen / seqLen) * 100));

        const pickNumber = (...values: unknown[]) => values.find((v): v is number => typeof v === "number");
        const qFrom = pickNumber(mc?.query_beg, mc?.query_sequence_from);
        const qTo = pickNumber(mc?.query_end, mc?.query_sequence_to);

        candidates.push({
          pdbId,
          score: info.score,
          identity: identityPercent,
          coverage: coveragePercent,
          title,
          organism,
          isHuman: organism.toLowerCase().includes("homo sapiens") || organism.toLowerCase().includes("human"),
          method,
          resolution,
          chainId,
          querySeqFrom: qFrom,
          querySeqTo: qTo,
        });
      }

      if (idsArray.length > 0 && candidates.length === 0) {
        console.warn(`[RCSB Homolog Search] GraphQL returned no entries for ${idsArray.length} hit(s) of ${validatedUniprot}.`);
        return { candidates: [], degraded: true };
      }

      await persistRaw(candidates);
      return { candidates, degraded: false };
    } catch (err: any) {
      console.warn("[RCSB Homolog Search] Notice: Failed or timed out fetching raw candidates:", err.message || err);
      return { candidates: [], degraded: true };
    }
  });
}

export async function fetchPdbHomologs(
  uniprotId: string,
  pos?: number,
  options?: { signal?: AbortSignal }
): Promise<PdbHomolog[]> {
  if (options?.signal?.aborted) {
    throw options.signal.reason ?? new DOMException("This operation was aborted", "AbortError");
  }
  const validatedUniprot = validateUniProt(uniprotId);
  // v4: merges PDBe direct UniProt→PDB mappings (`best_structures`) ahead of RCSB sequence hits so
  // short-domain entries (e.g. FGFR3 TM domain) are not buried past RCSB's top 30 hits or collapsed.
  // v5: adds `modelsPosition` (PDBe coordinates at the site), so lists cached without it are read again.
  const posCacheKey = `homologs_v5_${validatedUniprot}_pos_${pos ?? "none"}`;
  const cachedData = pdbCache.get(posCacheKey);
  if (cachedData) {
    try {
      return JSON.parse(cachedData);
    } catch (_) {}
  }

  // Check persistent SQLite cache
  try {
    const db = AnalysisDatabase.getInstance();
    const sqliteEntry = await db.getExternalCacheAsync<PdbHomolog[]>(posCacheKey);
    if (sqliteEntry && Array.isArray(sqliteEntry.data)) {
      if (options?.signal?.aborted) {
        throw options.signal.reason ?? new DOMException("This operation was aborted", "AbortError");
      }
      pdbCache.set(posCacheKey, JSON.stringify(sqliteEntry.data));
      return sqliteEntry.data;
    }
  } catch (err: any) {
    if (options?.signal?.aborted && err === options.signal.reason) throw err;
    if (err?.name === "AbortError" && options?.signal?.aborted) throw err;
  }

  return sharedFlight(
    homologsFlights,
    posCacheKey,
    async () => {
      const epoch = pdbeBestClearEpoch;
      const cachedInner = pdbCache.get(posCacheKey);
      if (cachedInner) {
        try {
          return JSON.parse(cachedInner);
        } catch (_) {}
      }

      const [rawResult, pdbeResult, coverage] = await Promise.all([
        fetchRawHomologCandidates(validatedUniprot),
        fetchPdbeBestStructuresRows(validatedUniprot, uniprotId),
        pos !== undefined ? fetchResidueCoverage(validatedUniprot) : Promise.resolve(null),
      ]);
      const rawCandidates = rawResult.candidates;
      const pdbeRows = pdbeResult.rows ?? [];
      // Without PDBe's coverage or a clean RCSB search the list is incomplete: do not cache it (#363).
      const pdbeDegraded = (pdbeResult.status !== 200 && pdbeResult.status !== 404) || (pos !== undefined && pdbeRows.length > 0 && !coverage);
      const sourcesDegraded = pdbeDegraded || rawResult.degraded;
      const chainsPerEntry = chainCounts(pdbeRows.filter(r => r.pdb_id && r.chain_id) as BestStructureRow[]);
      /** Whether this entry has atoms at the site; undefined when PDBe's coverage is missing or cannot say. */
      const modelsPos = (pdbId: string): boolean | undefined =>
        pos === undefined || !coverage ? undefined : entryModelsSite(coverage, pdbId, pos, chainsPerEntry.get(pdbId.toLowerCase()) ?? 1);
      if (rawCandidates.length === 0 && pdbeRows.length === 0) {
        if (!sourcesDegraded && epoch === pdbeBestClearEpoch) {
          pdbCache.set(posCacheKey, JSON.stringify([]));
          try {
            const db = AnalysisDatabase.getInstance();
            await db.saveExternalCacheAsync(posCacheKey, [], "RCSB Homologs Filtered", 7 * 24 * 60 * 60);
          } catch (_) {}
        }
        return [];
      }

  try {
    const rowCoversPos = (r: PdbeBestStructureRow): boolean =>
      pos !== undefined &&
      typeof r.unp_start === "number" &&
      typeof r.unp_end === "number" &&
      pos >= r.unp_start &&
      pos <= r.unp_end;

    const isBetterPdbeRow = (candidate: PdbeBestStructureRow, current: PdbeBestStructureRow): boolean => {
      const covDiff = Number(rowCoversPos(candidate)) - Number(rowCoversPos(current));
      if (covDiff !== 0) return covDiff > 0;
      const resA = typeof candidate.resolution === "number" && Number.isFinite(candidate.resolution) ? candidate.resolution : Number.POSITIVE_INFINITY;
      const resB = typeof current.resolution === "number" && Number.isFinite(current.resolution) ? current.resolution : Number.POSITIVE_INFINITY;
      if (resA !== resB) return resA < resB;
      const covA = typeof candidate.coverage === "number" && Number.isFinite(candidate.coverage) ? candidate.coverage : -1;
      const covB = typeof current.coverage === "number" && Number.isFinite(current.coverage) ? current.coverage : -1;
      if (covA !== covB) return covA > covB;
      return candidate.chain_id < current.chain_id;
    };

    const pdbeById = new Map<string, PdbeBestStructureRow>();
    for (const row of pdbeRows) {
      if (!row?.pdb_id || !row?.chain_id) continue;
      const upperId = row.pdb_id.toUpperCase();
      const prev = pdbeById.get(upperId);
      if (!prev || isBetterPdbeRow(row, prev)) {
        pdbeById.set(upperId, row);
      }
    }

    const cachedBestPdbId = bestPdbCache.get(`${validatedUniprot}:${pos ?? "any"}`)?.pdbId?.toUpperCase() ?? null;
    const directPool = [...pdbeById.values()].filter(r => (pos !== undefined ? rowCoversPos(r) : true));
    directPool.sort((a, b) => {
      const isBestA = cachedBestPdbId !== null && a.pdb_id.toUpperCase() === cachedBestPdbId;
      const isBestB = cachedBestPdbId !== null && b.pdb_id.toUpperCase() === cachedBestPdbId;
      if (isBestA !== isBestB) return Number(isBestB) - Number(isBestA);
      // Entries with coordinates at the site before those whose range only spans it.
      const modelsDiff = Number(modelsPos(b.pdb_id) !== false) - Number(modelsPos(a.pdb_id) !== false);
      if (modelsDiff !== 0) return modelsDiff;
      const resA = typeof a.resolution === "number" && Number.isFinite(a.resolution) ? a.resolution : Number.POSITIVE_INFINITY;
      const resB = typeof b.resolution === "number" && Number.isFinite(b.resolution) ? b.resolution : Number.POSITIVE_INFINITY;
      if (resA !== resB) return resA - resB;
      const covA = typeof a.coverage === "number" && Number.isFinite(a.coverage) ? a.coverage : -1;
      const covB = typeof b.coverage === "number" && Number.isFinite(b.coverage) ? b.coverage : -1;
      if (covB !== covA) return covB - covA;
      return a.pdb_id < b.pdb_id ? -1 : a.pdb_id > b.pdb_id ? 1 : 0;
    });
    const selectedDirect = directPool.slice(0, MAX_DIRECT_PDBE_ENTRIES);

    const rcsbCandidates: PdbHomolog[] = rawCandidates.map(c => {
      const pdbeRow = pdbeById.get(c.pdbId.toUpperCase());
      const querySeqFrom =
        c.querySeqFrom ?? (typeof pdbeRow?.unp_start === "number" ? pdbeRow.unp_start : undefined);
      const querySeqTo =
        c.querySeqTo ?? (typeof pdbeRow?.unp_end === "number" ? pdbeRow.unp_end : undefined);
      // Unknown when the alignment range was not reported — never assumed true.
      const coversPos =
        pos !== undefined && querySeqFrom !== undefined && querySeqTo !== undefined
          ? pos >= querySeqFrom && pos <= querySeqTo
          : undefined;
      return {
        ...c,
        querySeqFrom,
        querySeqTo,
        coversPosition: coversPos,
        ...(modelsPos(c.pdbId) !== undefined ? { modelsPosition: modelsPos(c.pdbId) } : {}),
        source: "rcsb" as const,
        ...(pdbeRow ? { directMapping: true } : {}),
      };
    });
    const rcsbById = new Map<string, PdbHomolog>(rcsbCandidates.map(c => [c.pdbId.toUpperCase(), c]));

    // Sort priority: 1. Covers variant position, 2. Identity descending (unreported last), 3. Better resolution
    // A range that spans the site but has no coordinates there ranks with one that does not span it.
    const coverRank = (h: PdbHomolog) => (h.modelsPosition === false || h.coversPosition === false ? 2 : h.coversPosition === true ? 0 : 1);
    rcsbCandidates.sort((a, b) => {
      if (coverRank(a) !== coverRank(b)) return coverRank(a) - coverRank(b);
      const idA = a.identity ?? -1;
      const idB = b.identity ?? -1;
      if (idB !== idA) return idB - idA;
      const resA = a.resolution ?? 999;
      const resB = b.resolution ?? 999;
      return resA - resB;
    });

    const getTitleRoot = (t: string) => {
      return t.toLowerCase()
        .replace(/crystal|structure|of|the|in|complex|with|refinement|at|resolution|domain|allele-[a-z0-9]+/g, "")
        .replace(/[^a-z0-9]/g, "")
        .slice(0, 16);
    };

    const seenOrganisms = new Map<string, number[]>();
    const seenTitleRoots = new Set<string>();
    const seenSelfOrganisms = new Set<string>();
    const includedPdbIds = new Set<string>();
    const homologs: PdbHomolog[] = [];

    for (const row of selectedDirect) {
      const upperPdb = row.pdb_id.toUpperCase();
      if (includedPdbIds.has(upperPdb)) continue;
      const rcsbHit = rcsbById.get(upperPdb);
      if (rcsbHit) {
        homologs.push({ ...rcsbHit, directMapping: true });
        includedPdbIds.add(upperPdb);
        const orgNorm = rcsbHit.organism.toLowerCase().trim();
        if (rcsbHit.identity !== null && rcsbHit.identity >= 95) {
          seenSelfOrganisms.add(orgNorm);
        }
        if (!seenOrganisms.has(orgNorm)) {
          seenOrganisms.set(orgNorm, []);
        }
        if (rcsbHit.identity !== null) seenOrganisms.get(orgNorm)!.push(rcsbHit.identity);
        seenTitleRoots.add(`${getTitleRoot(rcsbHit.title)}_${orgNorm}`);
      } else {
        const coveragePct =
          typeof row.coverage === "number" && Number.isFinite(row.coverage)
            ? Math.min(100, Math.round(row.coverage * 100))
            : null;
        const isHuman = row.tax_id === 9606;
        homologs.push({
          pdbId: upperPdb,
          chainId: row.chain_id,
          score: 1,
          identity: null,
          coverage: coveragePct,
          title: "",
          organism: isHuman ? "Homo sapiens" : "",
          method: row.experimental_method || "Experimental",
          resolution: typeof row.resolution === "number" && Number.isFinite(row.resolution) ? row.resolution : null,
          isHuman,
          unpStart: row.unp_start,
          structStart: row.start,
          querySeqFrom: row.unp_start,
          querySeqTo: row.unp_end,
          coversPosition: pos !== undefined ? rowCoversPos(row) : undefined,
          ...(modelsPos(upperPdb) !== undefined ? { modelsPosition: modelsPos(upperPdb) } : {}),
          source: "pdbe",
          directMapping: true,
        });
        includedPdbIds.add(upperPdb);
      }
    }

    for (const h of rcsbCandidates) {
      if (homologs.length >= 8) break;
      const upperPdb = h.pdbId.toUpperCase();
      if (includedPdbIds.has(upperPdb)) continue;

      const orgNorm = h.organism.toLowerCase().trim();
      const titleRoot = getTitleRoot(h.title);

      if (h.identity !== null && h.identity >= 95) {
        if (seenSelfOrganisms.has(orgNorm)) {
          continue;
        }
        seenSelfOrganisms.add(orgNorm);
      }

      if (!seenOrganisms.has(orgNorm)) {
        seenOrganisms.set(orgNorm, []);
      }
      const existingIdentities = seenOrganisms.get(orgNorm)!;

      const isRedundantIdentity = h.identity !== null && existingIdentities.some(id => Math.abs(id - h.identity!) < 5);
      if (isRedundantIdentity) {
        continue;
      }

      const titleClusterKey = `${titleRoot}_${orgNorm}`;
      if (seenTitleRoots.has(titleClusterKey) && existingIdentities.length >= 2) {
        continue;
      }

      if (h.identity !== null) existingIdentities.push(h.identity);
      seenTitleRoots.add(titleClusterKey);
      homologs.push(h);
      includedPdbIds.add(upperPdb);
    }

    if (!sourcesDegraded && epoch === pdbeBestClearEpoch) {
      pdbCache.set(posCacheKey, JSON.stringify(homologs));
      try {
        const db = AnalysisDatabase.getInstance();
        await db.saveExternalCacheAsync(posCacheKey, homologs, "RCSB Homologs Filtered", 7 * 24 * 60 * 60);
      } catch (_) {}
    }
    return homologs;

  } catch (err: any) {
    console.warn("[RCSB Homolog Search] Notice: Failed to cluster homologs:", err.message || err);
    return [];
  }
    },
    { signal: options?.signal }
  );
}
