// @vitest-environment jsdom
/**
 * The FoldX pair is superposed in the browser: the hook loads the shared kernel on first use and
 * sends no request to `/structural-diff` or `/structural-align`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderHook, waitFor, act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFoldxSuperposition } from "../useFoldxSuperposition";
import { useVariantAnalysisStore } from "../../stores/useVariantAnalysisStore";
import { computeFoldxSuperposition } from "../../shared/foldxSuperposition";

vi.mock("../../shared/foldxSuperposition", async importOriginal => {
  const actual = await importOriginal<typeof import("../../shared/foldxSuperposition")>();
  return { ...actual, computeFoldxSuperposition: vi.fn(actual.computeFoldxSuperposition) };
});

// Under jsdom `import.meta.url` is not a file URL; Vitest runs from the repository root.
const WT = readFileSync(join(process.cwd(), "tools/structure-focus/sod1-afdb.pdb"), "utf8");
/** The same model with the site's side chain moved 0.4 Å: a valid FoldX pair for residue 50. */
const MUT = WT.split("\n")
  .map(line => {
    if (!line.startsWith("ATOM") || parseInt(line.slice(22, 26), 10) !== 50 || ["N", "CA", "C", "O"].includes(line.slice(12, 16).trim())) return line;
    return line.slice(0, 30) + (parseFloat(line.slice(30, 38)) + 0.4).toFixed(3).padStart(8) + line.slice(38);
  })
  .join("\n");

const store = () => useVariantAnalysisStore.getState();
const kernel = vi.mocked(computeFoldxSuperposition);

function apiClientWithoutHttp() {
  const refuse = () => Promise.reject(new Error("no request expected"));
  return { getStructuralDiff: vi.fn(refuse), structuralAlign: vi.fn(refuse), getAlphaFoldPdbWithProvenance: vi.fn(refuse), getPdbWithProvenance: vi.fn(refuse) };
}

function foldxRunFinished() {
  store().setFoldingEnergetics({ structureProvenance: { source: "alphafold" } });
  store().setFoldxWtPdb(WT);
  store().setMutantPdb(MUT);
  store().setFoldedResidueIndex(50);
  store().setFoldingStatus("success");
}

describe("useFoldxSuperposition", () => {
  const fetchSpy = vi.fn(() => Promise.reject(new Error("no request expected")));

  beforeEach(() => {
    store().resetVariantAnalysisState();
    vi.stubGlobal("fetch", fetchSpy);
    kernel.mockClear();
    fetchSpy.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("superposes FoldX's own pair in the browser, with no request to the server", async () => {
    foldxRunFinished();
    const apiClient = apiClientWithoutHttp();
    renderHook(() => useFoldxSuperposition(apiClient));

    await waitFor(() => expect(store().foldxReference.state).toBe("ready"), { timeout: 10_000 });
    expect(kernel).toHaveBeenCalledTimes(1);
    expect(kernel).toHaveBeenCalledWith({ wtPdb: WT, mutPdb: MUT, pos: 50, chain: "A", scope: "global", signal: expect.any(AbortSignal) });
    expect(store().foldxReference).toMatchObject({ basis: "foldx-paired" });
    expect(store().foldxAlignedPdb).toMatch(/^ATOM|^[A-Z]/);
    expect(store().foldxMetrics).toMatchObject({ alignmentScope: "global", deltaSasa: expect.any(Number), contactsDiff: expect.any(Object) });
    expect(store().foldxMetrics).not.toHaveProperty("alignedMutPdb");
    expect(store().structuralDiff).toMatchObject({ rmsd: expect.any(Number), mutantModel: "foldx-buildmodel" });
    expect(apiClient.getStructuralDiff).not.toHaveBeenCalled();
    expect(apiClient.structuralAlign).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("cancels the running superposition when the variant model goes away, and drops its late answer", async () => {
    let pending: { signal: AbortSignal; resolve: (value: any) => void } | null = null;
    kernel.mockImplementationOnce(params => new Promise(resolve => { pending = { signal: params.signal!, resolve }; }));
    foldxRunFinished();
    renderHook(() => useFoldxSuperposition(apiClientWithoutHttp()));
    await waitFor(() => expect(pending).not.toBeNull());

    act(() => store().setMutantPdb(null));
    expect(pending!.signal.aborted).toBe(true);

    await act(async () => {
      pending!.resolve({ diff: { rmsd: 9 }, alignedPdb: "LATE", metrics: { late: true } });
    });
    expect(store().foldxReference.state).toBe("idle");
    expect(store().foldxAlignedPdb).toBeNull();
    expect(store().foldxMetrics).toBeNull();
    expect(store().structuralDiff).toBeNull();
  });

  it("reports a failed superposition as unavailable, with the reason", async () => {
    kernel.mockImplementationOnce(() => Promise.reject(new Error("No matching CA atoms found")));
    foldxRunFinished();
    renderHook(() => useFoldxSuperposition(apiClientWithoutHttp()));

    await waitFor(() => expect(store().foldxReference.state).toBe("unavailable"));
    expect(store().foldxReference.reason).toBe("The superposition could not be computed: No matching CA atoms found");
  });
});
