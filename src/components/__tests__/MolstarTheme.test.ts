// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { resolveHierarchyComponent, useMolstarStructure, VIEWER_CONTAINER_ID, type UseMolstarStructureOptions } from "../molstar/useMolstarStructure";

vi.mock("../molstar/readSecondaryStructure", () => ({
  readModelSecondary: vi.fn(async () => null),
  residueAnchor: vi.fn(() => null),
}));

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe("Mol* theme component lookup", () => {
  it("resolves a builder selector to the hierarchy ref required by live theme updates", async () => {
    const selector = { ref: "polymer" };
    const component = { kind: "structure-component", cell: { transform: { ref: "polymer" } }, representations: [{}] };
    const updateRepresentationsTheme = vi.fn(async (components: unknown[]) => {
      for (const item of components as Array<{ representations: unknown[] }>) {
        for (const representation of item.representations) expect(representation).toBeTruthy();
      }
    });
    const plugin = { managers: { structure: {
      hierarchy: { current: { refs: new Map([["polymer", component]]) } },
      component: { updateRepresentationsTheme },
    } } };

    const resolved = resolveHierarchyComponent(plugin, selector);
    expect(resolved).toBe(component);
    expect(resolved).not.toBe(selector);
    await plugin.managers.structure.component.updateRepresentationsTheme([resolved]);
    expect(updateRepresentationsTheme).toHaveBeenCalledOnce();
  });

  it("refuses a selector without a hierarchy component instead of treating it as one", () => {
    const plugin = { managers: { structure: { hierarchy: { current: { refs: new Map() } } } } };
    expect(resolveHierarchyComponent(plugin, { ref: "missing" })).toBeNull();
  });
});

describe("useMolstarStructure highlight serialization", () => {
  it("serializes overlapping highlight runs and deletes cancelled refs before rebuilding companions", async () => {
    document.body.innerHTML = `<div id="${VIEWER_CONTAINER_ID}"></div>`;
    const container = document.getElementById(VIEWER_CONTAINER_ID)!;

    const treeNodes = new Set<string>(["struct-1"]);
    const deletedRefs: string[] = [];
    const createdByTag: Record<string, string[]> = {};
    let seq = 0;
    let inFlightCreates = 0;
    let maxConcurrentCreates = 0;
    const firstSiteGate = deferred<void>();
    const firstSiteStarted = deferred<void>();
    let firstSiteHeld = false;

    const plugin = {
      state: { data: { tree: { transforms: treeNodes } } },
      clear: vi.fn(async () => {}),
      build: () => {
        const pending: string[] = [];
        const builder = {
          delete: (ref: string) => { pending.push(ref); return builder; },
          commit: async () => {
            for (const ref of pending) {
              deletedRefs.push(ref);
              treeNodes.delete(ref);
            }
          },
        };
        return builder;
      },
      builders: {
        data: { rawData: vi.fn(async () => ({})) },
        structure: {
          parseTrajectory: vi.fn(async () => ({})),
          createModel: vi.fn(async () => ({})),
          createStructure: vi.fn(async () => ({ ref: "struct-1", obj: { data: {} } })),
          tryCreateComponentStatic: vi.fn(async () => null),
          tryCreateComponentFromExpression: vi.fn(async (_struct: unknown, _expr: unknown, tag: string) => {
            inFlightCreates += 1;
            maxConcurrentCreates = Math.max(maxConcurrentCreates, inFlightCreates);
            try {
              if (tag === "variant-site" && !firstSiteHeld) {
                firstSiteHeld = true;
                firstSiteStarted.resolve();
                await firstSiteGate.promise;
              }
              const ref = `${tag}-${++seq}`;
              treeNodes.add(ref);
              (createdByTag[tag] ??= []).push(ref);
              return { ref, cell: { obj: { data: { elementCount: tag === "companion-residues" ? 6 : 1 } } } };
            } finally {
              inFlightCreates -= 1;
            }
          }),
          representation: { addRepresentation: vi.fn(async () => {}) },
        },
      },
      managers: {
        camera: { focusLoci: vi.fn(), reset: vi.fn() },
        structure: { selection: { clear: vi.fn() } },
      },
    };

    const baseOpts: UseMolstarStructureOptions = {
      plugin: { pluginRef: { current: plugin as any }, pluginCreated: true, setLoading: vi.fn(), setLoadError: vi.fn() } as any,
      uniprotId: "P00441",
      gene: "SOD1",
      primaryPdbData: "ATOM      1  CA  ALA A   5       0.000   0.000   0.000  1.00 90.00           C\n",
      customPdbUrl: null,
      comparePdbData: null,
      allowFetch: false,
      colour: { primary: { theme: "uniform", color: 0xffffff, alpha: 1 }, secondary: null, secondaryCartoon: false },
      plddtFilter: "none",
      plddtScale: null,
      variantPosition: 5,
      canAddressVariantSite: true,
      selectedResidue: null,
      companionResidues: [],
      showPolarContacts: false,
      show3DLabels: false,
      residueColorHex: 0xff0000,
      neonHighContrast: false,
      autoZoomOnSelect: false,
      cameraDuration: 0,
      showPocket: false,
      pocketResidueIndices: [],
      fetchWithAuth: vi.fn(),
    };

    const { rerender } = renderHook((props: UseMolstarStructureOptions) => useMolstarStructure(props), {
      initialProps: baseOpts,
    });

    await firstSiteStarted.promise;

    await act(async () => {
      rerender({ ...baseOpts, selectedResidue: 58, companionResidues: [147] });
      await Promise.resolve();
    });

    expect(maxConcurrentCreates).toBe(1);

    firstSiteGate.resolve();

    await waitFor(() => {
      expect(container.dataset.companionAtoms).toBe("6");
    });
    expect(container.dataset.companionResidues).toBe("1");
    expect(container.dataset.companionLabels).toBe("off");

    const firstSiteRef = createdByTag["variant-site"]?.[0];
    expect(firstSiteRef).toBeDefined();
    expect(deletedRefs).toContain(firstSiteRef);
    expect(treeNodes.has(firstSiteRef!)).toBe(false);
    expect(maxConcurrentCreates).toBe(1);
  });
});
