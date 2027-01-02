// @vitest-environment jsdom
import { renderHook, act } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import React from "react";
import { useBiophysicalModeling } from "../useBiophysicalModeling";
import { useVariantAnalysisStore } from "../../stores/useVariantAnalysisStore";
import { DevConsoleProvider } from "../../context/DevConsoleContext";

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <DevConsoleProvider>{children}</DevConsoleProvider>
);

describe("useBiophysicalModeling Hook State Binding", () => {
  beforeEach(() => {
    useVariantAnalysisStore.getState().resetVariantAnalysisState();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("exposes biophysical store controls without running legacy client polling", () => {
    renderHook(
      () => useBiophysicalModeling({ detectPocket: vi.fn() }),
      { wrapper }
    );

    act(() => {
      useVariantAnalysisStore.getState().setFoldingEnergetics({ foldx: 2.1, thermompnn: 1.5 } as any);
      useVariantAnalysisStore.getState().setThermompnnStatus("done");
    });

    const state = useVariantAnalysisStore.getState();
    expect(state.thermompnnStatus).toBe("done");
    expect(state.foldingEnergetics?.thermompnn).toBe(1.5);
  });

  it("detects pockets via apiClient and mirrors status into store", async () => {
    const pocket = { pockets: [{ id: 1, probability: 0.85 }] };
    const apiClient = { detectPocket: vi.fn().mockResolvedValue(pocket) };
    const { result } = renderHook(
      () => useBiophysicalModeling(apiClient),
      { wrapper }
    );

    await act(async () => {
      await result.current.fetchPocketInfo("ATOM 1 CA ALA A 1", "A", 42, "P00439");
    });

    expect(apiClient.detectPocket).toHaveBeenCalledWith(
      expect.objectContaining({ targetChain: "A", targetIndex: 42, uniprotId: "P00439" }),
      expect.any(AbortSignal)
    );
    expect(result.current.computedPocket).toEqual(pocket);
    expect(useVariantAnalysisStore.getState().computedPocket).toEqual(pocket);
    expect(result.current.isPocketLoading).toBe(false);
  });

  describe("a pocket retry that is overtaken", () => {
    const store = () => useVariantAnalysisStore.getState();
    const pocketOf = (probability: number) => ({ pockets: [{ id: 1, probability }] }) as any;

    /** One pending `detectPocket` per retry; `calls[i]` ends the i-th one. */
    function pendingRetries() {
      const calls: { signal: AbortSignal; resolve: (pocket: any) => void; reject: (error: Error) => void }[] = [];
      const apiClient = { detectPocket: vi.fn((_params: any, signal: AbortSignal) => new Promise((resolve, reject) => calls.push({ signal, resolve, reject }))) };
      const hook = renderHook(() => useBiophysicalModeling(apiClient), { wrapper });
      const retry = (residue: number) => act(() => { void hook.result.current.fetchPocketInfo("ATOM", "A", residue, "P00439"); });
      return { calls, hook, retry };
    }

    it.each([
      ["the viewer is reset", () => store().resetViewerState()],
      ["another variant is selected", () => store().setVariant("R408W")],
      ["a new run clears the pocket spinner", () => store().setIsPocketLoading(false)],
    ])("is aborted when %s, and its late answer is not shown", async (_name, overtake) => {
      const { calls, hook, retry } = pendingRetries();
      retry(42);
      expect(store().isPocketLoading).toBe(true);

      act(overtake);
      expect(calls[0].signal.aborted).toBe(true);
      expect(store().isPocketLoading).toBe(false);

      // The new variant's own pocket arrives first, then the old retry answers.
      act(() => store().setComputedPocket(pocketOf(0.2)));
      await act(async () => { calls[0].resolve(pocketOf(0.85)); });
      expect(store().computedPocket).toEqual(pocketOf(0.2));
      expect(hook.result.current.computedPocket).toBeNull();
      expect(hook.result.current.isPocketLoading).toBe(false);
    });

    it("does not report the old retry's failure, or stop the new run's spinner", async () => {
      const { calls, retry } = pendingRetries();
      retry(42);
      act(() => store().resetViewerState());
      act(() => store().setIsPocketLoading(true)); // the new variant's pocket is being computed
      await act(async () => { calls[0].reject(new Error("old failure")); });
      expect(store().pocketError).toBeNull();
      expect(store().isPocketLoading).toBe(true);
    });

    it("gives way to a newer retry, whose answer is the one shown", async () => {
      const { calls, hook, retry } = pendingRetries();
      retry(42);
      retry(43);
      expect(calls[0].signal.aborted).toBe(true);
      expect(calls[1].signal.aborted).toBe(false);
      await act(async () => { calls[0].resolve(pocketOf(0.1)); });
      expect(store().computedPocket).toBeNull();
      expect(store().isPocketLoading).toBe(true);
      await act(async () => { calls[1].resolve(pocketOf(0.85)); });
      expect(store().computedPocket).toEqual(pocketOf(0.85));
      expect(store().isPocketLoading).toBe(false);
      expect(hook.result.current.isPocketLoading).toBe(false);
    });

    it("is not disturbed by other engines' results for the same variant", async () => {
      const { calls, retry } = pendingRetries();
      retry(42);
      act(() => store().setFoldingEnergetics({ foldx: 2.1 } as any));
      expect(calls[0].signal.aborted).toBe(false);
      await act(async () => { calls[0].resolve(pocketOf(0.85)); });
      expect(store().computedPocket).toEqual(pocketOf(0.85));
    });

    it("is aborted when the page that asked for it is gone", () => {
      const { calls, hook, retry } = pendingRetries();
      retry(42);
      hook.unmount();
      expect(calls[0].signal.aborted).toBe(true);
    });
  });

  it("keeps primaryBiophysics referentially identical and notifies 0 Zustand subscribers on a no-op setFoldingEnergetics updater", () => {
    act(() => {
      useVariantAnalysisStore.getState().setFoldingEnergetics({ foldx: 2.1, thermompnn: 1.5 } as any);
    });

    const beforeState = useVariantAnalysisStore.getState();
    const beforePrimaryBiophysics = beforeState.primaryBiophysics;
    const beforeEnergetics = beforeState.foldingEnergetics;
    const subscriber = vi.fn();
    const unsubscribe = useVariantAnalysisStore.subscribe(subscriber);

    try {
      act(() => {
        useVariantAnalysisStore.getState().setFoldingEnergetics((prev: any) => prev);
      });
    } finally {
      unsubscribe();
    }

    const afterState = useVariantAnalysisStore.getState();
    expect(afterState.foldingEnergetics).toBe(beforeEnergetics);
    expect(afterState.primaryBiophysics).toBe(beforePrimaryBiophysics);
    expect(subscriber).toHaveBeenCalledTimes(0);
  });
});
