/**
 * structure-resolver.ts — Authoritative 3-tier structure resolution.
 *
 * Tier 1: PDBe direct UniProt→PDB mapping   (experimental, gold standard)
 * Tier 2: EBI AlphaFold DB                  (predicted, full coverage)
 * Tier 3: RCSB sequence homolog (BLAST)     (experimental, covers mutation pos, ≥30% identity)
 *
 * Results from Tier 1 and Tier 2 are LRU-cached by the individual fetchers.
 * Tier 3 uses the pos-aware fetchPdbHomologs which also caches the unfiltered list.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE TIER CHOICE IS REMEMBERED (read before removing the memo below)
 * ─────────────────────────────────────────────────────────────────────────────
 * The ladder is ordered, but its outcome is decided by the network: a Tier 1 lookup that times out
 * once falls through to AlphaFold, and the NEXT run — network recovered — picks the experimental
 * structure instead. Downstream that is not a cosmetic difference:
 *
 *   structure                  RepairPDB   BuildModel ×5   total
 *   experimental, 305 residues 205.4 s     2.2 s           208 s
 *   AlphaFold, 875 residues    skipped     5.1 s           5.1 s
 *
 * (measured on this repository's own leftover job dirs, same mutation and position — the size guard
 * skips repair past 400 residues, so the flip changes the wall clock by a factor of forty). It also
 * changes the FoldX cache key, which hashes the PDB TEXT, so each flip was a full cache miss: the
 * two `logs/foldx_cache` entries left for one mutation are exactly this.
 *
 * The CHOICE is therefore memoised — in L1 plus the persistent L2 `external_cache`, so it survives a
 * restart — for `STRUCTURE_RESOLUTION_TTL_S`. Only a small descriptor record is persisted; the
 * coordinates still come from the existing cached fetchers, which is also why the memo-hit path
 * costs at most an L1 `pdbCache` read.
 */

import { LRUCache } from "lru-cache";
import {
  fetchBestPdbStructure,
  fetchAlphafoldPdb,
  fetchPdbFromRcsb,
  selectionRefusal,
  STRUCTURE_SELECTION_VERSION,
  fetchPdbHomologs,
  fetchVerifiedExperimentalChain,
  selectionWasIncomplete,
  getResolvedAlphafoldVersion,
} from "./structure-fetcher.ts";
import { defaultCacheRegistry, getCachedOrFetch } from "../infra/cache.ts";
import { fetchUniprotSequence } from "../external-api/uniprot.ts";
import { formatTemplateDifference, templateSequenceDifferences } from "./template-identity.ts";
import { type CacheScope, currentCacheScope, newCacheScope, runInCacheScope } from "../infra/cache-scope.ts";

/** Whether calls in `scope` were refused, held back, or answered from stale data (WP-I2). */
function scopeWasHeldBack(scope: CacheScope | null): boolean {
  return Boolean(scope && (scope.rateLimitedHosts.size > 0 || scope.busyHosts.size > 0 || scope.stale.length > 0));
}
import { AnalysisDatabase } from "../infra/analysis-db.ts";
import type { StructureProvenance } from "../../../src/shared/contracts.ts";

export interface ResolvedStructure {
  pdbText: string;
  provenance: StructureProvenance;
}

const STRUCTURE_RESOLUTION_TTL_S = 6 * 60 * 60; // 6 h

/** The experimental chain refused because it is not the wild type, carried onto the tier used instead. */
type ExcludedExperimental = NonNullable<StructureProvenance["excludedExperimental"]>;

/**
 * Which tier answered, in a form small enough to persist.
 *
 * Deliberately NOT the PDB text: `pdbCache` already holds coordinates by PDB id, and duplicating
 * half a megabyte per accession into the L2 table to save a cache read would be a poor trade.
 */
type ChosenStructure =
  | { tier: 1; pdbId: string; chainId: string; unpStart: number | null; structStart: number | null }
  | { tier: 2; afdbVersion: string | undefined; excluded?: ExcludedExperimental }
  | { tier: 3; pdbId: string; chainId: string; resolution: number | null; method: string | null; identity: number; organism?: string; excluded?: ExcludedExperimental };

export interface ResolveStructureOptions {
  /**
   * For engines that MUTATE the template (FoldX and the remote stability engines): refuse an
   * experimental chain that differs from the UniProt sequence anywhere, and fall to the AlphaFold
   * model. A mutant crystal (UROD 1R3S is D86G) is not the wild type those engines compute against.
   */
  requireWildType?: boolean;
}

/**
 * Where a verified Tier-1 chain departs from UniProt, formatted — or null when the UniProt sequence
 * could not be fetched and the check could not run at all.
 *
 * An integrity gate must not fail open: `fetchVerifiedExperimentalChain` has normally just fetched
 * and cached the same sequence, so this is near-unreachable, but if it happens the caller refuses a
 * mutating engine's template rather than silently passing it as the wild type.
 */
async function chainDifferences(pdbText: string, chainId: string, uniprotId: string): Promise<string[] | null> {
  let sequence: string | null = null;
  try {
    sequence = await fetchUniprotSequence(uniprotId);
  } catch (err: any) {
    console.warn(`[resolveStructure] Could not fetch the UniProt sequence for ${uniprotId} to check the template's wild-type identity:`, err?.message);
    sequence = null;
  }
  if (!sequence) return null;
  return templateSequenceDifferences(pdbText, chainId, sequence).map(formatTemplateDifference);
}

interface ProbedStructure {
  choice: ChosenStructure;
  pdbText: string;
  provenance: StructureProvenance;
  /**
   * True when PDBe gave no answer, so the ladder fell to a predicted tier without ever learning
   * whether an experimental chain exists. The choice is real and is served, but it is not remembered:
   * once PDBe answers again the next run re-probes and finds the solved chain.
   *
   * Owner's decision, 2026-12-26. Until then an outage and a rate-limit were treated differently —
   * a 429 was re-chosen, a timeout kept for six hours to save a FoldX repair leg (~205 s). Both say
   * the same thing, which is nothing, and the saving bought up to six hours of stability numbers
   * measured on a prediction after the solved structure was available again. The FoldX cache is keyed
   * by a hash of the structure's own text, so re-choosing costs a cache miss, never a wrong number.
   */
  tier1Unanswered?: boolean;
}

/**
 * L1 for the tier choice, with the SAME bound as the persistent tier.
 *
 * `ttl` is not decoration: without it `registerCache(..., { ttlDesc: "6h" })` labelled a cache that
 * never expired, so a choice made during a one-off PDBe outage could keep winning for the life of
 * the process — the 40× wall-clock difference this memo exists to prevent, pinned by accident.
 */
const structureResolutionCache = new LRUCache<string, ChosenStructure>({
  max: 2_000,
  ttl: STRUCTURE_RESOLUTION_TTL_S * 1000
});
defaultCacheRegistry.registerCache("structureResolution", structureResolutionCache, { ttlDesc: "6h" });

/** Sequence identity at or above which a homolog-search hit is the same protein, not a homolog. */
const SAME_PROTEIN_IDENTITY_PCT = 95;

/**
 * Walks the ladder ONCE and returns the choice together with the coordinates it was made from.
 *
 * Returning both is what keeps a memo MISS to a single fetch per tier: the text is handed straight
 * to the caller instead of being re-requested after the choice is recorded.
 */
async function probeStructure(uniprotId: string, pos?: number, options: ResolveStructureOptions = {}): Promise<ProbedStructure | null> {
  let excluded: ExcludedExperimental | undefined;
  let tier1Unanswered = false;
  // ─── Tier 1: PDBe best experimental structure (direct UniProt mapping) ────────
  let attemptedMapping: { pdbId: string; chainId: string } | null = null;
  try {
    const pdbMapping = await fetchBestPdbStructure(uniprotId, pos);
    attemptedMapping = pdbMapping;
    // No chain was offered because every examined one was refused: the model used instead says why.
    if (!pdbMapping) excluded = selectionRefusal(uniprotId, pos) ?? undefined;
    if (pdbMapping) {
      /**
       * The chain is offered only after residue-by-residue verification against the UniProt sequence.
       *
       * The PDBe mapping is a segment pair (`unp_start`/`start`), so the one-shift form used here
       * numbered a construct correctly only until its first insertion or deletion — past one, every
       * residue carried a neighbour's UniProt number while the response still claimed `experimental`.
       * `fetchVerifiedExperimentalChain` renumbers through PDBe's per-residue map (SIFTS) or the
       * sequence alignment, and refuses when the wild-type residue at the site does not match; a
       * refusal falls through to the predicted tiers rather than serving mis-numbered coordinates.
       */
      const verified = await fetchVerifiedExperimentalChain(
        pdbMapping.pdbId,
        pdbMapping.chainId,
        uniprotId,
        pos,
        pdbMapping.unpStart,
        pdbMapping.structStart
      );
      const differences = verified ? await chainDifferences(verified.pdbText, pdbMapping.chainId, uniprotId) : [];
      /**
       * Fail CLOSED for a mutating engine: a chain whose wild-type identity could not be checked
       * (UniProt sequence unavailable) is refused with `unverified: true` — the screen says "could
       * not be checked", never "is not the wild type". A view (requireWildType unset) keeps the
       * chain either way; a kept experimental template carries its `sequenceDifferences`.
       */
      if (verified && options.requireWildType && differences === null) {
        excluded = { pdbId: pdbMapping.pdbId.toUpperCase(), chainId: pdbMapping.chainId, differences: [], unverified: true };
        console.warn(
          `[resolveStructure] Tier 1 PDB ${excluded.pdbId} chain ${pdbMapping.chainId} could not be checked against ` +
          `${uniprotId} (sequence unavailable); a mutating engine requires a verified wild type, so the AlphaFold model is used.`
        );
      } else if (verified && options.requireWildType && differences !== null && differences.length > 0) {
        excluded = { pdbId: pdbMapping.pdbId.toUpperCase(), chainId: pdbMapping.chainId, differences };
        console.warn(
          `[resolveStructure] Tier 1 PDB ${excluded.pdbId} chain ${pdbMapping.chainId} is not the wild type ` +
          `(${differences.join(", ")}); a mutating engine needs the wild type, so the AlphaFold model is used.`
        );
      } else if (verified) {
        console.log(`[resolveStructure] Tier 1 hit: PDB ${pdbMapping.pdbId.toUpperCase()} chain ${pdbMapping.chainId}`);
        return {
          choice: {
            tier: 1,
            pdbId: pdbMapping.pdbId,
            chainId: pdbMapping.chainId,
            unpStart: pdbMapping.unpStart ?? null,
            structStart: pdbMapping.structStart ?? null
          },
          pdbText: verified.pdbText,
          provenance: {
            source: "experimental",
            pdbId: pdbMapping.pdbId.toUpperCase(),
            chainId: pdbMapping.chainId,
            // null = the check could not run; disclose nothing rather than a false "matches UniProt".
            ...(differences !== null && differences.length ? { sequenceDifferences: differences } : {})
          }
        };
      }
      if (!verified) console.warn(
        `[resolveStructure] Tier 1 mapping for PDB ${pdbMapping.pdbId.toUpperCase()} chain ` +
        `${pdbMapping.chainId} did not verify residue-by-residue against ${uniprotId}; ` +
        `not serving it as UniProt-numbered experimental.`
      );
    }
  } catch (err: any) {
    // PDBe unanswered or RCSB coordinate download failed (#361). The ladder still falls through to
    // a predicted tier so the run has a structure, but that choice is not knowledge and is not kept.
    tier1Unanswered = true;
    if (attemptedMapping) {
      excluded = {
        pdbId: attemptedMapping.pdbId.toUpperCase(),
        chainId: attemptedMapping.chainId,
        differences: [],
        unverified: true,
        downloadFailed: true,
      };
    }
    console.warn("[resolveStructure] Tier 1 (PDBe direct) failed:", err.message);
  }

  // ─── Tier 2: EBI AlphaFold predicted structure ────────────────────────────────
  try {
    const afData = await fetchAlphafoldPdb(uniprotId);
    if (afData) {
      /**
       * Only a version the resolved URL actually names is reported. The old `|| "v4"` (and the
       * route's `|| "v6"`) stamped a version on provenance that the bytes need not carry — a claim
       * that looks like verification and cannot be checked downstream.
       */
      const afdbVersion = getResolvedAlphafoldVersion(uniprotId);
      console.log(`[resolveStructure] Tier 2 hit: AlphaFold${afdbVersion ? ` (${afdbVersion})` : ""} for ${uniprotId}`);
      return {
        choice: { tier: 2, afdbVersion, ...(excluded ? { excluded } : {}) },
        pdbText: afData,
        provenance: { source: "alphafold", afdbVersion, ...(excluded ? { excludedExperimental: excluded } : {}) },
        tier1Unanswered
      };
    }
  } catch (err: any) {
    console.warn("[resolveStructure] Tier 2 (AlphaFold) failed:", err.message);
  }

  // ─── Tier 3: RCSB sequence homolog covering mutation position ─────────────────
  try {
    const homologs = await fetchPdbHomologs(uniprotId, pos);

    // Rank by resolution (ascending — lower Å is better), then identity (descending)
    // The tier's own contract: ≥30% identity AND covering the mutation position. Coverage was not
    // checked, and "identity" used to be the search's relevance score.
    // `chainId` is the matched polymer entity's author chain, not the entry's default chain.
    // An aligned range can span the site while the model has no atoms there; PDBe says so for entries
    // it maps to this protein (`modelsPosition: false`), and those cannot show the variant residue.
    const ranked = homologs
      .filter(h => h.source !== "pdbe" && h.identity !== null && h.identity >= 30 && (pos === undefined || (h.coversPosition === true && h.modelsPosition !== false)))
      .sort((a, b) => {
        const resA = a.resolution ?? 99;
        const resB = b.resolution ?? 99;
        if (resA !== resB) return resA - resB;
        return (b.identity ?? 0) - (a.identity ?? 0);
      });

    // The search matched an ENTITY, not a chain: load the entity's own chain, and refuse the
    // candidate when no entity -> chain mapping is known rather than defaulting to chain A (which is
    // routinely a partner, a nanobody or a second copy — a different molecule's coordinates).
    for (const best of ranked) {
      if (!best.chainId) {
        console.warn(`[resolveStructure] Tier 3: ${best.pdbId.toUpperCase()} has no resolved entity→chain mapping; refusing to assume chain A.`);
        continue;
      }
      /**
       * requireWildType: an entry of the same protein never enters through the homolog door. The RCSB
       * search is per-protein, so the crystals Tier 1 refused (1R3S, the D86G mutant), and the ones its
       * rule refused or never downloaded (TP53's engineered constructs), sit at the top of this ranking.
       * Serving one would hand a mutating engine the mutant background Tier 1 exists to refuse, under a
       * "homolog" label. A same-protein chain is Tier 1's to judge, so it is refused here by identity.
       *
       * A genuinely different protein (a homolog at a clearly lower identity) is kept: it is
       * disclosed as a homolog with its identity %, and a background that differs from UniProt is
       * intrinsic to what a homolog template is.
       */
      if (options.requireWildType && (best.identity ?? 0) >= SAME_PROTEIN_IDENTITY_PCT) {
        console.warn(
          `[resolveStructure] Tier 3: ${best.pdbId.toUpperCase()} is the same protein (${best.identity}% identity); ` +
          `a mutating engine takes the same protein only from Tier 1, so it is not used as a "homolog".`
        );
        continue;
      }
      let pdbText: string | null;
      try {
        pdbText = await fetchPdbFromRcsb(best.pdbId, best.chainId);
      } catch (err: any) {
        tier1Unanswered = true;
        console.warn(`[resolveStructure] Tier 3: failed downloading ${best.pdbId.toUpperCase()} chain ${best.chainId}: ${err?.message ?? err}`);
        continue;
      }
      if (!pdbText) continue;
      console.log(
        `[resolveStructure] Tier 3 hit: homolog ${best.pdbId} chain ${best.chainId} ` +
        `(${best.identity}% identity, ${best.resolution ?? "?"}Å, ${best.organism})`
      );
      return {
        choice: {
          tier: 3,
          pdbId: best.pdbId,
          chainId: best.chainId,
          resolution: best.resolution ?? null,
          method: best.method ?? null,
          identity: best.identity!,
          organism: best.organism,
          ...(excluded ? { excluded } : {})
        },
        pdbText,
        provenance: {
          source: "homolog",
          pdbId: best.pdbId,
          chainId: best.chainId,
          resolution: best.resolution,
          method: best.method,
          identity: best.identity!,
          ...(excluded ? { excludedExperimental: excluded } : {})
        },
        tier1Unanswered
      };
    }
  } catch (err: any) {
    console.warn("[resolveStructure] Tier 3 (RCSB homolog) failed:", err.message);
  }

  return null;
}

/** Re-materialises a memoised choice. The coordinates come from the fetchers' own L1 caches. */
async function materialise(
  uniprotId: string,
  pos: number | undefined,
  choice: ChosenStructure
): Promise<ResolvedStructure | null> {
  if (choice.tier === 1) {
    // Re-verify on the way back out: the memo records which entry and chain, not coordinates, and
    // the fetch is the same residue-by-residue gate the probe used.
    const verified = await fetchVerifiedExperimentalChain(
      choice.pdbId,
      choice.chainId,
      uniprotId,
      pos,
      choice.unpStart ?? undefined,
      choice.structStart ?? undefined
    );
    if (!verified) return null;
    const differences = await chainDifferences(verified.pdbText, choice.chainId, uniprotId);
    return {
      pdbText: verified.pdbText,
      provenance: {
        source: "experimental",
        pdbId: choice.pdbId.toUpperCase(),
        chainId: choice.chainId,
        // null = the check could not run; disclose nothing rather than a false "matches UniProt".
        ...(differences !== null && differences.length ? { sequenceDifferences: differences } : {})
      }
    };
  }

  if (choice.tier === 2) {
    const pdbText = await fetchAlphafoldPdb(uniprotId);
    if (!pdbText) return null;
    // The version travels with the bytes re-materialised NOW, not with the six-hour-old memo: a
    // release since the choice was recorded would otherwise be reported under the old label, while
    // the coordinates come from the new release. The memo's value is the fallback for a fetch whose
    // URL names no version.
    const afdbVersion = getResolvedAlphafoldVersion(uniprotId) ?? choice.afdbVersion;
    return { pdbText, provenance: { source: "alphafold", afdbVersion, ...(choice.excluded ? { excludedExperimental: choice.excluded } : {}) } };
  }

  const pdbText = await fetchPdbFromRcsb(choice.pdbId, choice.chainId);
  return pdbText
    ? {
        pdbText,
        provenance: {
          source: "homolog",
          pdbId: choice.pdbId,
          chainId: choice.chainId,
          resolution: choice.resolution,
          method: choice.method ?? undefined,
          identity: choice.identity,
          ...(choice.excluded ? { excludedExperimental: choice.excluded } : {})
        }
      }
    : null;
}

/**
 * Resolve the best available structure for a given UniProt accession.
 *
 * @param uniprotId - Validated UniProt accession
 * @param pos       - 1-indexed mutation position (used for coverage gating in Tier 1 & 3)
 * @param options   - `requireWildType` for engines that mutate the template
 * @returns ResolvedStructure or null if all tiers fail
 */
export async function resolveStructure(
  uniprotId: string,
  pos?: number,
  options: ResolveStructureOptions = {}
): Promise<ResolvedStructure | null> {
  // The wild-type requirement changes the answer, so it is part of the memo's key.
  // `select-v5`: the experimental chain is chosen by local quality (STRUCTURE_SELECTION_RULE.md); choices
  // remembered under the earlier rule must not be served for six hours after the change.
  const memoKey = `structure-resolution:${STRUCTURE_SELECTION_VERSION}:${uniprotId}:${pos ?? "na"}${options.requireWildType ? ":wild-type" : ""}`;

  /**
   * The coordinates the probe just fetched, captured per CALL rather than per module.
   *
   * A module-level handoff would be clobbered by any concurrent resolution (two browsers asking for
   * two genes), which would serve one variant's structure for another's. A closure cannot be.
   */
  let freshlyProbed: ProbedStructure | null = null;

  /** Set when the probe's calls were refused or held back: its choice may be a fallback tier (WP-I2). */
  let probeDegraded = false;

  let chosen: ChosenStructure | null = null;
  try {
    chosen = await getCachedOrFetch<ChosenStructure | null>({
      key: memoKey,
      source: "structure-resolution",
      l1Cache: structureResolutionCache as any,
      ttlSeconds: STRUCTURE_RESOLUTION_TTL_S,
      fetcher: async () => {
        const probed = await probeStructure(uniprotId, pos, options);
        // A fallback chosen because the chain examination could not complete is not remembered either,
        // nor one chosen because PDBe never answered at all.
        probeDegraded = scopeWasHeldBack(currentCacheScope())
          || selectionWasIncomplete(uniprotId, pos)
          || Boolean(probed?.tier1Unanswered);
        if (!probed) return null;
        freshlyProbed = probed;
        return probed.choice;
      },
      // A total failure is not a decision: it must be retried, not remembered for six hours. Nor is a
      // choice made while a provider refused or held back calls: PDBe answering 429 makes the probe
      // fall to a lower tier, which must not be remembered as this protein's structure.
      shouldCache: (result) => result !== null && !probeDegraded
    });
  } catch (err: any) {
    console.warn("[resolveStructure] Tier memoisation failed, resolving directly:", err.message);
    freshlyProbed = await probeStructure(uniprotId, pos, options);
    chosen = freshlyProbed?.choice ?? null;
  }

  if (!chosen) {
    console.warn(`[resolveStructure] All tiers failed for ${uniprotId} (pos=${pos ?? "unspecified"})`);
    return null;
  }

  // Fast path: this call probed the ladder itself, so the coordinates are already in hand.
  if (freshlyProbed && freshlyProbed.choice === chosen) {
    return { pdbText: freshlyProbed.pdbText, provenance: freshlyProbed.provenance };
  }

  let materialiseThrew = false;
  const materialised = await materialise(uniprotId, pos, chosen).catch((err: any) => {
    materialiseThrew = true;
    console.warn("[resolveStructure] Re-materialising the memoised tier failed:", err.message);
    return null;
  });
  if (materialised) return materialised;

  /**
   * The memoised tier could not be materialised. Only evict the memo when coordinates are genuinely
   * gone (null/404), not on a transient RCSB throw, and never overwrite L1+L2 with a degraded
   * re-probe fallback (#361).
   */
  if (!materialiseThrew) {
    try {
      structureResolutionCache.delete(memoKey);
    } catch {}
  }
  const probeScope = newCacheScope(currentCacheScope());
  const reProbed = await runInCacheScope(probeScope, () => probeStructure(uniprotId, pos, options));
  if (!reProbed) return null;
  const reProbeDegraded = materialiseThrew
    || scopeWasHeldBack(probeScope)
    || selectionWasIncomplete(uniprotId, pos)
    || Boolean(reProbed.tier1Unanswered);
  if (reProbeDegraded) return { pdbText: reProbed.pdbText, provenance: reProbed.provenance };
  try {
    structureResolutionCache.set(memoKey, reProbed.choice);
    await AnalysisDatabase.getInstance()
      .saveExternalCacheAsync(memoKey, reProbed.choice, "structure-resolution", STRUCTURE_RESOLUTION_TTL_S)
      .catch(() => {});
  } catch {}
  return { pdbText: reProbed.pdbText, provenance: reProbed.provenance };
}
