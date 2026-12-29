// @vitest-environment jsdom
/**
 * useLiteratureSearch.test.tsx — the request rules of the Literature tab, tested without its screen.
 *
 * The hook decides which search runs and which answer is allowed onto the screen. Its mistakes are
 * silent: a duplicated search looks like a slow one, and a slow old answer overwriting a newer one
 * looks like a wrong list. The API client is mocked so each test controls when every reply arrives.
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useVariantAnalysisStore } from "../../../stores/useVariantAnalysisStore";

const hoisted = vi.hoisted(() => {
  const getLiterature = vi.fn();
  return { getLiterature, client: { apiClient: { getLiterature } } };
});
vi.mock("../../../apiClient", () => ({ useApiClient: () => hoisted.client }));

import { useLiteratureSearch, type UseLiteratureSearchOptions } from "../useLiteratureSearch";

const paper = (id: string) => ({ id, title: `Paper ${id}`, abstract: "", authors: "A", journal: "J", year: 2026 });
const reply = (ids: string[]) => ({ gene: "NAE1", citations: ids.map(paper), hitCount: ids.length, degraded: false, pageSize: 25 });

const base: UseLiteratureSearchOptions = {
  gene: "NAE1",
  variant: "",
  uniprotId: "",
  searchQuery: "",
  searchVersion: 0,
  variantQuery: null,
  onResetFilters: () => {},
};

/** A reply the test settles by hand, so it can decide which request finishes first. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((r, rej) => {
    resolve = r;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  hoisted.getLiterature.mockReset();
});

describe("useLiteratureSearch", () => {
  it("runs one search for a query it executed itself, not a second when the shared query echoes back", async () => {
    hoisted.getLiterature.mockResolvedValue(reply(["1"]));
    const onSearchQueryChange = vi.fn();
    const { result, rerender } = renderHook((props: UseLiteratureSearchOptions) => useLiteratureSearch(props), {
      initialProps: { ...base, onSearchQueryChange },
    });
    await waitFor(() => expect(result.current.citations).toHaveLength(1));
    expect(hoisted.getLiterature).toHaveBeenCalledTimes(1);

    act(() => result.current.runSearch(false, "NAE1 AND neddylation"));
    await waitFor(() => expect(hoisted.getLiterature).toHaveBeenCalledTimes(2));
    expect(onSearchQueryChange).toHaveBeenCalledWith("NAE1 AND neddylation");

    // The parent stores the new query and passes it back: that echo must not start a third request.
    rerender({ ...base, searchQuery: "NAE1 AND neddylation", onSearchQueryChange });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(hoisted.getLiterature).toHaveBeenCalledTimes(2);
  });

  it("still runs an unrelated change that lands before the shared query echoes back, and still skips the echo", async () => {
    hoisted.getLiterature.mockResolvedValue(reply(["1"]));
    const onSearchQueryChange = vi.fn();
    const { result, rerender } = renderHook((props: UseLiteratureSearchOptions) => useLiteratureSearch(props), {
      initialProps: { ...base, onSearchQueryChange },
    });
    await waitFor(() => expect(result.current.citations).toHaveLength(1));

    act(() => result.current.runSearch(false, "NAE1 AND neddylation"));
    await waitFor(() => expect(hoisted.getLiterature).toHaveBeenCalledTimes(2));

    // A different protein arrives before the parent has stored the new query. It is not the echo.
    rerender({ ...base, uniprotId: "Q13564", onSearchQueryChange });
    await waitFor(() => expect(hoisted.getLiterature).toHaveBeenCalledTimes(3));
    expect(hoisted.getLiterature.mock.calls[2][4]).toMatchObject({ uniprot: "Q13564" });

    // The echo that follows is still the hook's own query and must not start a fourth request.
    rerender({ ...base, uniprotId: "Q13564", searchQuery: "NAE1 AND neddylation", onSearchQueryChange });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(hoisted.getLiterature).toHaveBeenCalledTimes(3);
  });

  it("searches again when the inspector re-applies the same query", async () => {
    hoisted.getLiterature.mockResolvedValue(reply(["1"]));
    const { result, rerender } = renderHook((props: UseLiteratureSearchOptions) => useLiteratureSearch(props), {
      initialProps: { ...base, searchQuery: "NAE1 AND x" },
    });
    await waitFor(() => expect(result.current.citations).toHaveLength(1));
    expect(hoisted.getLiterature).toHaveBeenCalledTimes(1);

    // Same text, new version: the only way "Run this query" can retry after an error.
    rerender({ ...base, searchQuery: "NAE1 AND x", searchVersion: 1 });
    await waitFor(() => expect(hoisted.getLiterature).toHaveBeenCalledTimes(2));
  });

  it("lets only the newest request write the list, even when an older one answers last", async () => {
    const first = deferred<ReturnType<typeof reply>>();
    const second = deferred<ReturnType<typeof reply>>();
    hoisted.getLiterature.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { result } = renderHook(() => useLiteratureSearch(base));
    await waitFor(() => expect(hoisted.getLiterature).toHaveBeenCalledTimes(1));

    act(() => result.current.runSearch(false, "NAE1 AND newer"));
    await waitFor(() => expect(hoisted.getLiterature).toHaveBeenCalledTimes(2));

    await act(async () => { second.resolve(reply(["new"])); });
    await waitFor(() => expect(result.current.citations.map(c => c.id)).toEqual(["new"]));
    await act(async () => { first.resolve(reply(["old"])); });
    expect(result.current.citations.map(c => c.id)).toEqual(["new"]);
    expect(result.current.isLoading).toBe(false);
  });

  it("keeps the list on screen when a retry of the same query fails", async () => {
    hoisted.getLiterature.mockResolvedValueOnce(reply(["1"])).mockRejectedValueOnce(new Error("upstream down"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { result } = renderHook(() => useLiteratureSearch(base));
    await waitFor(() => expect(result.current.citations).toHaveLength(1));

    act(() => result.current.runSearch(false));
    await waitFor(() => expect(result.current.error).toBeTruthy());
    expect(result.current.citations.map(c => c.id)).toEqual(["1"]);
    spy.mockRestore();
  });

  describe("paging", () => {
    const firstPage = { ...reply(["1", "2"]), nextCursor: "c2" };

    it("adds the next page after the loaded papers, skips repeats, and moves the cursor on", async () => {
      hoisted.getLiterature.mockResolvedValueOnce(firstPage).mockResolvedValueOnce({ ...reply(["2", "3"]), nextCursor: null });
      const { result } = renderHook(() => useLiteratureSearch(base));
      await waitFor(() => expect(result.current.citations).toHaveLength(2));

      await act(() => result.current.loadMore());
      expect(result.current.citations.map(c => c.id)).toEqual(["1", "2", "3"]);
      expect(result.current.response?.nextCursor).toBeNull();
      expect(hoisted.getLiterature.mock.calls[1][4]).toEqual({ cursor: "c2" });
    });

    it("keeps the loaded papers and the same cursor when the next page does not load", async () => {
      hoisted.getLiterature.mockResolvedValueOnce(firstPage).mockResolvedValueOnce({ ...reply([]), degraded: true });
      const { result } = renderHook(() => useLiteratureSearch(base));
      await waitFor(() => expect(result.current.citations).toHaveLength(2));

      await act(() => result.current.loadMore());
      expect(result.current.moreError).toMatch(/next page did not load/);
      expect(result.current.citations.map(c => c.id)).toEqual(["1", "2"]);
      expect(result.current.response?.nextCursor).toBe("c2");
      expect(result.current.moreLoading).toBe(false);
    });
  });

  describe("variant probe", () => {
    const variantQuery = "NAE1 AND (\"D116G\")";
    const answer = (probe: unknown) => (_gene: string, _force: boolean, _signal: unknown, query?: string) => Promise.resolve(query === variantQuery ? probe : reply(["1"]));

    it("counts the records that name the variant, with its own search", async () => {
      hoisted.getLiterature.mockImplementation(answer({ ...reply([]), hitCount: 7 }));
      const { result } = renderHook(() => useLiteratureSearch({ ...base, variantQuery }));
      await waitFor(() => expect(result.current.probe).toEqual({ state: "done", hitCount: 7 }));
    });

    it("reports a probe that did not answer as an error, never as a count of zero", async () => {
      hoisted.getLiterature.mockImplementation(answer({ ...reply([]), degraded: true, hitCount: 0 }));
      const { result } = renderHook(() => useLiteratureSearch({ ...base, variantQuery }));
      await waitFor(() => expect(result.current.probe).toEqual({ state: "error", hitCount: null }));
    });

    it("sends one request on variant-scope mount and satisfies the probe from it", async () => {
      hoisted.getLiterature.mockResolvedValue({ ...reply(["v1"]), hitCount: 7 });
      const { result } = renderHook(() => useLiteratureSearch({ ...base, searchQuery: variantQuery, variantQuery }));
      await waitFor(() => expect(result.current.probe).toEqual({ state: "done", hitCount: 7 }));
      expect(result.current.citations.map(c => c.id)).toEqual(["v1"]);
      expect(hoisted.getLiterature).toHaveBeenCalledTimes(1);
    });

    it("reuses the answered variant probe when switching back to gene scope", async () => {
      hoisted.getLiterature
        .mockResolvedValueOnce({ ...reply(["v1"]), hitCount: 7 })
        .mockResolvedValueOnce({ ...reply(["g1", "g2"]), hitCount: 42 });
      const { result } = renderHook(() => useLiteratureSearch({ ...base, searchQuery: variantQuery, variantQuery }));
      await waitFor(() => expect(result.current.probe).toEqual({ state: "done", hitCount: 7 }));
      expect(hoisted.getLiterature).toHaveBeenCalledTimes(1);

      act(() => result.current.runSearch(false, ""));
      await waitFor(() => expect(result.current.citations.map(c => c.id)).toEqual(["g1", "g2"]));
      expect(result.current.geneHitCount).toBe(42);
      expect(result.current.probe).toEqual({ state: "done", hitCount: 7 });
      expect(hoisted.getLiterature).toHaveBeenCalledTimes(2);
      expect(hoisted.getLiterature.mock.calls[1][3]).toBeUndefined();
    });

    it("runs the background probe when a variant-scope load aborts before finishing with onSearchQueryChange omitted", async () => {
      const firstVariant = deferred<ReturnType<typeof reply>>();
      const geneReq = deferred<ReturnType<typeof reply>>();
      const bgProbe = deferred<Omit<ReturnType<typeof reply>, "hitCount"> & { hitCount: number | null }>();
      hoisted.getLiterature
        .mockReturnValueOnce(firstVariant.promise)
        .mockReturnValueOnce(geneReq.promise)
        .mockReturnValueOnce(bgProbe.promise);
      const { result } = renderHook(() => useLiteratureSearch({ ...base, searchQuery: variantQuery, variantQuery }));
      await waitFor(() => expect(hoisted.getLiterature).toHaveBeenCalledTimes(1));
      expect(result.current.probe).toEqual({ state: "loading", hitCount: null });

      act(() => result.current.runSearch(false, ""));
      await waitFor(() => expect(hoisted.getLiterature).toHaveBeenCalledTimes(3));
      expect((hoisted.getLiterature.mock.calls[0][2] as AbortSignal).aborted).toBe(true);
      expect(hoisted.getLiterature.mock.calls[1][3]).toBeUndefined();
      expect(hoisted.getLiterature.mock.calls[2][3]).toBe(variantQuery);

      await act(async () => {
        geneReq.resolve({ ...reply(["g1"]), hitCount: 12 });
        bgProbe.resolve({ ...reply([]), hitCount: 7 });
      });
      await waitFor(() => expect(result.current.probe).toEqual({ state: "done", hitCount: 7 }));
      await act(async () => {
        firstVariant.resolve({ ...reply(["stale"]), hitCount: 99 });
      });
      expect(result.current.citations.map(c => c.id)).toEqual(["g1"]);
      expect(result.current.geneHitCount).toBe(12);
      expect(result.current.probe).toEqual({ state: "done", hitCount: 7 });
    });

    it("marks a degraded initial variant-scope load as a probe error", async () => {
      hoisted.getLiterature.mockResolvedValueOnce({ ...reply([]), degraded: true, hitCount: null });
      const { result } = renderHook(() => useLiteratureSearch({ ...base, searchQuery: variantQuery, variantQuery }));
      await waitFor(() => expect(result.current.probe).toEqual({ state: "error", hitCount: null }));
      expect(hoisted.getLiterature).toHaveBeenCalledTimes(1);
    });

    it("sets probe error on a rejected initial variant-scope load and preserves done across failed forceSync refreshes", async () => {
      hoisted.getLiterature
        .mockRejectedValueOnce(new Error("Europe PMC down"))
        .mockResolvedValueOnce({ ...reply(["v1"]), hitCount: 9 })
        .mockRejectedValueOnce(new Error("transient timeout"))
        .mockResolvedValueOnce({ ...reply([]), degraded: true, hitCount: null });
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const { result } = renderHook(() => useLiteratureSearch({ ...base, searchQuery: variantQuery, variantQuery }));
        await waitFor(() => expect(result.current.probe).toEqual({ state: "error", hitCount: null }));
        expect(result.current.error).toBeTruthy();
        expect(hoisted.getLiterature).toHaveBeenCalledTimes(1);

        act(() => result.current.runSearch(true));
        await waitFor(() => expect(result.current.probe).toEqual({ state: "done", hitCount: 9 }));
        expect(result.current.citations.map(c => c.id)).toEqual(["v1"]);
        expect(hoisted.getLiterature).toHaveBeenCalledTimes(2);

        act(() => result.current.runSearch(true));
        await waitFor(() => expect(result.current.error).toBeTruthy());
        expect(hoisted.getLiterature).toHaveBeenCalledTimes(3);
        expect(result.current.citations.map(c => c.id)).toEqual(["v1"]);
        expect(result.current.probe).toEqual({ state: "done", hitCount: 9 });

        act(() => result.current.runSearch(true));
        await waitFor(() => expect(result.current.response?.degraded).toBe(true));
        expect(hoisted.getLiterature).toHaveBeenCalledTimes(4);
        expect(result.current.probe).toEqual({ state: "done", hitCount: 9 });
      } finally {
        spy.mockRestore();
      }
    });

    it("settles cleanly without duplicate probes under React.StrictMode double-mount", async () => {
      hoisted.getLiterature.mockResolvedValue({ ...reply(["v1"]), hitCount: 7 });
      const { result } = renderHook(
        () => useLiteratureSearch({ ...base, searchQuery: variantQuery, variantQuery }),
        { reactStrictMode: true },
      );
      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
        expect(result.current.probe).toEqual({ state: "done", hitCount: 7 });
      });
      expect(result.current.citations.map(c => c.id)).toEqual(["v1"]);
      expect(hoisted.getLiterature).toHaveBeenCalledTimes(2);
      expect((hoisted.getLiterature.mock.calls[0][2] as AbortSignal).aborted).toBe(true);
      expect((hoisted.getLiterature.mock.calls[1][2] as AbortSignal).aborted).toBe(false);
    });

    it("cancels an in-flight background probe when switching from gene scope to variant scope", async () => {
      const geneInitial = deferred<ReturnType<typeof reply>>();
      const bgProbe = deferred<Omit<ReturnType<typeof reply>, "hitCount"> & { hitCount: number | null }>();
      const variantMain = deferred<ReturnType<typeof reply>>();
      hoisted.getLiterature
        .mockReturnValueOnce(geneInitial.promise)
        .mockReturnValueOnce(bgProbe.promise)
        .mockReturnValueOnce(variantMain.promise);
      const { result } = renderHook(() => useLiteratureSearch({ ...base, searchQuery: "", variantQuery }));
      await waitFor(() => expect(hoisted.getLiterature).toHaveBeenCalledTimes(2));
      expect(hoisted.getLiterature.mock.calls[0][3]).toBeUndefined();
      expect(hoisted.getLiterature.mock.calls[1][3]).toBe(variantQuery);

      await act(async () => {
        geneInitial.resolve({ ...reply(["g1"]), hitCount: 10 });
      });
      await waitFor(() => expect(result.current.citations.map(c => c.id)).toEqual(["g1"]));

      act(() => result.current.runSearch(false, variantQuery));
      await waitFor(() => expect(hoisted.getLiterature).toHaveBeenCalledTimes(3));
      expect((hoisted.getLiterature.mock.calls[1][2] as AbortSignal).aborted).toBe(true);
      expect(hoisted.getLiterature.mock.calls[2][3]).toBe(variantQuery);

      await act(async () => {
        bgProbe.resolve({ ...reply([]), degraded: true, hitCount: null });
      });
      expect(result.current.probe).toEqual({ state: "loading", hitCount: null });

      await act(async () => {
        variantMain.resolve({ ...reply(["v1"]), hitCount: 7 });
      });
      await waitFor(() => expect(result.current.probe).toEqual({ state: "done", hitCount: 7 }));
      expect(result.current.citations.map(c => c.id)).toEqual(["v1"]);
    });
  });

  it("marks a search still running when the tab closes as skipped, not as running forever", async () => {
    const store = useVariantAnalysisStore.getState();
    const before = store.analysisState;
    store.setAnalysisState(prev => ({ ...prev, result: { metadata: { gene: "NAE1", variant: "", uniprotId: "", pipelineRunId: "run-1", pipelineStages: {} } } as any }));
    hoisted.getLiterature.mockReturnValue(new Promise(() => {}));
    try {
      const { unmount } = renderHook(() => useLiteratureSearch(base));
      await waitFor(() => expect(useVariantAnalysisStore.getState().analysisState.result?.metadata?.pipelineStages?.literature).toBe("running"));
      unmount();
      expect(useVariantAnalysisStore.getState().analysisState.result?.metadata?.pipelineStages?.literature).toBe("skipped");
    } finally {
      useVariantAnalysisStore.getState().setAnalysisState(() => before);
    }
  });
});
