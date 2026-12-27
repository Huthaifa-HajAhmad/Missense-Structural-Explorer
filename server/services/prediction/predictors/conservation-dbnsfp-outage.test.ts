import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * When NO dbNSFP source answers, REVEL, BayesDel and ESM1b are "not assessed", never "measured and
 * absent".
 *
 * Those three are what PP3 and BP4 are drawn from, so reading an outage as a measured absence
 * downgrades the in-silico criterion and then keeps that reading for 30 days. The composite says so by
 * marking its base models `timeout`, the one state the rest of the app already treats as unfinished.
 *
 * Both halves were shipped without a test. Two reviewers independently deleted the marker and watched
 * the whole suite stay green, which is how the second bug below survived: the streamed snapshot
 * recomputed every model's state from "did this part settle?" and wrote `settled` straight over it.
 */
const mocks = vi.hoisted(() => ({ org: vi.fn(), myVariant: vi.fn() }));
vi.mock("./dbnsfp-query.ts", () => ({ queryDbnsfpOrg: mocks.org }));
vi.mock("./myvariant-dbnsfp.ts", () => ({ queryMyVariantDbnsfp: mocks.myVariant }));
vi.mock("../dbnsfp_local.ts", () => ({
  isLocalDbnsfpAvailable: () => false,
  isLocalDbnsfpStoreUnreadable: () => false,
  queryLocalDbnsfpVariant: vi.fn(async () => null),
  readLocalDbnsfpVersion: () => null,
}));
vi.mock("./popeve-resolver.ts", () => ({
  fetchPopEVEScore: vi.fn(async () => null),
  fetchPopEVEScoreOnline: vi.fn(async () => null),
}));
vi.mock("../../external-api/alphagenome-bridge.ts", () => ({ fetchAlphaGenome: vi.fn(async () => null) }));

import { fetchConservationData, conservationSnapshot } from "./conservation-orchestrator.ts";
import { clearAllCaches } from "../../infra/cache.ts";

/** gene, variant, pdbId, chainId, pos — the positional arguments the composite takes. */
const read = () => fetchConservationData("PAH", "p.Arg408Trp", null, null, 408);

describe("no dbNSFP source answered", () => {
  beforeEach(() => {
    clearAllCaches(true);
    vi.clearAllMocks();
  });

  it("marks the base models as timed out, not as a variant no release holds", async () => {
    mocks.org.mockResolvedValue("unreachable");
    mocks.myVariant.mockResolvedValue("unreachable");
    const data = await read();
    expect(data.modelStatus?.base, "neither source answered, so nothing is known").toBe("timeout");
  });

  it("says nothing of the kind when both sources answered and hold no record", async () => {
    mocks.org.mockResolvedValue(null);
    mocks.myVariant.mockResolvedValue(null);
    const data = await read();
    expect(data.modelStatus?.base, "both answered: this is a real absence").not.toBe("timeout");
  });

  it("keeps the marker through a streamed snapshot, where it used to be overwritten", async () => {
    mocks.org.mockResolvedValue("unreachable");
    mocks.myVariant.mockResolvedValue("unreachable");
    const base = await read();
    /*
     * A snapshot is built while other models are still in flight, which is exactly the case that broke:
     * with the base part present, the old code read "it settled" and wrote `settled`, so a composite
     * whose budget then expired was filed as a finished analysis with all three scores simply missing.
     */
    const snapshot = conservationSnapshot({ base } as any);
    expect(snapshot.modelStatus?.base).toBe("timeout");
  });
});
