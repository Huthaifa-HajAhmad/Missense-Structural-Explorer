import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mocks = vi.hoisted(() => ({
  local: vi.fn(),
  popeveOnline: vi.fn(),
  alphagenome: vi.fn(),
  spliceai: vi.fn(),
}));
vi.mock("./dbnsfp-query.ts", () => ({ queryDbnsfpOrg: vi.fn(async () => null) }));
vi.mock("../dbnsfp_local.ts", () => ({
  isLocalDbnsfpAvailable: () => true,
  isLocalDbnsfpStoreUnreadable: () => false,
  queryLocalDbnsfpVariant: mocks.local,
  readLocalDbnsfpVersion: () => "dbNSFP 5.3a",
}));
vi.mock("./popeve-resolver.ts", () => ({
  fetchPopEVEScore: vi.fn(async () => null),
  fetchPopEVEScoreOnline: mocks.popeveOnline,
}));
vi.mock("../../external-api/alphagenome-bridge.ts", () => ({ fetchAlphaGenome: mocks.alphagenome }));
vi.mock("../../external-api/spliceai_broad.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../external-api/spliceai_broad.ts")>()),
  fetchSpliceAiBroadOutcome: mocks.spliceai,
}));

import {
  fetchConservationData,
  fetchConservationDataProgressive,
  expireConservationSnapshot,
  conservationFullySettled,
} from "./conservation-orchestrator.ts";
import { clearAllCaches } from "../../infra/cache.ts";
import type { ConservationData } from "../../../../src/shared/contracts.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
const flush = () => new Promise(r => setTimeout(r, 0));

const liveRecord = {
  ds_ag: 0.02, ds_al: 0.71, ds_dg: 0, ds_dl: 0.01, max_ds: 0.71,
  dp: { ag: 3, al: -2, dg: 0, dl: 9 },
  transcriptId: "ENST00000269305", transcriptRefSeqIds: [], isManeSelect: true, geneSymbol: "TP53",
  distance: 500, mask: 0, computedLive: false,
};

/**
 * The conservation composite used to join dbNSFP, ConSurf, PopEVE, AlphaGenome and live
 * SpliceAI with `Promise.all`, so a SpliceAI answer in two seconds waited for the slowest of them.
 */
describe("conservation models stream independently", () => {
  beforeEach(() => {
    clearAllCaches(true);
    vi.clearAllMocks();
    mocks.popeveOnline.mockResolvedValue(null);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const run = (onPartial: (s: ConservationData) => void) =>
    fetchConservationDataProgressive({
      gene: "TP53",
      variant: "p.Arg273His",
      pos: 273,
      predictorPromise: Promise.resolve({ gnomadVariantId: "17-7673802-C-T", gnomadVariantAssembly: "GRCh38" }) as any,
      alphagenomeApiKey: "key",
      onPartial,
    });

  it("publishes SpliceAI and AlphaGenome while dbNSFP is still running, then returns a status-free final", async () => {
    const base = deferred<any>();
    mocks.local.mockReturnValue(base.promise);
    mocks.spliceai.mockResolvedValue({ record: liveRecord, failure: null });
    mocks.alphagenome.mockResolvedValue({ status: "live", aviPhred: 31.2 });

    const snapshots: ConservationData[] = [];
    const final = run(s => snapshots.push(s));
    await vi.waitFor(() => {
      const last = snapshots.at(-1);
      expect(last?.modelStatus?.spliceai).toBe("settled");
      expect(last?.modelStatus?.alphagenome).toBe("settled");
    });

    const early = snapshots.at(-1)!;
    expect(early.modelStatus?.base).toBe("pending");
    expect(early.spliceai?.max_ds).toBe(0.71);
    expect(early.alphagenome?.aviPhred).toBe(31.2);
    // dbNSFP has not answered: not assessed, so no value and no claim of availability.
    expect(early.revel).toBeNull();
    expect(early.available).toBe(false);

    base.resolve({ revel: 0.9, gerp: 5, phylop: 7, popeve: null });
    const result = await final;
    expect(result.revel).toBe(0.9);
    expect(result.spliceai?.max_ds).toBe(0.71);
    expect(result.modelStatus).toBeUndefined();
    expect(snapshots.every(s => !conservationFullySettled(s))).toBe(true);
  });

  it("publishes GATA4 popEVE before the genomic and base lookups finish", async () => {
    const predictor = deferred<any>();
    mocks.popeveOnline.mockResolvedValue({ score: -3.376, protein: "NP_002043.2", substitution: "S159C", match: "displayed" });
    mocks.local.mockResolvedValue({ revel: 0.786, metarnn: 0.73214996, esm1b: -5.5976105, eigenPhred: 4.822350978851318, popeve: null });
    const snapshots: ConservationData[] = [];
    const final = fetchConservationDataProgressive({
      gene: "GATA4", variant: "p.Ser159Cys", pos: 159, uniprotId: "P43694",
      predictorPromise: predictor.promise,
      onPartial: s => snapshots.push(s),
    });
    await vi.waitFor(() => expect(snapshots.at(-1)?.popeve).toBe(-3.376));
    expect(snapshots.at(-1)?.modelStatus?.popeve).toBe("settled");
    expect(snapshots.at(-1)?.modelStatus?.base).toBe("pending");
    expect(expireConservationSnapshot(snapshots.at(-1)!).popeve).toBe(-3.376);
    predictor.resolve({ gnomadVariantId: "8-11708788-C-G", gnomadVariantAssembly: "GRCh38" });
    const result = await final;
    expect(result.popeve).toBe(-3.376);
    // The source travels with the score, so the tab can say which protein popEVE scored.
    expect(result.popeveSource).toEqual({ protein: "NP_002043.2", substitution: "S159C", match: "displayed" });
    expect(result).not.toHaveProperty("metarnn");
    expect(result.esm1b).toBe(-5.5976105);
    expect(mocks.popeveOnline).toHaveBeenCalledTimes(1);
  });

  it("prefers popEVE's own answer to dbNSFP's column, and never shows the column first", async () => {
    const online = deferred<any>();
    mocks.popeveOnline.mockReturnValue(online.promise);
    mocks.local.mockResolvedValue({ revel: 0.5, popeve: -4.4, transcript: "ENST00000646891" });
    const snapshots: ConservationData[] = [];
    const final = fetchConservationDataProgressive({
      gene: "BRAF", variant: "p.Val600Glu", pos: 600, uniprotId: "P15056",
      predictorPromise: Promise.resolve({ gnomadVariantId: "7-140753336-A-T", gnomadVariantAssembly: "GRCh38" }),
      onPartial: s => snapshots.push(s),
    });
    await vi.waitFor(() => expect(snapshots.at(-1)?.revel).toBe(0.5));
    expect(snapshots.at(-1)?.popeve).toBeNull();
    expect(snapshots.at(-1)?.modelStatus?.popeve).toBe("pending");
    online.resolve({ score: -4.382, protein: "NP_004324.2", substitution: "V600E", match: "displayed" });
    const result = await final;
    expect(result.popeve).toBe(-4.382);
    expect(result.popeveSource).toEqual({ protein: "NP_004324.2", substitution: "V600E", match: "displayed" });
  });

  it("falls back to dbNSFP's column, labelled with its transcript, when popEVE has no answer", async () => {
    mocks.popeveOnline.mockResolvedValue(null);
    mocks.local.mockResolvedValue({ revel: 0.5, popeve: -4.4, transcript: "ENST00000646891" });
    const result = await fetchConservationDataProgressive({
      gene: "BRAF", variant: "p.Val600Glu", pos: 600, uniprotId: "P15056",
      predictorPromise: Promise.resolve({ gnomadVariantId: "7-140753336-A-T", gnomadVariantAssembly: "GRCh38" }),
    });
    expect(result.popeve).toBe(-4.4);
    expect(result.popeveSource).toMatchObject({ match: "dbnsfp", transcript: "ENST00000646891" });
  });

  it("withholds the frozen dbNSFP SpliceAI score until the live lookup has answered", async () => {
    const live = deferred<any>();
    mocks.spliceai.mockReturnValue(live.promise);
    mocks.alphagenome.mockResolvedValue(null);
    // Only MyVariant carries the frozen SpliceAI columns; the local store has none.
    mocks.local.mockResolvedValue(null);
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => {
      if (!String(url).includes("myvariant.info")) throw new TypeError("offline");
      return new Response(JSON.stringify({ hits: [{ dbnsfp: {
        hgvsp: ["p.Arg273His"], revel: { score: 0.9 },
        spliceai: { ds_ag: 0.1, ds_al: 0.05, ds_dg: 0, ds_dl: 0 },
      } }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }));

    const snapshots: ConservationData[] = [];
    const final = run(s => snapshots.push(s));
    await vi.waitFor(() => expect(snapshots.at(-1)?.modelStatus?.base).toBe("settled"));
    await flush();

    const beforeLive = snapshots.at(-1)!;
    expect(beforeLive.revel).toBe(0.9);
    // The live answer would REPLACE this number, so showing it now would be a contradiction later.
    expect(beforeLive.spliceai).toBeNull();
    expect(beforeLive.modelStatus?.spliceai).toBe("pending");

    live.resolve({ record: liveRecord, failure: null });
    const result = await final;
    expect(result.spliceai?.max_ds).toBe(0.71);
    expect(result.spliceai?.provenance?.source).toBe("broad-lookup");
  });

  it("relabels unsettled models as timed out when a budget keeps a snapshot", () => {
    const expired = expireConservationSnapshot({
      revel: 0.9, gerp: 5, phylop: 7,
      modelStatus: { base: "settled", spliceai: "pending", alphagenome: "pending" },
    } as ConservationData);
    expect(expired.modelStatus).toEqual({ base: "settled", spliceai: "timeout", alphagenome: "timeout" });
    expect(expired.revel).toBe(0.9);
  });

  it("drops protein-selected MyVariant SpliceAI scores when live Broad failed or no single coordinate was verified", async () => {
    mocks.local.mockResolvedValue(null);
    mocks.alphagenome.mockResolvedValue(null);
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => {
      if (!String(url).includes("myvariant.info")) throw new TypeError("offline");
      return new Response(JSON.stringify({ hits: [{ dbnsfp: {
        hgvsp: ["p.Arg273His"], revel: { score: 0.2 },
        spliceai: { ds_ag: 0.01, ds_al: 0.01, ds_dg: 0, ds_dl: 0 },
      } }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }));

    mocks.spliceai.mockResolvedValue({ record: null, failure: { kind: "rate-limited", httpStatus: 429, detail: null } });
    const broadFailed = await fetchConservationDataProgressive({
      gene: "TP53", variant: "p.Arg273His", pos: 273,
      predictorPromise: Promise.resolve({ gnomadVariantId: "17-7673802-C-T", gnomadVariantAssembly: "GRCh38" }) as any,
    });
    expect(broadFailed.spliceai).toBeNull();
    expect(broadFailed.spliceaiFailure?.kind).toBe("rate-limited");

    mocks.spliceai.mockClear();
    const noSingleCoord = await fetchConservationDataProgressive({
      gene: "GZF1", variant: "p.Gln867His", pos: 867,
      predictorPromise: Promise.resolve({
        gnomadVariantId: null, gnomadVariantAssembly: null,
        locusResolution: { route: "fallback", canonicalBy: null, retryable: false, failureKind: "multiple-candidates", steps: [] },
      }) as any,
    });
    expect(noSingleCoord.spliceai).toBeNull();
    expect(mocks.spliceai).not.toHaveBeenCalled();

    const noPred = await fetchConservationDataProgressive({
      gene: "GZF1", variant: "p.Gln867His", pos: 867,
      predictorPromise: Promise.resolve(null),
    });
    expect(noPred.spliceai).toBeNull();
  });
});

/** The online popEVE lookup can need several requests (UniProt, then one file per isoform). */
describe("a direct conservation call", () => {
  beforeEach(() => {
    clearAllCaches(true);
    vi.clearAllMocks();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("waits for a popEVE answer slower than two seconds instead of caching a result without it", async () => {
    const hit = { score: -3.032, protein: "NP_997057.1", substitution: "G369R", match: "other-isoform" };
    mocks.popeveOnline.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(hit), 2500)));
    mocks.local.mockResolvedValue({ revel: 0.5, popeve: null });
    const call = fetchConservationData("ABCG1", "p.Gly358Arg");
    // Long enough for the base lookup and the slow popEVE answer, in that order.
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await call;
    expect(result.popeve).toBe(-3.032);
    expect(result.popeveSource).toEqual({ protein: "NP_997057.1", substitution: "G369R", match: "other-isoform" });
  });
});
