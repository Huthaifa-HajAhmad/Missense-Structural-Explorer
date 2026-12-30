import { hasInterruptedPredictorReadings } from '../../shared/predictorRecovery';
import { hasRetryableSourceFailure } from '../../shared/serviceStatus';
/**
 * variantCache.ts — High-fidelity client-side cache for complete variant analysis snapshots.
 * Caches 3D structures (WT + Mutant), FoldX energetics, ACMG, predictions, pockets, and homologs.
 * Includes strict cache versioning and legacy storage migration/cleanup.
 */

import { isFallbackNarrative as sharedIsFallbackNarrative } from "../../shared/narrativeFallback";
import { analysisContextMatches, opaqueInputIdentity, type AnalysisCacheContext } from "./analysisContext";
import { settleStagesForStorage } from "./resultMerge";

/**
 * Client-side snapshot cache, versioned so a schema change to what a bundle MEANS invalidates it.
 *
 * v3.7 — invalidated because `analysisResult` became build-aware on the server.
 *
 * This cache is keyed on protein notation (`GENE_variant`), which is canonically
 * build-independent: the same amino-acid substitution is the same substitution whichever build the
 * coordinates came from, and the rest of the bundle (PDB text, FoldER energetics, pockets,
 * homologs) carries no coordinates at all. What DOES depend on the build is the embedded
 * `analysisResult`, because the server assembles it from coordinate-consuming sources.
 *
 * The server side is now build-scoped (its cache keys carry the build and the schema version was
 * bumped), so the residual hazard is narrow but real: whichever build requested a protein variant
 * FIRST leaves a snapshot here for 24 h, and a later request for the same protein variant from the
 * other build is served that snapshot without contacting the server. Bumping the version discards
 * the entries written before the server became build-aware; closing the remaining window needs the
 * build in this key, which requires threading it through every one of the ~20 call sites — most of
 * which only ever hold protein notation and therefore have no build to thread.
 *
 * v3.8: discards bundles written before the unmapping-defect fixes — they carry no
 * `assemblyRefusals`, no lifted coordinates, and pre-fix splice geometry. The surfaces degrade
 * honestly on such payloads, but replaying one would hide the fix for up to 24 h on a
 * recently-viewed variant (external review UI#7).
 *
 * v3.9: discards bundles whose burial word was computed under the retired 5%/25% RSA cutoffs.
 * A payload carrying `rsa: 0.30, burialStatus: "surface"` would otherwise render a "Surface"
 * badge beside a "30.0% · BOUNDARY" measure for up to 24 h. The panel now detects that
 * contradiction and says so, but the honest bundle is the one that was never written under the
 * old definition (external review §cache).
 *
 * v4.0: discards bundles carrying a narrative written by the previous prompt. That prompt omitted
 * ClinVar entirely for a variant ClinVar does not hold, so the model supplied a classification from
 * its own priors — for CNNM2 p.Ser489Cys the plausibility paragraph asserted a ClinVar VUS while the
 * Population panel printed "ClinVar holds no classification for this variant". The prompt and its
 * cache key were both fixed (`NARRATIVE_PROMPT_SCHEMA_VERSION`), but THIS cache is the one that
 * short-circuits the server, so a variant viewed before the change would have replayed the invented
 * classification for up to a day without the fixed prompt ever running. The server-side bump cannot
 * reach here: this is sessionStorage on the client, and `workflowOrchestrator` replays it verbatim.
 *
 * v4.1: discards bundles whose embedded analysis result was built against a non-canonical reference.
 * The key is build-free by design (protein notation), so a coordinate that could not be lifted at the
 * time kept replaying an older coordinate, an older target build and withheld population evidence —
 * observed as "PM2 withheld: this coordinate's build is not one gnomAD r4 serves" for a variant that
 * scores PM2 on a fresh run, reached by clicking the same variant in Recents. `isBuildDegradedResult`
 * now refuses to SERVE such a bundle (and `hasCompleteAnalysis` refuses to short-circuit on it); this
 * bump also drops the ones already stored whose build signal is missing or predates the lift record.
 *
 * v4.2: a stored bundle replays the verdict the engine computed at the time. The combining rule for
 * PVS1 + supporting evidence (Richards 2015 Table 5 (i)(c)/(d)), the ClinVar "Conflicting" reading
 * (PS1 and the conservative-weighting gate) and the narrative prompt (schema v4) all changed, so a
 * bundle stored under the old rules would keep showing a verdict the current engine no longer gives.
 *
 * v4.3: PM2 is weighed at Supporting (ClinGen SVI 2020) and PVS1 + 1 Supporting is Likely pathogenic,
 * which re-tiers stored verdicts the same way.
 */
// v4.4 separates context-scoped interpretation from reusable protein artifacts.
// v4.6 invalidates narratives produced before screening-selected literature context.
// v4.7 invalidates verdicts computed under the retired PP2 rule (gene missense Z >= 3.09 AND o/e < 0.6):
//   PP2 now reads the regional interval's O/E with Chao et al.'s calibrated edges, which re-tiers a
//   stored classification; a bundle that predates the change must not replay its verdict.
// v4.8 discards snapshots computed under the retired AlphaFold repair bypass.
// v4.9 discards ESM-2 readings from the old local path, which scored the residue it could see (an
//   unmasked pass) and carried no `scoringMethod`; the same provenance string now names a
//   masked-marginal score, so a stored bundle would replay the defective one as if corrected.
// v4.10 discards readings from before the ThermoMPNN, VESM and StabilityOracle fixes and the first-model rule for
//   NMR files. Engine names did not change, so a stored bundle would show the old values as if they were corrected.
// v4.11 discards bundles from before the local-quality structure choice (STRUCTURE_SELECTION_RULE.md). A stored
//   bundle would show its old stability values next to a structure fetched under the new choice.
// v4.12 discards bundles written before exact-allele ClinVar binding (missense#16) and HbS BS1/BS2 removal (missense#13).
// v4.13 discards snapshots with unverified ClinVar selections or missing alternate-allele PS1 evidence.
// v4.14 discards verdicts from before popEVE left the PP3/BP4 vote and before the BayesDel and EVE scale
//   fixes: a stored bundle would replay a PP3/BP4 call the current engine no longer gives.
// v4.15 discards verdicts from the retired PP3/BP4 plurality vote: PP3/BP4 now comes from one calibrated tool
//   (REVEL → BayesDel noAF → AlphaMissense → ESM1b) at its calibrated strength, so a stored call would be wrong.
// v4.16 discards bundles from before Phase 6 retired DynaMut2, DDMut, and Tamarind ThermoMPNN job polling.
// v4.17 discards bundles written before the PS1 missense/novel-allele/obj_type fixes and withheld-criterion surfacing (#341, #342, #353, #354).
export const CACHE_VERSION = "v4.17";
const CACHE_PREFIX = `mrx_bundle_${CACHE_VERSION}_`;
const MAX_CACHE_ENTRIES = 25;

/**
 * Biophysics attempt timestamps live under their OWN key, deliberately not inside a cached bundle.
 *
 * A record with no `analysisResult` could never reach the cooldown check, and `getCachedVariant` returned
 * it as a truthy "cached variant", which left the previous variant's structure on screen.
 *
 * A timestamp is not a bundle. Keeping it in its own store means it cannot be mistaken for one.
 */
const ATTEMPT_PREFIX = `mrx_attempt_${CACHE_VERSION}_`;
const PDB_PREFIX = `mrx_pdb_${CACHE_VERSION}_`;
const MUT_PREFIX = `mrx_mut_${CACHE_VERSION}_`;
const memoryAttempts = new Map<string, number>();
const persistedPdbRefs = new Map<string, string>();
const persistedMutRefs = new Map<string, string>();

export interface CachedVariantBundle {
  version?: string;
  gene: string;
  variant: string;
  uniprotId: string;
  analysisResult?: any | null;
  pdbText?: string | null;
  mutantPdb?: string | null;
  /** FoldX's paired wild type. Held in memory only: a second structure per entry would crowd sessionStorage. */
  foldxWtPdb?: string | null;
  foldedResidueIndex?: number | null;
  foldingDdG?: number | null;
  foldingEnergetics?: any | null;
  /** Conditions actually submitted for these cached solver artifacts. */
  biophysicsContext?: string;
  foldingStatus?: string | null;
  thermompnnStatus?: string | null;
  thermompnnError?: string | null;
  computedPocket?: any | null;
  homologs?: any[] | null;
  disruptionPredictor?: any | null;
  timestamp: number;
}

/** What a FoldX run and its companion engines produced. None of it is valid outside that run's conditions. */
const BIOPHYSICS_RESULT_FIELDS = ["mutantPdb", "foldxWtPdb", "foldedResidueIndex", "foldingDdG", "foldingEnergetics", "foldingStatus", "thermompnnStatus", "thermompnnError"] as const;

const memoryVariantCache = new Map<string, CachedVariantBundle>();

// Clean up legacy or mismatched cache keys from older application releases
function purgeLegacyCaches() {
  if (typeof window === "undefined" || !window.sessionStorage) return;
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i);
      /**
       * Spare the cooldown store.
       *
       * This purge deletes every `mrx_*` key that is not a bundle, and it runs at module scope on
       * EVERY page load — so `mrx_attempt_<…>` was being deleted on the reload it exists to survive,
       * which is precisely the F5 compute burn the cooldown was added to prevent. A reviewer
       * reproduced it: record an attempt, reload, and `getBiophysicsAttemptedAt` returns null.
       */
      const isBundle = Boolean(k && k.startsWith(CACHE_PREFIX));
      const isAttempt = Boolean(k && k.startsWith(ATTEMPT_PREFIX));
      const isPdb = Boolean(k && (k.startsWith(PDB_PREFIX) || k.startsWith(MUT_PREFIX)));
      if (k && (k.startsWith("mre_analysis_") || (k.startsWith("mrx_") && !isBundle && !isAttempt && !isPdb))) {
        keysToRemove.push(k);
      }
    }
    keysToRemove.forEach(k => sessionStorage.removeItem(k));
  } catch (_) {}
}

purgeLegacyCaches();

function getCacheKey(gene: string, variant: string): string {
  return `${gene.trim().toUpperCase()}_${variant.trim().toLowerCase()}`;
}

/** The result with no stage left at "running": a stored or restored result is not mid-run. */
function withSettledStages<T extends { metadata?: any }>(result: T): T {
  const stages = settleStagesForStorage(result);
  return stages ? { ...result, metadata: { ...result.metadata, pipelineStages: stages } } : result;
}

/** Reads reusable artifacts separately from context-dependent interpretation. */
export function getCachedVariant(gene: string, variant: string, expected?: AnalysisCacheContext): CachedVariantBundle | null {
  const compatible = (entry: CachedVariantBundle): CachedVariantBundle | null => {
    if (hasInterruptedPredictorReadings(entry.analysisResult) || hasRetryableSourceFailure(entry.analysisResult)) entry = { ...entry, analysisResult: undefined };
    if (!expected) return entry;
    // A missing reference is not permission to reuse another isoform's coordinates or mutation.
    if (!expected.uniprotId || (entry.uniprotId || "").toUpperCase() !== expected.uniprotId) return null;
    const copy = { ...entry };
    if (!analysisContextMatches(entry.analysisResult?.metadata?.pipelineContext, expected)) copy.analysisResult = undefined;
    if (copy.analysisResult) copy.analysisResult = withSettledStages(copy.analysisResult);
    if (entry.biophysicsContext !== expected.simulationConditions) {
      // Coordinates remain reusable. Energetics, mutants and remote jobs do not cross conditions.
      for (const key of BIOPHYSICS_RESULT_FIELDS) delete copy[key];
    }
    return copy;
  };
  if (!gene || !variant) return null;
  const key = getCacheKey(gene, variant);

  // 1. In-memory lookup (fastest, 0ms)
  if (memoryVariantCache.has(key)) {
    const entry = memoryVariantCache.get(key)!;
    if (Date.now() - entry.timestamp < 24 * 60 * 60 * 1000) {
      memoryVariantCache.delete(key);
      memoryVariantCache.set(key, entry);
      return compatible(entry);
    }
    memoryVariantCache.delete(key);
  }

  // 2. Session storage fallback
  try {
    const stored = sessionStorage.getItem(`${CACHE_PREFIX}${key}`);
    if (stored) {
      const parsed: CachedVariantBundle = JSON.parse(stored);
      if (parsed && parsed.version === CACHE_VERSION && Date.now() - parsed.timestamp < 24 * 60 * 60 * 1000) {
        if (parsed.pdbText === undefined) {
          const companionPdb = sessionStorage.getItem(`${PDB_PREFIX}${key}`);
          if (companionPdb !== null) {
            parsed.pdbText = companionPdb;
            persistedPdbRefs.set(key, companionPdb);
          }
        }
        if (parsed.mutantPdb === undefined) {
          const companionMut = sessionStorage.getItem(`${MUT_PREFIX}${key}`);
          if (companionMut !== null) {
            parsed.mutantPdb = companionMut;
            persistedMutRefs.set(key, companionMut);
          }
        }
        memoryVariantCache.set(key, parsed);
        return compatible(parsed);
      }
      removeBundleFromStorage(key);
    }
  } catch (_) {}

  return null;
}

/** Discard failed optional prose, never the independently completed scientific evidence. */
function withoutDegradedNarrative(result: any): any {
  if (result?.metadata?.pipelineStages?.core !== "complete") return undefined;
  return {
    ...result, analysis: "", insights: null, modelUsed: null,
    metadata: { ...result.metadata, narrativeEvidence: undefined, insightsSource: undefined,
      pipelineStages: { ...result.metadata.pipelineStages, narrative: "degraded" } }
  };
}

let cacheWriteFailureReported = false;

/**
 * A failed sessionStorage write (quota, private mode) used to vanish. The cost is real — the variant's
 * FoldX result is not kept, so the next visit re-runs a multi-minute job — so it is reported, once per
 * session, rather than on every write.
 */
function noteCacheWriteFailure(err: unknown): void {
  if (cacheWriteFailureReported) return;
  cacheWriteFailureReported = true;
  console.warn(
    "[Cache] Could not save this variant's results to the browser cache; revisiting it will recompute them:",
    err instanceof Error ? err.message : err
  );
}

/**
 * Drop one variant's bundle, so the next run of it is computed rather than restored.
 *
 * Used by an explicit "Re-run analysis": the reader is asking for a fresh answer because the stored
 * one is incomplete (a provider timed out, or the locus lookup fell back), and restoring the bundle
 * would hand the same incomplete answer straight back.
 */
function removeBundleFromStorage(key: string): void {
  persistedPdbRefs.delete(key);
  persistedMutRefs.delete(key);
  try {
    sessionStorage.removeItem(`${CACHE_PREFIX}${key}`);
    sessionStorage.removeItem(`${PDB_PREFIX}${key}`);
    sessionStorage.removeItem(`${MUT_PREFIX}${key}`);
  } catch (_) {}
}

export function invalidateCachedVariant(gene: string, variant: string): void {
  if (!gene || !variant) return;
  const key = getCacheKey(gene, variant);
  memoryVariantCache.delete(key);
  removeBundleFromStorage(key);
}

export function setCachedVariant(
  gene: string,
  variant: string,
  uniprotId: string,
  bundle: Partial<CachedVariantBundle>
): void {
  if (!gene || !variant) return;
  const key = getCacheKey(gene, variant);

  const existing = memoryVariantCache.get(key) || {
    version: CACHE_VERSION,
    gene: gene.trim().toUpperCase(),
    variant: variant.trim(),
    uniprotId: (uniprotId || "").trim(),
    timestamp: Date.now()
  };

  const updated: CachedVariantBundle = {
    ...existing,
    ...bundle,
    version: CACHE_VERSION,
    gene: gene.trim().toUpperCase(),
    variant: variant.trim(),
    uniprotId: (uniprotId || existing.uniprotId || "").trim(),
    timestamp: Date.now()
  };

  if (updated.analysisResult) updated.analysisResult = withSettledStages(updated.analysisResult);

  memoryVariantCache.delete(key);
  memoryVariantCache.set(key, updated);
  // Every entry counts toward the bound, including fallback/failed/preliminary writes.
  if (memoryVariantCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = memoryVariantCache.keys().next().value;
    if (oldestKey) {
      memoryVariantCache.delete(oldestKey);
      persistedPdbRefs.delete(oldestKey);
      persistedMutRefs.delete(oldestKey);
    }
  }

  // Do not persist preliminary, failed/errored, or fallback narrative evaluations into long-term sessionStorage
  const isPreliminary = updated.foldingEnergetics?.evidenceComplete === false ||
    Boolean(updated.foldingEnergetics?.pendingTools && updated.foldingEnergetics.pendingTools.length > 0);
  const isFallback = isFallbackNarrative(
    updated.analysisResult?.analysis,
    updated.analysisResult?.isFallback,
    updated.analysisResult?.fallbackReason
  );

  if (isFallback) {
    /**
     * Drop the degraded narrative from the in-memory entry as well. Memory is read first, so one
     * transient provider failure would otherwise keep serving the fallback text for a whole day.
     * Structures, energetics and pockets are still saved: only the narrative is discarded.
     */
    updated.analysisResult = withoutDegradedNarrative(updated.analysisResult);
    memoryVariantCache.set(key, updated);
    const hasBiophysicalData = Boolean(
      updated.analysisResult || updated.pdbText || updated.mutantPdb ||
      updated.foldingDdG !== undefined || updated.foldingEnergetics || updated.computedPocket
    );
    if (hasBiophysicalData) persistBundle(key, updated);
    else {
      removeBundleFromStorage(key);
    }
    return;
  }

  if (updated.foldingStatus === "failed" || (updated.foldingEnergetics as any)?.foldxError || isPreliminary) {
    // Unfinished FoldX numbers stay in memory. The evidence beside them is still worth keeping for a reload.
    if (updated.analysisResult) {
      const withoutFoldx = { ...updated };
      for (const field of BIOPHYSICS_RESULT_FIELDS) delete withoutFoldx[field];
      delete withoutFoldx.biophysicsContext;
      persistBundle(key, withoutFoldx);
    }
    return;
  }

  persistBundle(key, updated);
}

/** Saves a bundle for a reload, storing large PDB strings in companion keys so incremental updates never re-serialize them. */
function persistBundle(key: string, bundle: CachedVariantBundle): void {
  const maxPdbLen = 2 * 1024 * 1024;
  const pdbText = typeof bundle.pdbText === "string" && bundle.pdbText.length <= maxPdbLen ? bundle.pdbText : undefined;
  const mutantPdb = typeof bundle.mutantPdb === "string" && bundle.mutantPdb.length <= maxPdbLen ? bundle.mutantPdb : undefined;

  const storageCopy = { ...bundle };
  delete storageCopy.pdbText;
  delete storageCopy.mutantPdb;
  delete storageCopy.foldxWtPdb;
  try {
    sessionStorage.setItem(`${CACHE_PREFIX}${key}`, JSON.stringify(storageCopy));
    if (pdbText !== undefined) {
      if (persistedPdbRefs.get(key) !== pdbText) {
        sessionStorage.setItem(`${PDB_PREFIX}${key}`, pdbText);
        persistedPdbRefs.set(key, pdbText);
      }
    } else if (persistedPdbRefs.has(key)) {
      sessionStorage.removeItem(`${PDB_PREFIX}${key}`);
      persistedPdbRefs.delete(key);
    }
    if (mutantPdb !== undefined) {
      if (persistedMutRefs.get(key) !== mutantPdb) {
        sessionStorage.setItem(`${MUT_PREFIX}${key}`, mutantPdb);
        persistedMutRefs.set(key, mutantPdb);
      }
    } else if (persistedMutRefs.has(key)) {
      sessionStorage.removeItem(`${MUT_PREFIX}${key}`);
      persistedMutRefs.delete(key);
    }
  } catch (err) {
    // Keep partial storage writes atomic: drop this key from sessionStorage so a failed PDB write
    // never leaves a new analysis paired with an older stored structure, while keeping memory intact.
    noteCacheWriteFailure(err);
    removeBundleFromStorage(key);
    try {
      for (let i = 0; i < sessionStorage.length; i++) {
        const k = sessionStorage.key(i);
        if (k && k.startsWith(CACHE_PREFIX) && k !== `${CACHE_PREFIX}${key}`) {
          removeBundleFromStorage(k.slice(CACHE_PREFIX.length));
          break;
        }
      }
    } catch (_) {}
  }
}

export function isFallbackNarrative(
  analysis?: string | null,
  isFallback?: boolean,
  fallbackReason?: string | null
): boolean {
  // Structured signal first; prose sniffing is a compatibility shim for payloads cached
  // before the server emitted `fallbackReason`. See src/shared/narrativeFallback.ts.
  return sharedIsFallbackNarrative(analysis, isFallback, fallbackReason);
}

export function purgeFallbackNarratives(): void {
  for (const [, entry] of memoryVariantCache.entries()) {
    if (isFallbackNarrative(entry.analysisResult?.analysis, entry.analysisResult?.isFallback, entry.analysisResult?.fallbackReason)) {
      entry.analysisResult = withoutDegradedNarrative(entry.analysisResult);
    }
  }

  // Also purge fallback narrative payload directly from sessionStorage, preserving biophysical data
  if (typeof window !== "undefined" && window.sessionStorage) {
    try {
      for (let i = 0; i < sessionStorage.length; i++) {
        const k = sessionStorage.key(i);
        if (k && k.startsWith(CACHE_PREFIX)) {
          const raw = sessionStorage.getItem(k);
          if (raw) {
            const parsed = JSON.parse(raw);
            if (isFallbackNarrative(parsed?.analysisResult?.analysis, parsed?.analysisResult?.isFallback, parsed?.analysisResult?.fallbackReason)) {
              parsed.analysisResult = withoutDegradedNarrative(parsed.analysisResult);
              sessionStorage.setItem(k, JSON.stringify(parsed));
            }
          }
        }
      }
    } catch (_) {}
  }
}

/** One FoldX calculation: the variant and the conditions it ran under. */
function attemptKey(gene: string, variant: string, conditions: string): string {
  return `${getCacheKey(gene, variant)}_${opaqueInputIdentity(conditions)}`;
}

/**
 * Records that a FoldX run FINISHED for this variant under these conditions, which starts the retry
 * cooldown. It has its own store because it must survive where a failed or partial bundle is not saved.
 *
 * Only a finished run counts. A run the reader abandoned, or lost to a reload, has told us nothing, and
 * sending it again is cheap: the server joins the job that is still running or answers from its cache.
 */
export function recordBiophysicsAttempt(gene: string, variant: string, conditions: string, at = Date.now()): void {
  if (!gene || !variant) return;
  const key = attemptKey(gene, variant, conditions);
  memoryAttempts.set(key, at);
  try {
    sessionStorage.setItem(`${ATTEMPT_PREFIX}${key}`, String(at));
  } catch (_) {
    // Storage full or unavailable: the in-memory cooldown still applies to this session.
  }
}

/** When FoldX last finished for this variant under these conditions, or null. */
export function getBiophysicsAttemptedAt(gene: string, variant: string, conditions: string): number | null {
  if (!gene || !variant) return null;
  const key = attemptKey(gene, variant, conditions);

  const inMemory = memoryAttempts.get(key);
  if (typeof inMemory === "number") return inMemory;

  try {
    const stored = sessionStorage.getItem(`${ATTEMPT_PREFIX}${key}`);
    if (stored) {
      const parsed = Number(stored);
      if (Number.isFinite(parsed)) {
        memoryAttempts.set(key, parsed);
        return parsed;
      }
    }
  } catch (_) {}
  return null;
}

const clearClientVariantCacheListeners = new Set<() => void>();

/** Registers a listener invoked whenever `clearClientVariantCache()` runs; returns an unsubscribe function. */
export function onClearClientVariantCache(listener: () => void): () => void {
  clearClientVariantCacheListeners.add(listener);
  return () => {
    clearClientVariantCacheListeners.delete(listener);
  };
}

export function clearClientVariantCache(): void {
  memoryVariantCache.clear();
  memoryAttempts.clear();
  persistedPdbRefs.clear();
  persistedMutRefs.clear();
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i);
      if (k && k.startsWith("mrx_")) {
        keysToRemove.push(k);
      }
    }
    keysToRemove.forEach(k => sessionStorage.removeItem(k));
  } catch (_) {}
  for (const listener of [...clearClientVariantCacheListeners]) {
    try {
      listener();
    } catch (_) {}
  }
}
