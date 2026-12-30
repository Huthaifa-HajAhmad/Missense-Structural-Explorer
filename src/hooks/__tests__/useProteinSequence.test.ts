// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { useProteinSequence } from "../useProteinSequence";
import { useVariantAnalysisStore } from "../../stores/useVariantAnalysisStore";

const mockFetchWithAuth = vi.fn();

vi.mock("../../apiClient", () => ({
  useApiClient: () => ({ fetchWithAuth: mockFetchWithAuth })
}));

describe("useProteinSequence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useVariantAnalysisStore.setState({
      uniprotId: "",
      proteinSequence: null,
      analysisState: { result: null, isLoading: false, error: null }
    });
  });

  it("returns empty sequence when accession is empty or null", () => {
    const { result } = renderHook(() => useProteinSequence(""));
    expect(result.current.sequence).toBe("");
    expect(result.current.isLoading).toBe(false);
    expect(result.current.error).toBeNull();
    expect(mockFetchWithAuth).not.toHaveBeenCalled();
  });

  it("reports invalid identifier error for malformed accession", () => {
    const { result } = renderHook(() => useProteinSequence("not_an_accession!"));
    expect(result.current.sequence).toBe("");
    expect(result.current.isLoading).toBe(false);
    expect(result.current.error).toBe("Invalid UniProt ID identifier.");
    expect(mockFetchWithAuth).not.toHaveBeenCalled();
  });

  it("serves cached sequence immediately from Zustand store without network fetch", () => {
    useVariantAnalysisStore.setState({
      proteinSequence: { accession: "P00441", sequence: "MATKAVCVLK" }
    });

    const { result } = renderHook(() => useProteinSequence("P00441"));
    expect(result.current.sequence).toBe("MATKAVCVLK");
    expect(result.current.isLoading).toBe(false);
    expect(result.current.error).toBeNull();
    expect(mockFetchWithAuth).not.toHaveBeenCalled();
  });

  it("fetches sequence from API when not cached and publishes to store", async () => {
    mockFetchWithAuth.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ sequence: "MATKAVCVLKGDGPVQGIINFEQKESNGPVKVWGSIKGLTEGLHGFHVHEFGDNTAGCTSAGPHFNPLSRKHG" })
    });

    const { result } = renderHook(() => useProteinSequence("P00441"));
    expect(result.current.isLoading).toBe(true);

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    expect(result.current.sequence).toContain("MATKAVCVLK");
    expect(result.current.error).toBeNull();
    expect(mockFetchWithAuth).toHaveBeenCalledWith(
      "/api/v1/sequence/P00441",
      expect.objectContaining({ timeout: 10000, signal: expect.any(AbortSignal) })
    );

    const storeCached = useVariantAnalysisStore.getState().proteinSequence;
    expect(storeCached?.accession).toBe("P00441");
    expect(storeCached?.sequence).toContain("MATKAVCVLK");
  });

  it("handles fetch failure gracefully and sets error state", async () => {
    mockFetchWithAuth.mockResolvedValueOnce({
      ok: false,
      status: 500,
      statusText: "Internal Server Error"
    });

    const { result } = renderHook(() => useProteinSequence("P00441"));

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    expect(result.current.sequence).toBe("");
    expect(result.current.error).toBe("UniProt sequence data unavailable. Check network or server connection.");
  });

  it("aborts active controller on unmount", () => {
    let capturedSignal: AbortSignal | undefined;
    mockFetchWithAuth.mockImplementation((_url: string, opts: { signal?: AbortSignal }) => {
      capturedSignal = opts?.signal;
      return new Promise(() => {}); // never resolves
    });

    const { unmount } = renderHook(() => useProteinSequence("P00441"));
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    unmount();
    expect(capturedSignal?.aborted).toBe(true);
  });

  it("reuses matching analysisState.result.metadata.sequence without a network fetch", () => {
    useVariantAnalysisStore.setState({
      uniprotId: "P00439",
      proteinSequence: null,
      analysisState: {
        result: { metadata: { uniprotId: "p00439", sequence: "MSTAVLENPGLGRK" } } as any,
        isLoading: false,
        error: null
      }
    });

    const { result } = renderHook(() => useProteinSequence("P00439"));
    expect(result.current.sequence).toBe("MSTAVLENPGLGRK");
    expect(result.current.isLoading).toBe(false);
    expect(result.current.error).toBeNull();
    expect(mockFetchWithAuth).not.toHaveBeenCalled();
    expect(useVariantAnalysisStore.getState().proteinSequence).toEqual({
      accession: "P00439",
      sequence: "MSTAVLENPGLGRK"
    });
  });

  it("aborts in-flight cold fetch, cleans up listener, and ignores post-abort rejection when metadata sequence arrives first", async () => {
    let activeListeners = 0;
    const origSubscribe = useVariantAnalysisStore.subscribe.bind(useVariantAnalysisStore);
    const subscribeSpy = vi.spyOn(useVariantAnalysisStore, "subscribe").mockImplementation((listener) => {
      activeListeners += 1;
      const unsub = origSubscribe(listener);
      let removed = false;
      return () => {
        if (!removed) {
          removed = true;
          activeListeners -= 1;
        }
        unsub();
      };
    });

    let capturedSignal: AbortSignal | undefined;
    let rejectFetch!: (reason?: unknown) => void;
    mockFetchWithAuth.mockImplementation((_url: string, opts: { signal?: AbortSignal }) => {
      capturedSignal = opts?.signal;
      return new Promise((_resolve, reject) => {
        rejectFetch = reject;
      });
    });

    try {
      const { result } = renderHook(() => useProteinSequence("P00439"));
      expect(mockFetchWithAuth).toHaveBeenCalledTimes(1);
      expect(result.current.isLoading).toBe(true);
      expect(activeListeners).toBe(1);
      expect(capturedSignal?.aborted).toBe(false);

      act(() => {
        useVariantAnalysisStore.getState().setAnalysisState({
          result: { metadata: { uniprotId: "P00439", sequence: "MSTAVLENPGLGRK" } } as any,
          isLoading: true,
          error: null
        });
      });

      expect(capturedSignal?.aborted).toBe(true);
      expect(activeListeners).toBe(0);
      expect(result.current.sequence).toBe("MSTAVLENPGLGRK");
      expect(result.current.isLoading).toBe(false);
      expect(result.current.error).toBeNull();
      expect(useVariantAnalysisStore.getState().proteinSequence).toEqual({
        accession: "P00439",
        sequence: "MSTAVLENPGLGRK"
      });

      await act(async () => {
        rejectFetch(new Error("socket closed after abort"));
        await Promise.resolve();
      });

      expect(result.current.sequence).toBe("MSTAVLENPGLGRK");
      expect(result.current.error).toBeNull();
      expect(result.current.isLoading).toBe(false);
    } finally {
      subscribeSpy.mockRestore();
    }
  });

  it("cleans up the store subscription as soon as a cold fetch resolves before unmount", async () => {
    let activeListeners = 0;
    const origSubscribe = useVariantAnalysisStore.subscribe.bind(useVariantAnalysisStore);
    const subscribeSpy = vi.spyOn(useVariantAnalysisStore, "subscribe").mockImplementation((listener) => {
      activeListeners += 1;
      const unsub = origSubscribe(listener);
      let removed = false;
      return () => {
        if (!removed) {
          removed = true;
          activeListeners -= 1;
        }
        unsub();
      };
    });

    let resolveFetch!: (value: unknown) => void;
    mockFetchWithAuth.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        })
    );

    try {
      const { result } = renderHook(() => useProteinSequence("P00441"));
      expect(activeListeners).toBe(1);

      await act(async () => {
        resolveFetch({
          ok: true,
          status: 200,
          json: async () => ({ sequence: "MATKAVCVLK" })
        });
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.sequence).toBe("MATKAVCVLK");
      expect(activeListeners).toBe(0);
    } finally {
      subscribeSpy.mockRestore();
    }
  });

  it("never leaks the previous protein sequence on a cross-protein prop switch", () => {
    useVariantAnalysisStore.setState({
      uniprotId: "P00439",
      proteinSequence: { accession: "P00439", sequence: "PAH_SEQ_452" }
    });
    mockFetchWithAuth.mockImplementation(() => new Promise(() => {}));

    const frames: Array<{ id: string; sequence: string }> = [];
    const { result, rerender } = renderHook(
      ({ id }) => {
        const state = useProteinSequence(id);
        frames.push({ id, sequence: state.sequence });
        return state;
      },
      { initialProps: { id: "P00439" } }
    );

    expect(result.current.sequence).toBe("PAH_SEQ_452");

    rerender({ id: "P51587" });
    const switchedFrames = frames.filter((frame) => frame.id === "P51587");
    expect(switchedFrames.length).toBeGreaterThan(0);
    expect(switchedFrames.every((frame) => frame.sequence === "")).toBe(true);
    expect(result.current.isLoading).toBe(true);
  });
});
