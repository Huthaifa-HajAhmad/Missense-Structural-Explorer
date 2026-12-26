import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { DatabaseSync } from "node:sqlite";

/**
 * The LOCAL dbNSFP store must be able to say "I gave no answer", like the two remote sources already can.
 *
 * `DbnsfpSourceAnswer` has carried three states from the start — scores, `null` for "answered and holds
 * no record", and `"unreachable"` — but only query.dbnsfp.org and MyVariant could reach the third one.
 * `queryLocalDbnsfpVariant` caught every SQLite failure and returned `null`, which is byte-for-byte what
 * "no such row" returns. The local build is the RICHEST source (dbNSFP 5.4a, ~89M rows), so when it
 * fails and the two thinner remotes legitimately hold no record, the ladder reported
 * `unreachable: false` — "the variant is in no dbNSFP release the app can read".
 *
 * `modelStatus.base` then stays unset, `hasInterruptedPredictorReadings` is false, and
 * `isStaleCachedPayload` keeps the analysis as finished for 30 days with REVEL, BayesDel and ESM1b all
 * null. Those three are what PP3 and BP4 are drawn from.
 *
 * A closed connection is the honest stand-in for the real faults: the store file replaced under a
 * running container, a disk read error, or a corrupt page. All of them surface as a throw from
 * `node:sqlite` on the next statement, which is what this test produces.
 */
const mocks = vi.hoisted(() => ({ org: vi.fn(), myVariant: vi.fn() }));
vi.mock("./dbnsfp-query.ts", () => ({ queryDbnsfpOrg: mocks.org }));
vi.mock("./myvariant-dbnsfp.ts", () => ({ queryMyVariantDbnsfp: mocks.myVariant }));
vi.mock("./popeve-resolver.ts", () => ({
  fetchPopEVEScore: vi.fn(async () => null),
  fetchPopEVEScoreOnline: vi.fn(async () => null),
}));
vi.mock("../../external-api/alphagenome-bridge.ts", () => ({ fetchAlphaGenome: vi.fn(async () => null) }));

import * as local from "../dbnsfp_local.ts";
import { firstDbnsfpAnswer } from "./dbnsfp-sources.ts";
import { fetchConservationData } from "./conservation-orchestrator.ts";
import { clearAllCaches } from "../../infra/cache.ts";

const request = { gene: "PAH", variant: "p.Arg408Trp", resolvedPos: 408, grch38AlleleId: null };

function store(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE variant_scores (
    gene TEXT, pos INTEGER, chr TEXT, pos_genomic INTEGER, ref TEXT, alt TEXT, aa_change TEXT,
    revel REAL, gerp REAL, phylop REAL, bayesdel REAL, esm1b REAL, popeve REAL
  )`);
  db.prepare("INSERT INTO variant_scores VALUES ('PAH',408,'12',102852889,'G','A','p.Arg408Trp',0.9,5,7,0.4,null,null)").run();
  return db;
}

describe("the local dbNSFP store stops answering", () => {
  let db: DatabaseSync;
  beforeEach(() => {
    clearAllCaches(true);
    vi.clearAllMocks();
    mocks.org.mockResolvedValue(null);
    mocks.myVariant.mockResolvedValue(null);
    db = store();
    local.setLocalDbnsfpForTesting(db);
  });
  afterEach(() => local.setLocalDbnsfpForTesting(undefined));

  it("reports the store's own failure instead of returning it as 'no such row'", async () => {
    db.close();
    await expect(local.queryLocalDbnsfpVariant("PAH", 408, null, null, "p.Arg408Trp", null)).rejects.toThrow();
  });

  it("marks the dbNSFP ladder unreachable when the store failed and the remotes hold no record", async () => {
    db.close();
    const outcome = await firstDbnsfpAnswer(request);
    expect(outcome.answer, "no source produced scores").toBeNull();
    expect(outcome.unreachable, "the local store gave no answer, so this is not a measured absence").toBe(true);
  });

  it("marks the base models as timed out, so the analysis is not saved as finished", async () => {
    db.close();
    const data = await fetchConservationData("PAH", "p.Arg408Trp", null, null, 408);
    expect(data.modelStatus?.base).toBe("timeout");
  });

  it("still calls a readable store with no matching row a real absence", async () => {
    const outcome = await firstDbnsfpAnswer({ ...request, resolvedPos: 409 });
    expect(outcome.answer).toBeNull();
    expect(outcome.unreachable, "every source answered; the variant really is in none of them").toBe(false);
  });

  it("still reads the scores when the store is healthy", async () => {
    const outcome = await firstDbnsfpAnswer(request);
    expect(outcome.answer?.scores.revel).toBe(0.9);
    expect(outcome.unreachable).toBe(false);
  });
});
