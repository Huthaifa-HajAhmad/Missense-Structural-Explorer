// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import { useVariantAnalysisStore } from "../../stores/useVariantAnalysisStore";
import type { MasterView } from "../../types/ui";
import { canvasCoordinates, useStructureWorkspace, type CoordinateSources } from "../useStructureWorkspace";

// The hook reads the evidence model; it is replaced by a value the test controls.
const fake = vi.hoisted(() => ({
  modelViewMode: "wildtype" as "wildtype" | "mutant" | "superimposed",
  evidenceEnabled: undefined as boolean | undefined,
}));
vi.mock("../useStructure3dEvidence", () => ({
  useStructure3dEvidence: (enabled?: boolean) => {
    fake.evidenceEnabled = enabled;
    return { viewMode: fake.modelViewMode, canvas: { primary: null }, site: { position: null } };
  },
}));
// The real coordinate parsers, with their calls counted.
const parsers = vi.hoisted(() => ({ identifyAlphaFoldHeader: vi.fn(), indexStructureResidues: vi.fn(), readCaTrace: vi.fn() }));
vi.mock("../../shared/coordinateText", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../shared/coordinateText")>();
  parsers.identifyAlphaFoldHeader.mockImplementation(actual.identifyAlphaFoldHeader);
  parsers.indexStructureResidues.mockImplementation(actual.indexStructureResidues);
  parsers.readCaTrace.mockImplementation(actual.readCaTrace);
  return { ...actual, ...parsers };
});


const sources: CoordinateSources = {
  pdbText: "AFDB",
  mutantPdb: "FOLDX_MUT",
  foldxReferencePdb: "FOLDX_REF",
  foldxAlignedPdb: "FOLDX_ALIGNED",
  customPdbUrl: null,
  customPdbEntry: null,
};

describe("canvasCoordinates: what the 3D view draws", () => {
  it("the AlphaFold DB model, the FoldX variant, and the FoldX pair on its own template", () => {
    expect(canvasCoordinates("wildtype", sources)).toEqual({ primary: "AFDB", compare: null, allowFetch: true });
    expect(canvasCoordinates("mutant", sources)).toEqual({ primary: "FOLDX_MUT", compare: null, allowFetch: false });
    // Never the AlphaFold model under the FoldX variant: they are two templates in two frames.
    expect(canvasCoordinates("superimposed", sources)).toEqual({ primary: "FOLDX_REF", compare: "FOLDX_ALIGNED", allowFetch: false });
  });

  it("a chosen experimental entry is drawn only once the text for that URL has arrived, and is never replaced by a fetch", () => {
    const url = "https://files.rcsb.org/download/1YOV.pdb";
    const stale = { ...sources, customPdbUrl: url, customPdbEntry: { url: "https://files.rcsb.org/download/2ABC.pdb", text: "OLD" } };
    expect(canvasCoordinates("wildtype", stale)).toEqual({ primary: null, compare: null, allowFetch: false });
    const fresh = { ...sources, customPdbUrl: url, customPdbEntry: { url, text: "ENTRY" } };
    expect(canvasCoordinates("wildtype", fresh)).toEqual({ primary: "ENTRY", compare: null, allowFetch: false });
  });
});

const renderWorkspace = (initial: MasterView) => renderHook(({ view }) => useStructureWorkspace(view), { initialProps: { view: initial } });

describe("useStructureWorkspace", () => {
  beforeEach(() => {
    fake.modelViewMode = "wildtype";
    useVariantAnalysisStore.setState({ viewMode: "wildtype", analysisState: { isLoading: false, error: null, result: null } as never });
  });
  afterEach(() => vi.restoreAllMocks());

  it("is active on the 3D structure views only", () => {
    const { result, rerender } = renderWorkspace("structure_alphafold");
    expect(result.current.isActive).toBe(true);
    rerender({ view: "landscape" });
    expect(result.current.isActive).toBe(false);
    rerender({ view: "structure" });
    expect(result.current.isActive).toBe(true);
  });

  it("brings the stored view mode in line with the mode the model allows, only while the workspace is open", () => {
    fake.modelViewMode = "mutant";
    const { rerender } = renderWorkspace("landscape");
    expect(useVariantAnalysisStore.getState().viewMode).toBe("wildtype");
    rerender({ view: "structure_alphafold" });
    expect(useVariantAnalysisStore.getState().viewMode).toBe("mutant");
  });
});

describe("useStructureWorkspace: gated until a 3D view has been opened", () => {
  const ca = "ATOM      1  CA  ASP A 116       1.000   2.000   3.000  1.00 90.00           C";

  beforeEach(() => {
    vi.clearAllMocks();
    fake.modelViewMode = "mutant";
    useVariantAnalysisStore.setState({
      viewMode: "mutant", pdbText: ca, mutantPdb: ca, pdbTextProvenance: null,
      analysisState: { isLoading: false, error: null, result: null } as never,
    });
  });

  const renderGated = () => renderHook(
    ({ enabled }) => useStructureWorkspace("landscape", enabled),
    { initialProps: { enabled: false } },
  );

  it("parses no coordinates and returns the same empty values while disabled", () => {
    const { result, rerender } = renderGated();
    const first = result.current.view;
    useVariantAnalysisStore.setState({ mutantPdb: `${ca}\n` });
    rerender({ enabled: false });
    for (const parser of Object.values(parsers)) expect(parser).not.toHaveBeenCalled();
    expect(fake.evidenceEnabled).toBe(false);
    expect(result.current.view.coordinateIndex).toBe(first.coordinateIndex);
    expect(result.current.view.coordinateIndex.size).toBe(0);
    expect(result.current.view.contextFit).toBeNull();
  });

  it("parses the coordinates on the render that enables it", () => {
    const { result, rerender } = renderGated();
    rerender({ enabled: true });
    expect(fake.evidenceEnabled).toBe(true);
    expect([...result.current.view.coordinateIndex.keys()]).toEqual([116]);
    for (const parser of Object.values(parsers)) expect(parser).toHaveBeenCalled();
  });
});
