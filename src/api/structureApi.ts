import { CANCELLED_RUN_MESSAGE, isCancelledJobError } from "../shared/jobsCopy";
import { announceJobsChanged } from "./jobsApi";
import { z } from "zod";
import {
  translateVariantResponseSchema,
  numberingProofResponseSchema,
  NumberingProofResponse,
  nearestResiduesResponseSchema,
  pocketFinderResponseSchema,
  structuralAlignResponseSchema,
  structuralDiffResponseSchema,
  TranslateVariantResponse,
  NearestResiduesResponse,
  PocketFinderResponse,
  StructuralAlignResponse,
  StructuralDiffResponse,
  StructureProvenance
} from "../shared/contracts";
import type { PdbHomolog } from "../types";
import { CLIENT_SEQUENCE_LOOKUP_BUDGET_MS, CLIENT_HOMOLOG_LOOKUP_BUDGET_MS, CLIENT_GENE_RESOLVE_BUDGET_MS, CLIENT_NUMBERING_PROOF_BUDGET_MS } from "../shared/structureLookupBudgets";
import { extractApiError, extractErrorMessage, FetchWithAuth, getAuthSessionScope, subscribeAuthLapse } from "./authSession";
import {
  CLIENT_FOLDX_LOST_CONTACT_MS,
  CLIENT_FOLDX_POLL_BUDGET_MS,
  CLIENT_FOLDX_POLL_REQUEST_MS,
  CLIENT_FOLDX_QUEUE_BUDGET_MS,
} from "../shared/timeouts";
import { readJsonWithTimeout } from "../shared/httpBody";
import { STRUCTURE_REF_HEADER, isStructureRef } from "../shared/structureRefs";
import { ALPHAFOLD_ABSENCE_HEADER, isAlphaFoldAbsenceReason, type AlphaFoldAbsenceReason } from "../shared/alphafoldAvailability";
import { registerStructureRefForPdb, resolveStructureRefForPdb } from "./structureRefRegistry";
import { onClearClientVariantCache } from "../services/pipeline/variantCache";

export interface StructureFetchResult {
  pdbText: string;
  provenance: StructureProvenance;
  /**
   * Opaque server-side handle for these exact bytes, when the server issued one.
   *
   * Carried through the trusted fetch result so the pipeline can register it against `pdbText`
   * (see `structureRefRegistry`) and later ask the pocket/nearest routes to use the same structure
   * without uploading it again.
   */
  structureRef?: string;
  /**
   * Whether the SERVER reported serving this structure from a cache.
   *
   * Deliberately absent from every current route: none of them reports a hit, and the pipeline must
   * not infer one from how fast the response arrived (a warm connection beats a cache read). The
   * field exists so a route that starts reporting a hit can say so, and the trace records the fact
   * instead of a guess.
   */
  cached?: boolean;
}

/** A structureRef that arrived in a response header, or undefined when the server sent none. */
export function parseStructureRefFromHeaders(res: Response): string | undefined {
  const raw = res.headers.get(STRUCTURE_REF_HEADER);
  return isStructureRef(raw) ? raw : undefined;
}

/**
 * AlphaFold DB has no model this request could have received.
 *
 * Distinct from a fetch failure on purpose: `beyond-length-limit` is true of the protein at every
 * moment, so callers fall back to the experimental-structure ladder without recording a degradation
 * (or retrying). An unmarked 404 stays a plain `Error` — the server only marks what it can prove.
 */
export class AlphaFoldModelUnavailableError extends Error {
  readonly alphaFoldUnavailable = true as const;
  constructor(readonly reason: AlphaFoldAbsenceReason, message: string) {
    super(message);
    this.name = "AlphaFoldModelUnavailableError";
  }
}

export function isAlphaFoldModelUnavailable(error: unknown): error is AlphaFoldModelUnavailableError {
  return typeof error === "object" && error !== null && (error as any).alphaFoldUnavailable === true;
}

const MAX_ALPHAFOLD_CACHE_ENTRIES = 16;
const MAX_ALPHAFOLD_CACHE_BYTES = 16 * 1024 * 1024;

interface AlphaFoldCacheEntry {
  pdbText: string;
  provenance: StructureProvenance;
  structureRef?: string;
  afdbVersion?: string;
  bytes: number;
}

type AlphaFoldCaller = "api" | "molstar";

interface AlphaFoldWaiter {
  caller: AlphaFoldCaller;
  uniprotId: string;
  resolve: (value: StructureFetchResult & { afdbVersion?: string }) => void;
  reject: (reason: unknown) => void;
  cleanup: () => void;
}

type AlphaFoldFlightOutcome =
  | {
      ok: true;
      pdbText: string;
      provenance: StructureProvenance;
      structureRef?: string;
      afdbVersion?: string;
      hasCoords: boolean;
      bytes: number;
    }
  | {
      ok: false;
      status: number;
      apiErrorMessage: string;
      absence: string | null;
    };

interface AlphaFoldInflight {
  controller: AbortController;
  waiters: Set<AlphaFoldWaiter>;
  settled: boolean;
  superseded: boolean;
}

interface AlphaFoldBucket {
  cache: Map<string, AlphaFoldCacheEntry>;
  totalBytes: number;
  inflight: Map<string, AlphaFoldInflight>;
}

function createAlphaFoldBucket(): AlphaFoldBucket {
  return {
    cache: new Map(),
    totalBytes: 0,
    inflight: new Map(),
  };
}

let cachedGlobalFetchRef: typeof globalThis.fetch | undefined = globalThis.fetch;
let sessionBuckets = new Map<string, AlphaFoldBucket>();
let customClientBuckets = new WeakMap<FetchWithAuth, AlphaFoldBucket>();
let alphaFoldCacheGeneration = 0;
let alphaFoldSessionGeneration = 0;

function clearAlphaFoldCaches(): void {
  alphaFoldCacheGeneration += 1;
  alphaFoldSessionGeneration += 1;
  sessionBuckets = new Map();
  customClientBuckets = new WeakMap();
}

onClearClientVariantCache(clearAlphaFoldCaches);
subscribeAuthLapse((lapse) => {
  if (lapse) clearAlphaFoldCaches();
});

function getAlphaFoldBucket(fetchWithAuth: FetchWithAuth): { bucket: AlphaFoldBucket; sessionGen?: number } {
  const tokenScope = getAuthSessionScope(fetchWithAuth);
  if (tokenScope !== undefined) {
    if (globalThis.fetch !== cachedGlobalFetchRef) {
      cachedGlobalFetchRef = globalThis.fetch;
      sessionBuckets.clear();
      alphaFoldSessionGeneration += 1;
    }
    const bucketKey = `session:${tokenScope}`;
    let bucket = sessionBuckets.get(bucketKey);
    if (!bucket) {
      bucket = createAlphaFoldBucket();
      sessionBuckets.set(bucketKey, bucket);
    }
    return { bucket, sessionGen: alphaFoldSessionGeneration };
  }
  let bucket = customClientBuckets.get(fetchWithAuth);
  if (!bucket) {
    bucket = createAlphaFoldBucket();
    customClientBuckets.set(fetchWithAuth, bucket);
  }
  return { bucket };
}

function utf8ByteLength(value: string | undefined): number {
  if (!value) return 0;
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function measureAlphaFoldEntryBytes(
  key: string,
  pdbText: string,
  provenance: StructureProvenance,
  structureRef?: string,
  afdbVersion?: string
): number {
  let bytes =
    utf8ByteLength(key) +
    utf8ByteLength(pdbText) +
    utf8ByteLength(structureRef) +
    utf8ByteLength(afdbVersion) +
    utf8ByteLength(provenance.source) +
    utf8ByteLength(provenance.pdbId) +
    utf8ByteLength(provenance.chainId) +
    utf8ByteLength(provenance.method) +
    utf8ByteLength(provenance.afdbVersion);
  if (provenance.sequenceDifferences) {
    for (const diff of provenance.sequenceDifferences) bytes += utf8ByteLength(diff);
  }
  return bytes;
}

function hasAlphaFoldCoordinates(text: string): boolean {
  return Boolean(text && (text.includes("ATOM") || text.includes("HETATM") || text.includes("_atom_site")));
}

function cloneProvenance(provenance: StructureProvenance): StructureProvenance {
  return provenance.sequenceDifferences
    ? { ...provenance, sequenceDifferences: [...provenance.sequenceDifferences] }
    : { ...provenance };
}

function createAbortError(reason?: unknown): DOMException {
  if (reason instanceof DOMException && reason.name === "AbortError") return reason;
  if (reason instanceof Error && reason.name === "AbortError") {
    return new DOMException(reason.message || "The operation was aborted.", "AbortError");
  }
  return new DOMException(
    typeof reason === "string" && reason.length > 0 ? reason : "The operation was aborted.",
    "AbortError"
  );
}

function deleteAlphaFoldCacheKey(bucket: AlphaFoldBucket, key: string): void {
  const existing = bucket.cache.get(key);
  if (!existing) return;
  bucket.cache.delete(key);
  bucket.totalBytes -= existing.bytes;
}

function getAlphaFoldCacheEntry(bucket: AlphaFoldBucket, key: string): AlphaFoldCacheEntry | undefined {
  const entry = bucket.cache.get(key);
  if (!entry) return undefined;
  bucket.cache.delete(key);
  bucket.cache.set(key, entry);
  return entry;
}

function setAlphaFoldCacheEntry(bucket: AlphaFoldBucket, key: string, entry: AlphaFoldCacheEntry): void {
  if (entry.bytes > MAX_ALPHAFOLD_CACHE_BYTES) return;
  const existing = bucket.cache.get(key);
  if (existing) {
    bucket.cache.delete(key);
    bucket.totalBytes -= existing.bytes;
  }
  while (bucket.cache.size >= MAX_ALPHAFOLD_CACHE_ENTRIES || bucket.totalBytes + entry.bytes > MAX_ALPHAFOLD_CACHE_BYTES) {
    const oldestKey = bucket.cache.keys().next().value;
    if (oldestKey === undefined) break;
    deleteAlphaFoldCacheKey(bucket, oldestKey);
  }
  bucket.cache.set(key, entry);
  bucket.totalBytes += entry.bytes;
}

function materializeWaiterError(waiter: AlphaFoldWaiter, outcome: Extract<AlphaFoldFlightOutcome, { ok: false }>): Error {
  if (waiter.caller === "molstar") {
    return new Error(
      outcome.status === 404
        ? `AlphaFold DB has no model for ${waiter.uniprotId}.`
        : `Could not load the AlphaFold model (HTTP ${outcome.status}).`
    );
  }
  if (outcome.status === 404 && isAlphaFoldAbsenceReason(outcome.absence)) {
    return new AlphaFoldModelUnavailableError(outcome.absence, outcome.apiErrorMessage);
  }
  return new Error(outcome.apiErrorMessage);
}

/**
 * Fetches an AlphaFold DB structure with a bounded UTF-8 LRU cache (<= 16 entries, <= 16 MiB)
 * and ref-counted caller-abort-isolated single-flight coalescing across API and Mol* callers.
 */
export function fetchAlphaFoldStructureCached(
  fetchWithAuth: FetchWithAuth,
  uniprotId: string,
  options: { signal?: AbortSignal; bypassCache?: boolean; caller?: AlphaFoldCaller } = {}
): Promise<StructureFetchResult & { afdbVersion?: string }> {
  const { signal, bypassCache = false, caller = "api" } = options;
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }

  const cacheKey = uniprotId.trim().toUpperCase();
  const { bucket, sessionGen } = getAlphaFoldBucket(fetchWithAuth);

  if (bypassCache) {
    deleteAlphaFoldCacheKey(bucket, cacheKey);
    const existingFlight = bucket.inflight.get(cacheKey);
    if (existingFlight) {
      existingFlight.superseded = true;
      bucket.inflight.delete(cacheKey);
    }
  } else {
    const cached = getAlphaFoldCacheEntry(bucket, cacheKey);
    if (cached) {
      registerStructureRefForPdb(cached.pdbText, cached.structureRef);
      return Promise.resolve({
        pdbText: cached.pdbText,
        provenance: cloneProvenance(cached.provenance),
        structureRef: cached.structureRef,
        afdbVersion: cached.afdbVersion,
      });
    }
  }

  let flight = bucket.inflight.get(cacheKey);
  const isNewFlight = !flight;
  if (!flight) {
    flight = {
      controller: new AbortController(),
      waiters: new Set(),
      settled: false,
      superseded: false,
    };
    bucket.inflight.set(cacheKey, flight);
  }

  const activeFlight = flight;
  const resultPromise = new Promise<StructureFetchResult & { afdbVersion?: string }>((resolve, reject) => {
    const waiter: AlphaFoldWaiter = {
      caller,
      uniprotId,
      resolve,
      reject,
      cleanup: () => {},
    };

    if (signal) {
      const onAbort = () => {
        waiter.cleanup();
        if (!activeFlight.waiters.delete(waiter)) return;
        reject(createAbortError(signal.reason));
        if (activeFlight.waiters.size === 0 && !activeFlight.settled) {
          activeFlight.settled = true;
          if (bucket.inflight.get(cacheKey) === activeFlight) {
            bucket.inflight.delete(cacheKey);
          }
          activeFlight.controller.abort(createAbortError(signal.reason));
        }
      };
      waiter.cleanup = () => {
        signal.removeEventListener("abort", onAbort);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }

    activeFlight.waiters.add(waiter);
  });

  if (isNewFlight) {
    const generationAtStart = alphaFoldCacheGeneration;
    const sessionGenAtStart = sessionGen;

    void (async () => {
      try {
        const res = await fetchWithAuth(`/api/v1/alphafold-pdb/${encodeURIComponent(cacheKey)}`, {
          timeout: 35000,
          signal: activeFlight.controller.signal,
        });
        let outcome: AlphaFoldFlightOutcome;
        if (!res.ok) {
          const apiErrorMessage = await extractErrorMessage(res, "Failed to fetch AlphaFold model");
          const absence = res.headers?.get?.(ALPHAFOLD_ABSENCE_HEADER) ?? null;
          outcome = { ok: false, status: res.status, apiErrorMessage, absence };
        } else {
          const provenance = parseProvenanceFromHeaders(res);
          const pdbText = await res.text();
          if (activeFlight.controller.signal.aborted) {
            throw createAbortError(activeFlight.controller.signal.reason);
          }
          const structureRef = parseStructureRefFromHeaders(res);
          const afdbVersion = res.headers.get("X-Template-AfdbVersion") || provenance.afdbVersion || undefined;
          const hasCoords = hasAlphaFoldCoordinates(pdbText);
          const bytes = hasCoords ? measureAlphaFoldEntryBytes(cacheKey, pdbText, provenance, structureRef, afdbVersion) : 0;
          outcome = { ok: true, pdbText, provenance, structureRef, afdbVersion, hasCoords, bytes };
        }

        if (activeFlight.settled) return;
        activeFlight.settled = true;
        if (bucket.inflight.get(cacheKey) === activeFlight) {
          bucket.inflight.delete(cacheKey);
        }

        const cacheValid =
          !activeFlight.superseded &&
          generationAtStart === alphaFoldCacheGeneration &&
          (sessionGenAtStart === undefined || sessionGenAtStart === alphaFoldSessionGeneration);

        if (outcome.ok && outcome.hasCoords && cacheValid) {
          registerStructureRefForPdb(outcome.pdbText, outcome.structureRef);
          setAlphaFoldCacheEntry(bucket, cacheKey, {
            pdbText: outcome.pdbText,
            provenance: outcome.provenance,
            structureRef: outcome.structureRef,
            afdbVersion: outcome.afdbVersion,
            bytes: outcome.bytes,
          });
        }

        const waiters = [...activeFlight.waiters];
        activeFlight.waiters.clear();
        for (const waiter of waiters) {
          waiter.cleanup();
          if (!outcome.ok) {
            waiter.reject(materializeWaiterError(waiter, outcome));
          } else if (!outcome.hasCoords && waiter.caller === "molstar") {
            waiter.reject(new Error("The structure file contained no atomic coordinates."));
          } else {
            waiter.resolve({
              pdbText: outcome.pdbText,
              provenance: cloneProvenance(outcome.provenance),
              structureRef: outcome.structureRef,
              afdbVersion: outcome.afdbVersion,
            });
          }
        }
      } catch (err) {
        if (activeFlight.settled) return;
        activeFlight.settled = true;
        if (bucket.inflight.get(cacheKey) === activeFlight) {
          bucket.inflight.delete(cacheKey);
        }
        const waiters = [...activeFlight.waiters];
        activeFlight.waiters.clear();
        for (const waiter of waiters) {
          waiter.cleanup();
          waiter.reject(err);
        }
      }
    })();
  }

  return resultPromise;
}

/**
 * The body shape the pocket/nearest routes accept; `structureRef` is the exact-bytes handle.
 *
 * The index signature is deliberate: callers add route-specific fields (`targetIndex`, `n`,
 * `distanceThreshold`, `targetChain`), and they must survive the reference substitution below
 * untouched — the substitution only ever removes `pdbText` and adds `structureRef`.
 */
export interface StructureQueryParams {
  pdbText?: string;
  pdbRef?: string;
  uniprotId?: string;
  structureRef?: string;
  [key: string]: unknown;
}

/**
 * Builds the request body for a pocket/nearest call.
 *
 * When a reference for this exact text is known, the reference is sent INSTEAD of the text: the
 * server already holds those bytes, and re-uploading half a megabyte per call was the cost this
 * removes. The text is kept aside as `textRetryBody` — the one-shot recovery for a reference the
 * server can no longer resolve (see `postStructureQuery`).
 *
 * A reference is only ever taken from the trusted registry (or an explicit caller-supplied one).
 * Nothing here invents a handle from the text: only the server can mint one.
 */
export function buildStructureRequestBody(params: StructureQueryParams): {
  body: Record<string, unknown>;
  textRetryBody: Record<string, unknown> | null;
} {
  const pdbText = typeof params.pdbText === "string" ? params.pdbText : "";
  const explicitRef = typeof params.structureRef === "string" ? params.structureRef.trim() : "";
  const ref = isStructureRef(explicitRef) ? explicitRef : resolveStructureRefForPdb(pdbText);

  if (!ref) {
    const body: Record<string, unknown> = { ...params };
    delete body.structureRef;
    return { body, textRetryBody: null };
  }

  const body: Record<string, unknown> = { ...params, structureRef: ref };
  delete body.pdbText;

  const textRetryBody: Record<string, unknown> | null = pdbText ? { ...params, pdbText } : null;
  if (textRetryBody) delete textRetryBody.structureRef;
  return { body, textRetryBody };
}

export function parseProvenanceFromHeaders(res: Response): StructureProvenance {
  const sourceHeader = res.headers.get("X-Template-Source");
  const source: StructureProvenance["source"] =
    sourceHeader === "experimental" || sourceHeader === "homolog" || sourceHeader === "alphafold" || sourceHeader === "client-provided"
      ? sourceHeader
      : "alphafold";
  const pdbId = res.headers.get("X-Template-PdbId") || undefined;
  const chainId = res.headers.get("X-Template-ChainId") || undefined;
  const resolutionStr = res.headers.get("X-Template-Resolution");
  const resolution = resolutionStr ? parseFloat(resolutionStr) : undefined;
  const method = res.headers.get("X-Template-Method") || undefined;
  const identityStr = res.headers.get("X-Template-Identity");
  const identity = identityStr ? parseFloat(identityStr) : undefined;
  const afdbVersion = res.headers.get("X-Template-AfdbVersion") || undefined;
  let sequenceDifferences: string[] | undefined;
  const differencesHeader = res.headers.get("X-Template-Sequence-Differences");
  if (differencesHeader) {
    try {
      const parsed = JSON.parse(decodeURIComponent(differencesHeader));
      if (Array.isArray(parsed)) {
        const values = parsed.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
        if (values.length) sequenceDifferences = values;
      }
    } catch {
      // A malformed disclosure header must not fail the structure: the coordinates are what matters,
      // and the missing note is better than a blank viewer.
    }
  }

  return {
    source,
    pdbId,
    chainId,
    resolution: resolution !== undefined && !Number.isNaN(resolution) ? resolution : undefined,
    method,
    identity: identity !== undefined && !Number.isNaN(identity) ? identity : undefined,
    afdbVersion,
    sequenceDifferences
  };
}

const POCKET_POLL_INTERVAL_MS = 2_000;
/** This many HTTP error answers in a row end the wait. Lost contact is counted separately. */
const MAX_POCKET_POLL_REFUSALS = 3;
const POCKET_LOST_CONTACT_MESSAGE =
  "Lost contact with the server before the pocket job finished. It may still finish there; try again in a few minutes.";

type PocketPoll =
  | { kind: "answer"; job: any }
  /** The server could not be reached (network error, 502/503/504, or a body cut off after the headers). */
  | { kind: "lost" }
  /** The server answered with another HTTP error. */
  | { kind: "refused"; message: string };

async function pollPocketJob(fetchWithAuth: FetchWithAuth, jobId: string, signal?: AbortSignal): Promise<PocketPoll> {
  try {
    const res = await fetchWithAuth(`/api/v1/pocket-job/${jobId}`, { method: "GET", signal, timeout: CLIENT_FOLDX_POLL_REQUEST_MS });
    if (res.status === 502 || res.status === 503 || res.status === 504) return { kind: "lost" };
    if (!res.ok) return { kind: "refused", message: await extractErrorMessage(res, "Failed to poll pocket job status") };
    return { kind: "answer", job: await readJsonWithTimeout(res, CLIENT_FOLDX_POLL_REQUEST_MS) };
  } catch (err: any) {
    if (signal?.aborted || err?.name === "AbortError") throw err;
    console.warn("[Pocket] Cannot reach the server; still polling:", err?.message ?? err);
    return { kind: "lost" };
  }
}

/** When the job entered its present phase. `runningSince` is null while it waits in the queue. */
interface PocketJobClock {
  queuedSince: number;
  runningSince: number | null;
  lostSince: number | null;
}

/** Waiting for a slot and running have separate budgets, so a long queue never uses up the run's time. */
function assertPocketBudget({ queuedSince, runningSince, lostSince }: PocketJobClock): void {
  const now = Date.now();
  const spent = now - (runningSince ?? queuedSince);
  const budget = runningSince === null ? CLIENT_FOLDX_QUEUE_BUDGET_MS : CLIENT_FOLDX_POLL_BUDGET_MS;
  const outOfTime = spent > budget;
  // Without contact the job's outcome is unknown, so a deadline passed then is lost contact, not a timeout.
  if (lostSince !== null && (outOfTime || now - lostSince >= CLIENT_FOLDX_LOST_CONTACT_MS)) {
    throw new Error(POCKET_LOST_CONTACT_MESSAGE);
  }
  if (!outOfTime) return;
  const minutes = Math.round(budget / 60_000);
  throw new Error(
    runningSince === null
      ? `Pocket detection waited more than ${minutes} minutes in the queue.`
      : `Pocket detection timed out after ${minutes} minutes of execution.`
  );
}

/** Notes a usable answer. Back in the queue (handed back, or the server restarted), both budgets start again. */
function advancePocketClock(clock: PocketJobClock, status: unknown): void {
  clock.lostSince = null;
  if (status === "running") clock.runningSince ??= Date.now();
  if (status === "queued" && clock.runningSince !== null) {
    clock.runningSince = null;
    clock.queuedSince = Date.now();
  }
}

/** The finished pocket, null while the job is still waiting or running; throws when it failed. */
function readPocketJob(job: any): PocketFinderResponse | null {
  if (job?.status === "completed") return pocketFinderResponseSchema.parse(job.result);
  if (job?.status === "failed") {
    throw new Error(isCancelledJobError(job.error) ? CANCELLED_RUN_MESSAGE : (job.error || "Pocket detection job failed."));
  }
  return null;
}

/**
 * Polls a queued P2Rank job until it ends. Same rules as the FoldX poller (`foldxService.ts`), with the
 * same budgets: doc/STATE_MACHINES.md section 14.
 */
async function waitForPocketJob(fetchWithAuth: FetchWithAuth, jobId: string, signal?: AbortSignal): Promise<PocketFinderResponse> {
  const clock: PocketJobClock = { queuedSince: Date.now(), runningSince: null, lostSince: null };
  let refusals = 0;
  while (true) {
    const poll = await pollPocketJob(fetchWithAuth, jobId, signal);
    if (poll.kind === "answer") {
      const pocket = readPocketJob(poll.job);
      if (pocket) return pocket;
      refusals = 0;
      advancePocketClock(clock, poll.job?.status);
    } else if (poll.kind === "lost") {
      clock.lostSince ??= Date.now();
    } else if (++refusals >= MAX_POCKET_POLL_REFUSALS) {
      throw new Error(poll.message);
    }
    assertPocketBudget(clock);
    await new Promise((resolve) => setTimeout(resolve, POCKET_POLL_INTERVAL_MS));
    if (signal?.aborted) throw new Error("Pocket detection query aborted by client.");
  }
}

export function createStructureApi(fetchWithAuth: FetchWithAuth) {
  /**
   * POSTs a structure query, sending the exact-bytes reference in place of the PDB text when one is
   * known, and retrying ONCE with the text if the server says the reference is no longer resolvable.
   *
   * The retry is deliberately narrow: only HTTP 409 (the server's `STALE_STRUCTURE_REF`) triggers it,
   * and it re-sends the caller's own bytes. Falling back to the UniProt accession instead — the old
   * behaviour — could quietly compute the answer on a different template than the one on screen.
   */
  const postStructureQuery = async (
    path: string,
    params: StructureQueryParams,
    timeout: number,
    signal?: AbortSignal
  ): Promise<Response> => {
    const { body, textRetryBody } = buildStructureRequestBody(params);
    const submit = (payload: Record<string, unknown>) =>
      fetchWithAuth(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        timeout,
        signal
      });
    const res = await submit(body);
    if (res.status === 409 && textRetryBody) {
      return await submit(textRetryBody);
    }
    return res;
  };

  return {
    /** The numbering check for a typed protein notation, with a signed proof when it passes. */
    async getNumberingProof(
      params: { gene: string; variant: string; uniprotId?: string; numberingBasis?: string },
      signal?: AbortSignal,
      timeoutMs: number = CLIENT_NUMBERING_PROOF_BUDGET_MS
    ): Promise<NumberingProofResponse> {
      const res = await fetchWithAuth("/api/v1/numbering-proof", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params),
        timeout: timeoutMs,
        signal
      });
      // `extractApiError` keeps the status and code, so a refusal is shown to the reader as the analysis would show it.
      if (!res.ok) throw await extractApiError(res, "Failed to check the residue numbering");
      return numberingProofResponseSchema.parse(await res.json());
    },

    async resolveGene(gene: string, signal?: AbortSignal): Promise<{ gene: string; uniprotId: string }> {
      const res = await fetchWithAuth("/api/v1/resolve-gene", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ gene }),
        timeout: CLIENT_GENE_RESOLVE_BUDGET_MS,
        signal
      });
      if (!res.ok) {
        const errorMsg = await extractErrorMessage(res, "Failed to resolve gene");
        throw new Error(errorMsg);
      }
      return await res.json();
    },

    async translateVariant(variant: string, signal?: AbortSignal): Promise<TranslateVariantResponse> {
      const res = await fetchWithAuth("/api/v1/translate-variant", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ variant }),
        // This budget must cover ONE server resolution — the lift plus the ladder. The ladder allots 40s
        // (each rung gets a share, and each provider's own attempt timeout is capped by its
        // share), and the budget must exceed that or the client aborts a resolution that is
        // about to succeed via the fallback provider.
        //
        // It is deliberately NOT sized for a client-side retry. The server's ladder already
        // retries each provider, and on total failure it answers `503 Retry-After: 60` — a
        // cooldown no interactive request can wait out. `fetchWithRetry` therefore returns that
        // response instead of retrying, and any retry it does start is capped by this deadline,
        // which is what keeps the server's actionable message ("enter the protein-level
        // substitution directly") in front of the user instead of a bare
        // "Request timed out after 60000ms" from a second, aborted attempt.
        //
        // 60s, not 45s: the ladder's own budget is 40s (Ensembl VEP needs 20-34s under load), and a
        // client deadline below it would abort before the server could deliver its 503 — replacing an
        // actionable message with a generic timeout.
        timeout: 60000,
        signal
      });
      if (!res.ok) {
        // Keep `code`/`details`: the translate step can refuse an ambiguity, and the pipeline layers
        // above it read those fields to turn the refusal into a decision.
        throw await extractApiError(res, "Failed to translate variant");
      }
      const data = await res.json();
      return translateVariantResponseSchema.parse(data);
    },

    async getSequence(uniprotId: string, signal?: AbortSignal): Promise<string> {
      const res = await fetchWithAuth(`/api/v1/sequence/${encodeURIComponent(uniprotId)}`, {
        timeout: CLIENT_SEQUENCE_LOOKUP_BUDGET_MS,
        signal
      });
      if (!res.ok) {
        const errorMsg = await extractErrorMessage(res, "Failed to fetch sequence");
        throw new Error(errorMsg);
      }
      const data = await res.json();
      return z.object({ sequence: z.string() }).parse(data).sequence;
    },

    async getPdbWithProvenance(uniprotId: string, pos?: number, signal?: AbortSignal): Promise<StructureFetchResult> {
      const posQuery = pos ? `?pos=${pos}` : "";
      const res = await fetchWithAuth(`/api/v1/pdb/${encodeURIComponent(uniprotId)}${posQuery}`, {
        timeout: 15000,
        signal
      });
      if (!res.ok) {
        const errorMsg = await extractErrorMessage(res, "Failed to fetch PDB structure");
        throw new Error(errorMsg);
      }
      const provenance = parseProvenanceFromHeaders(res);
      const pdbText = await res.text();
      return { pdbText, provenance, structureRef: parseStructureRefFromHeaders(res) };
    },

    async getPdb(uniprotId: string, pos?: number, signal?: AbortSignal): Promise<string> {
      const { pdbText } = await this.getPdbWithProvenance(uniprotId, pos, signal);
      return pdbText;
    },

    async getAlphaFoldPdbWithProvenance(uniprotId: string, signal?: AbortSignal): Promise<StructureFetchResult> {
      const { pdbText, provenance, structureRef } = await fetchAlphaFoldStructureCached(fetchWithAuth, uniprotId, {
        signal,
        caller: "api",
      });
      return { pdbText, provenance, structureRef };
    },

    async getAlphaFoldPdb(uniprotId: string, signal?: AbortSignal): Promise<string> {
      const { pdbText } = await this.getAlphaFoldPdbWithProvenance(uniprotId, signal);
      return pdbText;
    },

    async getHomologs(uniprotId: string, pos?: number, signal?: AbortSignal): Promise<PdbHomolog[]> {
      const query = pos != null ? `?pos=${encodeURIComponent(pos)}` : "";
      const res = await fetchWithAuth(`/api/v1/homologs/${encodeURIComponent(uniprotId)}${query}`, {
        timeout: CLIENT_HOMOLOG_LOOKUP_BUDGET_MS,
        signal
      });
      if (!res.ok) {
        const errorMsg = await extractErrorMessage(res, "Failed to fetch homologs");
        throw new Error(errorMsg);
      }
      const data = await res.json();
      return z.object({ homologs: z.array(z.any()) }).parse(data).homologs as PdbHomolog[];
    },

    async getNearestResidues(params: StructureQueryParams & { targetIndex: number, distanceThreshold: number, targetChain?: string }, signal?: AbortSignal): Promise<NearestResiduesResponse> {
      const res = await postStructureQuery("/api/v1/nearest-residues", params, 10000, signal);
      if (!res.ok) {
        const errorMsg = await extractErrorMessage(res, "Failed to fetch nearest residues");
        throw new Error(errorMsg);
      }
      const data = await res.json();
      return nearestResiduesResponseSchema.parse(data);
    },

    async detectPocket(params: StructureQueryParams & { targetIndex: number, targetChain?: string }, signal?: AbortSignal): Promise<PocketFinderResponse> {
      const res = await postStructureQuery("/api/v1/pocket-finder", params, 60000, signal);
      if (!res.ok) {
        const errorMsg = await extractErrorMessage(res, "Failed to detect binding pocket");
        throw new Error(errorMsg);
      }
      const initialData = await res.json();
      if (initialData.status === "queued" && initialData.pocketJobId) {
        // The queue now holds this person's work: let the header badge say so without waiting for a poll.
        announceJobsChanged();
        return waitForPocketJob(fetchWithAuth, initialData.pocketJobId, signal);
      }
      return pocketFinderResponseSchema.parse(initialData);
    },

    async findPocket(params: StructureQueryParams & { targetIndex?: number, mutIndex?: number, targetChain?: string }, signal?: AbortSignal): Promise<PocketFinderResponse> {
      return this.detectPocket({
        ...params,
        targetIndex: params.targetIndex ?? params.mutIndex ?? 1
      }, signal);
    },

    async structuralAlign(params: { pdb1: string, pdb2: string, targetIndex?: number, alignmentScope?: "local" | "global" }, signal?: AbortSignal): Promise<StructuralAlignResponse> {
      const res = await fetchWithAuth("/api/v1/structural-align", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params),
        timeout: 30000,
        signal
      });
      if (!res.ok) {
        const errorMsg = await extractErrorMessage(res, "Failed to align structures");
        throw new Error(errorMsg);
      }
      const data = await res.json();
      return structuralAlignResponseSchema.parse(data);
    },

    async getStructuralDiff(params: { wtPdb: string, mutPdb: string, pos: number, chain: string }, signal?: AbortSignal): Promise<StructuralDiffResponse> {
      const res = await fetchWithAuth("/api/v1/structural-diff", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params),
        timeout: 30000,
        signal
      });
      if (!res.ok) {
        const errorMsg = await extractErrorMessage(res, "Failed to compute structural difference");
        throw new Error(errorMsg);
      }
      const data = await res.json();
      return structuralDiffResponseSchema.parse(data);
    }
  };
}
