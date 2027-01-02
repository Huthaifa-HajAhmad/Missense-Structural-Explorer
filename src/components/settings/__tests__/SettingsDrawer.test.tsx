// @vitest-environment jsdom
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import SettingsDrawer from "../SettingsDrawer";
import { SettingsProvider, useSettings } from "../../../context/SettingsContext";

const sequenceTestControl = vi.hoisted(() => ({
  mode: "real" as "real" | "throw" | "suspend" | "empty",
  pending: null as Promise<void> | null,
  reset() {
    this.mode = "real";
    this.pending = null;
  }
}));

/** Sections load on demand; on a loaded machine the chunk can take longer than the 1000 ms default. */
const LAZY_SECTION_WAIT = { timeout: 5000 };

vi.mock("../sections/SequenceSection", async (importOriginal) => {
  const actual = (await importOriginal()) as { SequenceSection: () => unknown };
  return {
    SequenceSection: () => {
      if (sequenceTestControl.mode === "throw") {
        throw new Error("Sequence section failed to load");
      }
      if (sequenceTestControl.mode === "suspend" && sequenceTestControl.pending) {
        throw sequenceTestControl.pending;
      }
      if (sequenceTestControl.mode === "empty") {
        return <div data-testid="sequence-empty" />;
      }
      return actual.SequenceSection();
    }
  };
});

function renderDrawer() {
  function Opener() {
    const { openSettingsTab } = useSettings();
    return (
      <>
        <button onClick={() => openSettingsTab("appearance")}>open-settings</button>
        <SettingsDrawer />
      </>
    );
  }
  render(
    <SettingsProvider>
      <Opener />
    </SettingsProvider>
  );
}

describe("SettingsDrawer (settings revamp)", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.stubGlobal("matchMedia", vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false
    })));
    global.fetch = vi.fn().mockRejectedValue(new Error("offline")) as unknown as typeof fetch;
  });

  afterEach(() => {
    sequenceTestControl.reset();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("renders nothing until opened, then exposes a labelled dialog via portal", async () => {
    renderDrawer();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("open-settings"));
    await act(async () => {});

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(screen.getByText("Settings")).toBeInTheDocument();
    // Portalled straight to document.body, not inline.
    expect(document.body.contains(dialog)).toBe(true);
  });

  it("locks body scroll while open and closes on Escape", async () => {
    renderDrawer();
    fireEvent.click(screen.getByText("open-settings"));
    await act(async () => {});
    expect(document.body.style.overflow).toBe("hidden");

    fireEvent.keyDown(window, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument(), { timeout: 3000 });
    expect(document.body.style.overflow).not.toBe("hidden");
  });

  it("exposes tablist/tab semantics and switches sections", async () => {
    renderDrawer();
    fireEvent.click(screen.getByText("open-settings"));
    await act(async () => {});

    const tablist = screen.getByRole("tablist", { name: /settings sections/i });
    expect(tablist).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: /connections/i }));

    const panel = screen.getByRole("tabpanel");
    expect(panel).toHaveAttribute("aria-labelledby", "settings-tab-connections");
    expect(await screen.findByText(/application \/ lab api token/i, {}, LAZY_SECTION_WAIT)).toBeInTheDocument();
  });

  it("arrow keys move between sections", async () => {
    renderDrawer();
    fireEvent.click(screen.getByText("open-settings"));
    await act(async () => {});

    const firstTab = screen.getByRole("tab", { name: /appearance/i });
    await waitFor(() => expect(firstTab).toHaveFocus());

    fireEvent.keyDown(screen.getByRole("tablist", { name: /settings sections/i }), {
      key: "ArrowDown"
    });

    await waitFor(() =>
      expect(screen.getByRole("tab", { name: /viewport/i })).toHaveFocus()
    );
    expect(screen.getByRole("tabpanel")).toHaveAttribute("aria-labelledby", "settings-tab-viewport");
  });

  it("requires a second click to confirm reset (no window.confirm)", async () => {
    const confirmSpy = vi.spyOn(window, "confirm");
    localStorage.setItem("missenseUserSettings", JSON.stringify({ residueColor: "#101010" }));
    renderDrawer();
    fireEvent.click(screen.getByText("open-settings"));
    await act(async () => {});

    fireEvent.click(screen.getByRole("button", { name: /reset defaults/i }));
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /confirm reset/i })).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem("missenseUserSettings") || "{}").residueColor).toBe("#101010");

    fireEvent.click(screen.getByRole("button", { name: /confirm reset/i }));
    expect(JSON.parse(localStorage.getItem("missenseUserSettings") || "{}").residueColor).toBe(
      "#F97316"
    );
    confirmSpy.mockRestore();
  });

  it("deep-links legacy 'api' callers onto the Connections section", async () => {
    function LegacyOpener() {
      const { openSettingsTab } = useSettings();
      return (
        <>
          <button onClick={() => openSettingsTab("api")}>legacy-open</button>
          <SettingsDrawer />
        </>
      );
    }
    render(
      <SettingsProvider>
        <LegacyOpener />
      </SettingsProvider>
    );

    fireEvent.click(screen.getByText("legacy-open"));
    await act(async () => {});

    expect(screen.getByRole("tab", { name: /connections/i })).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByText(/application \/ lab api token/i, {}, LAZY_SECTION_WAIT)).toBeInTheDocument();
  });

  it("deep-links legacy 'about' callers onto the Data & storage section", async () => {
    function AboutOpener() {
      const { openSettingsTab } = useSettings();
      return (
        <>
          <button onClick={() => openSettingsTab("about")}>open-about</button>
          <SettingsDrawer />
        </>
      );
    }
    render(
      <SettingsProvider>
        <AboutOpener />
      </SettingsProvider>
    );

    fireEvent.click(screen.getByText("open-about"));
    await act(async () => {});

    expect(screen.getByRole("tab", { name: /data & storage/i })).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByText(/settings backup/i, {}, LAZY_SECTION_WAIT)).toBeInTheDocument();
    expect(screen.getByText(/local storage & privacy/i)).toBeInTheDocument();
  });

  it("filters settings in real time via search input and allows configuration", async () => {
    renderDrawer();
    fireEvent.click(screen.getByText("open-settings"));
    await act(async () => {});

    const searchInput = screen.getByPlaceholderText(/search settings/i);
    act(() => searchInput.focus());
    fireEvent.change(searchInput, { target: { value: "polar" } });

    expect(screen.getByText(/polar contacts & hydrogen bonds/i)).toBeInTheDocument();
    const configBtn = screen.getByRole("button", { name: /configure/i });
    fireEvent.click(configBtn);

    expect(screen.getByRole("tab", { name: /viewport/i })).toHaveAttribute("aria-selected", "true");
  });

  it("refuses an autofilled sign-in address in the filter field", async () => {
    function ConnectionsOpener() {
      const { openSettingsTab } = useSettings();
      return (
        <>
          <button onClick={() => openSettingsTab("connections")}>configure-connections</button>
          <SettingsDrawer />
        </>
      );
    }
    render(
      <SettingsProvider>
        <ConnectionsOpener />
      </SettingsProvider>
    );

    fireEvent.click(screen.getByText("configure-connections"));
    await act(async () => {});

    const searchInput = screen.getByPlaceholderText(/search settings/i);

    // What Chrome's password manager (and most autofill extensions) does to any text field it
    // misreads as a username: write a credential into a field nobody is typing in.
    fireEvent.input(searchInput, {
      inputType: "insertText",
      target: { value: "huthaifa.haj.ahmad@gmail.com" }
    });

    expect(searchInput).toHaveValue("");
    expect(screen.queryByText(/settings found/i)).not.toBeInTheDocument();
    // The Configure click still lands where it said it would.
    expect(screen.getByRole("tabpanel")).toHaveAttribute("aria-labelledby", "settings-tab-connections");

    // A filler that writes the DOM without firing an event leaves the box looking filled; the
    // field re-syncs to the query when it takes focus.
    (searchInput as HTMLInputElement).value = "huthaifa.haj.ahmad@gmail.com";
    fireEvent.focus(searchInput);
    expect(searchInput).toHaveValue("");

    // A password manager that focuses and then writes is still refused.
    act(() => searchInput.focus());
    fireEvent.input(searchInput, {
      inputType: "insertReplacementText",
      target: { value: "huthaifa.haj.ahmad@gmail.com" }
    });
    expect(searchInput).toHaveValue("");
    expect(screen.queryByText(/settings found/i)).not.toBeInTheDocument();

    // The guard refuses autofill, not the reader.
    fireEvent.change(searchInput, { target: { value: "polar" } });
    expect(searchInput).toHaveValue("polar");
    expect(screen.getByText(/polar contacts & hydrogen bonds/i)).toBeInTheDocument();
  });

  it("focuses search with '/' and clears it with the first Escape before closing", async () => {
    renderDrawer();
    fireEvent.click(screen.getByText("open-settings"));
    await act(async () => {});

    const searchInput = screen.getByPlaceholderText(/search settings/i);
    fireEvent.keyDown(window, { key: "/" });
    expect(searchInput).toHaveFocus();

    fireEvent.change(searchInput, { target: { value: "cache" } });
    expect(screen.getByText(/purge client & server caches/i)).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(searchInput).toHaveValue("");
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument(), { timeout: 3000 });
  });

  it("offers the color scheme as a radio group", async () => {
    renderDrawer();
    fireEvent.click(screen.getByText("open-settings"));
    await act(async () => {});

    const group = screen.getByRole("radiogroup", { name: /color scheme/i });
    expect(group).toBeInTheDocument();
    const light = screen.getByRole("radio", { name: /light/i });
    fireEvent.click(light);
    expect(light).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radio", { name: /dark/i })).toHaveAttribute("aria-checked", "false");
  });

  it("jumps from a search result to the matching row and highlights it", async () => {
    renderDrawer();
    fireEvent.click(screen.getByText("open-settings"));
    await act(async () => {});

    const searchInput = screen.getByPlaceholderText(/search settings/i);
    act(() => searchInput.focus());
    fireEvent.change(searchInput, { target: { value: "japanfold" } });
    fireEvent.click(screen.getByRole("button", { name: /configure japanfold api key/i }));

    expect(screen.getByRole("tab", { name: /connections/i })).toHaveAttribute("aria-selected", "true");
    // The earlier version of this block looked the row up and asserted nothing, so it passed even
    // when the drawer stopped showing the row at all (issue #339).
    //
    // The row itself is in the document as soon as the click returns, because switching tab renders
    // the Connections panel synchronously. The two things that make the jump USEFUL are not:
    // `settings-flash`, which shows the reader which of the rows it landed on, and moving keyboard
    // focus into that row's control, are both done inside a later requestAnimationFrame. All three
    // are therefore awaited together, or the focus check races the frame that sets it.
    await waitFor(() => {
      const row = document.querySelector<HTMLElement>('[data-setting-title="JapanFold API key"]');
      expect(row, "the Connections panel shows the row the search pointed at").not.toBeNull();
      expect(row!.className, "the row the jump landed on is flashed").toContain("settings-flash");
      expect(row!.contains(document.activeElement), "focus moved into the row's own control").toBe(true);
    }, LAZY_SECTION_WAIT);
  });

  it("marks .app-shell inert while open and pulls escaped focus back into the drawer", async () => {
    function ShellWithDrawer() {
      const { openSettingsTab } = useSettings();
      return (
        <>
          <div className="app-shell">
            <button onClick={() => openSettingsTab("appearance")}>open-shell-settings</button>
            <button data-testid="outside-btn">outside-btn</button>
          </div>
          <SettingsDrawer />
        </>
      );
    }
    render(
      <SettingsProvider>
        <ShellWithDrawer />
      </SettingsProvider>
    );
    const shell = document.querySelector<HTMLElement>(".app-shell")!;
    expect(shell.hasAttribute("inert")).toBe(false);

    fireEvent.click(screen.getByText("open-shell-settings"));
    await act(async () => {});

    const dialog = screen.getByRole("dialog");
    expect(shell.hasAttribute("inert")).toBe(true);

    const outside = screen.getByTestId("outside-btn");
    fireEvent.focusIn(outside);
    expect(dialog.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument(), { timeout: 3000 });
    expect(shell.hasAttribute("inert")).toBe(false);
  });

  it("keeps settings-flash across the pendingAnchor cleanup render and removes it after the flash timeout", async () => {
    vi.useFakeTimers();
    renderDrawer();
    fireEvent.click(screen.getByText("open-settings"));
    await act(async () => {});

    const searchInput = screen.getByPlaceholderText(/search settings/i);
    act(() => searchInput.focus());
    fireEvent.change(searchInput, { target: { value: "reduce motion" } });
    fireEvent.click(screen.getByRole("button", { name: /configure reduce motion in appearance/i }));

    act(() => {
      vi.advanceTimersByTime(20);
    });

    const row = document.querySelector<HTMLElement>('[data-setting-title="Reduce motion"]')!;
    expect(row).not.toBeNull();
    expect(row.classList.contains("settings-flash")).toBe(true);
    expect(row.contains(document.activeElement)).toBe(true);

    act(() => {
      vi.advanceTimersByTime(1700);
    });
    expect(row.classList.contains("settings-flash")).toBe(true);

    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(row.classList.contains("settings-flash")).toBe(false);
  });

  it("waits for a lazily loaded section to mount before flashing and focusing the target row", async () => {
    const realSetTimeout = window.setTimeout;
    vi.useFakeTimers();
    const observeSpy = vi.spyOn(MutationObserver.prototype, "observe");
    const disconnectSpy = vi.spyOn(MutationObserver.prototype, "disconnect");

    renderDrawer();
    fireEvent.click(screen.getByText("open-settings"));
    await act(async () => {});

    const searchInput = screen.getByPlaceholderText(/search settings/i);
    act(() => searchInput.focus());
    fireEvent.change(searchInput, { target: { value: "acmg" } });
    fireEvent.click(screen.getByRole("button", { name: /configure acmg weighting model in analysis/i }));

    expect(screen.getByRole("status")).toHaveTextContent(/loading section/i);

    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(observeSpy).toHaveBeenCalledWith(screen.getByRole("tabpanel"), {
      childList: true,
      subtree: true
    });
    expect(disconnectSpy).not.toHaveBeenCalled();

    for (let i = 0; i < 500 && !document.querySelector('[data-setting-title="ACMG weighting model"]'); i++) {
      await act(async () => {
        await new Promise<void>((r) => realSetTimeout(r, 10));
      });
    }

    const row = document.querySelector<HTMLElement>('[data-setting-title="ACMG weighting model"]')!;
    expect(row).not.toBeNull();
    expect(disconnectSpy).toHaveBeenCalled();
    expect(row.classList.contains("settings-flash")).toBe(true);
    expect(row.contains(document.activeElement)).toBe(true);

    act(() => {
      vi.advanceTimersByTime(1700);
    });
    expect(row.classList.contains("settings-flash")).toBe(true);

    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(row.classList.contains("settings-flash")).toBe(false);
  });

  it("isolates a failing lazy settings section behind an inline alert and recovers on tab switch", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    sequenceTestControl.mode = "throw";

    renderDrawer();
    fireEvent.click(screen.getByText("open-settings"));
    await act(async () => {});

    fireEvent.click(screen.getByRole("tab", { name: /sequence/i }));

    const alert = await screen.findByRole("alert", {}, LAZY_SECTION_WAIT);
    expect(alert).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByRole("tablist", { name: /settings sections/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: /appearance/i }));

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("radiogroup", { name: /color scheme/i })).toBeInTheDocument();
  });

  it("does not steal focus when the user focuses another control before a lazy section finishes loading", async () => {
    vi.useFakeTimers();
    let resolveSequence!: () => void;
    sequenceTestControl.mode = "suspend";
    sequenceTestControl.pending = new Promise<void>((resolve) => {
      resolveSequence = resolve;
    });

    renderDrawer();
    fireEvent.click(screen.getByText("open-settings"));
    await act(async () => {});

    const searchInput = screen.getByPlaceholderText(/search settings/i);
    act(() => searchInput.focus());
    fireEvent.change(searchInput, { target: { value: "ribbon slice" } });
    fireEvent.click(screen.getByRole("button", { name: /configure ribbon slice size in sequence/i }));

    expect(screen.getByRole("status")).toHaveTextContent(/loading section/i);

    act(() => {
      vi.advanceTimersByTime(20);
    });

    const doneBtn = screen.getByRole("button", { name: /^done$/i });
    act(() => {
      doneBtn.focus();
    });
    expect(doneBtn).toHaveFocus();

    sequenceTestControl.mode = "real";
    await act(async () => {
      resolveSequence();
      await sequenceTestControl.pending;
    });
    await act(async () => {
      vi.advanceTimersByTime(20);
    });

    const row = document.querySelector<HTMLElement>('[data-setting-title="Visible slice size"]')!;
    expect(row).not.toBeNull();
    expect(row.classList.contains("settings-flash")).toBe(true);
    expect(doneBtn).toHaveFocus();
    expect(row.contains(document.activeElement)).toBe(false);
  });

  it("re-arms the 5s pendingAnchor timeout once loading status clears and caps waiting at 15s", async () => {
    vi.useFakeTimers();
    let resolveSequence!: () => void;
    sequenceTestControl.mode = "suspend";
    sequenceTestControl.pending = new Promise<void>((resolve) => {
      resolveSequence = resolve;
    });
    const observeSpy = vi.spyOn(MutationObserver.prototype, "observe");
    const disconnectSpy = vi.spyOn(MutationObserver.prototype, "disconnect");

    renderDrawer();
    fireEvent.click(screen.getByText("open-settings"));
    await act(async () => {});

    const searchInput = screen.getByPlaceholderText(/search settings/i);
    act(() => searchInput.focus());
    fireEvent.change(searchInput, { target: { value: "ribbon slice" } });
    fireEvent.click(screen.getByRole("button", { name: /configure ribbon slice size in sequence/i }));

    expect(screen.getByRole("status")).toHaveTextContent(/loading section/i);

    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(observeSpy).toHaveBeenCalledWith(screen.getByRole("tabpanel"), {
      childList: true,
      subtree: true
    });
    expect(disconnectSpy).not.toHaveBeenCalled();

    // Still loading past 5s: must not give up yet.
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(screen.getByRole("status")).toHaveTextContent(/loading section/i);
    expect(disconnectSpy).not.toHaveBeenCalled();

    // Status clears into a panel without the target row: re-arms a fresh 5s timer.
    sequenceTestControl.mode = "empty";
    await act(async () => {
      resolveSequence();
      await sequenceTestControl.pending;
    });
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(4900);
    });
    expect(disconnectSpy).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
  });

  it("caps pendingAnchor observation at 15s even when loading status stays mounted", async () => {
    vi.useFakeTimers();
    let resolveSequence!: () => void;
    sequenceTestControl.mode = "suspend";
    sequenceTestControl.pending = new Promise<void>((resolve) => {
      resolveSequence = resolve;
    });
    const disconnectSpy = vi.spyOn(MutationObserver.prototype, "disconnect");

    renderDrawer();
    fireEvent.click(screen.getByText("open-settings"));
    await act(async () => {});

    const searchInput = screen.getByPlaceholderText(/search settings/i);
    act(() => searchInput.focus());
    fireEvent.change(searchInput, { target: { value: "ribbon slice" } });
    fireEvent.click(screen.getByRole("button", { name: /configure ribbon slice size in sequence/i }));

    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(screen.getByRole("status")).toHaveTextContent(/loading section/i);

    act(() => {
      vi.advanceTimersByTime(14800);
    });
    expect(disconnectSpy).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(disconnectSpy).toHaveBeenCalledTimes(1);

    // Unblock suspended promise and confirm mounting after timeout does not flash the row.
    sequenceTestControl.mode = "real";
    await act(async () => {
      resolveSequence();
      await sequenceTestControl.pending;
    });
    const row = document.querySelector<HTMLElement>('[data-setting-title="Visible slice size"]')!;
    expect(row).not.toBeNull();
    expect(row.classList.contains("settings-flash")).toBe(false);
  });

  it("schedules idle preloading with requestIdleCallback and cancels it on close when outside Vitest", async () => {
    const originalVi = (globalThis as Record<string, unknown>).vi;
    const originalRic = (window as unknown as Record<string, unknown>).requestIdleCallback;
    const originalCic = (window as unknown as Record<string, unknown>).cancelIdleCallback;
    const ricMock = vi.fn().mockReturnValue(42);
    const cicMock = vi.fn();

    Object.defineProperty(window, "requestIdleCallback", { value: ricMock, configurable: true, writable: true });
    Object.defineProperty(window, "cancelIdleCallback", { value: cicMock, configurable: true, writable: true });
    delete (globalThis as Record<string, unknown>).vi;

    try {
      renderDrawer();
      fireEvent.click(screen.getByText("open-settings"));
      await act(async () => {});

      expect(ricMock).toHaveBeenCalledTimes(1);

      fireEvent.keyDown(window, { key: "Escape" });
      await act(async () => {});
      expect(cicMock).toHaveBeenCalledWith(42);
    } finally {
      (globalThis as Record<string, unknown>).vi = originalVi;
      if (originalRic === undefined) {
        delete (window as unknown as Record<string, unknown>).requestIdleCallback;
      } else {
        Object.defineProperty(window, "requestIdleCallback", { value: originalRic, configurable: true, writable: true });
      }
      if (originalCic === undefined) {
        delete (window as unknown as Record<string, unknown>).cancelIdleCallback;
      } else {
        Object.defineProperty(window, "cancelIdleCallback", { value: originalCic, configurable: true, writable: true });
      }
    }
  });

  it("falls back to setTimeout(150) for idle preloading and clears it on close when requestIdleCallback is unavailable", async () => {
    const originalVi = (globalThis as Record<string, unknown>).vi;
    const originalRic = (window as unknown as Record<string, unknown>).requestIdleCallback;
    const setTimeoutSpy = vi.spyOn(window, "setTimeout");
    const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");

    delete (window as unknown as Record<string, unknown>).requestIdleCallback;
    delete (globalThis as Record<string, unknown>).vi;

    try {
      renderDrawer();
      fireEvent.click(screen.getByText("open-settings"));
      await act(async () => {});

      const preloadCall = setTimeoutSpy.mock.calls.find((call) => call[1] === 150);
      expect(preloadCall).toBeDefined();
      const callIdx = setTimeoutSpy.mock.calls.indexOf(preloadCall!);
      const preloadTimerId = setTimeoutSpy.mock.results[callIdx]?.value;

      fireEvent.keyDown(window, { key: "Escape" });
      await act(async () => {});
      expect(clearTimeoutSpy).toHaveBeenCalledWith(preloadTimerId);
    } finally {
      (globalThis as Record<string, unknown>).vi = originalVi;
      if (originalRic !== undefined) {
        Object.defineProperty(window, "requestIdleCallback", { value: originalRic, configurable: true, writable: true });
      }
    }
  });
});
