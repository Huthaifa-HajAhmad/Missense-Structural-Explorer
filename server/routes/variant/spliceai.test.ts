import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiRouter } from "../../routes.ts";

// The route's job is to turn a coordinate + window into the fields the analysis would carry, and to
// refuse what is not a coordinate. The Broad client is mocked so no test reaches the rate-limited service.
vi.mock("../../services/external-api/spliceai_broad.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../services/external-api/spliceai_broad.ts")>();
  return { ...actual, fetchSpliceAiBroadOutcome: vi.fn() };
});
import { fetchSpliceAiBroadOutcome } from "../../services/external-api/spliceai_broad.ts";

function handler(): any {
  const route: any = (apiRouter as any).stack.find((l: any) => l.route && l.route.path === "/spliceai/score");
  expect(route).toBeDefined();
  return route.route.stack[route.route.stack.length - 1].handle;
}
function harness(body: any) {
  const req: any = { body, headers: {}, on: () => req };
  const res: any = {
    body: undefined as any,
    statusCode: 200,
    json(p: any) { this.body = p; return this; },
    status(c: number) { this.statusCode = c; return this; },
    getHeader: () => undefined,
    on: () => res,
  };
  return { req, res };
}
const record = (distance: number) => ({
  ds_ag: 0, ds_al: 0.2, ds_dg: 0, ds_dl: 0, max_ds: 0.2,
  dp: { ds_ag: 0, ds_al: -12, ds_dg: 0, ds_dl: 0 },
  transcriptId: "ENST1", transcriptRefSeqIds: [], isManeSelect: true, geneSymbol: "G",
  distance, mask: 1, computedLive: true, source: "spliceai:model",
});

describe("POST /spliceai/score", () => {
  beforeEach(() => vi.mocked(fetchSpliceAiBroadOutcome).mockReset());

  it("re-scores under the requested window and shapes the score like the analysis does", async () => {
    vi.mocked(fetchSpliceAiBroadOutcome).mockResolvedValue({ record: record(1000), failure: null });
    const { req, res } = harness({ coordinates: "16-67946177-C-G", assembly: "GRCh38", distance: 1000 });
    await handler()(req, res);
    expect(vi.mocked(fetchSpliceAiBroadOutcome).mock.calls[0][4]).toMatchObject({ distance: 1000, assembly: "GRCh38" });
    expect(res.body.attempted).toBe(true);
    expect(res.body.spliceai.provenance).toMatchObject({ source: "broad-lookup", distanceBp: 1000, computedLive: true, annotationSet: "MANE Select" });
    expect(res.body.spliceaiFailure).toBeNull();
  });

  it("returns the reason, not a bare null, when the service refuses the variant", async () => {
    vi.mocked(fetchSpliceAiBroadOutcome).mockResolvedValue({ record: null, failure: { kind: "coordinate-rejected", httpStatus: 400, detail: "REF" } });
    const { req, res } = harness({ coordinates: "16-67946177-C-G", distance: 500 });
    await handler()(req, res);
    expect(res.body.spliceai).toBeNull();
    expect(res.body.spliceaiFailure).toMatchObject({ kind: "coordinate-rejected" });
  });

  it("refuses a malformed coordinate, an out-of-range window and a missing window, each for its own reason, before asking the service", async () => {
    const cases: Array<[any, RegExp]> = [
      [{ coordinates: "not-a-coordinate", distance: 500 }, /chrom-pos-ref-alt/],
      [{ coordinates: "16-67946177-C-G", distance: 10 }, /distance/i],
      [{ coordinates: "16-67946177-C-G", distance: 10001 }, /distance/i],
      [{ coordinates: "16-67946177-C-G" }, /distance/i],
    ];
    for (const [body, reason] of cases) {
      const { req, res } = harness(body);
      await handler()(req, res);
      expect(res.statusCode).toBe(400);
      expect(JSON.stringify(res.body)).toMatch(reason);
    }
    expect(fetchSpliceAiBroadOutcome).not.toHaveBeenCalled();
  });

  it("accepts the window range's own edges", async () => {
    vi.mocked(fetchSpliceAiBroadOutcome).mockResolvedValue({ record: record(50), failure: null });
    for (const distance of [50, 10000]) {
      const { req, res } = harness({ coordinates: "16-67946177-C-G", distance });
      await handler()(req, res);
      expect(res.statusCode).toBe(200);
    }
  });

  it("reports the window the service actually computed under, not merely the one asked for", async () => {
    vi.mocked(fetchSpliceAiBroadOutcome).mockResolvedValue({ record: record(2000), failure: null });
    const { req, res } = harness({ coordinates: "16-67946177-C-G", distance: 1000 });
    await handler()(req, res);
    // The inline control selects its option from this provenance, so it must be the truth.
    expect(res.body.spliceai.provenance.distanceBp).toBe(2000);
    expect(res.body.ruleBasedInsights).toBeNull();
  });

  it("re-evaluates ruleBasedInsights on the server when acmgContext is supplied and blocks BP4 when max_ds >= 0.20 (S8-F6A)", async () => {
    vi.mocked(fetchSpliceAiBroadOutcome).mockResolvedValue({
      record: { ...record(1000), ds_al: 0.45, max_ds: 0.45 },
      failure: null,
    });
    const { req, res } = harness({
      coordinates: "16-67946177-C-G",
      assembly: "GRCh38",
      distance: 1000,
      acmgContext: {
        gene: "NAE1",
        variant: "p.Asp116Gly",
        residueIndex: 116,
        predictorData: {
          available: true,
          amPathogenicity: 0.08,
          amClass: "likely_benign",
          caddPhred: 10,
          gnomadVariantId: "16-67946177-C-G",
          gnomadVariantAssembly: "GRCh38",
        },
        conservationData: {
          available: true,
          revel: 0.05,
          bayesdel: -0.4,
          spliceai: { ds_ag: 0, ds_al: 0.02, ds_dg: 0, ds_dl: 0, max_ds: 0.02 },
        },
        acmgWeighting: "standard",
      },
    });
    await handler()(req, res);
    expect(res.statusCode).toBe(200);
    expect(res.body.ruleBasedInsights).toBeTruthy();
    const codes = res.body.ruleBasedInsights.acmgCriteria.map((c: any) => c.code);
    expect(codes.some((code: string) => code.startsWith("BP4"))).toBe(false);
    expect(codes).toContain("PP3");
    expect(res.body.ruleBasedInsights.partialEvidence.unavailable.some((u: string) => /BP4 withheld/i.test(u))).toBe(true);
  });

  it("returns ruleBasedInsights: null when SpliceAI fails even if acmgContext was supplied", async () => {
    vi.mocked(fetchSpliceAiBroadOutcome).mockResolvedValue({
      record: null,
      failure: { kind: "rate-limited", httpStatus: 429, detail: null },
    });
    const { req, res } = harness({
      coordinates: "16-67946177-C-G",
      assembly: "GRCh38",
      distance: 1000,
      acmgContext: { gene: "NAE1", variant: "p.Asp116Gly", acmgWeighting: "standard" },
    });
    await handler()(req, res);
    expect(res.statusCode).toBe(200);
    expect(res.body.spliceai).toBeNull();
    expect(res.body.ruleBasedInsights).toBeNull();
  });

  it("rejects malformed acmgContext payloads with 400 before calling Broad SpliceAI", async () => {
    const malformedBodies = [
      { coordinates: "16-67946177-C-G", distance: 500, acmgContext: { gene: 123, variant: "p.Asp116Gly" } },
      { coordinates: "16-67946177-C-G", distance: 500, acmgContext: { gene: "NAE1", variant: "p.Asp116Gly", acmgWeighting: "bogus" } },
      { coordinates: "16-67946177-C-G", distance: 500, acmgContext: { gene: "NAE1", variant: "p.Asp116Gly", sequence: "A".repeat(60_000) } },
      { coordinates: "16-67946177-C-G", distance: 500, acmgContext: { gene: "NAE1", variant: "p.Asp116Gly", serviceStatus: { clinvar: 42 } } },
    ];
    for (const body of malformedBodies) {
      const { req, res } = harness(body);
      await handler()(req, res);
      expect(res.statusCode).toBe(400);
    }
    expect(fetchSpliceAiBroadOutcome).not.toHaveBeenCalled();
  });
});
