/**
 * Tells the page when the server has been updated since the page loaded.
 *
 * A page keeps running the code it loaded until it is reloaded. After a deploy it can send requests the
 * new server no longer accepts (a tab left open sent an old list of stability engines and got a
 * validation error). The server reports its revision at `/api/v1/version`; the first revision this page
 * reads is the one it loaded with, and a later, different one means the page is out of date.
 */

import type { VersionData } from "../types/diagnostics";

/** What the server's revision reading can be: a revision, none configured (development), or unreadable. */
type Reading = string | null | undefined;

export interface VersionWatch {
  /** Reads the server's revision and updates the verdict. */
  check(): Promise<void>;
  /** Called for every answered request; a request refused as malformed may mean the page is out of date. */
  noteRejectedRequest(status: number): void;
  /** Property form: neither reads `this`, so React may take them as bare functions. */
  isStale: () => boolean;
  subscribe: (listener: (stale: boolean) => void) => () => void;
}

/** Least time between checks started by refused requests, so a burst of failures reads the version once. */
export const REJECTED_CHECK_GAP_MS = 30_000;

export function createVersionWatch(readRevision: () => Promise<Reading>, now: () => number = Date.now): VersionWatch {
  let loadedWith: string | null | undefined;
  let stale = false;
  let lastRejectedCheckAt = Number.NEGATIVE_INFINITY;
  let inFlight: Promise<void> | null = null;
  const listeners = new Set<(stale: boolean) => void>();

  const read = async () => {
    const revision = await readRevision();
    if (revision === undefined) return;
    if (loadedWith === undefined) {
      loadedWith = revision;
      return;
    }
    if (!stale && loadedWith !== null && revision !== null && revision !== loadedWith) {
      stale = true;
      listeners.forEach(listener => listener(true));
    }
  };

  return {
    check() {
      inFlight ??= read().finally(() => { inFlight = null; });
      return inFlight;
    },
    noteRejectedRequest(status) {
      if (status !== 400 && status !== 422) return;
      if (now() - lastRejectedCheckAt < REJECTED_CHECK_GAP_MS) return;
      lastRejectedCheckAt = now();
      void this.check();
    },
    isStale: () => stale,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

let cachedFetchRef: typeof fetch | undefined;
let cachedVersionData: VersionData | null = null;
let inFlightVersionBody: Promise<Record<string, unknown> | null> | null = null;

function syncFetchScope(): void {
  if (globalThis.fetch !== cachedFetchRef) {
    cachedFetchRef = globalThis.fetch;
    cachedVersionData = null;
    inFlightVersionBody = null;
  }
}

function fetchVersionBody(): Promise<Record<string, unknown> | null> {
  syncFetchScope();
  if (inFlightVersionBody !== null) return inFlightVersionBody;
  const requestFetchRef = cachedFetchRef;
  const request = (async (): Promise<Record<string, unknown> | null> => {
    try {
      const response = await fetch("/api/v1/version", { cache: "no-store" });
      if (!response?.ok) return null;
      const raw: unknown = await response.json();
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      const body = raw as Record<string, unknown>;
      if (
        globalThis.fetch === requestFetchRef &&
        typeof body.version === "string" &&
        body.version.length > 0
      ) {
        cachedVersionData = {
          version: body.version,
          env: typeof body.env === "string" ? body.env : "",
        };
      }
      return body;
    } catch {
      return null;
    }
  })();
  const tracked = request.finally(() => {
    if (inFlightVersionBody === tracked) {
      inFlightVersionBody = null;
    }
  });
  inFlightVersionBody = tracked;
  return tracked;
}

/** Last valid version reading captured for the active `fetch` implementation, or null before one arrives. */
export function getCachedAppVersion(): VersionData | null {
  syncFetchScope();
  return cachedVersionData;
}

/** Reads the server's version once per session, sharing any in-flight `/api/v1/version` request. */
export async function readAppVersion(): Promise<VersionData | "unavailable"> {
  const cached = getCachedAppVersion();
  if (cached !== null) return cached;
  const body = await fetchVersionBody();
  if (!body || typeof body.version !== "string" || body.version.length === 0) {
    return "unavailable";
  }
  return getCachedAppVersion() ?? {
    version: body.version,
    env: typeof body.env === "string" ? body.env : "",
  };
}

/** The revision the server reports, or undefined when it did not answer with one. */
async function fetchServedRevision(): Promise<Reading> {
  const body = await fetchVersionBody();
  if (!body) return undefined;
  return typeof body.commit === "string" && body.commit !== "unknown" ? body.commit : null;
}

/** The page's own watch. */
export const appVersionWatch = createVersionWatch(fetchServedRevision);
