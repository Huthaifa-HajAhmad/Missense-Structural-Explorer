import type { LRUCache } from "lru-cache";
import { LRUCache as LRUCacheImpl } from "lru-cache";
import {
  normalizeGeneSymbol,
  fetchWithRetry,
  isCallerAbort,
  throwIfCallerAborted,
  type CallerBoundedOptions,
} from "../infra/http-client.ts";
import { stringCache, getCachedOrFetch, defaultCacheRegistry } from "../infra/cache.ts";
import { sharedFlight, type SharedFlights } from "../infra/shared-flight.ts";
import { buildStringKey } from "../infra/cache-keys.ts";

export interface FetchStringOptions {
  l1Cache?: LRUCache<string, any>;
  bypassSqlite?: boolean;
}

export interface StringInteraction {
  partner: string;
  score: number;
}

/**
 * A STRING lookup's outcome alongside its rows.
 *
 * `status: "failed"` is the whole point of this type: the fetcher used to catch
 * its own error and return `[]`, so a dead endpoint and a gene with no known
 * partners were the same value. The PPI tab rendered that `[]` as "STRING-db
 * returns no association for <gene> at or above its lowest confidence band",
 * which is a claim about the protein that a failed HTTP call cannot support.
 *
 * An empty `partners` with `status: "ok"` IS such a claim, and is what STRING
 * actually answered.
 */
export interface StringInteractionsResult {
  partners: StringInteraction[];
  status: "ok" | "failed";
}

/** Negative-cache TTL for a failed or empty lookup, as before. */
const NEGATIVE_TTL_MS = 5 * 60 * 1000;

/**
 * Resolves STRING-db functional partners for `gene`, reporting whether the
 * lookup succeeded.
 *
 * The cached value shape changed from `StringInteraction[]` to
 * `StringInteractionsResult` so the status survives every cache path — including
 * the L2 SQLite tier, which only ever holds successful answers (see `shouldCache`)
 * and therefore could not have carried the distinction on its own.
 */
export async function fetchStringInteractionsWithStatus(
  gene: string,
  options?: FetchStringOptions
): Promise<StringInteractionsResult> {
  const normGene = normalizeGeneSymbol(gene);
  const cacheKey = buildStringKey(normGene);
  const l1Cache = options?.l1Cache ?? stringCache;

  const raw = await getCachedOrFetch<StringInteractionsResult | StringInteraction[]>({
    key: cacheKey,
    source: "STRING-DB Network API",
    l1Cache,
    ttlSeconds: 14 * 24 * 60 * 60,
    bypassSqlite: options?.bypassSqlite,
    // Only a real, non-empty answer earns the 14-day TTL. An empty answer is written to L1 alone by
    // the fetcher below, for 5 minutes. A failure is not written anywhere: it may be a 429, and the
    // next caller asks again (or is served the expired entry while STRING limits requests, WP-I2).
    shouldCache: (result) =>
      !Array.isArray(result) && result.status === "ok" && result.partners.length > 0,
    fetcher: async () => {
      // `caller_identity` is how STRING asks API clients to identify themselves (string-db.org/help/api).
      const url = `https://string-db.org/api/json/network?identifiers=${encodeURIComponent(normGene)}&species=9606&caller_identity=missense-structural-explorer`;

      try {
        const res = await fetchWithRetry(url, { timeout: 15000 });
        /**
         * STRING answers 404 with `[{"Error": "not found", ...}]` for a name it does not carry in this
         * taxon. That is an answer about the gene, not a failure to reach STRING, so it reads as "no
         * interactors" rather than as an outage.
         *
         * The body decides, not the status: a 404 from a proxy, a CDN or a changed route arrives as an
         * HTML page, and reading that as "this gene has no interactors" is the very mistake this
         * boundary exists to prevent. Anything that is not STRING's own error envelope falls through
         * to the outage path below.
         */
        if (res.status === 404) {
          const body = await res.json().catch(() => null) as unknown;
          const saysNotFound = Array.isArray(body) && body.some(
            (entry: unknown) => typeof (entry as { Error?: unknown })?.Error === "string"
          );
          if (saysNotFound) {
            l1Cache.set(cacheKey, { partners: [], status: "ok" }, { ttl: NEGATIVE_TTL_MS });
            return { partners: [], status: "ok" } as StringInteractionsResult;
          }
          console.warn(`[STRING] 404 for ${normGene} without STRING's own "not found" body; treated as no answer.`);
        }
        if (res.ok) {
          const data = await res.json() as any;
          if (Array.isArray(data)) {
            const partnersMap = new Map<string, number>();
            for (const item of data) {
              // STRING may name a gene by a retired symbol; names are compared and listed by the current one.
              const nameA = normalizeGeneSymbol(item.preferredName_A || "");
              const nameB = normalizeGeneSymbol(item.preferredName_B || "");
              // A row without a score is skipped, not given one: this used to default to 0.4, the floor of
              // STRING's "medium" band, so a missing value was reported as medium-confidence evidence.
              const score = item.score !== undefined ? parseFloat(item.score) : NaN;
              if (!Number.isFinite(score)) continue;

              if (nameA === normGene && nameB !== normGene) {
                partnersMap.set(nameB, Math.max(partnersMap.get(nameB) || 0, score));
              } else if (nameB === normGene && nameA !== normGene) {
                partnersMap.set(nameA, Math.max(partnersMap.get(nameA) || 0, score));
              }
            }
            const parsed = Array.from(partnersMap.entries()).map(([partner, score]) => ({ partner, score }));
            parsed.sort((a, b) => b.score - a.score);
            const sliced = parsed.slice(0, 5);
            if (sliced.length === 0) {
              l1Cache.set(cacheKey, { partners: [], status: "ok" }, { ttl: NEGATIVE_TTL_MS });
            }
            return { partners: sliced, status: "ok" } as StringInteractionsResult;
          }
        }
      } catch (err: any) {
        console.warn(`[STRING Network Fetch Error] Failed to fetch STRING network: ${err.message}`);
      }

      // Unreachable is not the same as empty: this answer carries the failure.
      return { partners: [], status: "failed" } as StringInteractionsResult;
    }
  });

  // A cache entry written before this change is a bare array, and the old
  // `shouldCache` only ever stored non-empty ones, so it can only be a
  // successful answer.
  return Array.isArray(raw) ? { partners: raw, status: "ok" } : raw;
}

/**
 * STRING partner lists for the Interfaces & PPI tab: the PHYSICAL sub-network (evidence that the two
 * proteins bind or sit in one complex) and the FUNCTIONAL network (any association: co-expression,
 * text mining, pathways), each down to STRING's lowest band (0.15).
 *
 * Why not `fetchStringInteractionsWithStatus`: it returns the functional top five, so for every partner a
 * curator or an IntAct screen named, the screen could only say "not in STRING's top five" — STRING
 * was never actually asked about it. Here each list goes to `STRING_PARTNER_LIMIT` rows; a partner
 * absent from a list shorter than that has no association at or above 0.15 in that network.
 *
 * Endpoint: https://string-db.org/api/json/interaction_partners (network_type, required_score in
 * thousandths, limit). Version from /api/json/version. Only a successful answer is cached.
 */
export const STRING_PARTNER_LIMIT = 500;
export const STRING_MIN_SCORE = 0.15;

export interface StringPartnerLists {
  physical: StringInteraction[] | null;
  functional: StringInteraction[] | null;
  version: string | null;
  limit: number;
  minScore: number;
}

export type StringPartnerListsOptions = CallerBoundedOptions;

const STRING_VERSION_CACHE_KEY = "current";

const partnerListCache = new LRUCacheImpl<string, StringPartnerLists>({
  max: 500,
  ttl: 14 * 24 * 60 * 60 * 1000,
});
const stringVersionCache = new LRUCacheImpl<string, string>({
  max: 4,
  ttl: 24 * 60 * 60 * 1000,
});

type WaiterControl = {
  controller: AbortController;
  waiters: number;
};

const partnerListFlights: SharedFlights<StringPartnerLists> = new Map();
const stringVersionFlights: SharedFlights<string | null> = new Map();
const partnerListControls = new Map<string, WaiterControl>();
const stringVersionControls = new Map<string, WaiterControl>();
let stringClearEpoch = 0;

defaultCacheRegistry.registerCache("partnerListCache", partnerListCache, { ttlDesc: "14d" });
defaultCacheRegistry.registerCache("stringVersionCache", stringVersionCache, { ttlDesc: "24h" });
defaultCacheRegistry.onClear(() => {
  stringClearEpoch++;
  partnerListCache.clear();
  stringVersionCache.clear();
  partnerListFlights.clear();
  stringVersionFlights.clear();
  partnerListControls.clear();
  stringVersionControls.clear();
});

const MAX_TIMEOUT_MS = 2_147_483_647;

function createDeadlineError(): DOMException {
  return new DOMException("Caller deadline exceeded", "TimeoutError");
}

function isDeadlineExpired(deadlineAt: number | undefined): boolean {
  return deadlineAt !== undefined && !Number.isNaN(deadlineAt) && deadlineAt <= Date.now();
}

async function runCoalescedWithWaiterAbort<T>(
  flights: SharedFlights<T>,
  controls: Map<string, WaiterControl>,
  key: string,
  callerSignal: AbortSignal | null | undefined,
  callerDeadlineAt: number | undefined,
  run: (flightSignal: AbortSignal, epoch: number) => Promise<T>
): Promise<T> {
  if (callerSignal?.aborted) {
    throw callerSignal.reason ?? new DOMException("This operation was aborted", "AbortError");
  }
  const hasDeadline = callerDeadlineAt !== undefined && !Number.isNaN(callerDeadlineAt);
  const remainingMs = hasDeadline ? callerDeadlineAt - Date.now() : Number.POSITIVE_INFINITY;
  if (remainingMs <= 0) {
    throw createDeadlineError();
  }

  let control = controls.get(key);
  if (!control) {
    control = { controller: new AbortController(), waiters: 0 };
    controls.set(key, control);
  }
  const ownControl = control;
  ownControl.waiters++;
  let released = false;
  let onCallerAbort: (() => void) | undefined;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const waiterController = callerSignal || hasDeadline ? new AbortController() : null;

  const releaseWaiter = (abortReason?: unknown) => {
    if (released) return;
    released = true;
    ownControl.waiters = Math.max(0, ownControl.waiters - 1);
    if (abortReason !== undefined && ownControl.waiters === 0) {
      if (controls.get(key) === ownControl) {
        controls.delete(key);
        flights.delete(key);
      }
      ownControl.controller.abort(abortReason);
    } else if (ownControl.waiters === 0 && controls.get(key) === ownControl) {
      controls.delete(key);
    }
  };

  if (callerSignal) {
    onCallerAbort = () => {
      const reason = callerSignal.reason ?? new DOMException("This operation was aborted", "AbortError");
      releaseWaiter(reason);
      waiterController?.abort(reason);
    };
    callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }

  if (hasDeadline && remainingMs <= MAX_TIMEOUT_MS) {
    deadlineTimer = setTimeout(() => {
      const deadlineErr = createDeadlineError();
      releaseWaiter(deadlineErr);
      waiterController?.abort(deadlineErr);
    }, remainingMs);
    deadlineTimer.unref?.();
  }

  try {
    return await sharedFlight(
      flights,
      key,
      async () => {
        const epoch = stringClearEpoch;
        try {
          return await run(ownControl.controller.signal, epoch);
        } finally {
          if (controls.get(key) === ownControl) {
            controls.delete(key);
          }
        }
      },
      { signal: waiterController?.signal }
    );
  } finally {
    if (deadlineTimer !== undefined) {
      clearTimeout(deadlineTimer);
    }
    if (onCallerAbort && callerSignal) {
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
    releaseWaiter();
  }
}

async function partnersOf(
  gene: string,
  networkType: "physical" | "functional",
  signal?: AbortSignal
): Promise<StringInteraction[] | null> {
  const url =
    `https://string-db.org/api/json/interaction_partners?identifiers=${encodeURIComponent(gene)}&species=9606` +
    `&network_type=${networkType}&required_score=${Math.round(STRING_MIN_SCORE * 1000)}&limit=${STRING_PARTNER_LIMIT}` +
    `&caller_identity=missense-structural-explorer`;
  try {
    const res = await fetchWithRetry(url, {
      timeout: 15000,
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as any;
    if (!Array.isArray(data)) return null;
    const target = normalizeGeneSymbol(gene);
    const best = new Map<string, number>();
    for (const row of data) {
      const a = normalizeGeneSymbol(String(row.preferredName_A ?? ""));
      const b = normalizeGeneSymbol(String(row.preferredName_B ?? ""));
      const score = Number(row.score);
      if (!Number.isFinite(score)) continue;
      const partner = a === target ? b : b === target ? a : b;
      if (!partner || partner === target) continue;
      best.set(partner, Math.max(best.get(partner) ?? 0, score));
    }
    return [...best].map(([partner, score]) => ({ partner, score })).sort((x, y) => y.score - x.score);
  } catch (err: any) {
    if (isCallerAbort(err, signal)) throw err;
    console.warn(`[STRING] ${networkType} partners failed for ${gene}: ${err?.message}`);
    return null;
  }
}

async function stringVersion(options?: StringPartnerListsOptions): Promise<string | null> {
  throwIfCallerAborted(options?.signal);
  const cached = stringVersionCache.get(STRING_VERSION_CACHE_KEY);
  if (cached !== undefined) return cached;
  if (options?.signal?.aborted || isDeadlineExpired(options?.deadlineAt)) return null;

  try {
    return await runCoalescedWithWaiterAbort(
      stringVersionFlights,
      stringVersionControls,
      STRING_VERSION_CACHE_KEY,
      options?.signal,
      options?.deadlineAt,
      async (flightSignal, epoch) => {
        try {
          const res = await fetchWithRetry("https://string-db.org/api/json/version", {
            timeout: 10000,
            signal: flightSignal,
          });
          if (!res.ok) return null;
          const data = (await res.json()) as any;
          const raw = Array.isArray(data) ? data[0]?.string_version : data?.string_version;
          const trimmed = typeof raw === "string" ? raw.trim() : "";
          if (trimmed.length === 0) return null;
          if (epoch === stringClearEpoch) {
            stringVersionCache.set(STRING_VERSION_CACHE_KEY, trimmed);
          }
          return trimmed;
        } catch (err: any) {
          if (isCallerAbort(err, flightSignal)) throw err;
          return null;
        }
      }
    );
  } catch (err: any) {
    if (isCallerAbort(err, options?.signal)) throw err;
    return null;
  }
}

export async function fetchStringPartnerLists(
  gene: string,
  options?: StringPartnerListsOptions
): Promise<StringPartnerLists> {
  throwIfCallerAborted(options?.signal);
  const normGene = normalizeGeneSymbol(gene);
  const hit = partnerListCache.get(normGene);
  if (hit) return hit;
  if (options?.signal?.aborted || isDeadlineExpired(options?.deadlineAt)) {
    return {
      physical: null,
      functional: null,
      version: null,
      limit: STRING_PARTNER_LIMIT,
      minScore: STRING_MIN_SCORE,
    };
  }

  try {
    return await runCoalescedWithWaiterAbort(
      partnerListFlights,
      partnerListControls,
      normGene,
      options?.signal,
      options?.deadlineAt,
      async (flightSignal, epoch) => {
        const [physical, functional, version] = await Promise.all([
          partnersOf(normGene, "physical", flightSignal),
          partnersOf(normGene, "functional", flightSignal),
          stringVersion({ signal: flightSignal }),
        ]);
        const lists: StringPartnerLists = {
          physical,
          functional,
          version,
          limit: STRING_PARTNER_LIMIT,
          minScore: STRING_MIN_SCORE,
        };
        if (epoch === stringClearEpoch && physical && functional) {
          partnerListCache.set(normGene, lists);
        }
        return lists;
      }
    );
  } catch (err: any) {
    if (isCallerAbort(err, options?.signal)) throw err;
    return {
      physical: null,
      functional: null,
      version: null,
      limit: STRING_PARTNER_LIMIT,
      minScore: STRING_MIN_SCORE,
    };
  }
}
