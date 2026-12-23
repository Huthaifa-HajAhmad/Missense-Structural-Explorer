import { describe, expect, it, vi } from "vitest";
import { createBiophysicsApi } from "../biophysicsApi";
import { noteRerun, rerunFields } from "../rerunRequests";

describe("rerunRequests", () => {
  it("states how long ago the re-run was asked for, for that variant only, and then stops", () => {
    noteRerun("PAH", "p.Arg408Trp", 1_000);
    expect(rerunFields("pah", "p.Arg408Trp", 1_000)).toEqual({ maxEvidenceAgeMs: 0 });
    expect(rerunFields("PAH", "p.Arg408Trp", 6_000)).toEqual({ maxEvidenceAgeMs: 5_000 });
    expect(rerunFields("PAH", "p.Arg261Gln", 6_000)).toEqual({});
    expect(rerunFields("PAH", "p.Arg408Trp", 1_000 + 11 * 60_000)).toEqual({});
  });

  it("is sent with the core and structural requests", async () => {
    const bodies: any[] = [];
    const fetchWithAuth = vi.fn(async (_url: string, init: any) => {
      bodies.push(JSON.parse(init.body));
      return new Response("{}", { status: 500 });
    });
    const api = createBiophysicsApi(fetchWithAuth as any);
    const params = { gene: "UROD", variant: "p.Gly318Arg", uniprotId: "P06132" };
    noteRerun("UROD", "p.Gly318Arg");
    await api.getBiophysicalAnalysis(params).catch(() => {});
    await api.streamBiophysicalAnalysis(params, () => {}).catch(() => {});
    await api.getStructuralAssessments(params).catch(() => {});
    expect(bodies).toHaveLength(3);
    for (const body of bodies) expect(body.maxEvidenceAgeMs).toBeGreaterThanOrEqual(0);
  });
});
