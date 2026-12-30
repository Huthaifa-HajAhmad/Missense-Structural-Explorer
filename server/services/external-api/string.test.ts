import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchStringInteractionsWithStatus, fetchStringPartnerLists } from "./string.ts";
import { clearAllCaches } from "../infra/cache.ts";

/** STRING still calls GBA1 "GBA" in the names it returns, whichever symbol it was asked about. */
const ROWS = [
  { preferredName_A: "GBA", preferredName_B: "PSAP", score: 0.99 },
  { preferredName_A: "SCARB2", preferredName_B: "GBA", score: 0.98 },
];

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

type RecordedRequest = {
  url: string;
  signal: AbortSignal | null | undefined;
  deferred: Deferred<Response>;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function urlOf(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
}

function isVersionUrl(url: string): boolean {
  return url.startsWith("https://string-db.org/api/json/version");
}

function partnerRowsFor(url: string) {
  const id = new URL(url).searchParams.get("identifiers") ?? "GBA1";
  if (id === "GBA1") return ROWS;
  return [{ preferredName_A: id, preferredName_B: "MDM2", score: 0.99 }];
}

function recordPendingFetch(requests: RecordedRequest[]) {
  return vi.spyOn(global, "fetch").mockImplementation((input, init) => {
    const url = urlOf(input);
    const signal = init?.signal;
    const deferred = createDeferred<Response>();
    requests.push({ url, signal, deferred });
    if (signal?.aborted) {
      deferred.reject(signal.reason ?? new DOMException("This operation was aborted", "AbortError"));
    } else if (signal) {
      const onAbort = () => {
        deferred.reject(signal.reason ?? new DOMException("This operation was aborted", "AbortError"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      deferred.promise.then(
        () => signal.removeEventListener("abort", onAbort),
        () => signal.removeEventListener("abort", onAbort)
      );
    }
    return deferred.promise;
  });
}

function resolveRecorded(req: RecordedRequest, version = "12.0") {
  if (isVersionUrl(req.url)) {
    req.deferred.resolve(new Response(JSON.stringify([{ string_version: version }])));
    return;
  }
  req.deferred.resolve(new Response(JSON.stringify(partnerRowsFor(req.url))));
}

describe("STRING partners of a gene STRING names by its retired symbol", () => {
  beforeEach(() => clearAllCaches(true));
  afterEach(() => {
    vi.useRealTimers();
    clearAllCaches(true);
    vi.restoreAllMocks();
  });

  it("lists the partners of GBA1, and never the gene itself", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async () => new Response(JSON.stringify(ROWS)));
    const top = await fetchStringInteractionsWithStatus("GBA1", { bypassSqlite: true });
    expect(top.partners.map((p) => p.partner)).toEqual(["PSAP", "SCARB2"]);
    const lists = await fetchStringPartnerLists("GBA1");
    expect(lists.physical?.map((p) => p.partner)).toEqual(["PSAP", "SCARB2"]);
    expect(lists.functional?.map((p) => p.partner)).toEqual(["PSAP", "SCARB2"]);
  });

  it("caches /api/json/version across cold genes (5 total GETs instead of 6)", async () => {
    let versionCalls = 0;
    let partnerCalls = 0;
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = urlOf(input);
      if (isVersionUrl(url)) {
        versionCalls++;
        return new Response(JSON.stringify([{ string_version: "12.0" }]));
      }
      partnerCalls++;
      return new Response(JSON.stringify(partnerRowsFor(url)));
    });

    const gba = await fetchStringPartnerLists("GBA1");
    const tp53 = await fetchStringPartnerLists("TP53");

    expect(versionCalls).toBe(1);
    expect(partnerCalls).toBe(4);
    expect(versionCalls + partnerCalls).toBe(5);
    expect(gba.version).toBe("12.0");
    expect(tp53.version).toBe("12.0");
  });

  it("does not cache missing, empty, whitespace-only, or HTTP 503 string_version responses", async () => {
    const versionResponses: Array<() => Response> = [
      () => new Response(JSON.stringify({})),
      () => new Response(JSON.stringify(ROWS)),
      () => new Response(JSON.stringify([{ string_version: "   " }])),
      () => new Response("Service Unavailable", { status: 503 }),
      () => new Response(JSON.stringify([{ string_version: " 12.0 " }])),
    ];
    let versionCalls = 0;
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = urlOf(input);
      if (isVersionUrl(url)) {
        const respond = versionResponses[versionCalls++];
        return respond ? respond() : new Response(JSON.stringify([{ string_version: "99.0" }]));
      }
      return new Response(JSON.stringify(partnerRowsFor(url)));
    });

    const r1 = await fetchStringPartnerLists("GBA1");
    const r2 = await fetchStringPartnerLists("TP53");
    const r3 = await fetchStringPartnerLists("BRCA1");
    const r4 = await fetchStringPartnerLists("EGFR");
    const r5 = await fetchStringPartnerLists("PAH");
    const r6 = await fetchStringPartnerLists("FGFR3");

    expect([r1.version, r2.version, r3.version, r4.version]).toEqual([null, null, null, null]);
    expect(r5.version).toBe("12.0");
    expect(r6.version).toBe("12.0");
    expect(versionCalls).toBe(5);
  });

  it("coalesces concurrent cold fetchStringPartnerLists calls into 3 HTTP GETs instead of 6", async () => {
    const requests: RecordedRequest[] = [];
    recordPendingFetch(requests);

    const pending = Promise.all([
      fetchStringPartnerLists("GBA1"),
      fetchStringPartnerLists("GBA1"),
    ]);
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    for (const req of requests) resolveRecorded(req, "12.0");

    const [first, second] = await pending;
    expect(requests).toHaveLength(3);
    expect(requests.filter((r) => isVersionUrl(r.url))).toHaveLength(1);
    expect(requests.filter((r) => !isVersionUrl(r.url))).toHaveLength(2);
    expect(first.physical?.map((p) => p.partner)).toEqual(["PSAP", "SCARB2"]);
    expect(first.functional?.map((p) => p.partner)).toEqual(["PSAP", "SCARB2"]);
    expect(first.version).toBe("12.0");
    expect(second).toEqual(first);
  });

  it("keeps shared upstream signals un-aborted when one of two concurrent callers aborts", async () => {
    const requests: RecordedRequest[] = [];
    recordPendingFetch(requests);

    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    const pA = fetchStringPartnerLists("GBA1", { signal: ctrlA.signal });
    const pB = fetchStringPartnerLists("GBA1", { signal: ctrlB.signal });

    await vi.waitFor(() => expect(requests).toHaveLength(3));
    ctrlA.abort();

    await expect(pA).rejects.toMatchObject({ name: "AbortError" });
    expect(requests.every((r) => r.signal?.aborted === false)).toBe(true);

    for (const req of requests) resolveRecorded(req, "12.0");
    const resB = await pB;
    expect(resB.physical?.map((p) => p.partner)).toEqual(["PSAP", "SCARB2"]);
    expect(resB.functional?.map((p) => p.partner)).toEqual(["PSAP", "SCARB2"]);
    expect(resB.version).toBe("12.0");
  });

  it("aborts upstream signals immediately for a sole caller while isolating a shared cross-gene version flight", async () => {
    const soleRequests: RecordedRequest[] = [];
    const fetchSpy = recordPendingFetch(soleRequests);

    const soleCtrl = new AbortController();
    const pSole = fetchStringPartnerLists("GBA1", { signal: soleCtrl.signal });
    await vi.waitFor(() => expect(soleRequests).toHaveLength(3));
    soleCtrl.abort();

    await expect(pSole).rejects.toMatchObject({ name: "AbortError" });
    expect(soleRequests.every((r) => r.signal?.aborted === true)).toBe(true);

    fetchSpy.mockRestore();
    clearAllCaches(true);

    const sharedRequests: RecordedRequest[] = [];
    recordPendingFetch(sharedRequests);

    const ctrl1 = new AbortController();
    const ctrl2 = new AbortController();
    const p1 = fetchStringPartnerLists("TP53", { signal: ctrl1.signal });
    const p2 = fetchStringPartnerLists("BRCA1", { signal: ctrl2.signal });

    await vi.waitFor(() => expect(sharedRequests).toHaveLength(5));
    ctrl1.abort();

    await expect(p1).rejects.toMatchObject({ name: "AbortError" });
    const tp53Reqs = sharedRequests.filter((r) => r.url.includes("identifiers=TP53"));
    const brca1Reqs = sharedRequests.filter((r) => r.url.includes("identifiers=BRCA1"));
    const versionReqs = sharedRequests.filter((r) => isVersionUrl(r.url));
    expect(tp53Reqs).toHaveLength(2);
    expect(brca1Reqs).toHaveLength(2);
    expect(versionReqs).toHaveLength(1);
    expect(tp53Reqs.every((r) => r.signal?.aborted === true)).toBe(true);
    expect(brca1Reqs.every((r) => r.signal?.aborted === false)).toBe(true);
    expect(versionReqs[0]?.signal?.aborted).toBe(false);

    for (const req of [...brca1Reqs, ...versionReqs]) resolveRecorded(req, "12.0");
    const res2 = await p2;
    expect(res2.physical?.map((p) => p.partner)).toEqual(["MDM2"]);
    expect(res2.version).toBe("12.0");
  });

  it("clears partnerListCache, stringVersionCache, and in-flight maps on clearAllCaches() and epoch-fences pre-clear fetches", async () => {
    let warmFetchCalls = 0;
    let fetchSpy = vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      warmFetchCalls++;
      const url = urlOf(input);
      if (isVersionUrl(url)) {
        return new Response(JSON.stringify([{ string_version: "12.0" }]));
      }
      return new Response(JSON.stringify(partnerRowsFor(url)));
    });

    await fetchStringPartnerLists("GBA1");
    expect(warmFetchCalls).toBe(3);

    clearAllCaches();
    await fetchStringPartnerLists("GBA1");
    expect(warmFetchCalls).toBe(6);

    fetchSpy.mockRestore();
    clearAllCaches();

    const preClearRequests: RecordedRequest[] = [];
    fetchSpy = recordPendingFetch(preClearRequests);
    const preClear = fetchStringPartnerLists("EGFR");
    await vi.waitFor(() => expect(preClearRequests).toHaveLength(3));

    clearAllCaches();
    for (const req of preClearRequests) resolveRecorded(req, "11.5");
    expect((await preClear).version).toBe("11.5");

    fetchSpy.mockRestore();
    let postClearCalls = 0;
    fetchSpy = vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      postClearCalls++;
      const url = urlOf(input);
      if (isVersionUrl(url)) {
        return new Response(JSON.stringify([{ string_version: "12.0" }]));
      }
      return new Response(JSON.stringify(partnerRowsFor(url)));
    });

    const postClear = await fetchStringPartnerLists("EGFR");
    expect(postClearCalls).toBe(3);
    expect(postClear.version).toBe("12.0");

    fetchSpy.mockRestore();
    clearAllCaches();

    const flightRequests: RecordedRequest[] = [];
    recordPendingFetch(flightRequests);
    const inFlight1 = fetchStringPartnerLists("PAH");
    await vi.waitFor(() => expect(flightRequests).toHaveLength(3));

    clearAllCaches();
    const inFlight2 = fetchStringPartnerLists("PAH");
    // The per-host semaphore allows 5 concurrent sockets to string-db.org, so inFlight2 opens 2 new GETs
    // immediately (proving the flight maps were cleared) and sends its 3rd once inFlight1 frees a slot.
    await vi.waitFor(() => expect(flightRequests).toHaveLength(5));

    for (const req of flightRequests.slice(0, 3)) resolveRecorded(req, "11.5");
    await vi.waitFor(() => expect(flightRequests).toHaveLength(6));
    for (const req of flightRequests.slice(3)) resolveRecorded(req, "12.0");

    const [res1, res2] = await Promise.all([inFlight1, inFlight2]);
    expect(res1.version).toBe("11.5");
    expect(res2.version).toBe("12.0");
  });

  it("lets a short-deadline leader expire without capping or aborting the shared flight for a longer-deadline follower", async () => {
    vi.useFakeTimers();
    const requests: RecordedRequest[] = [];
    recordPendingFetch(requests);

    const now = Date.now();
    let leaderSettled = false;
    const pLeader = fetchStringPartnerLists("GBA1", { deadlineAt: now + 50 }).then((res) => {
      leaderSettled = true;
      return res;
    });
    const pFollower = fetchStringPartnerLists("GBA1", { deadlineAt: now + 5000 });

    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toHaveLength(3);

    // Leader's own deadline expires at 50ms: leader must settle immediately while upstream stays alive.
    await vi.advanceTimersByTimeAsync(50);
    expect(leaderSettled).toBe(true);
    const leaderRes = await pLeader;
    expect(leaderRes).toEqual({
      physical: null,
      functional: null,
      version: null,
      limit: 500,
      minScore: 0.15,
    });
    expect(requests.every((r) => r.signal?.aborted === false)).toBe(true);

    // Advance past fetchWithRetry's 500ms floor to prove leader's deadlineAt did not cap upstream fetches.
    await vi.advanceTimersByTimeAsync(600);
    expect(requests).toHaveLength(3);
    expect(requests.every((r) => r.signal?.aborted === false)).toBe(true);

    for (const req of requests) resolveRecorded(req, "12.0");
    const followerRes = await pFollower;
    expect(requests).toHaveLength(3);
    expect(followerRes.physical?.map((p) => p.partner)).toEqual(["PSAP", "SCARB2"]);
    expect(followerRes.functional?.map((p) => p.partner)).toEqual(["PSAP", "SCARB2"]);
    expect(followerRes.version).toBe("12.0");
  });

  it("aborts upstream only when the last coalesced waiter expires, and isolates shared version flights across genes", async () => {
    vi.useFakeTimers();
    const requests: RecordedRequest[] = [];
    const fetchSpy = recordPendingFetch(requests);

    // Already-expired deadline starts zero upstream requests.
    const expired = await fetchStringPartnerLists("GBA1", { deadlineAt: Date.now() - 1 });
    expect(expired).toEqual({
      physical: null,
      functional: null,
      version: null,
      limit: 500,
      minScore: 0.15,
    });
    expect(requests).toHaveLength(0);

    // Two waiters on the same gene: upstream stays alive when the first expires, aborts when the last expires.
    const now = Date.now();
    const pShort = fetchStringPartnerLists("GBA1", { deadlineAt: now + 50 });
    const pMedium = fetchStringPartnerLists("GBA1", { deadlineAt: now + 150 });
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toHaveLength(3);

    await vi.advanceTimersByTimeAsync(50);
    expect(await pShort).toMatchObject({ physical: null, functional: null, version: null });
    expect(requests.every((r) => r.signal?.aborted === false)).toBe(true);

    await vi.advanceTimersByTimeAsync(100);
    expect(await pMedium).toMatchObject({ physical: null, functional: null, version: null });
    expect(requests.every((r) => r.signal?.aborted === true)).toBe(true);

    fetchSpy.mockRestore();
    clearAllCaches(true);

    // Cross-gene: short-deadline leader on TP53 expires without capping or aborting the shared version flight for BRCA1.
    const crossRequests: RecordedRequest[] = [];
    recordPendingFetch(crossRequests);
    const t0 = Date.now();
    const pTp53 = fetchStringPartnerLists("TP53", { deadlineAt: t0 + 50 });
    const pBrca1 = fetchStringPartnerLists("BRCA1", { deadlineAt: t0 + 5000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(crossRequests).toHaveLength(5);

    await vi.advanceTimersByTimeAsync(50);
    expect(await pTp53).toMatchObject({ physical: null, functional: null, version: null });

    const tp53Reqs = crossRequests.filter((r) => r.url.includes("identifiers=TP53"));
    const brca1Reqs = crossRequests.filter((r) => r.url.includes("identifiers=BRCA1"));
    const versionReqs = crossRequests.filter((r) => isVersionUrl(r.url));
    expect(tp53Reqs).toHaveLength(2);
    expect(brca1Reqs).toHaveLength(2);
    expect(versionReqs).toHaveLength(1);
    expect(tp53Reqs.every((r) => r.signal?.aborted === true)).toBe(true);
    expect(brca1Reqs.every((r) => r.signal?.aborted === false)).toBe(true);
    expect(versionReqs[0]?.signal?.aborted).toBe(false);

    // Advance past 500ms floor to confirm shared version fetch was not capped by TP53's 50ms deadline.
    await vi.advanceTimersByTimeAsync(600);
    expect(brca1Reqs.every((r) => r.signal?.aborted === false)).toBe(true);
    expect(versionReqs[0]?.signal?.aborted).toBe(false);

    for (const req of [...brca1Reqs, ...versionReqs]) resolveRecorded(req, "12.0");
    const brca1Res = await pBrca1;
    expect(crossRequests).toHaveLength(5);
    expect(brca1Res.physical?.map((p) => p.partner)).toEqual(["MDM2"]);
    expect(brca1Res.version).toBe("12.0");
  });
});
