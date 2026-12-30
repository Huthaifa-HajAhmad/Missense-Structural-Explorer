// @vitest-environment jsdom
import React from "react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, renderHook, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { SettingsProvider } from "../../../context/SettingsContext";
import { AccountProvider } from "../../../context/AccountContext";
import { AccountGate } from "../AccountGate";
import { AccountMenu } from "../AccountMenu";
import type { SessionInfo } from "../../../api/accountApi";

/**
 * What the reader sees before the app mounts, driven by `/auth/session` and the URL — the decisions
 * `AccountGate` exists to make, and the ones that would lock a team out or leak a token if wrong.
 */

const ADMIN = {
  id: "u1",
  email: "owner@lab.example",
  displayName: "Huthaifa Haj Ahmad",
  role: "admin" as const,
  status: "active" as const,
  shareResults: true,
  placementPref: "auto" as const,
  createdAt: 0,
  lastLoginAt: null,
};

function session(over: Partial<SessionInfo>): SessionInfo {
  return { mode: "legacy", provider: "password", user: null, setupAvailable: false, accountsExist: false, ...over };
}

type Handler = (url: string, init?: RequestInit) => { status: number; body?: unknown; headers?: Record<string, string> };

function mockFetch(handler: Handler) {
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const r = handler(url, init);
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status, headers: r.headers });
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

function renderGate() {
  return render(
    <SettingsProvider>
      <AccountProvider>
        <AccountGate>
          <div>
            <p>THE APP</p>
            <AccountMenu />
          </div>
        </AccountGate>
      </AccountProvider>
    </SettingsProvider>,
  );
}

beforeEach(() => {
  window.history.replaceState(null, "", "/");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("AccountGate", () => {
  it("legacy with no accounts: the app, and no account chrome at all", async () => {
    mockFetch(() => ({ status: 200, body: session({}) }));
    renderGate();
    await screen.findByText("THE APP");
    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
  });

  it("an older server without account routes: the app, exactly as before", async () => {
    mockFetch(() => ({ status: 404, body: { error: { code: "NOT_FOUND", message: "nope" } } }));
    renderGate();
    await screen.findByText("THE APP");
    expect(screen.queryByRole("button", { name: /sign in/i })).toBeNull();
  });

  it("accounts mode, signed out: a full-page sign-in instead of the app", async () => {
    mockFetch(() => ({ status: 200, body: session({ mode: "accounts", accountsExist: true }) }));
    renderGate();
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(screen.getByText(/asks everyone to sign in/)).toBeTruthy();
    expect(screen.queryByText("THE APP")).toBeNull();
    expect(screen.queryByRole("button", { name: /create the first admin account/i })).toBeNull();
  });

  it("accounts mode before any admin exists: offers a direct link from sign-in to first-admin setup", async () => {
    mockFetch(() => ({ status: 200, body: session({ mode: "accounts", setupAvailable: true, accountsExist: false }) }));
    renderGate();
    const setupBtn = await screen.findByRole("button", { name: "Create the first admin account" });
    fireEvent.click(setupBtn);
    expect(window.location.pathname).toBe("/setup");
    expect(await screen.findByRole("heading", { name: "Set up your workspace" })).toBeTruthy();
  });

  it("hybrid, signed out: the app with a Sign in button that opens a dismissable dialog", async () => {
    mockFetch(() => ({ status: 200, body: session({ mode: "hybrid", accountsExist: true }) }));
    renderGate();
    fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByText("THE APP")).toBeTruthy();
  });

  it("a locked account shows a countdown and disables the button", async () => {
    mockFetch((url) =>
      url.endsWith("/auth/login")
        ? { status: 429, body: { error: { code: "TOO_MANY_ATTEMPTS", message: "Too many attempts." } }, headers: { "Retry-After": "900" } }
        : { status: 200, body: session({ mode: "accounts", accountsExist: true }) },
    );
    renderGate();
    await screen.findByRole("heading", { name: "Sign in" });
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "a@b.org" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "whatever-password" } });
    fireEvent.click(screen.getByRole("button", { name: /sign in/i }));
    expect(await screen.findByText(/You can try again in/)).toBeTruthy();
    expect(screen.getByText("15:00")).toBeTruthy();
    expect((screen.getByRole("button", { name: /sign in/i }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("an invite link opens the invite page and leaves no token in the address bar", async () => {
    window.history.replaceState(null, "", "/#invite=abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG");
    mockFetch((url) =>
      url.endsWith("/auth/invite-info") ? { status: 200, body: { email: "new@lab.org", role: "member" } } : { status: 200, body: session({ mode: "hybrid", accountsExist: true }) },
    );
    renderGate();
    expect(await screen.findByText("Join the workspace")).toBeTruthy();
    expect(screen.getByText("new@lab.org")).toBeTruthy();
    expect(window.location.hash).toBe("");
  });

  it("a used invite says so, with the way forward, instead of a form that cannot work", async () => {
    window.history.replaceState(null, "", "/#invite=abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG");
    mockFetch((url) =>
      url.endsWith("/auth/invite-info")
        ? { status: 404, body: { error: { code: "INVITE_INVALID", message: "expired" } } }
        : { status: 200, body: session({ mode: "hybrid", accountsExist: true }) },
    );
    renderGate();
    expect(await screen.findByText("This invite link no longer works")).toBeTruthy();
    expect(screen.getByText(/Ask your workspace admin for a new link/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Go to the workspace" }));
    expect(await screen.findByText("THE APP")).toBeTruthy();
  });

  it("/setup after the first admin exists explains that setup is closed", async () => {
    window.history.replaceState(null, "", "/setup");
    mockFetch(() => ({ status: 200, body: session({ mode: "legacy", accountsExist: true }) }));
    renderGate();
    expect(await screen.findByText("Setup is already complete")).toBeTruthy();
  });
});

describe("AccountMenu", () => {
  it("shows the signed-in reader's initials and an accessible menu with Team for admins", async () => {
    mockFetch(() => ({ status: 200, body: session({ mode: "hybrid", accountsExist: true, user: ADMIN }) }));
    renderGate();
    const button = await screen.findByRole("button", { name: "Account: Huthaifa Haj Ahmad" });
    expect(button.textContent).toBe("HA");
    await act(async () => fireEvent.click(button));
    const items = screen.getAllByRole("menuitem").map((el) => el.textContent?.trim());
    expect(items).toEqual(["Account & preferences", "Team", "Sign out"]);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(button);
  });

  it("a member's menu has no Team entry", async () => {
    mockFetch(() => ({ status: 200, body: session({ mode: "hybrid", accountsExist: true, user: { ...ADMIN, role: "member" } }) }));
    renderGate();
    // Find first, then click inside act: a findBy awaited INSIDE act() cannot see the render act holds back.
    const button = await screen.findByRole("button", { name: /^Account:/ });
    await act(async () => fireEvent.click(button));
    expect(screen.getAllByRole("menuitem").map((el) => el.textContent?.trim())).toEqual(["Account & preferences", "Sign out"]);
  });
});

describe("AccountGate auth-lapse recovery from unavailable startup (S8-F9A)", () => {
  const loadAuthSession = (): Promise<Record<string, any>> =>
    import(/* @vite-ignore */ ["..", "..", "..", "api", "authSession.ts"].join("/"));

  let lapseSeq = 0;

  function renderGateWithLapseTrigger(onReady: (trigger: (path: string) => Promise<void>) => void) {
    let fetchWithAuthRef: ((url: string) => Promise<Response>) | null = null;
    function TriggerBridge() {
      const [useAuthSessionHook, setHook] = React.useState<(() => { fetchWithAuth: (url: string) => Promise<Response> }) | null>(null);
      React.useEffect(() => {
        void loadAuthSession().then((mod) => setHook(() => mod.useAuthSession));
      }, []);
      return useAuthSessionHook ? <HookRunner useHook={useAuthSessionHook} /> : null;
    }
    function HookRunner({ useHook }: { useHook: () => { fetchWithAuth: (url: string) => Promise<Response> } }) {
      const { fetchWithAuth } = useHook();
      fetchWithAuthRef = fetchWithAuth;
      React.useEffect(() => {
        onReady(async (path: string) => {
          await fetchWithAuthRef?.(path);
        });
      }, []);
      return null;
    }
    return render(
      <SettingsProvider>
        <AccountProvider>
          <AccountGate>
            <div>
              <p>THE APP</p>
              <AccountMenu />
              <TriggerBridge />
            </div>
          </AccountGate>
        </AccountProvider>
      </SettingsProvider>,
    );
  }

  afterEach(async () => {
    const authMod = await loadAuthSession();
    // Reset module-scoped authLapse between tests via a 200 OK same-origin fetch
    if (authMod.getAuthLapse()) {
      mockFetch(() => ({ status: 200, body: {} }));
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(SettingsProvider, null, children);
      const { result } = renderHook(() => authMod.useAuthSession(), { wrapper });
      await result.current.fetchWithAuth("/api/v1/reset-lapse");
    }
  });

  it("recovers into non-dismissable SignInScreen when 401 arrives after unavailable startup on accounts server", async () => {
    let sessionDown = true;
    mockFetch((url) => {
      if (url.endsWith("/auth/session")) {
        return sessionDown
          ? { status: 503, body: { error: { code: "UNAVAILABLE", message: "Starting up" } } }
          : { status: 200, body: session({ mode: "accounts", accountsExist: true, user: null }) };
      }
      if (url.includes("/protected-accounts")) {
        return { status: 401, body: { error: { code: "UNAUTHORIZED", message: "Sign in required" } } };
      }
      return { status: 200, body: {} };
    });

    let trigger: ((path: string) => Promise<void>) | null = null;
    renderGateWithLapseTrigger((fn) => {
      trigger = fn;
    });

    await screen.findByText("THE APP");
    await waitFor(() => expect(trigger).not.toBeNull());
    expect(screen.queryByRole("dialog")).toBeNull();

    sessionDown = false;
    await act(async () => {
      await trigger!(`/api/v1/protected-accounts-${++lapseSeq}`);
    });

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(screen.getByText(/asks everyone to sign in/)).toBeTruthy();
    // Non-dismissable in accounts mode
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("recovers into dismissable SignInScreen dialog when 401 arrives after unavailable startup on hybrid server", async () => {
    let sessionDown = true;
    mockFetch((url) => {
      if (url.endsWith("/auth/session")) {
        return sessionDown
          ? { status: 503, body: { error: { code: "UNAVAILABLE", message: "Starting up" } } }
          : { status: 200, body: session({ mode: "hybrid", accountsExist: true, user: null }) };
      }
      if (url.includes("/protected-hybrid")) {
        return { status: 401, body: { error: { code: "UNAUTHORIZED", message: "Sign in required" } } };
      }
      return { status: 200, body: {} };
    });

    let trigger: ((path: string) => Promise<void>) | null = null;
    renderGateWithLapseTrigger((fn) => {
      trigger = fn;
    });

    await screen.findByText("THE APP");
    await waitFor(() => expect(trigger).not.toBeNull());

    sessionDown = false;
    await act(async () => {
      await trigger!(`/api/v1/protected-hybrid-${++lapseSeq}`);
    });

    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeTruthy();
    // Dismissable in hybrid mode, and header Sign in button is now available
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
  });

  it("surfaces a recoverable retry and sign-in prompt when refresh fails transiently again after a 401", async () => {
    let sessionDown = true;
    mockFetch((url) => {
      if (url.endsWith("/auth/session")) {
        return sessionDown
          ? { status: 503, body: { error: { code: "UNAVAILABLE", message: "Auth backend down" } } }
          : { status: 200, body: session({ mode: "accounts", accountsExist: true, user: null }) };
      }
      if (url.includes("/protected-transient")) {
        return { status: 401, body: { error: { code: "UNAUTHORIZED", message: "Sign in required" } } };
      }
      return { status: 200, body: {} };
    });

    let trigger: ((path: string) => Promise<void>) | null = null;
    renderGateWithLapseTrigger((fn) => {
      trigger = fn;
    });

    await screen.findByText("THE APP");
    await waitFor(() => expect(trigger).not.toBeNull());

    // Keep /auth/session returning 503 during the 401 AuthLapse recovery refresh
    await act(async () => {
      await trigger!(`/api/v1/protected-transient-${++lapseSeq}`);
    });

    expect(await screen.findByRole("dialog")).toBeTruthy();
    const retryBtn = screen.getByRole("button", { name: /retry/i });
    const signInBtn = screen.getByRole("button", { name: /sign in/i });
    expect(retryBtn).toBeTruthy();
    expect(signInBtn).toBeTruthy();

    // Clicking Retry while /auth/session is still down keeps the prompt open with an inline alert
    fireEvent.click(retryBtn);
    expect(await screen.findByText(/Could not reach the authentication service/i)).toBeTruthy();

    // When /auth/session recovers and user clicks Retry, it transitions cleanly to SignInScreen
    sessionDown = false;
    fireEvent.click(retryBtn);
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(screen.getByLabelText("Email")).toBeTruthy();
  });

  it("allows signing in directly from the transient recovery prompt and updates signed-in state", async () => {
    let sessionDown = true;
    mockFetch((url) => {
      if (url.endsWith("/auth/session")) {
        return sessionDown
          ? { status: 503, body: { error: { code: "UNAVAILABLE", message: "Auth backend down" } } }
          : { status: 200, body: session({ mode: "accounts", accountsExist: true, user: ADMIN }) };
      }
      if (url.endsWith("/auth/login")) {
        sessionDown = false;
        return { status: 200, body: { user: ADMIN } };
      }
      if (url.includes("/protected-direct-signin")) {
        return { status: 401, body: { error: { code: "UNAUTHORIZED", message: "Sign in required" } } };
      }
      return { status: 200, body: {} };
    });

    let trigger: ((path: string) => Promise<void>) | null = null;
    renderGateWithLapseTrigger((fn) => {
      trigger = fn;
    });

    await screen.findByText("THE APP");
    await waitFor(() => expect(trigger).not.toBeNull());

    await act(async () => {
      await trigger!(`/api/v1/protected-direct-signin-${++lapseSeq}`);
    });

    fireEvent.click(await screen.findByRole("button", { name: /sign in/i }));
    fireEvent.change(await screen.findByLabelText("Email"), { target: { value: "owner@lab.example" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "correct-horse-battery-staple" } });
    fireEvent.click(screen.getByRole("button", { name: /^sign in$/i }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByRole("button", { name: "Account: Huthaifa Haj Ahmad" })).toBeTruthy();
  });

  it("keeps genuine 404 (no account routes) and legacy servers unaffected on 401", async () => {
    mockFetch((url) => {
      if (url.endsWith("/auth/session")) {
        return { status: 404, body: { error: { code: "NOT_FOUND", message: "no accounts" } } };
      }
      if (url.includes("/protected-404")) {
        return { status: 401, body: { error: { code: "UNAUTHORIZED", message: "token required" } } };
      }
      return { status: 200, body: {} };
    });

    let trigger: ((path: string) => Promise<void>) | null = null;
    renderGateWithLapseTrigger((fn) => {
      trigger = fn;
    });

    await screen.findByText("THE APP");
    await waitFor(() => expect(trigger).not.toBeNull());

    await act(async () => {
      await trigger!(`/api/v1/protected-404-${++lapseSeq}`);
    });

    // Give any async refresh microtasks a chance to settle
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: /sign in/i })).toBeNull();
  });

  it("stays quiet when a legacy server recovers from startup 503 after a 401", async () => {
    let sessionDown = true;
    mockFetch((url) => {
      if (url.endsWith("/auth/session")) {
        return sessionDown
          ? { status: 503, body: { error: { code: "UNAVAILABLE", message: "Starting up" } } }
          : { status: 200, body: session({ mode: "legacy", accountsExist: false, user: null }) };
      }
      if (url.includes("/protected-legacy")) {
        return { status: 401, body: { error: { code: "UNAUTHORIZED", message: "token required" } } };
      }
      return { status: 200, body: {} };
    });

    let trigger: ((path: string) => Promise<void>) | null = null;
    renderGateWithLapseTrigger((fn) => {
      trigger = fn;
    });

    await screen.findByText("THE APP");
    await waitFor(() => expect(trigger).not.toBeNull());

    sessionDown = false;
    await act(async () => {
      await trigger!(`/api/v1/protected-legacy-${++lapseSeq}`);
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: /sign in/i })).toBeNull();
  });
});
