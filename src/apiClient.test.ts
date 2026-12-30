// @vitest-environment jsdom
import React from "react";
import { renderHook } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { extractErrorMessage, useApiClient } from "./apiClient";
import { SettingsProvider } from "./context/SettingsContext";
import { clearInvalidApiKey, getAuthLapse, subscribeAuthLapse, subscribeCredentialUse, subscribeStaleData, type AuthLapse } from "./api/authSession";
import { CREDENTIALS_HEADER, encodeCredentialUse } from "./shared/credentials";
import { STALE_DATA_HEADER, encodeStaleData } from "./shared/providerLimits";

describe("extractErrorMessage Unit Tests", () => {
  it("extracts nested error.message from standardized backend JSON error", async () => {
    const res = new Response(
      JSON.stringify({
        error: {
          code: "BAD_GATEWAY",
          message: "Sequence length (875 aa) exceeds the public ESM Atlas limit of 400 aa. De novo folding for proteins > 400 aa requires an EvolutionaryScale/Biohub API token."
        }
      }),
      {
        status: 502,
        headers: { "Content-Type": "application/json" }
      }
    );

    const msg = await extractErrorMessage(res, "Failed to run ESMFold");
    expect(msg).toBe("Sequence length (875 aa) exceeds the public ESM Atlas limit of 400 aa. De novo folding for proteins > 400 aa requires an EvolutionaryScale/Biohub API token.");
  });

  it("extracts top-level message field", async () => {
    const res = new Response(
      JSON.stringify({ message: "Sidecar model weight download timed out." }),
      {
        status: 504,
        headers: { "Content-Type": "application/json" }
      }
    );

    const msg = await extractErrorMessage(res, "Failed to run ESMFold");
    expect(msg).toBe("Sidecar model weight download timed out.");
  });

  it("extracts detail field from FastAPI style JSON", async () => {
    const res = new Response(
      JSON.stringify({ detail: "Unprocessable entity in coordinate file." }),
      {
        status: 422,
        headers: { "Content-Type": "application/json" }
      }
    );

    const msg = await extractErrorMessage(res, "Failed to align structures");
    expect(msg).toBe("Unprocessable entity in coordinate file.");
  });

  it("extracts string error field", async () => {
    const res = new Response(
      JSON.stringify({ error: "Invalid amino acid residue." }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" }
      }
    );

    const msg = await extractErrorMessage(res, "Failed to translate variant");
    expect(msg).toBe("Invalid amino acid residue.");
  });

  it("extracts plain text response without JSON parsing crash", async () => {
    const res = new Response("upstream connect error or disconnect/reset before headers", {
      status: 503,
      headers: { "Content-Type": "text/plain" }
    });

    const msg = await extractErrorMessage(res, "Failed to run ESMFold");
    expect(msg).toBe("upstream connect error or disconnect/reset before headers");
  });

  it("provides clean HTTP status fallback without trailing colon when body is empty", async () => {
    const res = new Response("", {
      status: 502,
      statusText: ""
    });

    const msg = await extractErrorMessage(res, "Failed to run ESMFold");
    expect(msg).toBe("Failed to run ESMFold (HTTP 502)");
    expect(msg).not.toContain("Failed to run ESMFold:");
  });
});

describe("useApiClient getSidecarHealth", () => {
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(SettingsProvider, null, children);

  beforeEach(() => {
    vi.restoreAllMocks();
    sessionStorage.clear();
    clearInvalidApiKey();
  });

  it("calls /api/v1/sidecar-health and parses successful response", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        reachable: true,
        baseUrl: "http://127.0.0.1:8000",
        latencyMs: 42,
        status: "healthy",
        modelLoaded: true,
        activeModels: 2
      })
    });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useApiClient(), { wrapper });
    const health = await result.current.apiClient.getSidecarHealth();

    // The 5s budget is enforced INSIDE fetchWithRetry (per-attempt timer + abort signal), so it
    // must NOT be forwarded into RequestInit — the previous assertion pinned exactly that leak.
    const sidecarCall = fetchMock.mock.calls.find(([url]) => url === "/api/v1/sidecar-health");
    expect(sidecarCall).toBeDefined();
    const init = sidecarCall![1] as RequestInit;
    expect(init).toBeDefined();
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init).not.toHaveProperty("timeout");
    expect(init).not.toHaveProperty("deadlineAt");
    expect(health.reachable).toBe(true);
    expect(health.status).toBe("healthy");
    expect(health.modelLoaded).toBe(true);
    expect(health.activeModels).toBe(2);
    expect(health.latencyMs).toBe(42);
  });

  it("returns reachable false with HTTP status on non-ok responses", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      headers: new Headers({ "content-type": "text/plain" }),
      json: async () => { throw new Error("not json"); },
      text: async () => "Service Unavailable"
    });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useApiClient(), { wrapper });
    const health = await result.current.apiClient.getSidecarHealth();

    expect(health.reachable).toBe(false);
    expect(health.error).toBe("Health check failed with HTTP 503");
  });
});

describe("useApiClient Domain Methods & Delegation", () => {
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(SettingsProvider, null, children);

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("findPocket delegates targetIndex and mutIndex parameters to detectPocket", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => ({
        pocketResidues: [],
        pocketScore: 0.88,
        pocketVolume: 450,
        likelyCofactor: "HEME",
        pocketDistance: 3.5,
        status: "success"
      })
    });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useApiClient(), { wrapper });
    const pocket = await result.current.apiClient.findPocket({
      pdbText: "ATOM...",
      mutIndex: 42,
      targetChain: "A"
    });

    expect(pocket.status).toBe("success");
    expect(pocket.pocketScore).toBe(0.88);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/pocket-finder",
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining('"targetIndex":42')
      })
    );
  });

  it("fetchWithAuth attaches and removes signal abort listeners cleanly without leaking", async () => {
    // A NEW Response per call: `mockResolvedValue` would hand every request the same body, and
    // reading it once (which this test now must do) exhausts the stream.
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({ ok: true })))
    );
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useApiClient(), { wrapper });
    const controller = new AbortController();
    const addSpy = vi.spyOn(controller.signal, "addEventListener");
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");

    const res = await result.current.fetchWithAuth("/api/v1/test-signal", {
      timeout: 5000,
      signal: controller.signal
    });

    // The listener is released when the BODY settles, not when the response object appears —
    // that is what keeps `timeout` covering the body read (see the stall test below).
    await res.text();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(addSpy).toHaveBeenCalledWith("abort", expect.any(Function), { once: true });
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it("bounds the BODY read too, so a header-then-stall response cannot hang the call", async () => {
    // A real fetch ties the body stream to its signal; this mock reproduces that, then stalls.
    const fetchMock = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener("abort", () =>
            controller.error((init.signal as AbortSignal).reason ?? new Error("aborted"))
          );
        },
      });
      return Promise.resolve(new Response(body, { status: 200 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useApiClient(), { wrapper });
    const res = await result.current.fetchWithAuth("/api/v1/stall", { timeout: 120 });

    // Headers were fine; the stall bound must still fire during the body read.
    expect(res.ok).toBe(true);
    await expect(res.text()).rejects.toThrow(/stalled|timed out|abort/i);
  });

  it("does NOT cap a progressing body: a stream outliving the timeout keeps working", async () => {
    // The reviewer's counterexample: /analyze-variant/stream drips chunks for far longer than one
    // timeout, so bounding the whole response broke it. The bound must be per-CHUNK.
    const fetchMock = vi.fn().mockImplementation(() => {
      let timer: any = null;
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          timer = setInterval(() => {
            controller.enqueue(new TextEncoder().encode("x"));
            if (++sent === 5) {
              clearInterval(timer);
              controller.close();
            }
          }, 40);
        },
        cancel() {
          clearInterval(timer);
        },
      });
      return Promise.resolve(new Response(body, { status: 200 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useApiClient(), { wrapper });
    const startedAt = Date.now();
    // 5 chunks at 40ms ≈ 200ms of streaming under a 60ms per-chunk stall bound.
    const res = await result.current.fetchWithAuth("/api/v1/stream", { timeout: 60 });
    await expect(res.text()).resolves.toBe("xxxxx");
    expect(Date.now() - startedAt).toBeGreaterThan(60);
  });

  it("does not attach internal auth tokens to protocol-relative URLs", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true })));
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useApiClient(), { wrapper });
    await result.current.fetchWithAuth("//attacker.com/api/probe");

    const calledHeaders = fetchMock.mock.calls[0][1]?.headers || {};
    expect(calledHeaders["Authorization"]).toBeUndefined();
    expect(calledHeaders["X-Gemini-Session-ID"]).toBeUndefined();
  });

  it("loads public context without renewing an expired Gemini session", async () => {
    sessionStorage.setItem("missenseTransientCredentials", JSON.stringify({
      geminiApiKey: "AIzaSyTestKey123", geminiSessionId: "expired", geminiSessionExpiresAt: 1
    }));
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}'));
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useApiClient(), { wrapper });
    await result.current.fetchWithAuth("/api/v1/evidence-context/RGS9/expression");
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/v1/evidence-context/RGS9/expression")).toHaveLength(1);
    expect(fetchMock.mock.calls.some(([url]) => url === "/api/v1/session/keys" || url === "/api/v1/session/refresh")).toBe(false);
  });
  it("auto-renews expired session and immediately attaches X-Gemini-Session-ID to outgoing request", async () => {
    sessionStorage.setItem(
      "missenseTransientCredentials",
      JSON.stringify({
        geminiApiKey: "AIzaSyTestKey123",
        geminiSessionId: "old-expired-token",
        geminiSessionExpiresAt: Date.now() - 60000 // expired 1 minute ago
      })
    );

    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url === "/api/v1/session/keys") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              sessionId: "fresh-renewed-session-token",
              expiresAt: Date.now() + 15 * 60 * 1000
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({ analysis: "Valid analysis", insights: {} }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useApiClient(), { wrapper });

    await result.current.fetchWithAuth("/api/v1/analyze-variant-narrative", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ gene: "GZF1", variant: "p.Arg591Trp" })
    });

    // Should call /api/v1/session/keys to renew
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/session/keys",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ apiKey: "AIzaSyTestKey123" })
      })
    );

    // The actual narrative request MUST contain the fresh session token
    const narrativeCall = fetchMock.mock.calls.find((call: any[]) =>
      call[0] === "/api/v1/analyze-variant-narrative"
    );
    expect(narrativeCall).toBeDefined();
    const narrativeHeaders = narrativeCall?.[1]?.headers || {};
    expect(narrativeHeaders["X-Gemini-Session-ID"]).toBe("fresh-renewed-session-token");
  });

  it("deduplicates concurrent proactive refresh calls within 60s of token expiry", async () => {
    const expiresSoon = Date.now() + 30000; // 30s to expiry (< 60s)
    sessionStorage.setItem(
      "missenseTransientCredentials",
      JSON.stringify({
        geminiApiKey: "AIzaSyTestKey123",
        geminiSessionId: "expiring-session-token",
        geminiSessionExpiresAt: expiresSoon
      })
    );

    let refreshCallCount = 0;
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url === "/api/v1/session/refresh") {
        refreshCallCount++;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              sessionId: "deduped-refreshed-token",
              expiresAt: Date.now() + 15 * 60 * 1000
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({ analysis: "Analysis OK", insights: {} }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useApiClient(), { wrapper });

    // Fire 3 concurrent requests while token is near expiry
    await Promise.all([
      result.current.fetchWithAuth("/api/v1/analyze-variant-narrative"),
      result.current.fetchWithAuth("/api/v1/analyze-variant-narrative"),
      result.current.fetchWithAuth("/api/v1/analyze-variant-narrative")
    ]);

    // Proactive refresh must only be called ONCE despite 3 concurrent requests
    expect(refreshCallCount).toBe(1);
  });

  it("clearInvalidApiKey unblocks auto-authentication after a 403 rejection", async () => {
    sessionStorage.setItem(
      "missenseTransientCredentials",
      JSON.stringify({
        geminiApiKey: "RejectedKey123",
        geminiSessionId: "",
        geminiSessionExpiresAt: 0
      })
    );

    let sessionCalls = 0;
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url === "/api/v1/session/keys") {
        sessionCalls++;
        if (sessionCalls === 1) {
          return Promise.resolve(new Response(JSON.stringify({ error: "Invalid key" }), { status: 403 }));
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({ sessionId: "unblocked-session", expiresAt: Date.now() + 900000 }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        );
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useApiClient(), { wrapper });

    // First request triggers 403 and blacklists key
    await result.current.fetchWithAuth("/api/v1/analyze-variant-narrative");
    expect(sessionCalls).toBe(1);

    // Second request skipped because key is in invalidApiKeys
    await result.current.fetchWithAuth("/api/v1/analyze-variant-narrative");
    expect(sessionCalls).toBe(1);

    // User edits or relinks key, which clears blacklist
    clearInvalidApiKey("RejectedKey123");

    // Third request can now re-authenticate
    await result.current.fetchWithAuth("/api/v1/analyze-variant-narrative");
    expect(sessionCalls).toBe(2);
  });

  it("re-authenticates and retries on 401 for relative endpoints when appApiToken is unset", async () => {
    sessionStorage.setItem(
      "missenseTransientCredentials",
      JSON.stringify({
        geminiApiKey: "AIzaSyKey401",
        geminiSessionId: "expired-on-server",
        geminiSessionExpiresAt: Date.now() + 600000
      })
    );

    let attempt = 0;
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url === "/api/v1/session/keys") {
        return Promise.resolve(
          new Response(
            JSON.stringify({ sessionId: "recovered-session", expiresAt: Date.now() + 900000 }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        );
      }
      if (url === "/api/v1/custom-endpoint") {
        attempt++;
        if (attempt === 1) {
          return Promise.resolve(new Response("Unauthorized", { status: 401 }));
        }
        return Promise.resolve(new Response(JSON.stringify({ success: true }), { status: 200 }));
      }
      return Promise.resolve(new Response("{}", { status: 200 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useApiClient(), { wrapper });
    const res = await result.current.fetchWithAuth("/api/v1/custom-endpoint");
    expect(res.status).toBe(200);
    expect(attempt).toBe(2);
  });

  it("normalizes options.headers when passed as a Headers instance", async () => {
    sessionStorage.setItem(
      "missenseTransientCredentials",
      JSON.stringify({
        geminiApiKey: "AIzaSyKeyHeader",
        geminiSessionId: "valid-session",
        geminiSessionExpiresAt: Date.now() + 600000
      })
    );

    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true })));
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useApiClient(), { wrapper });
    const customHeaders = new Headers();
    customHeaders.set("X-Custom-Client", "UnitTester");

    await result.current.fetchWithAuth("/api/v1/analyze-variant-narrative", {
      headers: customHeaders
    });

    const narrativeCall = fetchMock.mock.calls.find((call: any[]) =>
      call[0] === "/api/v1/analyze-variant-narrative"
    );
    expect(narrativeCall).toBeDefined();
    const calledHeaders = narrativeCall?.[1]?.headers || {};
    expect(calledHeaders["x-custom-client"]).toBe("UnitTester");
    expect(calledHeaders["X-Gemini-Session-ID"]).toBe("valid-session");
  });

  it("records a terminal 401 as an auth lapse and clears it when authorization recovers", async () => {
    expect(getAuthLapse()).toBeNull();
    sessionStorage.setItem(
      "missenseTransientCredentials",
      JSON.stringify({
        geminiApiKey: "AIzaSyKeyLapse"
      })
    );

    let attempt = 0;
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url === "/api/v1/session/keys") {
        // The re-auth handshake refuses the stored key: the terminal 401 path.
        return Promise.resolve(new Response("Unauthorized", { status: 401 }));
      }
      if (url === "/api/v1/remote-submissions/abcdefab-1234-4cde-8abc-abcdefabcdef") {
        attempt++;
        return Promise.resolve(
          attempt < 3
            ? new Response(
                JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Unauthorized: Invalid or missing API token." } }),
                { status: 401, headers: { "Content-Type": "application/json" } }
              )
            : new Response(JSON.stringify({ settled: false }), {
                status: 200,
                headers: { "Content-Type": "application/json" }
              })
        );
      }
      return Promise.resolve(new Response("{}", { status: 200 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const events: (AuthLapse | null)[] = [];
    const unsubscribe = subscribeAuthLapse(lapse => events.push(lapse));

    try {
      const { result } = renderHook(() => useApiClient(), { wrapper });

      const refused = await result.current.fetchWithAuth(
        "/api/v1/remote-submissions/abcdefab-1234-4cde-8abc-abcdefabcdef"
      );
      expect(refused.status).toBe(401);
      expect(getAuthLapse()?.url).toBe("/api/v1/remote-submissions/abcdefab-1234-4cde-8abc-abcdefabcdef");
      expect(getAuthLapse()?.status).toBe(401);

      // A second refusal for the same route is deduplicated — long-poll retries must not tick
      // the panel — and a later authorized relative call clears the lapse.
      await result.current.fetchWithAuth("/api/v1/remote-submissions/abcdefab-1234-4cde-8abc-abcdefabcdef");
      await result.current.fetchWithAuth("/api/v1/remote-submissions/abcdefab-1234-4cde-8abc-abcdefabcdef");
      expect(getAuthLapse()).toBeNull();

      expect(events).toHaveLength(2);
      expect(events[0]?.url).toBe("/api/v1/remote-submissions/abcdefab-1234-4cde-8abc-abcdefabcdef");
      expect(events[1]).toBeNull();
    } finally {
      unsubscribe();
    }
  });
});

describe("fetchWithAuth: X-MSE-Stale (WP-I2)", () => {
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(SettingsProvider, null, children);
  const header = encodeStaleData([{ data: "UniProt FASTA", provider: "UniProt", ageSec: 7200 }]);

  it("publishes the notes of a same-origin response, success or refusal, and survives a throwing listener", async () => {
    let calls = 0;
    const fetchMock = vi.fn((url: string) => {
      const status = String(url).includes("gene-context") && ++calls > 1 ? 404 : 200;
      return Promise.resolve(new Response("{}", { status, headers: { [STALE_DATA_HEADER]: header } }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const seen: unknown[] = [];
    const offThrowing = subscribeStaleData(() => {
      throw new Error("listener bug");
    });
    const off = subscribeStaleData(r => seen.push(r.notes));
    try {
      const { result } = renderHook(() => useApiClient(), { wrapper });
      expect((await result.current.fetchWithAuth("/api/v1/gene-context")).status).toBe(200);
      expect((await result.current.fetchWithAuth("/api/v1/gene-context")).status).toBe(404);
      expect(seen.length).toBeGreaterThanOrEqual(2);
      expect(seen[0]).toEqual([{ data: "UniProt FASTA", provider: "UniProt", ageSec: 7200 }]);
    } finally {
      off();
      offThrowing();
      vi.unstubAllGlobals();
    }
  });

  it("publishes X-MSE-Credentials from a same-origin response (WP-I4)", async () => {
    const value = encodeCredentialUse([{ kind: "japanfold", source: "team" }]);
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response("{}", { status: 200, headers: { [CREDENTIALS_HEADER]: value } }))));
    const seen: unknown[] = [];
    const off = subscribeCredentialUse(r => seen.push(r.uses));
    try {
      const { result } = renderHook(() => useApiClient(), { wrapper });
      await result.current.fetchWithAuth("/api/v1/gene-context");
      expect(seen).toContainEqual([{ kind: "japanfold", source: "team" }]);
    } finally {
      off();
      vi.unstubAllGlobals();
    }
  });

  it("ignores the header on a third-party URL", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response("{}", { status: 200, headers: { [STALE_DATA_HEADER]: header } }))));
    const seen: unknown[] = [];
    const off = subscribeStaleData(r => seen.push(r.notes));
    try {
      const { result } = renderHook(() => useApiClient(), { wrapper });
      await result.current.fetchWithAuth("https://example.org/data");
      expect(seen).toEqual([]);
    } finally {
      off();
      vi.unstubAllGlobals();
    }
  });
});

describe("AlphaFold session cache & single-flight across useApiClient instances", () => {
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(SettingsProvider, null, children);
  const loadModule = (parts: string[]): Promise<Record<string, any>> =>
    import(/* @vite-ignore */ parts.join("/"));
  const atomLine = (serial: number, resSeq: number) =>
    `ATOM  ${String(serial).padStart(5, " ")}  CA  ALA A${String(resSeq).padStart(4, " ")}       1.000   1.000   1.000  1.00 90.00           C\n`;
  const makeRef = (index: number) => `sref1_${String(index).padStart(32, "0")}`;

  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    sessionStorage.clear();
    clearInvalidApiKey();
    const variantCache = await loadModule([".", "services", "pipeline", "variantCache.ts"]);
    variantCache.clearClientVariantCache();
  });

  it("coalesces concurrent AlphaFold fetches across two useApiClient hooks and re-registers structureRef on hit", async () => {
    const p00439Text = atomLine(1, 1);
    const p00439Ref = makeRef(1);
    let resolveAf!: (value: Response) => void;
    const afGate = new Promise<Response>((res) => {
      resolveAf = res;
    });
    const fetchMock = vi.fn((input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/v1/alphafold-pdb/P00439") return afGate;
      const match = /\/api\/v1\/alphafold-pdb\/P0000(\d)$/.exec(url);
      if (match) {
        const idx = Number(match[1]);
        return Promise.resolve(
          new Response(atomLine(idx + 1, idx + 1), {
            status: 200,
            headers: {
              "Content-Type": "text/plain",
              "X-Template-Source": "alphafold",
              "X-Template-StructureRef": makeRef(idx + 10),
            },
          })
        );
      }
      if (url === "/api/v1/pocket-finder") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              pocketResidues: [],
              pocketScore: 0.7,
              pocketVolume: 200,
              likelyCofactor: "",
              status: "success",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        );
      }
      return Promise.resolve(new Response("", { status: 404 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const hookA = renderHook(() => useApiClient(), { wrapper });
    const hookB = renderHook(() => useApiClient(), { wrapper });

    const pA = hookA.result.current.apiClient.getAlphaFoldPdbWithProvenance("P00439");
    const pB = hookB.result.current.apiClient.getAlphaFoldPdbWithProvenance("p00439");

    await new Promise((r) => setTimeout(r, 0));
    expect(fetchMock.mock.calls.filter(([u]) => u === "/api/v1/alphafold-pdb/P00439")).toHaveLength(1);

    resolveAf(
      new Response(p00439Text, {
        status: 200,
        headers: {
          "Content-Type": "text/plain",
          "X-Template-Source": "alphafold",
          "X-Template-StructureRef": p00439Ref,
        },
      })
    );
    const [rA, rB] = await Promise.all([pA, pB]);
    expect(rA.pdbText).toBe(p00439Text);
    expect(rB.pdbText).toBe(p00439Text);

    // Push 6 intermediate entries so structureRefRegistry evicts P00439 while the 16-entry LRU retains it.
    for (let i = 1; i <= 6; i++) {
      await hookA.result.current.apiClient.getAlphaFoldPdbWithProvenance(`P0000${i}`);
    }
    // Hit LRU from hookB; this must re-register structureRef without hitting fetch.
    await hookB.result.current.apiClient.getAlphaFoldPdbWithProvenance("P00439");
    expect(fetchMock.mock.calls.filter(([u]) => u === "/api/v1/alphafold-pdb/P00439")).toHaveLength(1);

    await hookA.result.current.apiClient.findPocket({ pdbText: p00439Text, mutIndex: 1 });
    const pocketCall = fetchMock.mock.calls.find(([u]) => u === "/api/v1/pocket-finder");
    expect(pocketCall).toBeDefined();
    const sentBody = JSON.parse(String(pocketCall![1]?.body));
    expect(sentBody.structureRef).toBe(p00439Ref);
    expect(sentBody.pdbText).toBeUndefined();
  });

  it("isolates session buckets by appApiToken and invalidates when globalThis.fetch swaps", async () => {
    const fetch1 = vi.fn((_input: RequestInfo | URL) =>
      Promise.resolve(
        new Response(atomLine(1, 1), {
          status: 200,
          headers: { "Content-Type": "text/plain", "X-Template-Source": "alphafold" },
        })
      )
    );
    vi.stubGlobal("fetch", fetch1);

    sessionStorage.setItem("missenseTransientCredentials", JSON.stringify({ appApiToken: "token-A" }));
    const hookA = renderHook(() => useApiClient(), { wrapper });
    await hookA.result.current.apiClient.getAlphaFoldPdbWithProvenance("P00439");
    await hookA.result.current.apiClient.getAlphaFoldPdbWithProvenance("P00439");

    sessionStorage.setItem("missenseTransientCredentials", JSON.stringify({ appApiToken: "token-B" }));
    const hookB = renderHook(() => useApiClient(), { wrapper });
    await hookB.result.current.apiClient.getAlphaFoldPdbWithProvenance("P00439");
    await hookB.result.current.apiClient.getAlphaFoldPdbWithProvenance("P00439");

    expect(fetch1.mock.calls.filter(([u]) => u === "/api/v1/alphafold-pdb/P00439")).toHaveLength(2);

    // Swapping globalThis.fetch must invalidate existing session buckets.
    const fetch2 = vi.fn((_input: RequestInfo | URL) =>
      Promise.resolve(
        new Response(atomLine(9, 9), {
          status: 200,
          headers: { "Content-Type": "text/plain", "X-Template-Source": "alphafold" },
        })
      )
    );
    vi.stubGlobal("fetch", fetch2);

    const refreshed = await hookB.result.current.apiClient.getAlphaFoldPdbWithProvenance("P00439");
    expect(refreshed.pdbText).toBe(atomLine(9, 9));
    expect(fetch2.mock.calls.filter(([u]) => u === "/api/v1/alphafold-pdb/P00439")).toHaveLength(1);
  });

  it("clears cached AlphaFold entries on terminal 401 auth lapse, clearClientVariantCache, and signOut even on 500", async () => {
    let afCalls = 0;
    let logoutStatus = 204;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/alphafold-pdb/P00439") {
        afCalls++;
        return Promise.resolve(
          new Response(atomLine(afCalls, afCalls), {
            status: 200,
            headers: { "Content-Type": "text/plain", "X-Template-Source": "alphafold" },
          })
        );
      }
      if (url === "/api/v1/protected-check") {
        return Promise.resolve(new Response("Unauthorized", { status: 401 }));
      }
      if (url === "/api/v1/auth/logout") {
        return Promise.resolve(
          logoutStatus === 204
            ? new Response(null, { status: 204 })
            : new Response(JSON.stringify({ error: { message: "Logout failed" } }), {
                status: logoutStatus,
                headers: { "Content-Type": "application/json" },
              })
        );
      }
      return Promise.resolve(new Response("{}", { status: 200 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const variantCache = await loadModule([".", "services", "pipeline", "variantCache.ts"]);
    const accountMod = await loadModule([".", "api", "accountApi.ts"]);
    const { result } = renderHook(() => useApiClient(), { wrapper });

    await result.current.apiClient.getAlphaFoldPdbWithProvenance("P00439");
    await result.current.apiClient.getAlphaFoldPdbWithProvenance("P00439");
    expect(afCalls).toBe(1);

    // Terminal 401 clears AlphaFold cache.
    const refused = await result.current.fetchWithAuth("/api/v1/protected-check");
    expect(refused.status).toBe(401);
    await result.current.apiClient.getAlphaFoldPdbWithProvenance("P00439");
    expect(afCalls).toBe(2);

    // clearClientVariantCache clears AlphaFold cache.
    variantCache.clearClientVariantCache();
    await result.current.apiClient.getAlphaFoldPdbWithProvenance("P00439");
    expect(afCalls).toBe(3);

    // signOut (204) clears AlphaFold cache.
    logoutStatus = 204;
    await accountMod.accountApi.signOut();
    await result.current.apiClient.getAlphaFoldPdbWithProvenance("P00439");
    expect(afCalls).toBe(4);

    // signOut (500) still clears AlphaFold cache in finally while rejecting to caller.
    logoutStatus = 500;
    await expect(accountMod.accountApi.signOut()).rejects.toThrow(/Logout failed/);
    await result.current.apiClient.getAlphaFoldPdbWithProvenance("P00439");
    expect(afCalls).toBe(5);
  });
});

describe("fetchWithAuth: BYOK Gemini session billing guard (S8-F9B)", () => {
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(SettingsProvider, null, children);

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    sessionStorage.clear();
    clearInvalidApiKey();
  });

  it("refuses to dispatch Gemini endpoints without X-Gemini-Session-ID after /session/keys 503 and during 30s cooldown", async () => {
    sessionStorage.setItem(
      "missenseTransientCredentials",
      JSON.stringify({
        geminiApiKey: "AIzaSyByokValidKey",
        geminiSessionId: "",
        geminiSessionExpiresAt: 0,
      })
    );

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url === "/api/v1/session/keys") {
        return Promise.resolve(new Response(JSON.stringify({ error: "Service unavailable" }), { status: 503 }));
      }
      return Promise.resolve(new Response(JSON.stringify({ analysis: "Should not be called" }), { status: 200 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useApiClient(), { wrapper });

    // First call: /session/keys returns 503 -> must NOT dispatch /analyze-variant-narrative
    const res1 = await result.current.fetchWithAuth("/api/v1/analyze-variant-narrative", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ gene: "PAH", variant: "p.Arg408Trp" }),
    });
    expect(res1.status).toBe(503);
    expect(res1.headers.get("content-type")).toContain("application/json");
    await expect(res1.json()).resolves.toEqual({
      error: "GEMINI_SESSION_UNAVAILABLE",
      code: "GEMINI_SESSION_UNAVAILABLE",
      message:
        "Temporarily unable to establish a session for your configured Gemini API key. Your request was not sent without your key.",
    });

    // Second call during 30s cooldown: must NOT call /session/keys OR /analyze-variant-narrative
    const res2 = await result.current.fetchWithAuth("/api/v1/analyze-variant-narrative", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ gene: "PAH", variant: "p.Arg408Trp" }),
    });
    expect(res2.status).toBe(503);
    expect((await res2.json()).code).toBe("GEMINI_SESSION_UNAVAILABLE");

    // Literature endpoint during cooldown: must ALSO NOT dispatch without X-Gemini-Session-ID
    const res3 = await result.current.fetchWithAuth("/api/v1/literature/TP53");
    expect(res3.status).toBe(503);
    expect(await extractErrorMessage(res3.clone(), "Failed")).toBe(
      "Temporarily unable to establish a session for your configured Gemini API key. Your request was not sent without your key."
    );
    expect((await res3.json()).code).toBe("GEMINI_SESSION_UNAVAILABLE");

    expect(fetchMock.mock.calls.filter(([u]) => u === "/api/v1/session/keys")).toHaveLength(1);
    expect(fetchMock.mock.calls.some(([u]) => u === "/api/v1/analyze-variant-narrative")).toBe(false);
    expect(fetchMock.mock.calls.some(([u]) => u === "/api/v1/literature/TP53")).toBe(false);
    expect(warnSpy).toHaveBeenCalledTimes(3);
  });

  it("refuses to dispatch Gemini endpoints when /session/keys fails with network error, 502, or 429", async () => {
    for (const failure of [
      () => Promise.reject(new TypeError("Failed to fetch")),
      () => Promise.resolve(new Response("Bad Gateway", { status: 502 })),
      () => Promise.resolve(new Response("Rate limited", { status: 429 })),
    ]) {
      sessionStorage.clear();
      clearInvalidApiKey();
      sessionStorage.setItem(
        "missenseTransientCredentials",
        JSON.stringify({
          geminiApiKey: "AIzaSyByokTransientKey",
          geminiSessionId: "",
          geminiSessionExpiresAt: 0,
        })
      );
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const fetchMock = vi.fn().mockImplementation((url: string) => {
        if (url === "/api/v1/session/keys") return failure();
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      });
      vi.stubGlobal("fetch", fetchMock);

      const { result } = renderHook(() => useApiClient(), { wrapper });
      const res = await result.current.fetchWithAuth("/api/v1/literature/BRCA1");
      expect(res.status).toBe(503);
      expect((await res.json()).error).toBe("GEMINI_SESSION_UNAVAILABLE");
      expect(fetchMock.mock.calls.some(([u]) => u === "/api/v1/literature/BRCA1")).toBe(false);
    }
  });

  it("keeps invalid BYOK keys (400/403) and keyless users dispatching as before", async () => {
    // 1. Keyless user
    const fetchKeyless = vi.fn().mockResolvedValue(new Response(JSON.stringify({ analysis: "Server key ok" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchKeyless);
    const keylessHook = renderHook(() => useApiClient(), { wrapper });
    const keylessRes = await keylessHook.result.current.fetchWithAuth("/api/v1/analyze-variant-narrative", {
      method: "POST",
      body: "{}",
    });
    expect(keylessRes.status).toBe(200);
    expect(fetchKeyless.mock.calls.filter(([u]) => u === "/api/v1/analyze-variant-narrative")).toHaveLength(1);

    // 2. Invalid key (400 rejection puts key in invalidApiKeys)
    sessionStorage.setItem(
      "missenseTransientCredentials",
      JSON.stringify({
        geminiApiKey: "AIzaSyInvalidKey400",
        geminiSessionId: "",
        geminiSessionExpiresAt: 0,
      })
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchInvalid = vi.fn().mockImplementation((url: string) => {
      if (url === "/api/v1/session/keys") {
        return Promise.resolve(new Response(JSON.stringify({ error: "Bad key" }), { status: 400 }));
      }
      return Promise.resolve(new Response(JSON.stringify({ analysis: "Fallback ok" }), { status: 200 }));
    });
    vi.stubGlobal("fetch", fetchInvalid);
    const invalidHook = renderHook(() => useApiClient(), { wrapper });
    const invalidRes = await invalidHook.result.current.fetchWithAuth("/api/v1/analyze-variant-narrative", {
      method: "POST",
      body: "{}",
    });
    expect(invalidRes.status).toBe(200);
    expect(fetchInvalid.mock.calls.filter(([u]) => u === "/api/v1/analyze-variant-narrative")).toHaveLength(1);
  });

  it("does not block non-Gemini endpoints when /session/keys returns 503", async () => {
    sessionStorage.setItem(
      "missenseTransientCredentials",
      JSON.stringify({
        geminiApiKey: "AIzaSyByokNonGemini",
        geminiSessionId: "",
        geminiSessionExpiresAt: 0,
      })
    );
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url === "/api/v1/session/keys") {
        return Promise.resolve(new Response("Unavailable", { status: 503 }));
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useApiClient(), { wrapper });
    const res = await result.current.fetchWithAuth("/api/v1/gene-context");
    expect(res.status).toBe(200);
    expect(fetchMock.mock.calls.filter(([u]) => u === "/api/v1/gene-context")).toHaveLength(1);
  });
});
