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
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((r, j) => {
    resolve = r;
    reject = j;
  });
  return { promise, resolve, reject };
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

describe("useMolstarStructure structure caches, single-flight, abort, and reloadNonce", () => {
  const loadModule = (parts: string[]): Promise<Record<string, any>> =>
    import(/* @vite-ignore */ parts.join("/"));
  const atomLine = (serial: number, resSeq: number) =>
    `ATOM  ${String(serial).padStart(5, " ")}  CA  ALA A${String(resSeq).padStart(4, " ")}       1.000   1.000   1.000  1.00 90.00           C\n`;
  const makeRef = (index: number) => `sref1_${String(index).padStart(32, "0")}`;

  function makePlugin() {
    return {
      state: { data: { tree: { transforms: new Set<string>() } } },
      clear: vi.fn(async () => {}),
      builders: {
        data: { rawData: vi.fn(async () => ({})) },
        structure: {
          parseTrajectory: vi.fn(async () => ({})),
          createModel: vi.fn(async () => ({})),
          createStructure: vi.fn(async () => ({ ref: "s1", obj: { data: {} } })),
          tryCreateComponentStatic: vi.fn(async () => null),
          tryCreateComponentFromExpression: vi.fn(async () => null),
          representation: { addRepresentation: vi.fn(async () => {}) },
        },
      },
      managers: {
        camera: { focusLoci: vi.fn(), reset: vi.fn() },
        structure: { selection: { clear: vi.fn() } },
      },
    };
  }

  function baseOptions(overrides: Partial<UseMolstarStructureOptions> = {}): UseMolstarStructureOptions {
    return {
      plugin: {
        pluginRef: { current: makePlugin() as any },
        pluginCreated: true,
        setLoading: vi.fn(),
        setLoadError: vi.fn(),
      } as any,
      uniprotId: "P00439",
      gene: "PAH",
      primaryPdbData: null,
      customPdbUrl: null,
      comparePdbData: null,
      allowFetch: false,
      reloadNonce: 0,
      colour: { primary: { theme: "uniform", color: 0xffffff, alpha: 1 }, secondary: null, secondaryCartoon: false },
      plddtFilter: "none",
      plddtScale: null,
      variantPosition: null,
      canAddressVariantSite: false,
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
      ...overrides,
    };
  }

  it("shares AlphaFold single-flight and cache with structureApi and bypasses cache on reloadNonce", async () => {
    const structureApiMod = await loadModule(["..", "..", "api", "structureApi.ts"]);
    const variantCacheMod = await loadModule(["..", "..", "services", "pipeline", "variantCache.ts"]);
    variantCacheMod.clearClientVariantCache();

    let call = 0;
    const gate = deferred<Response>();
    const fetchWithAuth = vi.fn(() => {
      call++;
      if (call === 1) return gate.promise;
      return Promise.resolve(
        new Response(atomLine(2, 2), {
          status: 200,
          headers: { "Content-Type": "text/plain", "X-Template-Source": "alphafold", "X-Template-AfdbVersion": "v6" },
        })
      );
    });

    const api = structureApiMod.createStructureApi(fetchWithAuth);
    const apiPromise = api.getAlphaFoldPdbWithProvenance("P00439");
    const onPdbTextLoaded = vi.fn();

    const opts = baseOptions({ allowFetch: true, fetchWithAuth, onPdbTextLoaded });
    const { rerender, unmount } = renderHook((props: UseMolstarStructureOptions) => useMolstarStructure(props), {
      initialProps: opts,
    });

    await waitFor(() => {
      expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    });

    gate.resolve(
      new Response(atomLine(1, 1), {
        status: 200,
        headers: { "Content-Type": "text/plain", "X-Template-Source": "alphafold", "X-Template-AfdbVersion": "v5" },
      })
    );

    const apiResult = await apiPromise;
    expect(apiResult.pdbText).toBe(atomLine(1, 1));
    await waitFor(() => {
      expect(onPdbTextLoaded).toHaveBeenCalledWith(atomLine(1, 1), { source: "alphafold", afdbVersion: "v5" });
    });
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);

    // Incrementing reloadNonce must bypass cache and re-fetch AlphaFold coordinates.
    rerender({ ...opts, reloadNonce: 1 });
    await waitFor(() => {
      expect(onPdbTextLoaded).toHaveBeenCalledWith(atomLine(2, 2), { source: "alphafold", afdbVersion: "v6" });
    });
    expect(fetchWithAuth).toHaveBeenCalledTimes(2);
    unmount();
  });

  it("caches customPdbUrl by exact full URL, skips credentialed/error/empty URLs, and re-registers structureRef before onEntryLoaded", async () => {
    const registryMod = await loadModule(["..", "..", "api", "structureRefRegistry.ts"]);
    const variantCacheMod = await loadModule(["..", "..", "services", "pipeline", "variantCache.ts"]);
    variantCacheMod.clearClientVariantCache();
    registryMod.clearStructureRefRegistry();

    const urlQuery = "/api/v1/pdb/entry/9QN5?uniprot=Q13564&pos=116&wt=D";
    const urlBare = "/api/v1/pdb/entry/9QN5";
    const urlSigned = "https://files.rcsb.org/download/2OCJ.pdb?token=secret";
    const refQuery = makeRef(7);
    const textQuery = atomLine(7, 116);
    const textBare = atomLine(8, 1);

    const counts = new Map<string, number>();
    const fetchWithAuth = vi.fn((url: string) => {
      counts.set(url, (counts.get(url) ?? 0) + 1);
      if (url === urlQuery) {
        return Promise.resolve(
          new Response(textQuery, {
            status: 200,
            headers: {
              "Content-Type": "text/plain",
              "X-Template-StructureRef": refQuery,
              "X-Entry-Numbering": "uniprot",
              "X-Entry-Chain": "A",
            },
          })
        );
      }
      if (url === urlBare) {
        return Promise.resolve(
          new Response(textBare, {
            status: 200,
            headers: { "Content-Type": "text/plain", "X-Entry-Numbering": "author" },
          })
        );
      }
      return Promise.resolve(
        new Response(atomLine(9, 1), {
          status: 200,
          headers: { "Content-Type": "text/plain" },
        })
      );
    });

    const onEntryLoaded = vi.fn();
    const first = renderHook((props: UseMolstarStructureOptions) => useMolstarStructure(props), {
      initialProps: baseOptions({ customPdbUrl: urlQuery, fetchWithAuth, onEntryLoaded }),
    });
    await waitFor(() => expect(onEntryLoaded).toHaveBeenCalledTimes(1));
    expect(onEntryLoaded.mock.calls[0][0]).toMatchObject({ url: urlQuery, text: textQuery, numbering: "uniprot", chainId: "A" });
    first.unmount();

    const bare = renderHook((props: UseMolstarStructureOptions) => useMolstarStructure(props), {
      initialProps: baseOptions({ customPdbUrl: urlBare, fetchWithAuth, onEntryLoaded }),
    });
    await waitFor(() => expect(onEntryLoaded).toHaveBeenCalledTimes(2));
    expect(onEntryLoaded.mock.calls[1][0]).toMatchObject({ url: urlBare, text: textBare, numbering: "author" });
    bare.unmount();

    // Clear registry so the cached hit must re-register structureRef BEFORE invoking onEntryLoaded.
    registryMod.clearStructureRefRegistry();
    let refObservedInsideCallback: string | null = null;
    const onEntryLoadedCached = vi.fn((entry: { text: string } | null) => {
      refObservedInsideCallback = entry ? registryMod.resolveStructureRefForPdb(entry.text) : null;
    });
    const hit = renderHook((props: UseMolstarStructureOptions) => useMolstarStructure(props), {
      initialProps: baseOptions({ customPdbUrl: urlQuery, fetchWithAuth, onEntryLoaded: onEntryLoadedCached }),
    });
    await waitFor(() => expect(onEntryLoadedCached).toHaveBeenCalledTimes(1));
    expect(refObservedInsideCallback).toBe(refQuery);
    expect(counts.get(urlQuery)).toBe(1);
    expect(counts.get(urlBare)).toBe(1);

    // Reload nonce bypasses the customPdbUrl cache.
    hit.rerender(baseOptions({ customPdbUrl: urlQuery, fetchWithAuth, onEntryLoaded: onEntryLoadedCached, reloadNonce: 1 }));
    await waitFor(() => expect(onEntryLoadedCached).toHaveBeenCalledTimes(2));
    expect(counts.get(urlQuery)).toBe(2);
    hit.unmount();

    // Signed/credentialed URLs must not be cached.
    const s1 = renderHook((props: UseMolstarStructureOptions) => useMolstarStructure(props), {
      initialProps: baseOptions({ customPdbUrl: urlSigned, fetchWithAuth, onEntryLoaded }),
    });
    await waitFor(() => expect(counts.get(urlSigned)).toBe(1));
    s1.unmount();
    const s2 = renderHook((props: UseMolstarStructureOptions) => useMolstarStructure(props), {
      initialProps: baseOptions({ customPdbUrl: urlSigned, fetchWithAuth, onEntryLoaded }),
    });
    await waitFor(() => expect(counts.get(urlSigned)).toBe(2));
    s2.unmount();

    // clearClientVariantCache clears customPdbUrl cache.
    variantCacheMod.clearClientVariantCache();
    const afterClear = renderHook((props: UseMolstarStructureOptions) => useMolstarStructure(props), {
      initialProps: baseOptions({ customPdbUrl: urlQuery, fetchWithAuth, onEntryLoaded }),
    });
    await waitFor(() => expect(counts.get(urlQuery)).toBe(3));
    afterClear.unmount();
  });

  it("isolates unmount aborts between concurrent customPdbUrl hooks and aborts silently when sole caller unmounts", async () => {
    const variantCacheMod = await loadModule(["..", "..", "services", "pipeline", "variantCache.ts"]);
    variantCacheMod.clearClientVariantCache();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const urlShared = "/api/v1/pdb/entry/2OCJ?uniprot=P04637&pos=175&wt=R";
      const sharedGate = deferred<Response>();
      let sharedSignal: AbortSignal | undefined;
      const sharedFetch = vi.fn((_url: string, init?: { signal?: AbortSignal }) => {
        sharedSignal = init?.signal;
        return sharedGate.promise;
      });
      const setLoadError1 = vi.fn();
      const setLoadError2 = vi.fn();
      const onEntryLoaded1 = vi.fn();
      const onEntryLoaded2 = vi.fn();

      const h1 = renderHook((props: UseMolstarStructureOptions) => useMolstarStructure(props), {
        initialProps: baseOptions({
          customPdbUrl: urlShared,
          fetchWithAuth: sharedFetch,
          onEntryLoaded: onEntryLoaded1,
          plugin: { pluginRef: { current: makePlugin() as any }, pluginCreated: true, setLoading: vi.fn(), setLoadError: setLoadError1 } as any,
        }),
      });
      const h2 = renderHook((props: UseMolstarStructureOptions) => useMolstarStructure(props), {
        initialProps: baseOptions({
          customPdbUrl: urlShared,
          fetchWithAuth: sharedFetch,
          onEntryLoaded: onEntryLoaded2,
          plugin: { pluginRef: { current: makePlugin() as any }, pluginCreated: true, setLoading: vi.fn(), setLoadError: setLoadError2 } as any,
        }),
      });

      await waitFor(() => expect(sharedFetch).toHaveBeenCalledTimes(1));
      setLoadError1.mockClear();
      setLoadError2.mockClear();
      h1.unmount();
      expect(sharedSignal?.aborted).toBe(false);
      expect(setLoadError1).not.toHaveBeenCalled();

      sharedGate.resolve(new Response(atomLine(10, 175), { status: 200 }));
      await waitFor(() => expect(onEntryLoaded2).toHaveBeenCalledTimes(1));
      expect(onEntryLoaded1).not.toHaveBeenCalled();
      expect(setLoadError2).not.toHaveBeenCalled();
      h2.unmount();

      // Sole caller unmount aborts underlying signal silently without setLoadError or console.error.
      const urlSole = "/api/v1/pdb/entry/1TUP";
      const soleGate = deferred<Response>();
      let soleSignal: AbortSignal | undefined;
      const soleFetch = vi
        .fn()
        .mockImplementationOnce((_url: string, init?: { signal?: AbortSignal }) => {
          soleSignal = init?.signal;
          return soleGate.promise;
        })
        .mockResolvedValueOnce(new Response(atomLine(11, 1), { status: 200 }));
      const setLoadErrorSole = vi.fn();
      const onEntryLoadedSole = vi.fn();

      const sole = renderHook((props: UseMolstarStructureOptions) => useMolstarStructure(props), {
        initialProps: baseOptions({
          customPdbUrl: urlSole,
          fetchWithAuth: soleFetch,
          onEntryLoaded: onEntryLoadedSole,
          plugin: { pluginRef: { current: makePlugin() as any }, pluginCreated: true, setLoading: vi.fn(), setLoadError: setLoadErrorSole } as any,
        }),
      });

      await waitFor(() => expect(soleFetch).toHaveBeenCalledTimes(1));
      setLoadErrorSole.mockClear();
      sole.unmount();
      expect(soleSignal?.aborted).toBe(true);
      soleGate.reject(new DOMException("Aborted", "AbortError"));
      await Promise.resolve();
      expect(setLoadErrorSole).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();

      const remount = renderHook((props: UseMolstarStructureOptions) => useMolstarStructure(props), {
        initialProps: baseOptions({
          customPdbUrl: urlSole,
          fetchWithAuth: soleFetch,
          onEntryLoaded: onEntryLoadedSole,
        }),
      });
      await waitFor(() => expect(onEntryLoadedSole).toHaveBeenCalledTimes(1));
      expect(soleFetch).toHaveBeenCalledTimes(2);
      remount.unmount();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
