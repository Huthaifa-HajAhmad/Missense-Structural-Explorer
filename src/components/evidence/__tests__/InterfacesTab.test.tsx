// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InterfacesTab } from "../InterfacesTab";
import { planRangeNames, trackTicks } from "../interfaces/InterfaceTrack";
import { packRows } from "../interfaces/trackLayout";
import { InterfacesRail } from "../../inspector/InterfacesRail";
import { resetInterfacesLive } from "../interfaces/interfacesLive";
import { CLIENT_PPI_LOOKUP_BUDGET_MS } from "../../../shared/timeouts";
import { SLC12A4 } from "../../../shared/__tests__/fixtures/slc12a4";

/**
 * What the Interfaces & PPI screen may claim (doc/INTERFACES_AUDIT.md), on SLC12A4 p.Gln867His.
 * `useApiClient` pulls in providers the tab does not otherwise need; the store is stubbed so its
 * writes can be asserted.
 */
const { fetchWithAuthMock, setAnalysisStateMock, storeState } = vi.hoisted(() => ({
  fetchWithAuthMock: vi.fn(),
  setAnalysisStateMock: vi.fn(),
  storeState: { analysisState: null as any },
}));
vi.mock("../../../apiClient", () => ({
  useApiClient: () => ({ fetchWithAuth: fetchWithAuthMock }),
  extractErrorMessage: vi.fn(async () => "Upstream said no."),
}));
vi.mock("../../../stores/useVariantAnalysisStore", () => ({
  useVariantAnalysisStore: {
    getState: () => ({ setAnalysisState: setAnalysisStateMock, analysisState: storeState.analysisState }),
  },
}));
vi.mock("../../../services/pipeline/variantCache", () => ({ setCachedVariant: vi.fn() }));

afterEach(() => {
  fetchWithAuthMock.mockReset();
  setAnalysisStateMock.mockReset();
  storeState.analysisState = null;
  resetInterfacesLive();
});

function hangingFetch() {
  return vi.fn((_url: string, init?: { signal?: AbortSignal }) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    })
  );
}

const RESULT: any = { ...SLC12A4.result, multimerData: SLC12A4.assembly, ppiBindingData: SLC12A4.ppi };

/**
 * The LocalFold note is rendered twice on purpose — an always-mounted `role="status"` line for screen
 * readers and a visible paragraph — so a note assertion must look at the strip, not at "the" element
 * with that text.
 */
function localFoldText(): string {
  return Array.from(document.querySelectorAll(".ifc-local-fold__note")).map(node => node.textContent ?? "").join(" | ");
}

function renderTab(result: any) {
  const props = { analysisState: { result, isLoading: false }, energyUnit: "kcal/mol", onTabChange: vi.fn() } as any;
  const view = render(<InterfacesTab {...props} />);
  return { ...view, props };
}

describe("InterfacesTab — the finding", () => {
  // 4 of SLC12A4's 8 entries model Gln867 (PDBe unipdb), so the denominator is 4 (audit 2026-11-26, C1).
  it("states the support, 1 of the 4 structures that model Gln867, and never 'in 8 solved structures'", () => {
    const { container } = renderTab(RESULT);
    const finding = screen.getByTestId("interfaces-finding");
    expect(screen.getByTestId("interface-verdict")).toHaveTextContent("At an interface");
    expect(screen.getByTestId("interfaces-finding-sentence")).toHaveTextContent(
      "Gln867 is at the interface with the other SLC12A4 chain in 1 of 4 solved structures (7AIQ)."
    );
    expect(within(finding).getByText("1 of 4", { selector: ".ifc-figure" })).toBeInTheDocument();
    // The chip qualifies the count beside it; the caption names the denominator.
    expect(finding).toHaveTextContent("solved structures that model Gln867 place it at the interface");
    expect(container).not.toHaveTextContent(/in 8 solved structures/);
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
  });

  it("states the engine record once, in the foot, not as a fact cell", () => {
    renderTab(RESULT);
    const finding = screen.getByTestId("interfaces-finding");
    expect(within(finding).getByText("Engine record: none. No ACMG criterion reads this tab.")).toBeInTheDocument();
    expect(within(finding).queryByText("Engine record", { selector: "dt" })).toBeNull();
  });

  it("has no permanent Run again / Read again button", () => {
    renderTab(RESULT);
    expect(screen.queryByRole("button", { name: /run again|read again/i })).toBeNull();
  });
});

describe("InterfacesTab — sequence track", () => {
  it("draws topology, the scissor helix and the solved interface; no empty domains lane; legend lists only drawn marks", () => {
    renderTab(RESULT);
    const track = screen.getByTestId("interface-track");
    expect(track).toHaveTextContent("Membrane topology");
    // 17 residues of 1085 is too short for the name inside its range, so the lane's accessible name carries
    // it. With no measured width no callout is drawn (see InterfaceTrackNames): a callout on row 0 for every
    // name overprinted them all for the first frame.
    expect(within(track).getByRole("img", { name: "Scissor helix 665–681" })).toBeInTheDocument();
    expect(track.querySelector(".ifc-track__callouts")).toBeNull();
    expect(track).not.toHaveTextContent("No domains annotated");
    expect(within(track).getByRole("img", { name: /Gln867 at the interface in 1 of 4 solved structures/ })).toBeInTheDocument();
    const legend = screen.getByLabelText("Legend");
    expect(legend).toHaveTextContent("bar height = share of the pair's structures");
    expect(legend).not.toHaveTextContent("Predicted interface");
  });

  it("never hides an axis tick under the variant ruler's label, and re-reads the axis when that leaves it bare", () => {
    // SOD1's short axis: the ruler label at residue 5 covers nothing.
    expect(trackTicks(154, 5)).toEqual([50, 100]);
    // RGS9's axis (674): the base step is 200, and the label would cover "200" — finer step instead.
    const rgs9 = trackTicks(674, 182);
    expect(rgs9).not.toContain(200);
    expect(rgs9.length).toBeGreaterThanOrEqual(2);
    // No variant, no label, no re-read: the base step stands, and 600 (11% from the end) is kept —
    // ABCG1's axis read "1, 200, …, 678" with no tick in its last third.
    expect(trackTicks(674, null)).toEqual([200, 400, 600]);
    // ABCG1 (678), Gly358 with its chip measured at 9% of the axis: 400 sits under the chip and goes.
    expect(trackTicks(678, 358, 9)).toEqual([200, 600]);
    // A window (298–418 around Gly358) ticks at round residues, not at offsets from its start (347, 397).
    expect(trackTicks(418, 358, 9, 298)).toEqual([350, 400]);
  });

  it("never prints an inline name inside a range another range overlaps", () => {
    const plans = planRangeNames(
      [
        { start: 101, end: 245, name: "ABC transporter-like", calloutText: "101–245 · ABC transporter-like" },
        { start: 110, end: 300, name: "AAA+ ATPase", calloutText: "110–300 · AAA+ ATPase" },
        { start: 403, end: 612, name: "ABC-2 type", calloutText: "403–612 · ABC-2 type" },
      ],
      { pct: v => (v / 678) * 100, width: 1000, measure: t => t.length * 6 }
    );
    expect(plans.map(p => p.inline)).toEqual([false, false, true]);
  });

  it("stacks overlapping domain boxes on their own rows, so no two blocks share space, and names them inside", () => {
    const ranges = [
      { start: 101, end: 245, name: "ABC transporter-like", calloutText: "101–245 · ABC transporter-like" },
      { start: 110, end: 300, name: "AAA+ ATPase", calloutText: "110–300 · AAA+ ATPase" },
      { start: 274, end: 332, name: "ABCG domain", calloutText: "274–332 · ABCG domain" },
      { start: 403, end: 612, name: "ABC-2 type", calloutText: "403–612 · ABC-2 type" },
    ];
    const rows = packRows(ranges);
    expect(rows).toEqual([0, 1, 0, 0]);
    // Ranges on one row never overlap.
    for (let i = 0; i < ranges.length; i++) for (let j = i + 1; j < ranges.length; j++) {
      if (rows[i] === rows[j]) expect(ranges[i].end < ranges[j].start || ranges[j].end < ranges[i].start).toBe(true);
    }
    const plans = planRangeNames(ranges, { pct: v => (v / 678) * 100, width: 1000, measure: t => t.length * 6, rows });
    expect(plans.every(p => p.inline)).toBe(true);
  });

  it("says why there is no interface chart when no solved or predicted lane exists, and offers to model one", async () => {
    const bare: any = {
      ...RESULT,
      multimerData: { ...SLC12A4.assembly, experimental: { ...(SLC12A4.assembly as any).experimental, partners: [] } },
    };
    fetchWithAuthMock.mockResolvedValue({ ok: true, json: async () => bare.multimerData });
    renderTab(bare);
    const note = screen.getByTestId("interface-track-note");
    expect(note).toHaveTextContent("PDBe records no protein–protein interface for SLC12A4 in any solved structure.");
    expect(within(note).getByRole("button", { name: "Model the complex" })).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(within(note).getByRole("button", { name: "Model the complex" }));
    });
    expect(fetchWithAuthMock).toHaveBeenCalledWith("/api/v1/structure/multimer", expect.objectContaining({ method: "POST" }));
  });

  it("does not explain an empty track when a chart is drawn", () => {
    renderTab(RESULT);
    expect(screen.queryByTestId("interface-track-note")).toBeNull();
  });
});

describe("InterfacesTab — assembly", () => {
  it("shows both SUBUNIT statements, the second with UniProt's 'Probable'", () => {
    renderTab(RESULT);
    const table = screen.getByTestId("assembly-readings");
    expect(table).toHaveTextContent("Heterodimer with other K-Cl cotransporters (Probable)");
    expect(within(table).getAllByText("Probable").length).toBeGreaterThan(0);
  });

  it("runs the complex model only when asked, with model: true", async () => {
    fetchWithAuthMock.mockResolvedValue({ ok: true, json: async () => ({ ...SLC12A4.assembly, status: "running", jobId: "j1" }) });
    renderTab(RESULT);
    const table = screen.getByTestId("assembly-readings");
    await act(async () => {
      fireEvent.click(within(table).getByRole("button", { name: "Model the complex" }));
    });
    const [url, init] = fetchWithAuthMock.mock.calls[0];
    expect(url).toBe("/api/v1/structure/multimer");
    expect(JSON.parse(init.body)).toEqual({ gene: "SLC12A4", variant: "p.Gln867His", uniprotId: "Q9UP95", model: true });
    expect(table).toHaveTextContent(/Boltz-2 is modelling 2 chains/);
  });

  it("sets a crystal-packing contact aside in the solved-structures table and the callout", () => {
    const self = SLC12A4.assembly.experimental.partners[0];
    const native = { ...self, variantAtInterface: false, variantEntries: [] };
    const crystal = { ...self, context: "crystal", variantAtInterface: true, variantEntries: ["7aiq"] };
    renderTab({ ...RESULT, multimerData: { ...SLC12A4.assembly, experimental: { status: "ok", partners: [native, crystal], crystalChecked: true, peptideChecked: true, coverageChecked: true, coverage: SLC12A4.assembly.experimental.coverage } } });
    const table = screen.getByTestId("assembly-readings");
    expect(table).toHaveTextContent("Outside assembly");
    expect(table).toHaveTextContent("deposited biological assembly is a monomer");
    expect(screen.getByTestId("interfaces-callout")).toHaveTextContent("outside the deposited assembly");
    // A crystal contact never feeds the rule-input highlight, even when the residue is at it.
    expect(document.getElementById("ifc-row-solved:Q9UP95:crystal")).not.toHaveAttribute("data-rule-input");
  });

  it("folds a long set-aside list behind one line and lists names on request", () => {
    const base = { accession: "P0AEX9", name: "MBP", residues: [1], support: [1], pdbEntries: ["9zzz"], homomeric: false, artefact: "maltose-binding protein fusion tag", context: "native", variantAtInterface: false, variantEntries: [] };
    const partners = Array.from({ length: 6 }, (_, i) => ({ ...base, accession: `P0AEY${i}`, name: `Tag ${i}` }));
    renderTab({ ...RESULT, multimerData: { ...SLC12A4.assembly, experimental: { status: "ok", partners, crystalChecked: true, peptideChecked: true, coverageChecked: true, coverage: SLC12A4.assembly.experimental.coverage } } });
    const table = screen.getByTestId("assembly-readings");
    expect(table).toHaveTextContent("2 more chains set aside");
    expect(within(table).queryByText("Tag 4")).toBeNull();
    fireEvent.click(within(table).getByRole("button", { name: "Show 2 names" }));
    expect(within(table).getByRole("list", { name: /2 more set-aside chains/ })).toHaveTextContent("Tag 4");
  });

  it("offers Try again in place when the model failed transiently", () => {
    renderTab({ ...RESULT, multimerData: { ...SLC12A4.assembly, status: "failed", failure: { kind: "timeout" }, error: "Boltz-2 did not answer in time." } });
    const table = screen.getByTestId("assembly-readings");
    expect(table).toHaveTextContent("Boltz-2 did not answer in time.");
    expect(within(table).getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });
});

describe("InterfacesTab — partners", () => {
  it("groups the eight IntAct partners as one two-hybrid screen and lists STRING's physical partners apart", () => {
    renderTab(RESULT);
    const grid = screen.getByTestId("partner-grid");
    expect(grid).toHaveTextContent("Binary screen only");
    expect(grid).toHaveTextContent("Yeast two-hybrid in one study (PubMed 32296183)");
    expect(grid).toHaveTextContent("Physical association only");
    expect(grid).not.toHaveTextContent(/Curated physical interaction|top five|No curated interaction/);
    // No mapped sites for SLC12A4: the column is not drawn.
    expect(within(grid).queryByRole("columnheader", { name: "Mapped site" })).toBeNull();
  });

  it("makes the horizontal scroller reachable by keyboard", () => {
    renderTab(RESULT);
    expect(screen.getByRole("region", { name: "Interaction partners of SLC12A4" })).toHaveAttribute("tabindex", "0");
  });

  it("shows the search field at open, and Escape clears it", () => {
    renderTab(RESULT);
    const input = screen.getByRole("searchbox");
    fireEvent.change(input, { target: { value: "krt" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.getByRole("searchbox")).toHaveValue("");
  });

  it("keeps the query in the field after blur, so the active filter stays visible", () => {
    renderTab(RESULT);
    const input = screen.getByRole("searchbox");
    fireEvent.change(input, { target: { value: "krt" } });
    fireEvent.blur(input);
    expect(screen.getByRole("searchbox")).toHaveValue("krt");
  });

  it("clears the query from an in-input button, keeping the field focused", () => {
    renderTab(RESULT);
    const input = screen.getByRole("searchbox");
    fireEvent.change(input, { target: { value: "krt" } });
    const clear = screen.getByRole("button", { name: "Clear search" });
    fireEvent.mouseDown(clear);
    fireEvent.click(clear);
    expect(screen.getByRole("searchbox")).toHaveValue("");
  });

  it("keeps the band hierarchy in the tier chart, and the grid to one heading per tier", () => {
    renderTab(RESULT);
    const chart = screen.getByTestId("partner-tiers");
    expect(chart).toHaveTextContent("Binding evidence");
    expect(chart).toHaveTextContent("Association only");
    // The grid does not repeat the chart's band labels; the tier headings carry it.
    const grid = screen.getByTestId("partner-grid");
    expect(grid.querySelectorAll(".ifc-band")).toHaveLength(0);
    expect(grid).toHaveTextContent("Binary screen only");
    expect(grid).toHaveTextContent("Physical association only");
  });
});

describe("InterfacesTab — binding change", () => {
  it("plans DDMut-PPI on the solved complex and does not run it on open", async () => {
    renderTab(RESULT);
    const card = screen.getByTestId("binding-card");
    expect(card).toHaveTextContent("solved complex where Gln867 is at the interface (7AIQ)");
    fetchWithAuthMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        status: "ok", gene: "SLC12A4", variant: "p.Gln867His", ddgBind: -0.42, unit: "kcal/mol", signConvention: "negative-weakens", predictor: "DDMut-PPI", mutation: "Q867H",
        wildType: { source: "experimental", provenance: "PDB 7AIQ, electron microscopy 3.72 Å", ipTm: null, chains: [], pdbId: "7aiq", method: "Electron Microscopy", resolution: 3.72, chain: "A", authorResidue: 867 },
      }),
    });
    await act(async () => {
      fireEvent.click(within(card).getByRole("button", { name: /Estimate binding change/ }));
    });
    const [url, init] = fetchWithAuthMock.mock.calls[0];
    expect(url).toBe("/api/v1/ppi/binding-shift");
    expect(JSON.parse(init.body)).toEqual({
      gene: "SLC12A4",
      variant: "p.Gln867His",
      uniprotId: "Q9UP95",
      chains: [
        { id: "A", accession: "Q9UP95", gene: "SLC12A4" },
        { id: "B", accession: "Q9UP95", gene: "SLC12A4" },
      ],
    });
    expect(card).toHaveTextContent("−0.42 kcal/mol");
    expect(card).toHaveTextContent("Weaker binding, inside the method's error");
    expect(card).toHaveTextContent("solved complex 7AIQ (chain A, residue 867");
    expect(card).not.toHaveTextContent(/disruptive|allosteric|surface neutral/i);
    expect(within(card).getByRole("img")).toHaveAttribute("aria-label", expect.stringContaining("inside the method's error"));
  });

  it.each([
    [
      "an isoform partner accession",
      {
        ...SLC12A4.assembly,
        chains: [
          { id: "A", accession: "Q9UP95", gene: "SLC12A4", length: 1085, carriesVariant: true },
          { id: "B", accession: "Q8TBC4-2", gene: "UBA3", length: 463, carriesVariant: false },
        ],
      },
    ],
    [
      "more than 4 chains",
      {
        ...SLC12A4.assembly,
        chains: ["A", "B", "C", "D", "E"].map((id, i) => ({
          id,
          accession: "Q9UP95",
          gene: "SLC12A4",
          length: 1085,
          carriesVariant: i === 0,
        })),
      },
    ],
    [
      "fewer than 2 chains",
      {
        ...SLC12A4.assembly,
        chains: [{ id: "A", accession: "Q9UP95", gene: "SLC12A4", length: 1085, carriesVariant: true }],
      },
    ],
    [
      "stale multimerData.uniprotId",
      {
        ...SLC12A4.assembly,
        uniprotId: "P12345",
      },
    ],
  ])("omits chains when multimerData has %s", async (_label, badAssembly) => {
    renderTab({ ...RESULT, multimerData: badAssembly });
    const card = screen.getByTestId("binding-card");
    fetchWithAuthMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        status: "ok", gene: "SLC12A4", variant: "p.Gln867His", ddgBind: -0.42, unit: "kcal/mol", signConvention: "negative-weakens", predictor: "DDMut-PPI", mutation: "Q867H",
        wildType: { source: "experimental", provenance: "PDB 7AIQ, electron microscopy 3.72 Å", ipTm: null, chains: [], pdbId: "7aiq", method: "Electron Microscopy", resolution: 3.72, chain: "A", authorResidue: 867 },
      }),
    });
    await act(async () => {
      fireEvent.click(within(card).getByRole("button", { name: /Estimate binding change/ }));
    });
    const [url, init] = fetchWithAuthMock.mock.calls[0];
    expect(url).toBe("/api/v1/ppi/binding-shift");
    expect(JSON.parse(init.body)).toEqual({ gene: "SLC12A4", variant: "p.Gln867His", uniprotId: "Q9UP95" });
  });

  it("forwards loaded chains on the 15s shiftRunning poll without resetting the timer", async () => {
    vi.useFakeTimers();
    try {
      let resolveAssembly: (value: unknown) => void = () => {};
      fetchWithAuthMock.mockImplementation((u: string) => {
        if (u === "/api/v1/structure/multimer") {
          return new Promise((resolve) => {
            resolveAssembly = resolve;
          });
        }
        return Promise.resolve({
          ok: true,
          json: async () => ({
            status: "ok", gene: "SLC12A4", variant: "p.Gln867His", ddgBind: -0.42, unit: "kcal/mol", signConvention: "negative-weakens", predictor: "DDMut-PPI", mutation: "Q867H",
            wildType: { source: "experimental", provenance: "PDB 7AIQ, electron microscopy 3.72 Å", ipTm: null, chains: [], pdbId: "7aiq", method: "Electron Microscopy", resolution: 3.72, chain: "A", authorResidue: 867 },
          }),
        });
      });

      renderTab({
        ...RESULT,
        multimerData: null,
        ppiBindingShift: {
          status: "running",
          gene: "SLC12A4",
          variant: "p.Gln867His",
          ddgBind: null,
          unit: "kcal/mol",
          signConvention: "negative-weakens",
          predictor: "DDMut-PPI",
          wildType: null,
          mutation: "Q867H",
        },
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(fetchWithAuthMock.mock.calls.filter((c) => c[0] === "/api/v1/ppi/binding-shift")).toHaveLength(0);

      await act(async () => {
        resolveAssembly({ ok: true, json: async () => SLC12A4.assembly });
        await Promise.resolve();
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      const shiftCalls = fetchWithAuthMock.mock.calls.filter((c) => c[0] === "/api/v1/ppi/binding-shift");
      expect(shiftCalls).toHaveLength(1);
      expect(JSON.parse(shiftCalls[0][1].body)).toEqual({
        gene: "SLC12A4",
        variant: "p.Gln867His",
        uniprotId: "Q9UP95",
        chains: [
          { id: "A", accession: "Q9UP95", gene: "SLC12A4" },
          { id: "B", accession: "Q9UP95", gene: "SLC12A4" },
        ],
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("InterfacesTab — request state", () => {
  it("re-reads stored payloads that predate per-structure support and the IntAct/STRING fields", () => {
    fetchWithAuthMock.mockImplementation(hangingFetch());
    const oldAsm = { ...SLC12A4.assembly, experimental: { status: "ok", partners: [{ accession: "Q9UP95", name: "x", residues: [867], pdbEntries: ["7aiq"], homomeric: true, variantAtInterface: true }] } };
    const oldPpi = { ...SLC12A4.ppi, string: undefined, lookups: { stringPartners: "ok", uniprot: "ok", pdbe: "ok" } };
    const { container } = renderTab({ ...RESULT, multimerData: oldAsm, ppiBindingData: oldPpi });
    expect(fetchWithAuthMock.mock.calls.map(c => c[0]).sort((x, y) => x.localeCompare(y))).toEqual(["/api/v1/ppi/binding-affinity", "/api/v1/structure/multimer"]);
    expect(fetchWithAuthMock).toHaveBeenCalledWith(
      "/api/v1/ppi/binding-affinity",
      expect.objectContaining({ method: "POST", timeout: CLIENT_PPI_LOOKUP_BUDGET_MS })
    );
    expect(JSON.parse(fetchWithAuthMock.mock.calls.find(c => c[0] === "/api/v1/structure/multimer")![1].body)).not.toHaveProperty("model");
    expect(screen.getByText("Reading partners")).toBeInTheDocument();
    expect(container).not.toHaveTextContent(/No partners listed/);
  });

  it("separates a failed lookup from an empty answer and offers Try again", async () => {
    fetchWithAuthMock.mockImplementation(async (u: string) => (u.includes("binding-affinity") ? { ok: false } : { ok: true, json: async () => SLC12A4.assembly }));
    await act(async () => {
      renderTab({ ...RESULT, ppiBindingData: null });
    });
    expect(screen.getByText("Partners not retrieved")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Try again" }).length).toBeGreaterThan(0);
  });

  it("renders nothing until an analysis result exists", () => {
    const { container } = renderTab(null);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("InterfacesRail", () => {
  it("renders the same model as a trace that ends with the engine record, with STRING's release", () => {
    render(<InterfacesRail analysisResult={RESULT} />);
    const steps = within(screen.getByTestId("interfaces-trace")).getAllByRole("listitem");
    expect(steps[2]).toHaveTextContent("At the interface in 1 of 4 solved structures");
    expect(steps[steps.length - 1]).toHaveTextContent("Engine record");
    expect(steps[steps.length - 1]).toHaveTextContent("None");
    expect(screen.getByTestId("interfaces-rail")).toHaveTextContent("STRING 12.5");
    expect(screen.getByTestId("interfaces-rail")).toHaveTextContent("None published; error ± 1.33 kcal/mol");
  });
});

/** The tab's props, without rendering the tab, so the rail can be rendered beside it. */
function tabProps(result: any) {
  return { analysisState: { result, isLoading: false }, energyUnit: "kcal/mol", onTabChange: vi.fn() } as any;
}

/** The trace step whose label starts with `label` — its value text may include the pending marker. */
function stepFor(label: string): HTMLLIElement {
  const trace = screen.getByTestId("interfaces-trace");
  const step = Array.from(trace.querySelectorAll<HTMLLIElement>(".ifc-step")).find(
    el => el.querySelector(".ifc-step__label")?.textContent?.startsWith(label)
  );
  expect(step, `trace step "${label}"`).toBeTruthy();
  return step!;
}

describe("InterfacesTab & rail — one readiness source", () => {
  it("shows every trace step done once the tab's stored data has landed, with no pending marker", async () => {
    await act(async () => {
      render(<><InterfacesTab {...tabProps(RESULT)} /><InterfacesRail analysisResult={RESULT} /></>);
    });
    const trace = screen.getByTestId("interfaces-trace");
    expect(trace.querySelectorAll('.ifc-step[data-state="pending"]')).toHaveLength(0);
    expect(trace.querySelectorAll('.ifc-step[data-state="failed"]')).toHaveLength(0);
    expect(trace.querySelectorAll('.ifc-step[data-state="done"]').length).toBeGreaterThan(3);
  });

  it("flips a failed lookup to failed with the reason, never a permanent Running", async () => {
    fetchWithAuthMock.mockImplementation(async (u: string) => (u.includes("binding-affinity") ? { ok: false } : { ok: true, json: async () => SLC12A4.assembly }));
    const result = { ...RESULT, ppiBindingData: null };
    await act(async () => {
      render(<><InterfacesTab {...tabProps(result)} /><InterfacesRail analysisResult={result} /></>);
    });
    const partners = stepFor("Partners");
    expect(partners).toHaveAttribute("data-state", "failed");
    expect(partners).toHaveTextContent("Provider error");
    expect(partners).not.toHaveTextContent("Reading…");
  });
});

/** SLC12A4's dimer is 2 × 1085 residues; a 2 × 300 construct stands for a complex a browser can fold. */
const SMALL: any = { ...RESULT, multimerData: { ...SLC12A4.assembly, chains: SLC12A4.assembly.chains.map((c: any) => ({ ...c, length: 300 })) } };

describe("InterfacesTab — the LocalFold hand-off (audit 2026-11-26, H3)", () => {
  it("says before anyone clicks that a 2,170-residue complex is too large for a browser fold", () => {
    renderTab(RESULT);
    const fold = screen.getByTestId("local-fold");
    expect(fold).toHaveTextContent("Not offered for this complex: 2,170 residues, more than the roughly 800 past which a browser fold is not expected to finish.");
    // The limit is an extrapolation, and the card says so (review: no unsourced quadratic claim).
    expect(fold).toHaveTextContent(/extrapolation from the device memory LocalFold's published benchmarks report/);
    expect(fold).not.toHaveTextContent(/square of the residue count/);
    expect(within(fold).queryByRole("button", { name: /Save the job file/ })).toBeNull();
    expect(within(fold).queryByRole("link", { name: /Open LocalFold/ })).toBeNull();
    // A model of these chains folded elsewhere can still be read.
    expect(within(fold).getByRole("button", { name: /Load a model \(PDB\)/ })).toBeInTheDocument();
    expect(screen.getByTestId("assembly-readings")).not.toHaveTextContent(/free in your own browser/);
  });

  it("offers three numbered steps, says where LocalFold loads a job, and what leaves the machine", () => {
    renderTab(SMALL);
    const fold = screen.getByTestId("local-fold");
    const steps = within(fold).getAllByRole("listitem");
    expect(steps).toHaveLength(3);
    expect(within(steps[0]).getByRole("button", { name: /Save the job file/ })).toBeInTheDocument();
    expect(within(steps[1]).getByRole("link", { name: /Open LocalFold/ })).toHaveAttribute("href", "https://localfold.org/?model=boltz2");
    expect(within(steps[2]).getByRole("button", { name: /Load a model from LocalFold/ })).toBeInTheDocument();
    // The step nobody could find, and the one part of a browser fold that goes out.
    expect(steps[1]).toHaveTextContent("MSA menu");
    expect(steps[1]).toHaveTextContent("Load job JSON");
    expect(steps[1]).toHaveTextContent("api.colabfold.com");
  });

  it("saves the job file on its own click, without opening a tab", async () => {
    const createObjectURL = vi.fn((_blob: Blob) => "blob:job");
    Object.defineProperty(URL, "createObjectURL", { value: createObjectURL, configurable: true, writable: true });
    Object.defineProperty(URL, "revokeObjectURL", { value: vi.fn(), configurable: true, writable: true });
    // The anchor would otherwise navigate jsdom (and print "Not implemented"), which also hides
    // whether the download was triggered at all.
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    const handoff = { url: "https://localfold.org/?model=boltz2", filename: "SLC12A4_localFold_job.json", jobJson: "[]\n", residues: 600, tooLarge: false };
    fetchWithAuthMock.mockResolvedValue({ ok: true, json: async () => ({ ...SMALL.multimerData, handoff }) });
    renderTab(SMALL);

    await act(async () => {
      fireEvent.click(within(screen.getByTestId("local-fold")).getByRole("button", { name: /Save the job file/ }));
    });

    expect(openSpy).not.toHaveBeenCalled();
    expect(fetchWithAuthMock).toHaveBeenCalledWith(
      "/api/v1/structure/multimer",
      expect.objectContaining({ method: "POST", body: expect.stringContaining('"handoff":true') })
    );
    // The file itself: a JSON blob named after the job, saved through a real anchor click.
    expect((createObjectURL.mock.calls[0][0] as Blob).type).toBe("application/json");
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect((clickSpy.mock.instances[0] as unknown as HTMLAnchorElement).download).toBe("SLC12A4_localFold_job.json");
    expect(localFoldText()).toContain("Saved SLC12A4_localFold_job.json (600 residues across 2 chains)");
    clickSpy.mockRestore();
    openSpy.mockRestore();
  });

  it("reads a saved model back through the import endpoint", async () => {
    const imported = { ...RESULT.multimerData, status: "success", provenance: "Boltz-2 via LocalFold (browser)" };
    fetchWithAuthMock.mockResolvedValue({ ok: true, json: async () => imported });
    renderTab(RESULT);

    const input = screen.getByLabelText("A PDB model saved from LocalFold");
    const file = new File(["ATOM      1  CA  ASP A 867       0.000   0.000   0.000  1.00 90.00           C"], "model.pdb", { type: "text/plain" });
    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });

    expect(await waitFor(() => localFoldText().includes("heavy-atom contacts within 4.5 Å"))).toBe(true);
    expect(fetchWithAuthMock).toHaveBeenCalledWith(
      "/api/v1/structure/multimer/import",
      expect.objectContaining({ method: "POST", body: expect.stringContaining('"structure":"ATOM') })
    );
  });
});

describe("InterfacesTab — a LocalFold import never costs the model it replaces", () => {
  /** A built provider model, so a refused import has something to destroy. */
  const built = {
    ...SLC12A4.assembly,
    status: "success",
    complexPdb: "ATOM      1  CA  GLY A 867       0.000   0.000   0.000  1.00 90.00           C",
    ipTm: 0.82,
    pTm: 0.74,
    provenance: "Boltz-2 via JapanFold",
    interfaceContacts: [{ resA: 867, resB: 40, distance: 3.1 }],
    variantAtInterface: true,
  } as any;

  function upload(fileName = "model.pdb") {
    const input = screen.getByLabelText("A PDB model saved from LocalFold");
    const file = new File(["ATOM      1  CA  GLY A 867       0.000   0.000   0.000  1.00 90.00           C"], fileName, { type: "text/plain" });
    return act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });
  }

  it("keeps the built model when the file is refused, and says why", async () => {
    // The refusal used to be stored before it was read, wiping a fold the reader had paid for.
    fetchWithAuthMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        ...built,
        status: "failed",
        complexPdb: null,
        interfaceContacts: [],
        error: "That model holds one chain; this assembly folds A, B.",
      }),
    });
    renderTab({ ...RESULT, multimerData: built });

    await upload();

    expect(await screen.findByRole("alert")).toHaveTextContent("this assembly folds A, B");
    // The model is still the provider's: same provenance, coordinates still downloadable.
    expect(document.body.textContent).toContain("Boltz-2 via JapanFold");
    expect(screen.getByRole("button", { name: /Download model/ })).toBeInTheDocument();
  });

  it("names LocalFold once its model is the one on screen, and does not invent a confidence", async () => {
    fetchWithAuthMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        ...built,
        provenance: "Boltz-2 via LocalFold (browser)",
        ipTm: null,
        pTm: null,
        interfaceContacts: [{ resA: 867, resB: 40, distance: 3.0 }],
      }),
    });
    renderTab({ ...RESULT, multimerData: built });

    await upload();

    // The note appears only after the import resolves, so it is the wait for the state below.
    await waitFor(() => expect(localFoldText()).toContain("heavy-atom contacts within 4.5 Å"));
    // The provenance sits beside the chain list in one element, so match the page's text, not a node.
    expect(document.body.textContent).toContain("Boltz-2 via LocalFold (browser)");
    // ipTM is null for a PDB-only model: the row must say so, not "No result" next to a built model.
    expect(screen.getByText("Not reported", { selector: ".ev-tier" })).toBeInTheDocument();
  });

  it("does not start a second hand-off while the first is in flight", async () => {
    const createObjectURL = vi.fn(() => "blob:job");
    Object.defineProperty(URL, "createObjectURL", { value: createObjectURL, configurable: true, writable: true });
    Object.defineProperty(URL, "revokeObjectURL", { value: vi.fn(), configurable: true, writable: true });
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    let release: (value: unknown) => void = () => {};
    fetchWithAuthMock.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    renderTab({ ...RESULT, multimerData: { ...built, chains: built.chains.map((c: any) => ({ ...c, length: 300 })) } });
    const button = within(screen.getByTestId("local-fold")).getByRole("button", { name: /Save the job file/ });

    await act(async () => { fireEvent.click(button); });
    // Two distinct user clicks are two events, so the busy flag has painted between them.
    await act(async () => { fireEvent.click(button); });

    expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      release({ ok: true, json: async () => ({ ...built, handoff: { url: "https://localfold.org/?model=boltz2", filename: "x.json", jobJson: "[]", residues: 100, tooLarge: false } }) });
    });
    openSpy.mockRestore();
  });
});

describe("InterfacesTab & rail — a lookup still in flight", () => {
  it("keeps a genuinely in-flight lookup pending, with the Reading marker and no animation", async () => {
    fetchWithAuthMock.mockImplementation(hangingFetch());
    const result = { ...RESULT, ppiBindingData: null };
    await act(async () => {
      render(<><InterfacesTab {...tabProps(result)} /><InterfacesRail analysisResult={result} /></>);
    });
    const partners = stepFor("Partners");
    expect(partners).toHaveAttribute("data-state", "pending");
    expect(partners).toHaveTextContent("Reading…");
  });
});
