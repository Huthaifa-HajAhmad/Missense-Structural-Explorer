// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EvidenceContextPrefetch } from "../EvidenceContextPrefetch";
import { useVariantAnalysisStore } from "../../../stores/useVariantAnalysisStore";
import { hotspotsSlot, resolveHotspotTranscript } from "../../../shared/evidenceKeys";
const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn(() => new Promise(() => {})) }));
vi.mock("../../../apiClient", () => ({ useApiClient: () => ({ fetchWithAuth }) }));
vi.mock("../../../stores/useVariantAnalysisStore", async () => {
  const { create } = await import("zustand");
  const { createEvidenceContextSlice } = await import("../../../stores/slices/evidenceContextSlice");
  return { useVariantAnalysisStore: create((set: any, get: any, api: any) => ({ ...createEvidenceContextSlice(set, get, api), gene: "", variant: "" })) };
});
afterEach(() => { cleanup(); vi.useRealTimers(); });
beforeEach(() => {
  fetchWithAuth.mockClear();
  useVariantAnalysisStore.setState({ diseaseContexts: {}, dosageContexts: {}, expressionContexts: {}, developmentalContexts: {}, modelContexts: {}, extraContexts: {}, phenotypeSelections: {} });
});
it("starts gene evidence before core results and reuses those requests when the first chunk arrives", () => {
  const view = render(<EvidenceContextPrefetch result={null} />);
  expect(fetchWithAuth).not.toHaveBeenCalled();
  view.rerender(<EvidenceContextPrefetch result={null} pendingGene="UROD" pendingVariant="p.Gly318Arg" />);
  const urls = fetchWithAuth.mock.calls.map((call: any) => call[0]);
  expect(urls).toEqual(expect.arrayContaining([
    "/api/v1/evidence-context/UROD", "/api/v1/evidence-context/UROD/dosage",
    "/api/v1/evidence-context/UROD/models", "/api/v1/evidence-context/UROD/alignment",
    "/api/v1/evidence-context/UROD/phenotypes"
  ]));
  view.rerender(<EvidenceContextPrefetch result={{ metadata: { gene: "UROD", variant: "p.Gly318Arg", uniprotId: "P06132" } } as any} />);
  // Gene reads are reused; the one new read is hot spots, which needs the protein the result names.
  expect(fetchWithAuth.mock.calls.slice(urls.length).map((call: any) => call[0])).toEqual(["/api/v1/evidence-context/UROD/hotspots?uniprot=P06132"]);
});

it("keys the hot-spot read by transcript, so the writer and every reader share one slot", () => {
  const result = { metadata: { gene: "SOD1", variant: "p.Ala5Val", uniprotId: "P00441" }, transcriptId: "ENST00000270142" } as any;
  render(<EvidenceContextPrefetch result={result} />);
  const url = fetchWithAuth.mock.calls.map((call: any) => call[0]).find((u: string) => u.includes("/hotspots"));
  expect(url).toBe("/api/v1/evidence-context/SOD1/hotspots?uniprot=P00441&transcript=ENST00000270142");
  expect(hotspotsSlot("SOD1", "P00441", "ENST00000270142")).toBe("hotspots:SOD1?uniprot=P00441&transcript=ENST00000270142");
});

it("warms the hot-spot read for a result with no UniProt accession too (the server answers its model-free rungs)", () => {
  render(<EvidenceContextPrefetch result={{ metadata: { gene: "ORPHAN", variant: "p.Ala1Val" } } as any} />);
  expect(fetchWithAuth.mock.calls.map((call: any) => call[0])).toContain("/api/v1/evidence-context/ORPHAN/hotspots");
});

it("warms human and model context without opening a tab and deduplicates remounts", () => {
  useVariantAnalysisStore.setState({ diseaseContexts: {}, dosageContexts: {}, expressionContexts: {}, developmentalContexts: {}, modelContexts: {}, extraContexts: {}, phenotypeSelections: {} });
  const result = { metadata: { gene: "PAH", variant: "p.Arg408Trp", uniprotId: "P00439" } } as any;
  const first = render(<EvidenceContextPrefetch result={result} />);
  const urls = fetchWithAuth.mock.calls.map((call: any) => call[0]);
  expect(urls).toEqual(expect.arrayContaining([
    "/api/v1/evidence-context/PAH", "/api/v1/evidence-context/PAH/expression",
    "/api/v1/evidence-context/PAH/models", "/api/v1/evidence-context/PAH/dosage",
    "/api/v1/evidence-context/PAH/alignment"
  ]));
  const count = urls.length;
  first.unmount();
  render(<EvidenceContextPrefetch result={result} />);
  expect(fetchWithAuth).toHaveBeenCalledTimes(count);
});

it("holds hot spots through pre-chunk-1 placeholders and partial chunk 1, then fires once on chunk 2 and skips re-fetch on completion", () => {
  const hotspotUrls = () =>
    fetchWithAuth.mock.calls.map((call: any) => call[0]).filter((u: string) => u.includes("/hotspots"));
  const view = render(
    <EvidenceContextPrefetch result={null} pendingGene="SOD1" pendingVariant="p.Ala5Val" pendingUniprotId="P00441" />,
  );
  expect(hotspotUrls()).toEqual([]);

  view.rerender(
    <EvidenceContextPrefetch
      result={{
        metadata: {
          gene: "SOD1",
          variant: "p.Ala5Val",
          uniprotId: "P00441",
          pipelineRunId: "1:abc",
          pipelineStages: { coordinates: "complete", landscape: "running" },
        },
      } as any}
    />,
  );
  expect(hotspotUrls()).toEqual([]);

  view.rerender(
    <EvidenceContextPrefetch
      result={{
        clinvar: { classification: "Pathogenic" },
        serviceStatus: { predictorData: "pending" },
        metadata: {
          gene: "SOD1",
          variant: "p.Ala5Val",
          uniprotId: "P00441",
          pipelineRunId: "1:abc",
          pipelineStages: { coordinates: "complete", landscape: "running", core: "running" },
        },
      } as any}
    />,
  );
  expect(hotspotUrls()).toEqual([]);

  view.rerender(
    <EvidenceContextPrefetch
      result={{
        clinvar: { classification: "Pathogenic" },
        predictorData: { transcriptId: "ENST00000270142" },
        serviceStatus: { predictorData: "ok" },
        metadata: {
          gene: "SOD1",
          variant: "p.Ala5Val",
          uniprotId: "P00441",
          pipelineRunId: "1:abc",
          pipelineStages: { coordinates: "complete", landscape: "running", core: "running" },
        },
      } as any}
    />,
  );
  expect(hotspotUrls()).toEqual(["/api/v1/evidence-context/SOD1/hotspots?uniprot=P00441&transcript=ENST00000270142"]);
  expect(hotspotsSlot("SOD1", "P00441", undefined)).toBe("hotspots:SOD1?uniprot=P00441");
  expect(useVariantAnalysisStore.getState().extraContexts[hotspotsSlot("SOD1", "P00441", undefined)]).toBeUndefined();

  view.rerender(
    <EvidenceContextPrefetch
      result={{
        clinvar: { classification: "Pathogenic" },
        predictorData: { transcriptId: "ENST00000270142" },
        transcriptId: "ENST00000270142",
        serviceStatus: { predictorData: "ok" },
        metadata: {
          gene: "SOD1",
          variant: "p.Ala5Val",
          uniprotId: "P00441",
          pipelineRunId: "1:abc",
          pipelineStages: { coordinates: "complete", landscape: "complete", core: "complete" },
        },
      } as any}
    />,
  );
  expect(hotspotUrls()).toEqual(["/api/v1/evidence-context/SOD1/hotspots?uniprot=P00441&transcript=ENST00000270142"]);
});

it("withholds predictorData.transcriptId for RefSeq-only runs and ignores transient raw isFinal chunk overwrites", () => {
  const hotspotUrls = () =>
    fetchWithAuth.mock.calls.map((call: any) => call[0]).filter((u: string) => u.includes("/hotspots"));
  const view = render(
    <EvidenceContextPrefetch
      result={{
        maneRefSeqId: "NM_003905.4",
        transcriptId: undefined,
        predictorData: { transcriptId: "ENST00000398449" },
        metadata: {
          gene: "ABCG1",
          variant: "p.Gly358Asp",
          uniprotId: "P45844",
          pipelineStages: { core: "running" },
        },
      } as any}
    />,
  );
  expect(hotspotUrls()).toEqual(["/api/v1/evidence-context/ABCG1/hotspots?uniprot=P45844"]);

  view.rerender(
    <EvidenceContextPrefetch
      result={{
        disclaimer: "This analysis is for research purposes only.",
        transcriptId: "ENST00000398449",
        maneRefSeqId: null,
        metadata: {
          gene: "ABCG1",
          variant: "p.Gly358Asp",
          uniprotId: "P45844",
          pipelineStages: { core: "running" },
        },
      } as any}
    />,
  );
  expect(hotspotUrls()).toEqual(["/api/v1/evidence-context/ABCG1/hotspots?uniprot=P45844"]);

  view.rerender(
    <EvidenceContextPrefetch
      result={{
        transcriptId: undefined,
        maneRefSeqId: "NM_003905.4",
        predictorData: { transcriptId: "ENST00000398449" },
        metadata: {
          gene: "ABCG1",
          variant: "p.Gly358Asp",
          uniprotId: "P45844",
          pipelineStages: { core: "complete" },
        },
      } as any}
    />,
  );
  expect(hotspotUrls()).toEqual(["/api/v1/evidence-context/ABCG1/hotspots?uniprot=P45844"]);
});

it("fires hot spots once when predictorData settles to timeout or not_found (including UniProt-less runs) while core is running", () => {
  const hotspotUrlsFor = (gene: string) =>
    fetchWithAuth.mock.calls
      .map((call: any) => call[0])
      .filter((u: string) => u.includes(`/${gene}/hotspots`));

  const timeoutView = render(
    <EvidenceContextPrefetch
      result={{
        clinvar: { classification: "Uncertain significance" },
        serviceStatus: { predictorData: "pending" },
        metadata: {
          gene: "BRCA1",
          variant: "p.Cys61Gly",
          uniprotId: "P38398",
          pipelineStages: { core: "running" },
        },
      } as any}
    />,
  );
  expect(hotspotUrlsFor("BRCA1")).toEqual([]);

  timeoutView.rerender(
    <EvidenceContextPrefetch
      result={{
        clinvar: { classification: "Uncertain significance" },
        serviceStatus: { predictorData: "timeout" },
        metadata: {
          gene: "BRCA1",
          variant: "p.Cys61Gly",
          uniprotId: "P38398",
          pipelineStages: { core: "running" },
        },
      } as any}
    />,
  );
  expect(hotspotUrlsFor("BRCA1")).toEqual(["/api/v1/evidence-context/BRCA1/hotspots?uniprot=P38398"]);

  const orphanView = render(
    <EvidenceContextPrefetch
      result={{
        clinvar: { classification: "Uncertain significance" },
        serviceStatus: { predictorData: "pending" },
        metadata: {
          gene: "ORPHAN2",
          variant: "p.Ala1Val",
          uniprotId: "",
          pipelineStages: { core: "running" },
        },
      } as any}
    />,
  );
  expect(hotspotUrlsFor("ORPHAN2")).toEqual([]);

  orphanView.rerender(
    <EvidenceContextPrefetch
      result={{
        clinvar: { classification: "Uncertain significance" },
        serviceStatus: { predictorData: "not_found" },
        metadata: {
          gene: "ORPHAN2",
          variant: "p.Ala1Val",
          uniprotId: "",
          pipelineStages: { core: "running" },
        },
      } as any}
    />,
  );
  expect(hotspotUrlsFor("ORPHAN2")).toEqual(["/api/v1/evidence-context/ORPHAN2/hotspots"]);
});

it("resolves hotspot transcript consistently across streaming, RefSeq-only, demo, and completed states", () => {
  expect(resolveHotspotTranscript(null)).toBeUndefined();
  expect(resolveHotspotTranscript(undefined)).toBeUndefined();
  expect(
    resolveHotspotTranscript({
      transcriptId: "  ENST00000270142  ",
      maneRefSeqId: "NM_000454.5",
      predictorData: { transcriptId: "ENST99999999999" },
    }),
  ).toBe("ENST00000270142");
  expect(
    resolveHotspotTranscript({
      transcriptId: "   ",
      maneRefSeqId: "  ",
      predictorData: { transcriptId: " ENST00000270142 " },
    }),
  ).toBe("ENST00000270142");
  expect(
    resolveHotspotTranscript({
      transcriptId: undefined,
      maneRefSeqId: "NM_003905.4",
      predictorData: { transcriptId: "ENST00000398449" },
    }),
  ).toBeUndefined();
  expect(
    resolveHotspotTranscript({
      transcriptId: null,
      maneRefSeqId: "NM_003905.4",
      predictorData: { transcriptId: "ENST00000398449" },
    }),
  ).toBeUndefined();

  const streamingChunk2 = {
    clinvar: { classification: "Pathogenic" },
    transcriptId: undefined,
    predictorData: { transcriptId: "ENST00000270142" },
    serviceStatus: { predictorData: "ok" },
    metadata: {
      gene: "SOD1",
      variant: "p.Ala5Val",
      uniprotId: "P00441",
      pipelineStages: { core: "running" },
    },
  } as any;
  const completedBlankTranscript = {
    ...streamingChunk2,
    transcriptId: "   ",
    metadata: {
      ...streamingChunk2.metadata,
      pipelineStages: { core: "complete" },
    },
  } as any;
  const completedExplicit = {
    ...streamingChunk2,
    transcriptId: "ENST00000270142",
    metadata: {
      ...streamingChunk2.metadata,
      pipelineStages: { core: "complete" },
    },
  } as any;

  const expectedSlot = "hotspots:SOD1?uniprot=P00441&transcript=ENST00000270142";
  expect(hotspotsSlot("SOD1", "P00441", resolveHotspotTranscript(streamingChunk2))).toBe(expectedSlot);
  expect(hotspotsSlot("SOD1", "P00441", resolveHotspotTranscript(completedBlankTranscript))).toBe(expectedSlot);
  expect(hotspotsSlot("SOD1", "P00441", resolveHotspotTranscript(completedExplicit))).toBe(expectedSlot);

  const view = render(<EvidenceContextPrefetch result={streamingChunk2} />);
  expect(useVariantAnalysisStore.getState().extraContexts[expectedSlot]).toBeDefined();
  expect(useVariantAnalysisStore.getState().extraContexts[hotspotsSlot("SOD1", "P00441", undefined)]).toBeUndefined();

  view.rerender(<EvidenceContextPrefetch result={completedBlankTranscript} />);
  expect(useVariantAnalysisStore.getState().extraContexts[expectedSlot]).toBeDefined();
  expect(useVariantAnalysisStore.getState().extraContexts[hotspotsSlot("SOD1", "P00441", undefined)]).toBeUndefined();

  view.unmount();
  fetchWithAuth.mockClear();
  useVariantAnalysisStore.setState({ extraContexts: {} });

  const demoResult = {
    isDemoData: true,
    transcriptId: "  ",
    predictorData: { transcriptId: "ENST00000270142" },
    metadata: { gene: "SOD1", variant: "p.Ala5Val", uniprotId: "P00441" },
  } as any;
  render(<EvidenceContextPrefetch result={demoResult} />);
  const demoUrls = fetchWithAuth.mock.calls.map((call: any) => call[0]).filter((u: string) => u.includes("/hotspots"));
  expect(demoUrls).toEqual(["/api/v1/evidence-context/SOD1/hotspots?uniprot=P00441&transcript=ENST00000270142"]);
  expect(useVariantAnalysisStore.getState().extraContexts[hotspotsSlot("SOD1", "P00441", resolveHotspotTranscript(demoResult))]).toBeDefined();
});

it("shares resolveHotspotTranscript across all 10 hotspot callers without raw transcriptId arguments", () => {
  const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), "utf-8");

  const prefetch = read("src/components/evidence/EvidenceContextPrefetch.tsx");
  expect(prefetch).toContain("import { resolveHotspotTranscript } from '../../shared/evidenceKeys';");
  expect(prefetch).toContain("resolveHotspotTranscript(result)");
  expect(prefetch).not.toContain("predictorData?.transcriptId");

  const tab = read("src/components/evidence/function/FunctionTab.tsx");
  expect(tab).toContain("import { hotspotsSlot, resolveHotspotTranscript } from '../../../shared/evidenceKeys';");
  expect(tab).toContain("const hotspotTranscript = resolveHotspotTranscript(result);");
  expect(tab).toContain("hotspotsSlot(hotspotGene, result?.metadata?.uniprotId, hotspotTranscript)");
  expect(tab).toContain("transcript: hotspotTranscript ?? null");
  expect(tab).not.toMatch(/hotspotsSlot\([^)]*\.transcriptId/);
  expect(tab).not.toMatch(/<HotspotsView[^>]*transcript:\s*result\?\.transcriptId/);

  const rail = read("src/components/inspector/FunctionRail.tsx");
  expect(rail).toContain('import { hotspotsSlot, resolveHotspotTranscript } from "../../shared/evidenceKeys";');
  expect(rail).toContain("hotspotsSlot(hotspotGene, analysisResult.metadata?.uniprotId, resolveHotspotTranscript(analysisResult))");
  expect(rail).not.toMatch(/hotspotsSlot\([^)]*\.transcriptId/);

  const singleSlotCallers = [
    {
      rel: "src/components/ClinicalInsightsCard.tsx",
      importPath: "../shared/evidenceKeys",
      call: "hotspotsSlot(analysisState.result?.metadata?.gene || gene || null, analysisState.result?.metadata?.uniprotId, resolveHotspotTranscript(analysisState.result))",
    },
    {
      rel: "src/components/MasterSidebar.tsx",
      importPath: "../shared/evidenceKeys",
      call: "hotspotsSlot(analysisResult?.metadata?.gene || s.gene || null, analysisResult?.metadata?.uniprotId, resolveHotspotTranscript(analysisResult))",
    },
    {
      rel: "src/components/VariantSearchPanel.tsx",
      importPath: "../shared/evidenceKeys",
      call: "hotspotsSlot(result?.metadata?.gene || s.gene || null, result?.metadata?.uniprotId, resolveHotspotTranscript(result))",
    },
    {
      rel: "src/components/inspector/InsightsInspector.tsx",
      importPath: "../../shared/evidenceKeys",
      call: "hotspotsSlot(analysisResult?.metadata?.gene || s.gene || null, analysisResult?.metadata?.uniprotId, resolveHotspotTranscript(analysisResult))",
    },
    {
      rel: "src/components/report/useReportDocument.ts",
      importPath: "../../shared/evidenceKeys",
      call: "hotspotsSlot(result?.metadata?.gene || s.gene || null, result?.metadata?.uniprotId, resolveHotspotTranscript(result))",
    },
    {
      rel: "src/stores/slices/searchSlice.ts",
      importPath: "../../shared/evidenceKeys",
      call: "hotspotsSlot(result?.metadata?.gene || state.gene || null, result?.metadata?.uniprotId, resolveHotspotTranscript(result))",
    },
  ] as const;

  for (const caller of singleSlotCallers) {
    const src = read(caller.rel);
    expect(src, caller.rel).toContain(`import { hotspotsSlot, resolveHotspotTranscript } from "${caller.importPath}";`);
    expect(src, caller.rel).toContain(caller.call);
    expect(src, caller.rel).not.toMatch(/hotspotsSlot\([^)]*\.transcriptId/);
    expect(src, caller.rel).not.toMatch(/readHotspots\([^)]*\.transcriptId/);
  }

  const evidenceHook = read("src/hooks/useEvidenceContext.ts");
  expect(evidenceHook).toContain(
    "import { extraContextKey, hotspotsSlot, resolveHotspotTranscript, type ExtraContextKind } from '../shared/evidenceKeys';",
  );
  expect(evidenceHook).toContain("const hotspotTranscript = resolveHotspotTranscript(result);");
  expect(evidenceHook).toContain("hotspotsSlot(gene, uniprot, hotspotTranscript)");
  expect(evidenceHook).toContain("readHotspots(fetchWithAuth, gene, uniprot, hotspotTranscript, signal)");
  expect(evidenceHook).not.toMatch(/hotspotsSlot\([^)]*\.transcriptId/);
  expect(evidenceHook).not.toMatch(/readHotspots\([^)]*\.transcriptId/);
});
