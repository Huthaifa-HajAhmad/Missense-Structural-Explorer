// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from "vitest";
import { act, render, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/react";
import { YourComputers } from "../YourComputers";
import { TeamFoldx } from "../TeamFoldx";
import { ComputeLimits, describeHostClass } from "../ComputeLimits";

/**
 * The two WP-F screens: "Your computers" (Settings → Account) and "FoldX for the team" (Settings → Team).
 * What matters: the status is said in plain words, the code is shown once asked for, and the FoldX upload
 * cannot be sent without the licence confirmation.
 */

type Handler = (url: string, init?: RequestInit) => { status: number; body?: unknown };

function mockFetch(handler: Handler) {
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const r = handler(String(input), init);
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status });
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

const originalDocumentHidden = Object.getOwnPropertyDescriptor(document, "hidden");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  if (originalDocumentHidden) {
    Object.defineProperty(document, "hidden", originalDocumentHidden);
  } else {
    Reflect.deleteProperty(document, "hidden");
  }
});

const AGENT = {
  id: "a1",
  name: "Lab desktop",
  createdAt: 0,
  lastSeenAt: Date.now(),
  online: true,
  paused: false,
  runningJobs: 0,
  os: "win32",
  totalRamBytes: 16 * 1024 ** 3,
  tools: { foldx: { state: "missing", version: null, detail: null }, p2rank: { state: "ready", version: "2.6-alpha", detail: null } },
  foldxSource: "none",
};

describe("Your computers", () => {
  it("shows each computer's state in plain words, and a one-time code on request", async () => {
    mockFetch((url, init) => {
      if (url.endsWith("/me/agents")) return { status: 200, body: { agents: [AGENT] } };
      if (url.endsWith("/me/agent-downloads")) return { status: 200, body: { platforms: [{ platform: "win32-x64", label: "Windows", sizeBytes: 40 * 1048576, url: "/api/v1/me/agent-download/win32-x64" }] } };
      if (url.endsWith("/agent/pair") && init?.method === "POST") return { status: 201, body: { code: "K7M-Q2X", expiresAt: Date.now() + 600_000 } };
      return { status: 404 };
    });
    render(<YourComputers />);
    expect(await screen.findByText("Lab desktop")).toBeTruthy();
    expect(screen.getByText(/open the agent page on that computer to finish/)).toBeTruthy();
    expect(screen.getByRole("link", { name: /Windows · 40 MB/ }).getAttribute("href")).toBe("/api/v1/me/agent-download/win32-x64");

    fireEvent.click(screen.getByRole("button", { name: "Connect my computer" }));
    expect(await screen.findByText("K7M-Q2X")).toBeTruthy();
    expect(screen.getByText(/Works once, for 9:5\d|Works once, for 10:00/)).toBeTruthy();
  });

  it("says plainly when nothing is connected and no agent is available yet", async () => {
    mockFetch((url) => (url.endsWith("/me/agents") ? { status: 200, body: { agents: [] } } : { status: 200, body: { platforms: [] } }));
    render(<YourComputers />);
    expect(await screen.findByText("No computer connected yet.")).toBeTruthy();
    expect(screen.getByText(/has not made the agent available here yet/)).toBeTruthy();
  });

  it("shows a renewal notice when a guided FoldX copy is older than or expired beside a newer workspace bundle", async () => {
    const olderGuided = {
      ...AGENT,
      id: "a-older",
      name: "Older guided PC",
      foldxSource: "guided" as const,
      teamFoldxBundleExpiry: "2027-12-31",
      tools: {
        foldx: { state: "ready" as const, version: "5.1", detail: null, expiry: "2027-01-31" },
        p2rank: { state: "ready" as const, version: "2.6-alpha", detail: null },
      },
    };
    const expiredGuided = {
      ...AGENT,
      id: "a-expired",
      name: "Expired guided PC",
      foldxSource: "guided" as const,
      teamFoldxBundleExpiry: "2027-12-31",
      tools: {
        foldx: { state: "failed" as const, version: "5.1", detail: "This FoldX build has expired.", expiry: "2026-12-31" },
        p2rank: { state: "ready" as const, version: "2.6-alpha", detail: null },
      },
    };
    mockFetch((url) => {
      if (url.endsWith("/me/agents")) return { status: 200, body: { agents: [olderGuided, expiredGuided] } };
      if (url.endsWith("/me/agent-downloads")) return { status: 200, body: { platforms: [] } };
      return { status: 404 };
    });
    render(<YourComputers />);
    expect(await screen.findByText("Older guided PC")).toBeTruthy();
    expect(screen.getByText(/older than your workspace's shared FoldX bundle \(valid until 2027-12-31\)/)).toBeTruthy();
    expect(screen.getByText(/Your own FoldX copy has expired or is not working, while your workspace shares a newer FoldX bundle \(valid until 2027-12-31\)/)).toBeTruthy();
  });

  it("suppresses background polls while the tab is hidden and refreshes immediately on visibilitychange", async () => {
    vi.useFakeTimers();
    let hidden = false;
    let agentLoads = 0;
    let currentAgents = [AGENT];
    mockFetch((url) => {
      if (url.endsWith("/me/agents")) {
        agentLoads += 1;
        return { status: 200, body: { agents: currentAgents } };
      }
      if (url.endsWith("/me/agent-downloads")) return { status: 200, body: { platforms: [] } };
      return { status: 404 };
    });

    render(<YourComputers />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(agentLoads).toBe(1);
    expect(screen.getByText("Lab desktop")).toBeTruthy();

    hidden = true;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(agentLoads).toBe(1);

    currentAgents = [{ ...AGENT, id: "a2", name: "Workstation" }];
    hidden = false;
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(agentLoads).toBe(2);
    expect(screen.getByText("Workstation")).toBeTruthy();
    expect(screen.queryByText("Lab desktop")).toBeNull();
  });

  it("prevents overlapping background polls while allowing Disconnect to reload immediately and fencing stale poll responses", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("confirm", vi.fn(() => true));

    let agentLoads = 0;
    let deleteCalls = 0;
    let resolvePoll1!: (res: Response) => void;
    const poll1Promise = new Promise<Response>((resolve) => {
      resolvePoll1 = resolve;
    });

    const jsonResponse = (body: unknown, status = 200) =>
      new Response(body === undefined ? null : JSON.stringify(body), { status });

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/me/agent-downloads")) {
          return Promise.resolve(jsonResponse({ platforms: [] }));
        }
        if (url.endsWith("/me/agents/a1") && init?.method === "DELETE") {
          deleteCalls += 1;
          return Promise.resolve(new Response(null, { status: 204 }));
        }
        if (url.endsWith("/me/agents")) {
          agentLoads += 1;
          if (agentLoads === 1) {
            return Promise.resolve(jsonResponse({ agents: [AGENT] }));
          }
          if (agentLoads === 2) {
            return poll1Promise;
          }
          return Promise.resolve(jsonResponse({ agents: [] }));
        }
        return Promise.resolve(new Response(null, { status: 404 }));
      }),
    );

    render(<YourComputers />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(agentLoads).toBe(1);
    expect(screen.getByText("Lab desktop")).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(agentLoads).toBe(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(agentLoads).toBe(2);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Disconnect Lab desktop" }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(deleteCalls).toBe(1);
    expect(agentLoads).toBe(3);
    expect(screen.getByText("No computer connected yet.")).toBeTruthy();
    expect(screen.queryByText("Lab desktop")).toBeNull();

    await act(async () => {
      resolvePoll1(jsonResponse({ agents: [AGENT] }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText("No computer connected yet.")).toBeTruthy();
    expect(screen.queryByText("Lab desktop")).toBeNull();
  });

  it("releases a hung background poll lock after 15_000 ms so the next poll fires", async () => {
    vi.useFakeTimers();

    let agentLoads = 0;
    let resolveHungPoll!: (res: Response) => void;
    const hungPollPromise = new Promise<Response>((resolve) => {
      resolveHungPoll = resolve;
    });

    const jsonResponse = (body: unknown, status = 200) =>
      new Response(body === undefined ? null : JSON.stringify(body), { status });

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/me/agent-downloads")) {
          return Promise.resolve(jsonResponse({ platforms: [] }));
        }
        if (url.endsWith("/me/agents")) {
          agentLoads += 1;
          if (agentLoads === 1) return Promise.resolve(jsonResponse({ agents: [AGENT] }));
          if (agentLoads === 2) return hungPollPromise;
          return Promise.resolve(jsonResponse({ agents: [{ ...AGENT, id: "a2", name: "Recovered PC" }] }));
        }
        return Promise.resolve(new Response(null, { status: 404 }));
      }),
    );

    render(<YourComputers />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(agentLoads).toBe(1);
    expect(screen.getByText("Lab desktop")).toBeTruthy();

    // Start background poll #2 at t = 5_000 ms; it hangs.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(agentLoads).toBe(2);

    // Just before the 15_000 ms watchdog fires, the lock is still held.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(14_999);
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(agentLoads).toBe(2);

    // At 15_000 ms, the watchdog releases the lock so the next poll can fire.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(agentLoads).toBe(3);
    expect(screen.getByText("Recovered PC")).toBeTruthy();
    expect(screen.queryByText("Lab desktop")).toBeNull();

    // Late settlement of the hung poll must not overwrite recovered state.
    await act(async () => {
      resolveHungPoll(jsonResponse({ agents: [AGENT] }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText("Recovered PC")).toBeTruthy();
    expect(screen.queryByText("Lab desktop")).toBeNull();
  });

  it("releases the poll lock and clears the watchdog immediately on manual Try again reload", async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(window, "setTimeout");
    const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");

    let agentLoads = 0;
    let resolveManualReload!: (res: Response) => void;
    const manualReloadPromise = new Promise<Response>((resolve) => {
      resolveManualReload = resolve;
    });
    const hungPollPromise = new Promise<Response>(() => {});

    const jsonResponse = (body: unknown, status = 200) =>
      new Response(body === undefined ? null : JSON.stringify(body), { status });

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/me/agent-downloads")) {
          return Promise.resolve(jsonResponse({ platforms: [] }));
        }
        if (url.endsWith("/me/agents")) {
          agentLoads += 1;
          if (agentLoads === 1) {
            return Promise.resolve(jsonResponse({ error: { code: "X", message: "The server answered 500." } }, 500));
          }
          if (agentLoads === 2) return hungPollPromise;
          if (agentLoads === 3) return manualReloadPromise;
          return Promise.resolve(jsonResponse({ agents: [{ ...AGENT, id: "a3", name: "After retry PC" }] }));
        }
        return Promise.resolve(new Response(null, { status: 404 }));
      }),
    );

    render(<YourComputers />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(agentLoads).toBe(1);
    expect(screen.getByText(/The server answered 500/)).toBeTruthy();

    // Start hung background poll #2 at t = 5_000 ms; watchdog timer must be armed.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(agentLoads).toBe(2);
    const watchdogCallIdx = setTimeoutSpy.mock.calls.findIndex(([, ms]) => ms === 15_000);
    expect(watchdogCallIdx).toBeGreaterThanOrEqual(0);
    const watchdogId = setTimeoutSpy.mock.results[watchdogCallIdx]?.value;
    expect(vi.getTimerCount()).toBe(2);

    // Click "Try again" while poll #2 is hung and hold manual reload #3 pending.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(agentLoads).toBe(3);
    expect(clearTimeoutSpy).toHaveBeenCalledWith(watchdogId);
    expect(vi.getTimerCount()).toBe(1);

    // Because the lock was released immediately, a subsequent poll fires without waiting 15_000 ms.
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(agentLoads).toBe(4);
    expect(screen.getByText("After retry PC")).toBeTruthy();

    // Late settlement of manual reload #3 must not clobber newer poll #4.
    await act(async () => {
      resolveManualReload(jsonResponse({ agents: [] }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText("After retry PC")).toBeTruthy();
  });

  it("clears the active watchdog timer on Disconnect reload", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("confirm", vi.fn(() => true));
    const setTimeoutSpy = vi.spyOn(window, "setTimeout");
    const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");

    let agentLoads = 0;
    const hungPollPromise = new Promise<Response>(() => {});
    const jsonResponse = (body: unknown, status = 200) =>
      new Response(body === undefined ? null : JSON.stringify(body), { status });

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/me/agent-downloads")) {
          return Promise.resolve(jsonResponse({ platforms: [] }));
        }
        if (url.endsWith("/me/agents/a1") && init?.method === "DELETE") {
          return Promise.resolve(new Response(null, { status: 204 }));
        }
        if (url.endsWith("/me/agents")) {
          agentLoads += 1;
          if (agentLoads === 1) return Promise.resolve(jsonResponse({ agents: [AGENT] }));
          if (agentLoads === 2) return hungPollPromise;
          return Promise.resolve(jsonResponse({ agents: [] }));
        }
        return Promise.resolve(new Response(null, { status: 404 }));
      }),
    );

    render(<YourComputers />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(agentLoads).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(agentLoads).toBe(2);
    const watchdogCallIdx = setTimeoutSpy.mock.calls.findIndex(([, ms]) => ms === 15_000);
    expect(watchdogCallIdx).toBeGreaterThanOrEqual(0);
    const watchdogId = setTimeoutSpy.mock.results[watchdogCallIdx]?.value;
    expect(vi.getTimerCount()).toBe(2);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Disconnect Lab desktop" }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(agentLoads).toBe(3);
    expect(clearTimeoutSpy).toHaveBeenCalledWith(watchdogId);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("cleans up the watchdog timer on unmount", async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(window, "setTimeout");
    const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/me/agent-downloads")) {
          return Promise.resolve(new Response(JSON.stringify({ platforms: [] }), { status: 200 }));
        }
        if (url.endsWith("/me/agents")) {
          return new Promise<Response>(() => {});
        }
        return Promise.resolve(new Response(null, { status: 404 }));
      }),
    );

    const { unmount } = render(<YourComputers />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    const watchdogCallIdx = setTimeoutSpy.mock.calls.findIndex(([, ms]) => ms === 15_000);
    expect(watchdogCallIdx).toBeGreaterThanOrEqual(0);
    const watchdogId = setTimeoutSpy.mock.results[watchdogCallIdx]?.value;
    expect(vi.getTimerCount()).toBe(2);

    unmount();
    expect(clearTimeoutSpy).toHaveBeenCalledWith(watchdogId);
    expect(vi.getTimerCount()).toBe(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("Your computers, when the server does not answer", () => {
  it("says it could not load, rather than that nothing is connected or offered", async () => {
    const fetch = mockFetch(() => ({ status: 500, body: { error: { code: "X", message: "The server answered 500." } } }));
    render(<YourComputers />);
    expect(await screen.findAllByText(/The server answered 500/)).toHaveLength(2);
    expect(screen.queryByText("No computer connected yet.")).toBeNull();
    expect(screen.queryByText(/has not made the agent available/)).toBeNull();

    // "Try again" on the downloads asks the server once more and shows what it now offers.
    fetch.mockImplementation(async (input: RequestInfo | URL) =>
      new Response(JSON.stringify(String(input).endsWith("/me/agent-downloads") ? { platforms: [] } : { agents: [] }), { status: 200 })
    );
    const downloadsBlock = document.querySelector<HTMLElement>('[data-setting-title="Get the agent"]')!;
    fireEvent.click(within(downloadsBlock).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/has not made the agent available/)).toBeTruthy();
  });
});

describe("FoldX for the team, when the server does not answer", () => {
  it("says it could not load, rather than that FoldX is not shared", async () => {
    mockFetch(() => ({ status: 500, body: { error: { code: "X", message: "The server answered 500." } } }));
    render(<TeamFoldx />);
    expect(await screen.findByText(/The server answered 500/)).toBeTruthy();
    expect(screen.queryByText(/^Not shared/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove FoldX from the team" })).toBeNull();
  });
});

describe("a computer's own speed", () => {
  it("is shown once it has done some work", async () => {
    const recent = { days: 30, completed: 4, handedBack: 0, foldx: { jobs: 4, medianMs: 9_400, medianResidues: 305 }, p2rank: null };
    mockFetch((url) => {
      if (url.endsWith("/me/agents")) return { status: 200, body: { agents: [{ ...AGENT, recent }] } };
      if (url.endsWith("/me/agent-downloads")) return { status: 200, body: { platforms: [] } };
      return { status: 404 };
    });
    render(<YourComputers />);
    expect(await screen.findByText("In the last 30 days it finished 4 of your jobs. FoldX took about 9 s (structures around 305 residues).")).toBeTruthy();
  });
});

describe("Learned memory limits", () => {
  it("lists what was learned, says when it is not applied yet, and forgets on confirmation", async () => {
    let ceilings = [
      { type: "foldx", hostClass: "arm64-emulated-2c-12g", residues: 1085, onServer: true },
      { type: "p2rank", hostClass: "agent/x64-native-8c-16g", residues: 3000, onServer: false },
    ];
    const fetchFn = mockFetch((url, init) => {
      if (url.endsWith("/admin/compute/ceilings") && init?.method === "DELETE") {
        ceilings = [];
        return { status: 200, body: { removed: 2 } };
      }
      if (url.endsWith("/admin/compute/ceilings")) return { status: 200, body: { enforced: false, ceilings } };
      return { status: 404 };
    });
    vi.stubGlobal("confirm", vi.fn(() => true));
    render(<ComputeLimits />);
    expect(await screen.findByText(/on the shared server: a structure of 1,085 residues ran out of memory, so that size and larger would be refused there/)).toBeTruthy();
    expect(screen.getByText(/members' computers with 8 cores and 16 GB of memory/)).toBeTruthy();
    expect(screen.getByText(/recorded but not applied yet/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Forget these limits" }));
    const outcome = await screen.findByText("The learned limits were forgotten.");
    await waitFor(() => expect(outcome.closest("[tabindex='-1']")).toBe(document.activeElement)); // focus is not lost
    expect(await screen.findByText(/None learned/)).toBeTruthy();
    expect(fetchFn.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "DELETE")).toBe(true);
  });
});

describe("Learned memory limits, edge cases", () => {
  it("says it could not load, rather than that nothing was learned", async () => {
    mockFetch(() => ({ status: 500, body: { error: { code: "X", message: "The server answered 500." } } }));
    render(<ComputeLimits />);
    expect(await screen.findByText(/The server answered 500/)).toBeTruthy();
    expect(screen.queryByText(/None learned/)).toBeNull();
  });

  it("describes a host class in plain words", () => {
    expect(describeHostClass({ hostClass: "arm64-emulated-2c-12g", onServer: true })).toBe("the shared server");
    expect(describeHostClass({ hostClass: "agent/x64-native-8c-16g", onServer: false })).toBe("members' computers with 8 cores and 16 GB of memory");
    expect(describeHostClass({ hostClass: "arm64-emulated-4c-24g", onServer: false })).toBe("servers with 4 cores and 24 GB of memory (running FoldX under emulation)");
    expect(describeHostClass({ hostClass: "agent/odd", onServer: false })).toBe("members' computers of class agent/odd");
  });
});

describe("FoldX for the team", () => {
  it("cannot share a zip until the licence is confirmed, then sends the confirmation header", async () => {
    const calls = mockFetch((url, init) => {
      if (url.endsWith("/admin/tools/foldx") && (!init || init.method === undefined || init.method === "GET")) return { status: 200, body: { platforms: [] } };
      if (url.endsWith("/admin/tools/foldx/win32")) return { status: 201, body: { bundle: { platform: "win32", version: "1", expiry: "2027-01-31" } } };
      return { status: 404 };
    });
    render(<TeamFoldx />);
    expect(await screen.findByText(/Not shared/)).toBeTruthy();
    const share = screen.getByRole("button", { name: "Share with the team" }) as HTMLButtonElement;
    expect(share.disabled).toBe(true);

    const file = new File([new Uint8Array([0x50, 0x4b])], "foldx.zip", { type: "application/zip" });
    fireEvent.change(screen.getByLabelText("FoldX zip"), { target: { files: [file] } });
    expect(share.disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox"));
    expect(share.disabled).toBe(false);
    fireEvent.click(share);
    await waitFor(() => expect(screen.getByText(/FoldX for Windows is shared; this build works until 2027-01-31/)).toBeTruthy());
    const put = calls.mock.calls.find(([u]) => String(u).endsWith("/admin/tools/foldx/win32"))!;
    expect((put[1]!.headers as Record<string, string>)["X-Foldx-Licence-Confirmed"]).toBe("yes");
  });
});
