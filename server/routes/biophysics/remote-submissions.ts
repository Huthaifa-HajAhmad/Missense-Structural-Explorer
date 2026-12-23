/**
 * What `/generate-mutant` remembers between requests about its remote engine submissions, shared with
 * the `/remote-submissions/:token` long-poll.
 */
import { type submitThermoMpnnJob } from "../../services/stability/biophysics.ts";
import { resetActiveFoldxJobs } from "../../services/infra/foldx-job-registry.ts";

export interface InFlightSubmissions {
  /**
   * ThermoMPNN's submission answers with a prediction (local sidecar, synchronous)
   * or a refusal with its reason. Two callers for one variant therefore share ONE call; joining a
   * second submission would queue it behind the very CPU pass the first is waiting on.
   */
  thermompnnPromise?: ReturnType<typeof submitThermoMpnnJob>;
}
export const inFlightRemoteSubmissions = new Map<string, InFlightSubmissions>();

/**
 * Release a settled ThermoMPNN call immediately: this promise carries a value OR a refusal, so
 * keeping it would make the next analysis join an old busy/error answer instead of submitting
 * again. A newer promise for the same cache key is kept.
 */
export function releaseThermoSubmission(cacheKey: string, promise: Promise<unknown>): void {
  const current = inFlightRemoteSubmissions.get(cacheKey);
  if (!current) return;
  if (current.thermompnnPromise === promise) delete current.thermompnnPromise;
  if (!current.thermompnnPromise) {
    inFlightRemoteSubmissions.delete(cacheKey);
  }
}

export function clearInFlightRemoteSubmissions(): void {
  inFlightRemoteSubmissions.clear();
  resetActiveFoldxJobs();
  pendingRemoteSubmissions.clear();
}

/**
 * Companion ThermoMPNN submission still resolving when a CACHE-HIT response was sent, keyed by an opaque token.
 */
export interface RemoteSubmissionOutcome {
  thermompnnStatus: string | null;
  thermompnnError: string | null;
  thermompnnVal: number | null;
}
export const pendingRemoteSubmissions = new Map<string, { promise: Promise<RemoteSubmissionOutcome>; expiresAt: number }>();
export const REMOTE_SUBMISSION_TTL_MS = 10 * 60_000;
/**
 * The one signal every background remote submission of an analysis shares. It must stay longer than
 * each engine's own budget + wait, or the caller aborts before the engine can explain itself; the
 * nesting is asserted in `server/tests/sidecar-budget.test.ts`.
 */
export const BACKGROUND_REMOTE_TIMEOUT_MS = 180_000;

export function pruneRemoteSubmissions(now = Date.now()): void {
  for (const [token, entry] of pendingRemoteSubmissions) {
    if (entry.expiresAt <= now) pendingRemoteSubmissions.delete(token);
  }
}
