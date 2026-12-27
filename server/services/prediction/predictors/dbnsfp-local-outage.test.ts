import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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

/**
 * The row read itself can fail, after the gene-spelling lookup has already succeeded.
 *
 * `resolveStoredGeneSymbols` caches the spellings it found PER CONNECTION, so on the second and later
 * lookups of the same gene the first statement to touch the disk is the row query. Every test above
 * breaks the store before any lookup, so the throw always came from the spelling probe and the row
 * query's own failure was never exercised — wrapping it in a `catch { return null }` passed them all.
 */
describe("the local dbNSFP store fails while reading the row", () => {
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

  it("reports the failure instead of 'no such row' once the gene spelling is already known", async () => {
    // First reading succeeds, so "PAH" is in the per-connection spelling cache.
    expect(await local.queryLocalDbnsfpVariant("PAH", 408, null, null, "p.Arg408Trp", null))
      .toMatchObject({ gene: "PAH", pos: 408 });
    db.close();
    await expect(local.queryLocalDbnsfpVariant("PAH", 408, null, null, "p.Arg408Trp", null))
      .rejects.toThrow();
  });

  it("marks the ladder interrupted when the row read fails and the remotes hold no record", async () => {
    await local.queryLocalDbnsfpVariant("PAH", 408, null, null, "p.Arg408Trp", null);
    db.close();
    const outcome = await firstDbnsfpAnswer(request);
    expect(outcome.answer).toBeNull();
    expect(outcome.unreachable, "the row was never read, so nothing is known from the store").toBe(true);
  });
});

/**
 * A store that is INSTALLED and cannot be opened is also an outage, and the opening check decided it.
 *
 * `localAnswer` asks `isLocalDbnsfpAvailable()` first and returns `null` — "there is no store to ask" —
 * for every answer it gives. But that check reports one boolean for two opposite facts: a machine with
 * no store configured (the file is absent, the placeholder, or `ENABLE_LOCAL_DBNSFP=false`), and a
 * machine whose store is present and substantial but cannot be read. The second is the very fault the
 * tests above describe — "the store file replaced under a running container" — when the replacement is
 * truncated or corrupt, because then the failure happens while OPENING the file and never reaches the
 * query the tests above break.
 */
describe("the local dbNSFP store cannot be opened at all", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dbnsfp-unreadable-"));
  const file = path.join(dir, "dbnsfp.sqlite");
  let previousPath: string | undefined;

  beforeEach(async () => {
    clearAllCaches(true);
    vi.clearAllMocks();
    mocks.org.mockResolvedValue(null);
    mocks.myVariant.mockResolvedValue(null);
    local.setLocalDbnsfpForTesting(undefined);
    previousPath = process.env.DBNSFP_SQLITE_PATH;
    // Well past MIN_USABLE_BYTES, so the probe accepts the size and then fails to open it: a
    // half-copied store, not a placeholder.
    fs.writeFileSync(file, Buffer.alloc(64 * 1024, 0x7a));
    process.env.DBNSFP_SQLITE_PATH = file;
    await local.closeLocalDbnsfpStore();
  });
  afterEach(async () => {
    await local.closeLocalDbnsfpStore();
    if (previousPath === undefined) delete process.env.DBNSFP_SQLITE_PATH;
    else process.env.DBNSFP_SQLITE_PATH = previousPath;
  });

  it("does not report an unreadable store as a machine with no store", () => {
    expect(local.isLocalDbnsfpAvailable(), "it cannot serve queries").toBe(false);
    expect(local.isLocalDbnsfpStoreUnreadable(), "and it is installed, so that is an outage").toBe(true);
  });

  /**
   * The reader is asked directly by the VEP enrichment (`vep-orchestrator.ts`), which has no
   * availability check of its own, so for THAT caller the reader's own throw is the only thing
   * separating "this machine has no store" from "this machine's store is broken".
   */
  it("throws from the reader itself, for the callers that ask it without an availability check", async () => {
    await expect(local.queryLocalDbnsfpVariant("PAH", 408, null, null, "p.Arg408Trp", null))
      .rejects.toThrow(/could not be read/i);
  });

  it("still answers null from the reader on a machine with no store at all", async () => {
    process.env.DBNSFP_SQLITE_PATH = path.join(dir, "no-such-store-for-reader.sqlite");
    await local.closeLocalDbnsfpStore();
    expect(await local.queryLocalDbnsfpVariant("PAH", 408, null, null, "p.Arg408Trp", null)).toBeNull();
  });

  it("marks the ladder interrupted when the remotes then hold no record either", async () => {
    const outcome = await firstDbnsfpAnswer(request);
    expect(outcome.answer).toBeNull();
    expect(outcome.unreachable, "the richest source was never read, so nothing is known").toBe(true);
  });

  it("still reports a machine with no store at all as a store-free machine, not an outage", async () => {
    process.env.DBNSFP_SQLITE_PATH = path.join(dir, "no-such-store.sqlite");
    await local.closeLocalDbnsfpStore();
    expect(local.isLocalDbnsfpAvailable()).toBe(false);
    expect(local.isLocalDbnsfpStoreUnreadable(), "nothing is installed here to fail").toBe(false);
    expect((await firstDbnsfpAnswer(request)).unreachable).toBe(false);
  });

  it("still reports the placeholder file as a store-free machine", async () => {
    const placeholder = path.join(dir, "placeholder.sqlite");
    fs.writeFileSync(placeholder, Buffer.alloc(128, 0));
    process.env.DBNSFP_SQLITE_PATH = placeholder;
    await local.closeLocalDbnsfpStore();
    expect(local.isLocalDbnsfpStoreUnreadable()).toBe(false);
    expect((await firstDbnsfpAnswer(request)).unreachable).toBe(false);
  });
});
