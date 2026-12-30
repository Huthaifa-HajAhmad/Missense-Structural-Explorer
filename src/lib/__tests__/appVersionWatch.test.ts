import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appVersionWatch,
  createVersionWatch,
  getCachedAppVersion,
  readAppVersion,
  REJECTED_CHECK_GAP_MS,
} from "../appVersionWatch";

/**
 * A page keeps running the code it loaded until it is reloaded, so after a deploy it can talk to a
 * server that expects something else. The watch compares the server's revision now with the revision
 * the page first saw, and says when they differ.
 */
function watchWith(readings: Array<string | null | undefined>) {
  let clock = 0;
  let i = 0;
  const watch = createVersionWatch(async () => readings[Math.min(i++, readings.length - 1)], () => clock);
  return { watch, reads: () => i, advance: (ms: number) => { clock += ms; } };
}

describe("version watch", () => {
  it("treats the first reading as the version this page loaded with", async () => {
    const { watch } = watchWith(["aaa"]);
    await watch.check();
    expect(watch.isStale()).toBe(false);
  });

  it("stays quiet while the server's version is unchanged", async () => {
    const { watch } = watchWith(["aaa", "aaa", "aaa"]);
    await watch.check();
    await watch.check();
    await watch.check();
    expect(watch.isStale()).toBe(false);
  });

  it("says the page is out of date once the server's version differs, and tells subscribers once", async () => {
    const { watch } = watchWith(["aaa", "bbb", "ccc"]);
    const seen: boolean[] = [];
    watch.subscribe(stale => seen.push(stale));
    await watch.check();
    await watch.check();
    await watch.check();
    expect(watch.isStale()).toBe(true);
    expect(seen).toEqual([true]);
  });

  it("never says out of date when the server reports no version (a development server)", async () => {
    const { watch } = watchWith([null, null]);
    await watch.check();
    await watch.check();
    expect(watch.isStale()).toBe(false);
  });

  it("ignores a failed reading and keeps the version the page loaded with", async () => {
    const { watch } = watchWith(["aaa", undefined, "aaa"]);
    await watch.check();
    await watch.check();
    await watch.check();
    expect(watch.isStale()).toBe(false);
  });

  it("does not take a failed first reading as the loaded version", async () => {
    const { watch } = watchWith([undefined, "aaa", "bbb"]);
    await watch.check();
    await watch.check();
    expect(watch.isStale()).toBe(false);
    await watch.check();
    expect(watch.isStale()).toBe(true);
  });

  it("checks after a request the server refused as malformed, at most once per gap", async () => {
    const { watch, reads } = watchWith(["aaa", "bbb"]);
    await watch.check();
    watch.noteRejectedRequest(400);
    watch.noteRejectedRequest(422);
    await Promise.resolve();
    await Promise.resolve();
    expect(reads()).toBe(2);
    expect(watch.isStale()).toBe(true);

    const second = watchWith(["aaa", "aaa", "aaa"]);
    await second.watch.check();
    second.watch.noteRejectedRequest(400);
    await Promise.resolve();
    await Promise.resolve();
    expect(second.reads()).toBe(2);
    second.advance(REJECTED_CHECK_GAP_MS - 1);
    second.watch.noteRejectedRequest(400);
    await Promise.resolve();
    expect(second.reads()).toBe(2);
    second.advance(2);
    second.watch.noteRejectedRequest(400);
    await Promise.resolve();
    await Promise.resolve();
    expect(second.reads()).toBe(3);
  });

  it("does not check after other statuses: a missing resource or a server fault is not a version problem", async () => {
    const { watch, reads } = watchWith(["aaa", "bbb"]);
    await watch.check();
    for (const status of [200, 401, 403, 404, 429, 500, 503]) watch.noteRejectedRequest(status);
    await Promise.resolve();
    expect(reads()).toBe(1);
  });
});

describe("shared /api/v1/version payload", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("writes through from appVersionWatch.check() to getCachedAppVersion() and readAppVersion()", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ version: "1.0.0", env: "production", commit: "commit-initial" }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    expect(getCachedAppVersion()).toBeNull();
    await appVersionWatch.check();

    expect(getCachedAppVersion()).toEqual({ version: "1.0.0", env: "production" });
    expect(await readAppVersion()).toEqual({ version: "1.0.0", env: "production" });
    expect(appVersionWatch.isStale()).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/version", { cache: "no-store" });
  });

  it("coalesces concurrent startup appVersionWatch.check() and readAppVersion() calls", async () => {
    let resolveResponse!: (value: {
      ok: boolean;
      status: number;
      json: () => Promise<{ version: string; env: string; commit: string }>;
    }) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<{
          ok: boolean;
          status: number;
          json: () => Promise<{ version: string; env: string; commit: string }>;
        }>((resolve) => {
          resolveResponse = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    expect(getCachedAppVersion()).toBeNull();
    const checkTask = appVersionWatch.check();
    const versionTask = readAppVersion();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveResponse({
      ok: true,
      status: 200,
      json: async () => ({ version: "1.0.0", env: "production", commit: "commit-initial" }),
    });
    const [, version] = await Promise.all([checkTask, versionTask]);

    expect(version).toEqual({ version: "1.0.0", env: "production" });
    expect(getCachedAppVersion()).toEqual({ version: "1.0.0", env: "production" });
    expect(appVersionWatch.isStale()).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not cache HTTP 502, network errors, 200 {}, or empty versions, and recovers on the same fetch", async () => {
    const outcomes: Array<
      () => Promise<{ ok: boolean; status: number; json: () => Promise<Record<string, unknown>> }>
    > = [
      async () => ({ ok: false, status: 502, json: async () => ({}) }),
      async () => Promise.reject(new Error("offline")),
      async () => ({ ok: true, status: 200, json: async () => ({}) }),
      async () => ({ ok: true, status: 200, json: async () => ({ version: "", env: "production" }) }),
      async () => ({ ok: true, status: 200, json: async () => ({ version: "1.0.2", env: "staging" }) }),
    ];
    let index = 0;
    const fetchMock = vi.fn(() => {
      const next = outcomes[Math.min(index++, outcomes.length - 1)];
      return next();
    });
    vi.stubGlobal("fetch", fetchMock);

    for (let i = 0; i < 4; i += 1) {
      expect(await readAppVersion()).toBe("unavailable");
      expect(getCachedAppVersion()).toBeNull();
    }

    expect(await readAppVersion()).toEqual({ version: "1.0.2", env: "staging" });
    expect(getCachedAppVersion()).toEqual({ version: "1.0.2", env: "staging" });
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("re-polls /api/v1/version on subsequent checks to detect a deploy and writes through the new version", async () => {
    let payload = { version: "1.0.0", env: "production", commit: "commit-initial" };
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => payload,
    }));
    vi.stubGlobal("fetch", fetchMock);

    await appVersionWatch.check();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(appVersionWatch.isStale()).toBe(false);
    expect(getCachedAppVersion()).toEqual({ version: "1.0.0", env: "production" });

    payload = { version: "1.1.0", env: "production", commit: "commit-deployed" };
    await appVersionWatch.check();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(appVersionWatch.isStale()).toBe(true);
    expect(getCachedAppVersion()).toEqual({ version: "1.1.0", env: "production" });
    expect(await readAppVersion()).toEqual({ version: "1.1.0", env: "production" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
