/**
 * http-client.ts — Core HTTP infrastructure for all external service calls.
 *
 * Contains:
 *   - Circuit breaker setup (per-hostname)
 *   - The team-wide 429 pause gate (`provider-pause.ts`, WP-I3)
 *   - The fair-share egress governor (`egress-governor.ts`, WP-I1), and `governedFetch` for callers
 *     that keep their own timeouts and retries
 *   - fetchWithRetry (retry + jitter + Retry-After header support)
 *   - normalizeGeneSymbol (re-exported from `gene-symbols.ts`)
 *   - normalizeVariantTo3Letter
 *
 * This module has zero dependencies on other server/services modules,
 * making it safe to import anywhere without circular references.
 */
import { CircuitBreaker, Semaphore, anySignal } from "../../utils.ts";
import { AMINO_ACID_1_TO_3_TITLE } from "../../../src/shared/aminoAcids.ts";
import {
  awaitProviderPause,
  egressGovernorMode,
  isRateLimitAnswer,
  pauseRemainingMs,
  rateLimitedErrorFor,
  recordRateLimit,
} from "./provider-pause.ts";
import { governed, isEgressRefusal, isLocalHost, maxConcurrentFor, noteEgressAnswer, pauseKeyFor, type GovernedCredential } from "./egress-governor.ts";

/**
 * Upper bound on a server-supplied `Retry-After`.
 *
 * `Retry-After` is attacker/misconfiguration-controlled: an upstream answering
 * `503 Retry-After: 600` would otherwise pin a request for ten minutes, far past
 * the caller's own budget (the coordinate ladder allots 25s). Capping keeps the
 * hint useful without letting it dictate our scheduling.
 */
const MAX_RETRY_AFTER_MS = 10_000;

/**
 * Floor applied when a server sends `Retry-After: 0`.
 *
 * Honouring the value literally would turn a trivially-returned 503 into a
 * zero-delay retry loop against a struggling upstream, so a small floor is kept.
 */
const MIN_RETRY_AFTER_MS = 50;

/**
 * A refusal that arrives faster than this is a POLICY answer (rate limit, blocked client, broken
 * endpoint), not transient load, and is not retried.
 *
 * Measured: Ensembl returns 500 for every endpoint — `/info/ping` included — in ~90ms when it refuses
 * a client, and VariantValidator returns 429. Retrying those multiplied our footprint and deepened the
 * block.
 */
const FAST_REFUSAL_MS = 1_000;

/**
 * Who we are, sent on every upstream call.
 *
 * Both Ensembl and VariantValidator document a User-Agent as a REQUIREMENT for API clients (EBI asks
 * for an application identifier and a contact), and it is anonymous retrying traffic that gets
 * throttled. Costs nothing and is the polite half of staying unblocked.
 */
export const UPSTREAM_USER_AGENT =
  "Missense-Structural-Explorer/1.0 (+https://missense-resolve.duckdns.org; structural variant analysis)";

/**
 * Default retry-backoff multiplier: 0 under tests (avoiding real sleeps when suites deliberately
 * fail mocked providers) and 1 in production.
 */
function defaultBackoffScale(): number {
  return process.env.NODE_ENV === "test" ? 0 : 1;
}

/**
 * Multiplier on every retry sleep. 1 in production, 0 by default in tests; only
 * {@link setBackoffScaleForTests} and {@link resetBackoffScaleForTests} change it.
 */
let backoffScale = defaultBackoffScale();

/**
 * Test hook: scale (or, with 0, skip) the real wall-clock time `fetchWithRetry` spends in backoff.
 *
 * The retry DECISIONS (attempt counts, Retry-After clamping, deadline checks) are computed before
 * the sleep and are unaffected; only how long the loop waits is scaled. Restore with
 * `resetBackoffScaleForTests()`.
 */
export function setBackoffScaleForTests(scale: number): void {
  backoffScale = scale;
}

/** Restore the default retry-backoff multiplier (0 in tests, 1 otherwise). */
export function resetBackoffScaleForTests(): void {
  backoffScale = defaultBackoffScale();
}

/**
 * Sleep that aborts as soon as `signal` fires.
 *
 * The previous implementation awaited a bare timer, so a caller abort (including
 * the resolution ladder's deadline) could not interrupt a backoff already in
 * progress — the cancellation was only observed at the top of the next attempt.
 */
function abortableSleep(rawMs: number, signal?: AbortSignal | null): Promise<void> {
  const ms = rawMs * backoffScale;
  if (!signal) return new Promise(resolve => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(signal!.reason ?? new Error("Aborted"));
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export { normalizeGeneSymbol } from "./gene-symbols.ts";

const hostBreakers = new Map<string, CircuitBreaker>();
const hostSemaphores = new Map<string, Semaphore>();

function getHostBreaker(hostname: string): CircuitBreaker {
  let breaker = hostBreakers.get(hostname);
  if (!breaker) {
    breaker = new CircuitBreaker(5, 60000); // 5 failures, 60s cooldown
    hostBreakers.set(hostname, breaker);
  }
  return breaker;
}

/**
 * True while a host is NOT breaker-ejected, i.e. a request to it can actually be answered.
 *
 * Callers that RESERVE time for a later fallback tier use this: holding budget for a tier whose
 * breaker is open is holding it for a request that will fail instantly, which starves the healthy
 * provider. Measured in production: VariantValidator was down (its liveness endpoint timed out at
 * 20s) while 15s of every 32s resolution budget was reserved for it, leaving Ensembl VEP — which was
 * answering, slowly — too little time to succeed.
 */
export function isHostAvailable(url: string): boolean {
  try {
    const hostname = new URL(url).hostname;
    return getHostBreaker(hostname).isAvailable();
  } catch {
    // An unparseable URL is not our problem to judge here; let the request itself decide.
    return true;
  }
}

/** Thrown without sending anything: the host failed repeatedly, so calls to it are stopped for a while. */
class CircuitOpenError extends Error {
  constructor(hostname: string) {
    super(`Upstream service ${hostname} is temporarily unavailable (circuit breaker open).`);
    this.name = "CircuitOpenError";
  }
}

export function isCircuitOpen(err: unknown): boolean {
  return err instanceof CircuitOpenError;
}

function getHostSemaphore(hostname: string): Semaphore {
  let sem = hostSemaphores.get(hostname);
  if (!sem) {
    // Max 5 concurrent requests per host (A3), or more when an operator raised the governor's limit
    // for it (EGRESS_PROVIDER_LIMITS_JSON): a backstop must not silently undercut the configured value.
    sem = new Semaphore(Math.max(5, maxConcurrentFor(hostname)));
    hostSemaphores.set(hostname, sem);
  }
  return sem;
}

/**
 * Test hook: breaker and semaphore state is per-host module-global, so it survives between
 * tests and between files. Without a reset, a suite that drives a host to its failure
 * threshold leaves the breaker open, and later tests fail for reasons unrelated to what they
 * assert (an open breaker throws before `fetch` is called).
 */
export function resetHostStateForTests(): void {
  hostBreakers.clear();
  hostSemaphores.clear();
}

/**
 * Executes an async operation with per-host concurrency limiting (Semaphore)
 * and failure protection (CircuitBreaker). Useful for non-fetch requests (e.g. native node:https).
 */
export async function withHostLock<T>(
  hostname: string,
  fn: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  // The pause first, so a call refused by it does not take a governor turn.
  await awaitProviderPause(hostname, { signal });
  return governed(hostname, () => withHostLockInner(hostname, fn, signal), { signal });
}

/**
 * For callers outside `fetch` (node:https under {@link withHostLock}): report the HTTP status they got,
 * so a 429 adapts the governor's rate and pauses the provider for everyone, as it would through
 * `fetchWithRetry` or `governedFetch`.
 */
export function reportEgressAnswer(hostname: string, status: number, retryAfter: string | null = null): void {
  noteEgressAnswer(hostname, status, retryAfter);
  if (isRateLimitAnswer(status, retryAfter)) recordRateLimit(hostname, status, retryAfter);
}

/** The URL without its query string: query parameters can carry API keys (NCBI's `api_key`). */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return url.split("?")[0];
  }
}

/**
 * Cuts every URL inside a sentence down to its host name.
 *
 * `redactUrl` keeps the path, and a path can hold the variant itself (an Ensembl VEP request has the
 * HGVS notation in it). Text that goes to the audit log, which keeps variants only as hashes, uses this.
 */
export function reduceUrlsToHosts(text: string): string {
  return text.replace(/https?:\/\/([^/\s]+)\S*/g, "$1");
}

async function withHostLockInner<T>(
  hostname: string,
  fn: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  const sem = getHostSemaphore(hostname);
  await sem.acquire(120000, signal);
  const breaker = getHostBreaker(hostname);
  if (!breaker.canExecute()) {
    sem.release();
    throw new CircuitOpenError(hostname);
  }
  try {
    const result = await fn();
    breaker.recordSuccess();
    return result;
  } catch (err) {
    breaker.recordFailure();
    throw err;
  } finally {
    sem.release();
  }
}

/**
 * Options for {@link fetchWithRetry}.
 *
 * `probe` marks health-check traffic. It is excluded from the per-host circuit breaker on
 * purpose: a probe deliberately runs with a tighter budget than the traffic it reports on, so
 * counting its timeouts as upstream failures lets a monitor open the breaker that guards real
 * user requests — after which those requests fail instantly against a provider that is
 * actually healthy, for the whole cooldown. A monitor must be able to observe a service
 * without being able to disable it.
 */
export interface FetchWithRetryOptions extends RequestInit {
  timeout?: number;
  probe?: boolean;
  /**
   * True when `timeout` is the CALLER's cap (e.g. the resolution ladder's share of its budget)
   * rather than this caller's configured tolerance for the provider.
   *
   * Such a timeout is not evidence about the provider's health, so it is exempt from the
   * per-host breaker — the same reasoning as `probe`, for the same failure mode: otherwise our
   * own scheduling ejects a healthy provider and pushes traffic to the fallback tier.
   * Provider-specific timeouts and transport errors still count.
   */
  cappedByCaller?: boolean;
  /**
   * True when this provider's own error page IS the instruction to try again, and is served fast.
   *
   * The fast-refusal rule below exists because Ensembl and VariantValidator answer a refused client
   * in ~90ms — a policy verdict worth not repeating. NCBI E-utilities is the opposite case: its 500
   * page says "this could be a transient problem, please try the query again", and it is emitted by
   * a front-end node that failed to reach the index in 0.2-0.8s, while the SAME query answers 200 in
   * 1-2s on the next call. Measured 2026-11-05 (GATA4 p.Ser159Cys): 5 of 10 esearch calls returned
   * that page in under a second and the identical query succeeded when reissued — so declining the
   * retry turned a degraded-provider blip into "ClinVar is down" on the Evidence tab.
   *
   * Only a 5xx is exempted. A 429 — or a 503 carrying `Retry-After` — stays a rate-limit answer and
   * is still left to the team pause: retrying someone's rate limit IS the burst it punishes.
   */
  fastFailureIsTransient?: boolean;
  /**
   * Absolute instant (epoch ms) by which the caller needs an answer.
   *
   * The fetch loop uses it to avoid starting an attempt or a retry that cannot finish in time, and to
   * size each attempt to the time actually left. Without it a hopeless retry consumed the caller's
   * window and the provider was then reported as unreachable although it had answered.
   */
  deadlineAt?: number;
}

export type CallerBoundedOptions = Pick<FetchWithRetryOptions, "signal" | "deadlineAt" | "cappedByCaller">;

/**
 * True when an error reflects an explicit caller-disconnect abort rather than an internal
 * deadline/attempt `TimeoutError` or an upstream/network failure.
 */
export function isCallerAbort(err: unknown, signal?: AbortSignal | null): boolean {
  const errName = (err as { name?: string } | null | undefined)?.name;
  const reasonName = (signal?.reason as { name?: string } | null | undefined)?.name;
  if (errName === "TimeoutError" || reasonName === "TimeoutError") return false;
  return Boolean(signal?.aborted) || errName === "AbortError";
}

/**
 * Throws immediately when `signal` is already aborted by the caller (non-`TimeoutError`).
 */
export function throwIfCallerAborted(signal?: AbortSignal | null): void {
  if (signal?.aborted && (signal.reason as { name?: string } | undefined)?.name !== "TimeoutError") {
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
}

export async function fetchWithRetry(url: string, options: FetchWithRetryOptions = {}, retries = 3, delay = 1000): Promise<Response> {
  let hostname = "unknown";
  try {
    hostname = new URL(url).hostname;
  } catch (_) {}
  return fetchWithRetryInner(url, hostname, options, retries, delay);
}

async function fetchWithRetryInner(
  url: string,
  hostname: string,
  options: FetchWithRetryOptions,
  retries: number,
  delay: number
): Promise<Response> {

  // Never forward our own flag to fetch().
  const { probe = false, ...init } = options;

  // The team-wide 429 pause (WP-I3). A probe is exempt for the same reason it skips the breaker: a
  // monitor must still be able to observe the provider. Its own 429 is still recorded below.
  if (!probe) await awaitProviderPause(hostname, { deadlineAt: options.deadlineAt, signal: options.signal });
  const governorOn = egressGovernorMode() === "on";
  /** The call ended on a rate-limit answer (429, or 503 with Retry-After). */
  let rateLimited = false;

  const sem = getHostSemaphore(hostname);
  {
    const breaker = getHostBreaker(hostname);
    // A probe skips the gate as well as the accounting: it must still be able to report that
    // the provider has recovered while the breaker is open.
    if (!probe && !breaker.canExecute()) {
      throw new CircuitOpenError(hostname);
    }

    const timeoutMs = options.timeout ?? 15000;
    let lastStatus = 200;
    let lastAttemptMs = 0;
    /** Counts attempts actually started, so a short-circuited loop reports the truth. */
    let attemptsMade = 0;
    /** Kept so a deadline that blocks a retry throws the REAL cause, not a synthetic timeout. */
    let lastError: any = null;
    for (let i = 0; i < retries; i++) {
      if (options.signal?.aborted) {
        throw options.signal.reason || new Error("Aborted");
      }
      /**
       * Deadline-aware: never START an attempt that cannot finish in the time the caller has.
       *
       * Without this, a retry with no chance consumed the caller's whole window and the provider was
       * then reported as "unreachable" — measured in production: Ensembl VEP was answering in ~7s and
       * one transient 500 pushed the retry past the ladder's window, so a working provider was
       * declared dead and the request answered 503.
       */
      const timeLeft = options.deadlineAt ? options.deadlineAt - Date.now() : Number.POSITIVE_INFINITY;
      if (i > 0 && timeLeft < Math.max(lastAttemptMs, 1_500) + 250) {
        // An answer we did get decides what the caller is told: without its status, a rate limit or an
        // outage could not be told apart from a fault in this app.
        if (!lastError && governorOn && rateLimited) throw rateLimitedErrorFor(hostname, undefined, lastStatus);
        throw Object.assign(lastError ?? new Error("No time left for another attempt within the caller's deadline."), { statusCode: lastStatus });
      }
      const attemptTimeoutMs = Math.min(timeoutMs, Math.max(500, Math.floor(timeLeft)));
      attemptsMade++;
      try {
        /**
         * One attempt: a governor turn (WP-I1), then a per-host semaphore slot, then the request.
         *
         * Taken per ATTEMPT, not around the whole loop: each attempt is a request the provider counts,
         * and the backoff between attempts must not hold a slot other people are waiting for. The
         * attempt's own timeout starts when the request is sent, not while it waits for its turn. A
         * probe is not governed, for the same reason it skips the breaker and the pause.
         */
        const sendAttempt = async (): Promise<{ res: Response; startedAt: number }> => {
          await sem.acquire(120000, options.signal ?? undefined);
          const startedAt = Date.now();
          const controller = new AbortController();
          // Aborted with an explicit TimeoutError reason: undici rejects an aborted fetch with
          // `signal.reason`, so without one it is an anonymous `AbortError` that no caller can tell
          // apart from a transport failure. The `cappedByCaller` exemption below depends on this
          // distinction and was INERT until it was set (verified against a real hanging socket).
          const id = setTimeout(
            () => controller.abort(new DOMException("attempt timeout", "TimeoutError")),
            attemptTimeoutMs
          );
          const signal = options.signal
            ? anySignal([options.signal, controller.signal])
            : controller.signal;
          try {
            const res = await fetch(url, {
              ...init,
              // Identify ourselves unless the caller set one explicitly: see UPSTREAM_USER_AGENT.
              headers: { "User-Agent": UPSTREAM_USER_AGENT, ...(init.headers as Record<string, string> | undefined) },
              signal
            });
            return { res, startedAt };
          } finally {
            clearTimeout(id);
            sem.release();
          }
        };
        const sent = probe
          ? await sendAttempt()
          : await governed(hostname, sendAttempt, {
              // A caller without a deadline waits for its turn no longer than it would wait for the
              // provider's answer.
              deadlineAt: options.deadlineAt ?? Date.now() + attemptTimeoutMs + 1_500,
              signal: options.signal,
            });
        const res = sent.res;
        lastAttemptMs = Date.now() - sent.startedAt;
        if (!probe) noteEgressAnswer(hostname, res.status, res.headers?.get?.("Retry-After") ?? null);

        if (res.status === 429 || res.status >= 500) {
          lastStatus = res.status;
          let backoff = delay * (2 ** i);
          let hasRetryAfter = false;
          // Retry-After is valid on any 5xx or 429, not just 429 (RFC 9110 §10.2.3).
          // Honouring it on 503 keeps an explicit "Retry-After: 0" — sent by providers
          // that are already free again — from being overridden by our own exponential
          // backoff. It is clamped and floored so an upstream cannot dictate our schedule
          // nor induce a zero-delay hot retry.
          const retryAfterHeader = res.headers?.get("Retry-After");
          if (retryAfterHeader) {
            const seconds = parseInt(retryAfterHeader, 10);
            if (!isNaN(seconds)) {
              backoff = seconds * 1000;
              hasRetryAfter = true;
            } else {
              const date = Date.parse(retryAfterHeader);
              if (!isNaN(date)) {
                backoff = Math.max(0, date - Date.now());
                hasRetryAfter = true;
              }
            }
            if (hasRetryAfter) {
              backoff = Math.min(Math.max(backoff, MIN_RETRY_AFTER_MS), MAX_RETRY_AFTER_MS);
            }
          }
          if (!hasRetryAfter) {
            const jitter = 0.5 + Math.random() * 0.5;
            backoff = Math.round(backoff * jitter);
          }

          rateLimited = isRateLimitAnswer(res.status, retryAfterHeader);
          if (rateLimited) {
            recordRateLimit(hostname, res.status, retryAfterHeader);
            // Under `on` our own retry honours the team pause too: retrying sooner than everyone else
            // is allowed to would be the burst the pause exists to stop.
            if (governorOn) backoff = Math.max(backoff, pauseRemainingMs(hostname));
          }

          /**
           * A FAST refusal is not transient load: do not retry it.
           *
           * Ensembl answers every endpoint — including `/info/ping` — with a 500 HTML page in ~90ms
           * when it is refusing a client, and VariantValidator answers 429. Retrying those inside the
           * same request triples our footprint against services that are already rate-limiting us,
           * which is how a deployment EARNS a longer block: per user query we could issue
           * `retries x rungs x client retries` requests. So a 429/5xx that arrives faster than
           * {@link FAST_REFUSAL_MS} is reported as-is, and only a slow failure (which is what load
           * looks like) is retried.
           *
           * The exception is a provider that documents its 5xx as transient (see
           * {@link FetchWithRetryOptions.fastFailureIsTransient}): NCBI's error page is fast because
           * the fault is in its own routing, not because it is turning us away.
           */
          const fastRefusal =
            lastAttemptMs < FAST_REFUSAL_MS &&
            !(options.fastFailureIsTransient === true && res.status >= 500 && !rateLimited);
          const retryAfterFits =
            hasRetryAfter && (!options.deadlineAt || Date.now() + backoff < options.deadlineAt);

          if (fastRefusal && !retryAfterFits) {
            // BREAK, not throw: a throw here is caught by this loop's own catch, which treats it as a
            // failed attempt and retries it — the exact storm this rule exists to prevent (the first
            // version did that, and the test caught 3 attempts where 1 was intended).
            break;
          }

          // Never sleep after the final attempt: there is no next try to prepare for, and
          // the sleep would be pure added latency before the throw.
          if (i < retries - 1) {
            console.warn(`[Upstream Fetch ${res.status}] error/limit on ${redactUrl(url)}. Retrying after ${backoff}ms (attempt ${i + 1}/${retries})...`);
            await abortableSleep(backoff, options.signal);
          }
          continue;
        }

        if (!probe) breaker.recordSuccess();
        return res;
      } catch (err: any) {
        // The server held the attempt back (fair-share wait or team pause): nothing was sent, so it
        // is neither retried nor counted against the provider.
        if (isEgressRefusal(err)) throw err;
        lastError = err;
        // A thrown attempt is not a rate-limit answer, whatever an earlier attempt returned.
        rateLimited = false;
        // A CALLER-INITIATED abort (the resolution ladder's window or deadline, or a client
        // disconnect) is not an upstream failure: our own timer closed the request. Booking it
        // as a failure ejected a healthy-but-slow provider on the shared per-host breaker for
        // the whole cooldown, so every subsequent request skipped it — and was then answered by
        // the metadata-free fallback tier. Only aborts raised by this client's own attempt
        // timeout, and transport errors, count against the provider.
        if (options.signal?.aborted) {
          throw err;
        }
        if (i === retries - 1) {
          // A timeout WE imposed — the caller capped this attempt below the provider's configured
          // tolerance (see ResolutionProviderOptions.cappedByCaller) — is our scheduling, not a
          // verdict on the provider. Booking it ejected a slow-but-healthy provider for the whole
          // cooldown. Transport errors and the provider's own timeout still count.
          const imposedByCaller =
            options.cappedByCaller === true &&
            (err?.name === "TimeoutError" || /timed out|attempt timeout/i.test(String(err?.message ?? "")));
          if (!probe && !imposedByCaller) breaker.recordFailure();
          err.statusCode = lastStatus;
          throw err;
        }
        const jitter = 0.5 + Math.random() * 0.5;
        const backoff = Math.round(delay * (2 ** i) * jitter);
        console.warn(`[Upstream Fetch Error] Failed to fetch ${redactUrl(url)} (attempt ${i + 1}/${retries}): ${err.message}. Retrying in ${backoff}ms...`);
        await abortableSleep(backoff, options.signal);
      }
    }
    if (governorOn && rateLimited) {
      // A 429 is the provider's policy answer, not a failure: the pause handles it, so it does not
      // count toward the breaker (under `off` and `shadow` it still does, which is today's behaviour).
      throw rateLimitedErrorFor(hostname, undefined, lastStatus);
    }
    if (!probe) breaker.recordFailure();
    // The attempt count is reported honestly: a fast refusal breaks out after ONE attempt, and a
    // message claiming "after 3 attempts" would send a reader looking for retry behaviour that the
    // policy deliberately declined to perform.
    const errObj = new Error(
      `Failed to fetch ${redactUrl(url)} after ${attemptsMade} attempt${attemptsMade === 1 ? "" : "s"}${
        lastStatus !== 200 ? ` (last status ${lastStatus})` : ""
      }.`
    );
    (errObj as any).statusCode = lastStatus;
    throw errObj;
  }
}

/**
 * `fetch`, governed: the fair-share turn (`egress-governor.ts`) and the team-wide 429 pause
 * (`provider-pause.ts`), and nothing else.
 *
 * For the call sites that keep their own timeouts, retries and error handling (long folding calls,
 * job submissions, streaming bodies): moving them to `fetchWithRetry` would also change its 15 s
 * default timeout and retry policy under them. This changes only WHEN the request is sent, and lets
 * a 429 it receives pause the provider for everyone. With `EGRESS_GOVERNOR=off` it is plain `fetch`.
 * Loopback and private hosts (the model sidecar) pass straight through.
 *
 * `deadlineAt` (epoch ms) is the caller's deadline, used to decide whether waiting for a turn or a
 * pause is worth it; it is not sent.
 */
export async function governedFetch(
  input: string | URL | Request,
  init: RequestInit & { deadlineAt?: number; lane?: string; credential?: GovernedCredential; rejectRedirects?: boolean } = {}
): Promise<Response> {
  const { deadlineAt, lane, credential, rejectRedirects, ...rest } = init;
  const fetchInit: RequestInit = rejectRedirects ? { ...rest, redirect: "manual" } : rest;
  const assertNotRedirect = (res: Response): Response => {
    if (rejectRedirects && res.status >= 300 && res.status < 400) {
      throw new Error(`HTTP redirect (${res.status}) blocked for security`);
    }
    return res;
  };
  let hostname = "";
  try {
    hostname = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url).hostname;
  } catch (_) {}
  if (!hostname || isLocalHost(hostname)) {
    credential?.onSend?.();
    return assertNotRedirect(await fetch(input, fetchInit));
  }
  // A person's own token is paused and counted on its own (WP-I4).
  const pauseKey = pauseKeyFor(hostname, credential?.bucket);
  // The pause first, so a call it refuses does not take a governor turn.
  await awaitProviderPause(pauseKey, { deadlineAt, signal: rest.signal });
  return governed(
    hostname,
    async () => {
      const res = await fetch(input, fetchInit);
      const retryAfter = res.headers?.get?.("Retry-After") ?? null;
      noteEgressAnswer(hostname, res.status, retryAfter, Date.now(), lane, credential?.bucket);
      if (isRateLimitAnswer(res.status, retryAfter)) recordRateLimit(pauseKey, res.status, retryAfter);
      return assertNotRedirect(res);
    },
    { deadlineAt, signal: rest.signal, lane, credential }
  );
}

export function normalizeVariantTo3Letter(variant: string): string {
  const clean = variant.replace(/^p\./i, "").trim();
  const match = clean.match(/^([a-zA-Z]{3}|[a-zA-Z])(\d+)([a-zA-Z]{3}|[a-zA-Z])$/);
  if (!match) return clean;

  let wt = match[1];
  const pos = match[2];
  let mut = match[3];

  if (wt.length === 1) {
    wt = AMINO_ACID_1_TO_3_TITLE[wt.toUpperCase()] || wt;
  } else {
    wt = wt.charAt(0).toUpperCase() + wt.slice(1).toLowerCase();
  }

  if (mut.length === 1) {
    mut = AMINO_ACID_1_TO_3_TITLE[mut.toUpperCase()] || mut;
  } else {
    mut = mut.charAt(0).toUpperCase() + mut.slice(1).toLowerCase();
  }

  return `${wt}${pos}${mut}`;
}
