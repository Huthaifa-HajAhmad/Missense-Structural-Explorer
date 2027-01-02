/**
 * What `/generate-mutant` remembers between requests about its remote engine submissions, shared with
 * the `/remote-submissions/:token` long-poll.
 */
import crypto from "crypto";

import { type submitThermoMpnnJob } from "../../services/stability/biophysics.ts";
import { resetActiveFoldxJobs } from "../../services/infra/foldx-job-registry.ts";
import {
  closeRemoteSubmissionStore,
  deleteExpiredSubmissions,
  insertPendingSubmission,
  readStoredSubmission,
  storeSubmissionOutcome,
  type RemoteSubmissionOutcome,
} from "../../services/infra/remote-submission-store.ts";
import { activeBackgroundTasks } from "../state.ts";
import { type ThermoState } from "./generate-mutant/run-state.ts";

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
  closeRemoteSubmissionStore();
}

/**
 * Companion ThermoMPNN submission still resolving when a CACHE-HIT response was sent, keyed by an opaque token.
 */
const pendingRemoteSubmissions = new Map<string, { promise: Promise<RemoteSubmissionOutcome>; expiresAt: number }>();
const REMOTE_SUBMISSION_TTL_MS = 10 * 60_000;
/**
 * The one signal every background remote submission of an analysis shares. It must stay longer than
 * each engine's own budget + wait, or the caller aborts before the engine can explain itself; the
 * nesting is asserted in `server/tests/sidecar-budget.test.ts`.
 */
export const BACKGROUND_REMOTE_TIMEOUT_MS = 180_000;

function pruneRemoteSubmissions(now = Date.now()): void {
  for (const [token, entry] of pendingRemoteSubmissions) {
    if (entry.expiresAt <= now) pendingRemoteSubmissions.delete(token);
  }
}

/** Time between two looks at a submission that another process is still running. */
const STORED_SUBMISSION_POLL_MS = 250;

/** A cache hit's ThermoMPNN call, which may outlive the reply. `token` is set once a client was told to collect it. */
interface ThermoRefresh {
  outcome: Promise<RemoteSubmissionOutcome>;
  token: string | null;
}

/**
 * Lists a pending ThermoMPNN call in `activeBackgroundTasks` until its outcome is stored, so a deployment
 * handover does not stop this process first. The engine call itself is shared by every request for the
 * variant, so aborting the task ends this wait and does not cancel the call.
 */
export function trackThermoRefresh(thermo: ThermoState, tmPromise: Promise<void>): ThermoRefresh {
  const controller = new AbortController();
  const aborted = new Promise<void>(resolve => {
    controller.signal.addEventListener("abort", () => {
      if (thermo.status === "pending") {
        thermo.status = "error";
        thermo.error = "The server restarted before ThermoMPNN answered.";
      }
      resolve();
    }, { once: true });
  });
  const refresh: ThermoRefresh = {
    token: null,
    outcome: Promise.race([Promise.allSettled([tmPromise]), aborted]).then(() => ({
      thermompnnStatus: thermo.status,
      thermompnnError: thermo.error,
      thermompnnVal: thermo.val,
    })),
  };
  const id = `thermompnn-refresh-${crypto.randomUUID()}`;
  const promise = refresh.outcome
    .then(outcome => {
      if (refresh.token) storeSubmissionOutcome(refresh.token, outcome);
    })
    .finally(() => {
      const index = activeBackgroundTasks.findIndex(task => task.id === id);
      if (index !== -1) activeBackgroundTasks.splice(index, 1);
    });
  activeBackgroundTasks.push({ id, controller, promise });
  return refresh;
}

/** Gives a running refresh the token its client collects it with, in this process's memory and in the shared database. */
export function registerRemoteSubmission(refresh: ThermoRefresh): string {
  const token = crypto.randomUUID();
  const expiresAt = Date.now() + REMOTE_SUBMISSION_TTL_MS;
  refresh.token = token;
  pruneRemoteSubmissions();
  pendingRemoteSubmissions.set(token, { promise: refresh.outcome, expiresAt });
  deleteExpiredSubmissions();
  insertPendingSubmission(token, expiresAt);
  return token;
}

function pauseUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Waits for a submission's outcome until `signal` aborts ("pending"). A token this process did not hand out
 * may belong to the other process of a deployment handover, so it is looked up in the shared database.
 */
export async function waitForRemoteSubmission(
  token: string,
  signal: AbortSignal
): Promise<RemoteSubmissionOutcome | "pending" | "unknown"> {
  pruneRemoteSubmissions();
  const entry = pendingRemoteSubmissions.get(token);
  if (entry) {
    const aborted = new Promise<"pending">(resolve => {
      signal.addEventListener("abort", () => resolve("pending"), { once: true });
    });
    return Promise.race([entry.promise, aborted]);
  }
  deleteExpiredSubmissions();
  while (!signal.aborted) {
    const stored = readStoredSubmission(token);
    if (stored !== "pending") return stored;
    await pauseUnlessAborted(STORED_SUBMISSION_POLL_MS, signal);
  }
  return "pending";
}
