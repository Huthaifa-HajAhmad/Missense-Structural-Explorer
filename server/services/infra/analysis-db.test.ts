import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { AnalysisDatabase } from "./analysis-db.ts";
import { closeSqliteDb, EXPIRED_CACHE_RETENTION_MS, getOrCreateSqliteDb } from "./analysis-db-core.ts";

/** `CACHE_SCHEMA_VERSION` as of these tests; "defaults external_cache.schema_version" below pins it. */
const CURRENT_SCHEMA = "v11";

describe("AnalysisDatabase (Persistent SQLite Store)", () => {
  let db: AnalysisDatabase;

  beforeEach(() => {
    db = AnalysisDatabase.resetInstance(":memory:");
  });

  it("saves and retrieves completed variant analysis payloads", () => {
    const payload = {
      ruleBasedInsights: { classification: "Pathogenic", criteria: ["PS3", "PM1"] },
      clinvar: { significance: "Pathogenic" },
      predictorData: { amPathogenicity: 0.95 }
    };

    const saved = db.saveVariantAnalysis({
      gene: "PAH",
      variant: "p.Arg408Trp",
      uniprotId: "P00439",
      pos: 408,
      wildType: "Arg",
      mutant: "Trp",
      acmgVerdict: "Pathogenic",
      payload,
      modelVersions: { esm3: "1.0", foldx: "5.0" }
    });

    expect(saved.id).toBeGreaterThan(0);
    expect(saved.gene).toBe("PAH");

    const retrieved = db.getVariantAnalysis("PAH", "p.Arg408Trp");
    expect(retrieved).toBeDefined();
    expect(retrieved?.acmgVerdict).toBe("Pathogenic");
    expect(retrieved?.payload.ruleBasedInsights.classification).toBe("Pathogenic");
    expect(retrieved?.modelVersions.esm3).toBe("1.0");
  });

  describe("evidence date (updated_at)", () => {
    const row = (note: string, refinesRowAt?: string) => ({
      gene: "PAH", variant: "p.Arg408Trp", uniprotId: "P00439", pos: 408, wildType: "Arg", mutant: "Trp", payload: { note }, refinesRowAt,
    });
    const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const read = (maxAgeMs?: number) => db.getVariantAnalysis("PAH", "p.Arg408Trp", "standard", { maxAgeMs });

    it("is kept by a write that only refines the row", () => {
      const at = daysAgo(29);
      db.saveVariantAnalysis(row("evidence", at));
      db.saveVariantAnalysis(row("refined", at));
      expect(read()).toMatchObject({ payload: { note: "refined" }, updatedAt: at });
    });

    it("stops a refinement of an old row from replacing a newer analysis", () => {
      const at = daysAgo(2);
      db.saveVariantAnalysis(row("old", at));
      db.saveVariantAnalysis(row("new"));
      db.saveVariantAnalysis(row("refined old", at));
      expect(read()?.payload.note).toBe("new");
    });

    it("lets a re-run refuse a row older than itself", () => {
      db.saveVariantAnalysis(row("old", daysAgo(1)));
      expect(read(60_000)).toBeNull();
      db.saveVariantAnalysis(row("new"));
      expect(read(60_000)?.payload.note).toBe("new");
    });

    it("removes a row only well after it expired", () => {
      db.saveVariantAnalysis(row("expired", daysAgo(45)));
      expect(db.purgeStaleVariantAnalyses()).toBe(0);
      expect(read(Infinity)).not.toBeNull();
      db.saveVariantAnalysis(row("replaced"));
      db.saveVariantAnalysis({ ...row("long expired", daysAgo(61)), gene: "UROD" });
      db.purgeStaleVariantAnalyses();
      expect(db.getVariantAnalysis("UROD", "p.Arg408Trp", "standard", { maxAgeMs: Infinity })).toBeNull();
      expect(read()).not.toBeNull();
    });
  });

  describe("a core save that arrives after the structural save of the same run", () => {
    const identity = { version: 1, scienceHash: "science", capabilityHash: "capability", sequenceHash: "sequence" };
    const burial = { rsa: 0.12, structureLabel: "AlphaFold model" };
    const save = (payload: object, refinesRowAt?: string) => db.saveVariantAnalysis({
      gene: "PAH", variant: "p.Arg408Trp", uniprotId: "P00439", pos: 408, wildType: "Arg", mutant: "Trp", payload, refinesRowAt,
    });
    const core = (extra: object = {}) => ({ note: "core", disruptionPredictor: null, _internal: { coreIdentity: identity }, ...extra });
    const structural = (extra: object = {}) => ({
      note: "structural", disruptionPredictor: burial, _internal: { coreIdentity: identity, structuralIdentity: identity }, ...extra,
    });
    const stored = () => db.getVariantAnalysis("PAH", "p.Arg408Trp")?.payload;

    it("keeps the structural stamp and the burial reading, and takes everything else from the core save", () => {
      save(structural());
      save(core());
      expect(stored()).toEqual({
        note: "core", disruptionPredictor: burial, _internal: { coreIdentity: identity, structuralIdentity: identity },
      });
    });

    it("prefers a burial reading the core save measured itself", () => {
      save(structural());
      save(core({ disruptionPredictor: { rsa: 0.4 } }));
      expect(stored()).toMatchObject({ disruptionPredictor: { rsa: 0.4 }, _internal: { structuralIdentity: identity } });
    });

    it("drops the structural fields of a run with a different identity", () => {
      const other = { ...identity, scienceHash: "another residue, build or sequence" };
      save(structural());
      save(core({ _internal: { coreIdentity: other } }));
      expect(stored()).toEqual(core({ _internal: { coreIdentity: other } }));
    });

    it("drops the structural fields of an earlier run, so a later re-run measures burial again", () => {
      save(structural(), new Date(Date.now() - 10 * 60 * 1000).toISOString());
      save(core());
      expect(stored()).toEqual(core());
    });

    it("still replaces a row whose stored payload is not valid JSON", () => {
      save(structural());
      ((db as any).db as DatabaseSync).prepare("UPDATE variant_analyses_v2 SET payload_json = '{broken'").run();
      save(core());
      expect(stored()).toEqual(core());
    });
  });

  it("retires persisted constraint conclusions from earlier data releases, and from the retired PP2 rule", async () => {
    const save = (modelVersions?: Record<string, string>, gnomadConstraint: object = { missense_z: 3.09, pp2Code: null }) => db.saveVariantAnalysis({
      gene: "PAH", variant: "p.Arg408Trp", uniprotId: "P00439", pos: 408, wildType: "Arg", mutant: "Trp",
      acmgVerdict: "Uncertain", payload: { gnomadConstraint }, modelVersions,
    });
    save();
    expect(db.getVariantAnalysis("PAH", "p.Arg408Trp")).toBeNull();
    expect(await db.getVariantAnalysisAsync("PAH", "p.Arg408Trp")).toBeNull();
    save({ constraintRelease: "4.1.2" });
    expect(db.getVariantAnalysis("PAH", "p.Arg408Trp")).not.toBeNull();
    // The current release is not enough: a row written before PP2 was recalibrated carries no `pp2Code`
    // key at all, so its verdict replays a rule the engine no longer applies. It must be recomputed.
    save({ constraintRelease: "4.1.2" }, { missense_z: 3.09 });
    expect(db.getVariantAnalysis("PAH", "p.Arg408Trp")).toBeNull();
  });

  it("updates existing variant analysis upon rerun", () => {
    db.saveVariantAnalysis({
      gene: "PAH",
      variant: "p.Arg408Trp",
      uniprotId: "P00439",
      pos: 408,
      wildType: "Arg",
      mutant: "Trp",
      acmgVerdict: "Uncertain",
      payload: { v: 1 }
    });

    db.saveVariantAnalysis({
      gene: "PAH",
      variant: "p.Arg408Trp",
      uniprotId: "P00439",
      pos: 408,
      wildType: "Arg",
      mutant: "Trp",
      acmgVerdict: "Likely Pathogenic",
      payload: { v: 2 }
    });

    const retrieved = db.getVariantAnalysis("PAH", "p.Arg408Trp");
    expect(retrieved?.acmgVerdict).toBe("Likely Pathogenic");
    expect(retrieved?.payload.v).toBe(2);

    const recent = db.listRecentAnalyses(10);
    expect(recent.length).toBe(1);
  });

  it("isolates cached analyses with different ACMG weighting strategies", () => {
    db.saveVariantAnalysis({
      gene: "TP53",
      variant: "p.Arg175His",
      uniprotId: "P04637",
      pos: 175,
      wildType: "Arg",
      mutant: "His",
      acmgWeighting: "conservative",
      acmgVerdict: "Uncertain Significance",
      payload: { mode: "conservative" }
    });

    db.saveVariantAnalysis({
      gene: "TP53",
      variant: "p.Arg175His",
      uniprotId: "P04637",
      pos: 175,
      wildType: "Arg",
      mutant: "His",
      acmgWeighting: "strict-structural",
      acmgVerdict: "Likely Pathogenic",
      payload: { mode: "strict-structural" }
    });

    const conservative = db.getVariantAnalysis("TP53", "p.Arg175His", "conservative");
    const strict = db.getVariantAnalysis("TP53", "p.Arg175His", "strict-structural");

    expect(conservative?.acmgVerdict).toBe("Uncertain Significance");
    expect(conservative?.payload.mode).toBe("conservative");

    expect(strict?.acmgVerdict).toBe("Likely Pathogenic");
    expect(strict?.payload.mode).toBe("strict-structural");
  });

  it("stores and retrieves external data with provenance and TTL expiration", () => {
    db.saveExternalCache("clinvar_PAH_p.Arg408Trp", { clinicalSignificance: "Pathogenic" }, "ClinVar", 3600, '"etag-123"');

    const entry = db.getExternalCache("clinvar_PAH_p.Arg408Trp");
    expect(entry).toBeDefined();
    expect(entry?.data.clinicalSignificance).toBe("Pathogenic");
    expect(entry?.source).toBe("ClinVar");
    expect(entry?.etag).toBe('"etag-123"');
    expect(entry?.fetchedAt).toBeDefined();
  });

  it("purges entries expired past the retention window, and keeps recent ones for the stale-on-rate-limit read", () => {
    // Expired 100 s ago: kept (WP-I2), but invisible to an ordinary read.
    db.saveExternalCache("expired_key", { test: true }, "Test", -100);
    // Expired longer ago than the retention window: purged.
    db.saveExternalCache("ancient_key", { test: true }, "Test", -(EXPIRED_CACHE_RETENTION_MS / 1000 + 100));
    // Add active entry (+3600s TTL)
    db.saveExternalCache("active_key", { test: true }, "Test", 3600);

    const purgedCount = db.purgeExpiredExternalCache();
    expect(purgedCount).toBe(1);

    expect(db.getExternalCache("ancient_key", true)).toBeNull();
    expect(db.getExternalCache("expired_key")).toBeNull();
    expect(db.getExternalCache("expired_key", true)?.data).toEqual({ test: true });
    expect(db.getExternalCache("active_key")).toBeDefined();
  });

  it("enforces TTL expiration on stored variant analyses", () => {
    db.saveVariantAnalysis({
      gene: "BRCA1",
      variant: "p.Cys61Gly",
      uniprotId: "P38398",
      pos: 61,
      wildType: "Cys",
      mutant: "Gly",
      acmgVerdict: "Pathogenic",
      payload: { test: 123 }
    });

    // Valid within 10s TTL
    const active = db.getVariantAnalysis("BRCA1", "p.Cys61Gly", "standard", { maxAgeMs: 10000 });
    expect(active).toBeDefined();
    expect(active?.gene).toBe("BRCA1");

    // Expired with 0ms TTL
    const expired = db.getVariantAnalysis("BRCA1", "p.Cys61Gly", "standard", { maxAgeMs: -1 });
    expect(expired).toBeNull();
  });

  it("invalidates cached analyses on pipeline version mismatch", () => {
    db.saveVariantAnalysis({
      gene: "BRCA1",
      variant: "p.Cys61Gly",
      uniprotId: "P38398",
      pos: 61,
      wildType: "Cys",
      mutant: "Gly",
      acmgVerdict: "Pathogenic",
      payload: { test: 123 },
      modelVersions: { version: "1.0.0" }
    });

    const matching = db.getVariantAnalysis("BRCA1", "p.Cys61Gly", "standard", { requiredVersion: "1.0.0" });
    expect(matching).toBeDefined();

    const mismatched = db.getVariantAnalysis("BRCA1", "p.Cys61Gly", "standard", { requiredVersion: "2.0.0" });
    expect(mismatched).toBeNull();
  });

  it("supports forceRefresh to bypass cache", () => {
    db.saveVariantAnalysis({
      gene: "BRCA1",
      variant: "p.Cys61Gly",
      uniprotId: "P38398",
      pos: 61,
      wildType: "Cys",
      mutant: "Gly",
      acmgVerdict: "Pathogenic",
      payload: { test: 123 }
    });

    const bypassed = db.getVariantAnalysis("BRCA1", "p.Cys61Gly", "standard", { forceRefresh: true });
    expect(bypassed).toBeNull();
  });

  it("optimizes listRecentAnalyses with lightweight projections", () => {
    db.saveVariantAnalysis({
      gene: "TTN",
      variant: "p.Ala123Val",
      uniprotId: "Q8WZ42",
      pos: 123,
      wildType: "Ala",
      mutant: "Val",
      acmgVerdict: "VUS",
      payload: { largeSequence: "A".repeat(34000) }
    });

    // Default lightweight projection (omits payload parsing)
    const summaries = db.listRecentAnalysesSummary(10);
    expect(summaries.length).toBe(1);
    expect(summaries[0].gene).toBe("TTN");
    expect((summaries[0] as any).payload).toBeUndefined();

    // Full projection when requested
    const full = db.listRecentAnalyses(10, 0, true);
    expect(full.length).toBe(1);
    expect(full[0].payload.largeSequence).toBeDefined();
  });

  it("records schema_version on external_cache and purges outdated schema versions", () => {
    db.saveExternalCache("key_v3", { score: 100 }, "dbnsfp", 3600, undefined, "v3");
    db.saveExternalCache("key_v2", { score: 50 }, "dbnsfp", 3600, undefined, "v2");

    expect(db.getExternalCache("key_v3")).toBeDefined();
    expect(db.getExternalCache("key_v2")).toBeDefined();

    const purgedCount = db.purgeOutdatedSchemaExternalCache("v3");
    expect(purgedCount).toBe(1);

    expect(db.getExternalCache("key_v3")).toBeDefined();
    expect(db.getExternalCache("key_v2")).toBeNull();
  });

  it("supports non-blocking async operations that yield the event loop", async () => {
    const saved = await db.saveVariantAnalysisAsync({
      gene: "BRCA1",
      variant: "p.Cys61Gly",
      uniprotId: "P38398",
      pos: 61,
      wildType: "Cys",
      mutant: "Gly",
      acmgVerdict: "Pathogenic",
      payload: { asyncTest: true }
    });
    expect(saved.id).toBeGreaterThan(0);

    const retrieved = await db.getVariantAnalysisAsync("BRCA1", "p.Cys61Gly");
    expect(retrieved?.acmgVerdict).toBe("Pathogenic");
    expect(retrieved?.payload.asyncTest).toBe(true);

    await db.saveExternalCacheAsync("async_cache_key", { data: "async_value" }, "uniprot", 3600);
    const cached = await db.getExternalCacheAsync("async_cache_key");
    expect(cached?.data.data).toBe("async_value");

    const recentAsync = await db.listRecentAnalysesAsync(10);
    expect(recentAsync.length).toBeGreaterThan(0);
    expect(recentAsync[0].gene).toBe("BRCA1");

    const recentFullAsync = await db.listRecentAnalysesAsync(10, 0, true);
    expect(recentFullAsync.length).toBeGreaterThan(0);
    expect((recentFullAsync[0] as any).payload.asyncTest).toBe(true);
  });

  it("executes async operations against disk-backed DB via worker pool", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const os = await import("os");
    const tmpDir = path.join(os.tmpdir(), `test-analysis-db-${Date.now()}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    const tmpDbPath = path.join(tmpDir, "test.sqlite");

    try {
      const diskDb = AnalysisDatabase.resetInstance(tmpDbPath);

      const saved = await diskDb.saveVariantAnalysisAsync({
        gene: "LDLR",
        variant: "p.Cys646Tyr",
        uniprotId: "P01130",
        pos: 646,
        wildType: "Cys",
        mutant: "Tyr",
        acmgVerdict: "Pathogenic",
        payload: { source: "worker-pool-test" }
      });
      expect(saved.id).toBeGreaterThan(0);

      const retrieved = await diskDb.getVariantAnalysisAsync("LDLR", "p.Cys646Tyr");
      expect(retrieved).toBeDefined();
      expect(retrieved?.gene).toBe("LDLR");
      expect(retrieved?.payload.source).toBe("worker-pool-test");

      await diskDb.saveExternalCacheAsync("worker_test_key", { result: "ok" }, "test", 60);
      const cached = await diskDb.getExternalCacheAsync("worker_test_key");
      expect(cached?.data.result).toBe("ok");

      const list = await diskDb.listRecentAnalysesAsync(5);
      expect(list.length).toBe(1);
      expect(list[0].gene).toBe("LDLR");
    } finally {
      AnalysisDatabase.resetInstance(":memory:");
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch (_) {}
    }
  });

  it("returns the caller's own payload after a worker save instead of a copy sent back by the worker", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mse-slim-ack-"));
    try {
      const diskDb = AnalysisDatabase.resetInstance(path.join(tmpDir, "slim-ack.sqlite"));
      const params = {
        gene: " ldlr ",
        variant: " p.Cys646Tyr ",
        uniprotId: "P01130",
        pos: 646,
        wildType: "Cys",
        mutant: "Tyr",
        alleleKey: " GRCh38:19-11120000-G-A ",
        acmgVerdict: "",
        payload: { source: "slim-ack" }
      };

      const saved = await diskDb.saveVariantAnalysisAsync(params);
      const inline = diskDb.saveVariantAnalysis(params);

      expect(saved.payload).toBe(params.payload);
      expect(saved).toStrictEqual({ ...inline, updatedAt: saved.updatedAt });
    } finally {
      AnalysisDatabase.resetInstance(":memory:");
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch (_) {}
    }
  });

  it("prevents pre-clear async writes from repopulating external_cache or variant_analyses_v2 after clearAll()", async () => {
    const preClearExt = db.saveExternalCacheAsync("pre_clear_key", { value: "stale" }, "uniprot", 3600);
    const preClearSameKey = db.saveExternalCacheAsync("shared_key", { value: "stale-shared" }, "uniprot", 3600);
    const preClearAnalysis = db.saveVariantAnalysisAsync({
      gene: "BRCA1",
      variant: "p.Cys61Gly",
      uniprotId: "P38398",
      pos: 61,
      wildType: "Cys",
      mutant: "Gly",
      acmgVerdict: "Pathogenic",
      payload: { version: "pre-clear" }
    });
    const preClearSameAnalysis = db.saveVariantAnalysisAsync({
      gene: "TP53",
      variant: "p.Arg175His",
      uniprotId: "P04637",
      pos: 175,
      wildType: "Arg",
      mutant: "His",
      acmgVerdict: "Pathogenic",
      payload: { version: "pre-clear-shared" }
    });

    // Populate rows before clearAll so pending async reads are also fenced against returning stale rows.
    db.saveExternalCache("pre_clear_read_key", { value: "old-read" }, "uniprot", 3600);
    db.saveVariantAnalysis({
      gene: "PAH",
      variant: "p.Arg408Trp",
      uniprotId: "P00439",
      pos: 408,
      wildType: "Arg",
      mutant: "Trp",
      acmgVerdict: "Pathogenic",
      payload: { version: "old-read" }
    });
    const preClearExtRead = db.getExternalCacheAsync("pre_clear_read_key");
    const preClearAnalysisRead = db.getVariantAnalysisAsync("PAH", "p.Arg408Trp");

    // Clear while the above async operations are still pending across the event-loop turn.
    db.clearAll();

    // Queue post-clear writes (both fresh keys and keys shared with pre-clear in-flight writes).
    const postClearExt = db.saveExternalCacheAsync("post_clear_key", { value: "fresh" }, "uniprot", 3600);
    const postClearSameKey = db.saveExternalCacheAsync("shared_key", { value: "fresh-shared" }, "uniprot", 3600);
    const postClearAnalysis = db.saveVariantAnalysisAsync({
      gene: "LDLR",
      variant: "p.Cys646Tyr",
      uniprotId: "P01130",
      pos: 646,
      wildType: "Cys",
      mutant: "Tyr",
      acmgVerdict: "Likely Pathogenic",
      payload: { version: "post-clear" }
    });
    const postClearSameAnalysis = db.saveVariantAnalysisAsync({
      gene: "TP53",
      variant: "p.Arg175His",
      uniprotId: "P04637",
      pos: 175,
      wildType: "Arg",
      mutant: "His",
      acmgVerdict: "Likely Pathogenic",
      payload: { version: "post-clear-shared" }
    });

    await Promise.all([
      preClearExt,
      preClearSameKey,
      preClearAnalysis,
      preClearSameAnalysis,
      postClearExt,
      postClearSameKey,
      postClearAnalysis,
      postClearSameAnalysis,
    ]);

    expect(await preClearExtRead).toBeNull();
    expect(await preClearAnalysisRead).toBeNull();

    // Pre-clear writes must not repopulate either table.
    expect(db.getExternalCache("pre_clear_key")).toBeNull();
    expect(db.getVariantAnalysis("BRCA1", "p.Cys61Gly")).toBeNull();

    // Post-clear writes must persist normally and not be overwritten by pre-clear writes.
    expect(db.getExternalCache("post_clear_key")?.data).toEqual({ value: "fresh" });
    expect(db.getExternalCache("shared_key")?.data).toEqual({ value: "fresh-shared" });
    expect(db.getVariantAnalysis("LDLR", "p.Cys646Tyr")?.payload).toEqual({ version: "post-clear" });
    expect(db.getVariantAnalysis("TP53", "p.Arg175His")?.payload).toEqual({ version: "post-clear-shared" });
  });

  it("prevents pre-clear worker-pool async writes from repopulating disk-backed SQLite after clearAll()", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mse-clear-fence-"));
    const tmpDbPath = path.join(tmpDir, "clear-fence.sqlite");

    try {
      const diskDb = AnalysisDatabase.resetInstance(tmpDbPath);

      const preClearExt = diskDb.saveExternalCacheAsync("worker_pre_clear_key", { value: "stale" }, "uniprot", 3600);
      const preClearAnalysis = diskDb.saveVariantAnalysisAsync({
        gene: "BRCA2",
        variant: "p.Asp2723His",
        uniprotId: "P51587",
        pos: 2723,
        wildType: "Asp",
        mutant: "His",
        acmgVerdict: "Pathogenic",
        payload: { version: "worker-pre-clear" }
      });

      diskDb.clearAll();

      const postClearExt = diskDb.saveExternalCacheAsync("worker_post_clear_key", { value: "fresh" }, "uniprot", 3600);
      const postClearAnalysis = diskDb.saveVariantAnalysisAsync({
        gene: "MLH1",
        variant: "p.Arg265Cys",
        uniprotId: "P40692",
        pos: 265,
        wildType: "Arg",
        mutant: "Cys",
        acmgVerdict: "Likely Pathogenic",
        payload: { version: "worker-post-clear" }
      });

      await Promise.all([preClearExt, preClearAnalysis, postClearExt, postClearAnalysis]);

      expect(diskDb.getExternalCache("worker_pre_clear_key")).toBeNull();
      expect(diskDb.getVariantAnalysis("BRCA2", "p.Asp2723His")).toBeNull();
      expect(diskDb.getExternalCache("worker_post_clear_key")?.data).toEqual({ value: "fresh" });
      expect(diskDb.getVariantAnalysis("MLH1", "p.Arg265Cys")?.payload).toEqual({ version: "worker-post-clear" });
    } finally {
      AnalysisDatabase.resetInstance(":memory:");
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch (_) {}
    }
  });

  it("isolates distinct DNA alleles in variant_analyses_v2 while leaving legacy variant_analyses untouched (#367)", () => {
    const rawDb = (db as any).db;
    const base = {
      gene: "FGFR3",
      variant: "p.Gly380Arg",
      uniprotId: "P22607",
      pos: 380,
      wildType: "Gly",
      mutant: "Arg",
      acmgWeighting: "standard",
    };

    const gToA = db.saveVariantAnalysis({ ...base, alleleKey: "GRCh38:4-1804392-G-A", acmgVerdict: "Pathogenic", payload: { alt: "A" } });
    const gToC = db.saveVariantAnalysis({ ...base, alleleKey: "GRCh38:4-1804392-G-C", acmgVerdict: "Likely Pathogenic", payload: { alt: "C" } });
    const proteinOnly = db.saveVariantAnalysis({ ...base, alleleKey: "", acmgVerdict: "VUS", payload: { alt: "none" } });

    expect(gToA.alleleKey).toBe("GRCh38:4-1804392-G-A");
    expect(gToC.alleleKey).toBe("GRCh38:4-1804392-G-C");
    expect(proteinOnly.alleleKey).toBe("");

    expect(db.getVariantAnalysis("FGFR3", "p.Gly380Arg", "standard", { alleleKey: "GRCh38:4-1804392-G-A" })?.payload.alt).toBe("A");
    expect(db.getVariantAnalysis("FGFR3", "p.Gly380Arg", "standard", { alleleKey: "GRCh38:4-1804392-G-C" })?.payload.alt).toBe("C");
    expect(db.getVariantAnalysis("FGFR3", "p.Gly380Arg", "standard", { alleleKey: "" })?.payload.alt).toBe("none");

    // Legacy table remains writable simultaneously and v2 does not fall back to it.
    rawDb.prepare(`
      INSERT INTO variant_analyses (gene, variant, uniprot_id, pos, wild_type, mutant, acmg_weighting, acmg_verdict, payload_json, created_at, updated_at)
      VALUES ('LEGACY', 'p.Ala1Val', 'P00001', 1, 'Ala', 'Val', 'standard', 'VUS', '{"legacy":true}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
    `).run();
    expect(db.getVariantAnalysis("LEGACY", "p.Ala1Val", "standard", { alleleKey: "" })).toBeNull();
    expect(rawDb.prepare("SELECT COUNT(*) AS n FROM variant_analyses WHERE gene = 'LEGACY'").get().n).toBe(1);

    // Recent listings carry alleleKey with deterministic updated_at DESC, id DESC order.
    const recent = db.listRecentAnalysesSummary(10);
    expect(recent.map((r) => r.alleleKey)).toEqual(["", "GRCh38:4-1804392-G-C", "GRCh38:4-1804392-G-A"]);
  });

  it("derives allele_key strictly from request context without inferred predictor alleles (#367)", async () => {
    const { deriveAnalysisAlleleKey } = await import("../orchestration/core-identity.ts");
    const baseCtx: any = { gene: "FGFR3", variant: "p.Gly380Arg", originalNotation: "p.Gly380Arg" };
    expect(deriveAnalysisAlleleKey(baseCtx)).toBe("");
    expect(deriveAnalysisAlleleKey({ ...baseCtx, assembly: "GRCh38", genomicCoordinates: "chr4:1804392:g>a" })).toBe("GRCh38:4-1804392-G-A");
    expect(deriveAnalysisAlleleKey({ ...baseCtx, assembly: "GRCh37", genomicCoordinates: "chr4:1806119:G>A", resolvedAssembly: "GRCh38", liftedGenomicCoordinates: "4-1804392-G-A" })).toBe("GRCh38:4-1804392-G-A");
    expect(deriveAnalysisAlleleKey({ ...baseCtx, assembly: "GRCh37", genomicCoordinates: "4-1806119-G-A" })).toBe("GRCh37:4-1806119-G-A");
    expect(deriveAnalysisAlleleKey({ ...baseCtx, originalNotation: "NM_000142.5:c.1138G>A" })).toBe("NM_000142.5:c.1138G>A");
    expect(deriveAnalysisAlleleKey({ ...baseCtx, originalNotation: "NM_000142.5(FGFR3):c.1138G>A (p.Gly380Arg)" })).toBe("NM_000142.5:c.1138G>A");
    expect(deriveAnalysisAlleleKey({ ...baseCtx, originalNotation: "nm_000142.5:C.1138g>a(p.Gly380Arg)" })).toBe("NM_000142.5:c.1138G>A");
    expect(deriveAnalysisAlleleKey({ ...baseCtx, originalNotation: "NM_000142.5:c.1138_1140DELinsATG" })).toBe("NM_000142.5:c.1138_1140delinsATG");
    expect(deriveAnalysisAlleleKey({ ...baseCtx, assembly: "GRCh38", genomicCoordinates: "chrM:3243:A>G" })).toBe("GRCh38:MT-3243-A-G");
  });

  it("defaults external_cache.schema_version to shared CACHE_SCHEMA_VERSION ('v11') on init and migration (S9-11)", async () => {
    const cacheKeysPath = "./cache-keys.ts";
    const provenancePath = "../../../src/shared/provenance.ts";
    const cacheKeysMod: any = await import(cacheKeysPath);
    const provenanceMod: any = await import(provenancePath);
    expect(provenanceMod.CACHE_SCHEMA_VERSION).toBe("v11");
    expect(cacheKeysMod.CACHE_SCHEMA_VERSION).toBe("v11");
    expect(cacheKeysMod.CACHE_SCHEMA_VERSION).toBe(provenanceMod.CACHE_SCHEMA_VERSION);

    const rawDb = (db as any).db as DatabaseSync;
    const cols = rawDb.prepare("PRAGMA table_info(external_cache)").all() as Array<{ name: string; dflt_value: string | null }>;
    const schemaCol = cols.find((c) => c.name === "schema_version");
    expect(schemaCol?.dflt_value).toBe("'v11'");

    rawDb
      .prepare("INSERT INTO external_cache (cache_key, data_json, source, fetched_at) VALUES (?, ?, ?, ?)")
      .run("default_schema_key", '{"ok":true}', "test", new Date().toISOString());
    const inserted = rawDb
      .prepare("SELECT schema_version FROM external_cache WHERE cache_key = ?")
      .get("default_schema_key") as { schema_version: string };
    expect(inserted.schema_version).toBe("v11");

    // Pre-migration external_cache table without schema_version column.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mse-schema-v11-"));
    const tmpDbPath = path.join(tmpDir, "legacy-cache.sqlite");
    try {
      const seedDb = new DatabaseSync(tmpDbPath);
      try {
        seedDb.exec(`
          CREATE TABLE external_cache (
            cache_key TEXT PRIMARY KEY,
            data_json TEXT NOT NULL,
            etag TEXT,
            source TEXT NOT NULL,
            fetched_at TEXT NOT NULL,
            expires_at TEXT
          );
        `);
        seedDb
          .prepare("INSERT INTO external_cache (cache_key, data_json, source, fetched_at) VALUES (?, ?, ?, ?)")
          .run("pre_migration_key", '{"legacy":true}', "test", new Date().toISOString());
      } finally {
        seedDb.close();
      }

      const migratedDb = getOrCreateSqliteDb(tmpDbPath);
      const migratedCols = migratedDb.prepare("PRAGMA table_info(external_cache)").all() as Array<{ name: string; dflt_value: string | null }>;
      expect(migratedCols.find((c) => c.name === "schema_version")?.dflt_value).toBe("'v11'");
      const migratedRow = migratedDb
        .prepare("SELECT schema_version FROM external_cache WHERE cache_key = ?")
        .get("pre_migration_key") as { schema_version: string };
      expect(migratedRow.schema_version).toBe("v11");
    } finally {
      closeSqliteDb(tmpDbPath);
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch (_) {}
    }
  });

  it("cursor-paginates purgeStaleVariantAnalyses past 1,000 rows to delete all 25 trailing stale rows (10WH G4)", () => {
    const rawDb = (db as any).db as DatabaseSync;
    const now = new Date().toISOString();
    const insertStmt = rawDb.prepare(`
      INSERT INTO variant_analyses_v2 (
        gene, variant, uniprot_id, pos, wild_type, mutant, acmg_weighting, allele_key,
        acmg_verdict, payload_json, model_versions_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'standard', '', ?, ?, NULL, ?, ?)
    `);

    rawDb.exec("BEGIN;");
    try {
      for (let i = 1; i <= 1050; i++) {
        insertStmt.run(
          "VALID",
          `p.Ala${i}Val`,
          "P00001",
          i,
          "Ala",
          "Val",
          "VUS",
          JSON.stringify({ ruleBasedInsights: { classification: "VUS" }, index: i }),
          now,
          now
        );
      }
      for (let i = 1; i <= 25; i++) {
        const stalePayload =
          i <= 9
            ? "{}"
            : i <= 17
              ? "{not-valid-json"
              : JSON.stringify({ error: "unrecoverable upstream failure" });
        insertStmt.run(
          "STALE",
          `p.Gly${i}Arg`,
          "P00002",
          i,
          "Gly",
          "Arg",
          null,
          stalePayload,
          now,
          now
        );
      }
      rawDb.exec("COMMIT;");
    } catch (err) {
      rawDb.exec("ROLLBACK;");
      throw err;
    }

    const deleted = db.purgeStaleVariantAnalyses();
    expect(deleted).toBe(25);

    const validCount = (rawDb.prepare("SELECT COUNT(*) AS n FROM variant_analyses_v2 WHERE gene = 'VALID'").get() as { n: number }).n;
    const staleCount = (rawDb.prepare("SELECT COUNT(*) AS n FROM variant_analyses_v2 WHERE gene = 'STALE'").get() as { n: number }).n;
    expect(validCount).toBe(1050);
    expect(staleCount).toBe(0);
  });

  it("purges expired legacy variant_analyses rows alongside variant_analyses_v2 (Deploy #3)", () => {
    const rawDb = (db as any).db as DatabaseSync;
    const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const insertLegacy = rawDb.prepare(`
      INSERT INTO variant_analyses (
        gene, variant, uniprot_id, pos, wild_type, mutant, acmg_weighting, acmg_verdict,
        payload_json, created_at, updated_at
      ) VALUES (?, ?, 'P00439', 408, 'Arg', 'Trp', 'standard', 'VUS', '{"legacy":true}', ?, ?)
    `);

    const oldDate = daysAgo(61);
    const freshDate = daysAgo(10);
    insertLegacy.run("OLD_LEGACY", "p.Arg408Trp", oldDate, oldDate);
    insertLegacy.run("FRESH_LEGACY", "p.Arg408Trp", freshDate, freshDate);

    db.purgeStaleVariantAnalyses();

    const oldCount = (rawDb.prepare("SELECT COUNT(*) AS n FROM variant_analyses WHERE gene = 'OLD_LEGACY'").get() as { n: number }).n;
    const freshCount = (rawDb.prepare("SELECT COUNT(*) AS n FROM variant_analyses WHERE gene = 'FRESH_LEGACY'").get() as { n: number }).n;
    expect(oldCount).toBe(0);
    expect(freshCount).toBe(1);
  });

  it("deletes matching legacy variant_analyses row on v2 write supersession while skipping delete on rejected stale refinement (F-12)", () => {
    const rawDb = (db as any).db as DatabaseSync;
    const now = new Date().toISOString();
    const insertLegacy = rawDb.prepare(`
      INSERT INTO variant_analyses (
        gene, variant, uniprot_id, pos, wild_type, mutant, acmg_weighting, acmg_verdict,
        payload_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'VUS', '{"legacy":true}', ?, ?)
    `);

    insertLegacy.run("PAH", "p.Arg408Trp", "P00439", 408, "Arg", "Trp", "standard", now, now);
    insertLegacy.run("PAH", "p.Arg408Trp", "P00439", 408, "Arg", "Trp", "conservative", now, now);

    db.saveVariantAnalysis({
      gene: "PAH",
      variant: "p.Arg408Trp",
      uniprotId: "P00439",
      pos: 408,
      wildType: "Arg",
      mutant: "Trp",
      acmgWeighting: "standard",
      alleleKey: "GRCh38:12-102840493-G-A",
      acmgVerdict: "Pathogenic",
      payload: { superseded: true }
    });

    const stdLegacy = (rawDb.prepare("SELECT COUNT(*) AS n FROM variant_analyses WHERE gene = 'PAH' AND variant = 'p.Arg408Trp' AND acmg_weighting = 'standard'").get() as { n: number }).n;
    const consLegacy = (rawDb.prepare("SELECT COUNT(*) AS n FROM variant_analyses WHERE gene = 'PAH' AND variant = 'p.Arg408Trp' AND acmg_weighting = 'conservative'").get() as { n: number }).n;
    expect(stdLegacy).toBe(0);
    expect(consLegacy).toBe(1);

    // Rejected stale refinement (refinesRowAt mismatch) must not clobber legacy row.
    db.saveVariantAnalysis({
      gene: "TP53",
      variant: "p.Arg175His",
      uniprotId: "P04637",
      pos: 175,
      wildType: "Arg",
      mutant: "His",
      acmgWeighting: "standard",
      acmgVerdict: "Pathogenic",
      payload: { fresh: true }
    });
    insertLegacy.run("TP53", "p.Arg175His", "P04637", 175, "Arg", "His", "standard", now, now);

    const staleRefinesAt = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();
    db.saveVariantAnalysis({
      gene: "TP53",
      variant: "p.Arg175His",
      uniprotId: "P04637",
      pos: 175,
      wildType: "Arg",
      mutant: "His",
      acmgWeighting: "standard",
      acmgVerdict: "VUS",
      payload: { staleRefinement: true },
      refinesRowAt: staleRefinesAt
    });

    const tp53LegacyAfterStale = (rawDb.prepare("SELECT COUNT(*) AS n FROM variant_analyses WHERE gene = 'TP53' AND variant = 'p.Arg175His' AND acmg_weighting = 'standard'").get() as { n: number }).n;
    expect(tp53LegacyAfterStale).toBe(1);

    // A succeeding v2 write removes it.
    db.saveVariantAnalysis({
      gene: "TP53",
      variant: "p.Arg175His",
      uniprotId: "P04637",
      pos: 175,
      wildType: "Arg",
      mutant: "His",
      acmgWeighting: "standard",
      acmgVerdict: "Pathogenic",
      payload: { fresh: 2 }
    });
    const tp53LegacyAfterFresh = (rawDb.prepare("SELECT COUNT(*) AS n FROM variant_analyses WHERE gene = 'TP53' AND variant = 'p.Arg175His' AND acmg_weighting = 'standard'").get() as { n: number }).n;
    expect(tp53LegacyAfterFresh).toBe(0);
  });

  it("clears legacy variant_analyses alongside external_cache and variant_analyses_v2 in clearAll() (Deploy #3)", () => {
    const rawDb = (db as any).db as DatabaseSync;
    const now = new Date().toISOString();
    db.saveExternalCache("clear_test_key", { ok: true }, "test", 3600);
    db.saveVariantAnalysis({
      gene: "PAH",
      variant: "p.Arg408Trp",
      uniprotId: "P00439",
      pos: 408,
      wildType: "Arg",
      mutant: "Trp",
      payload: { ok: true }
    });
    rawDb.prepare(`
      INSERT INTO variant_analyses (
        gene, variant, uniprot_id, pos, wild_type, mutant, acmg_weighting, acmg_verdict,
        payload_json, created_at, updated_at
      ) VALUES ('LEGACY_CLEAR', 'p.Ala1Val', 'P00001', 1, 'Ala', 'Val', 'standard', 'VUS', '{"legacy":true}', ?, ?)
    `).run(now, now);

    db.clearAll();

    expect((rawDb.prepare("SELECT COUNT(*) AS n FROM external_cache").get() as { n: number }).n).toBe(0);
    expect((rawDb.prepare("SELECT COUNT(*) AS n FROM variant_analyses_v2").get() as { n: number }).n).toBe(0);
    expect((rawDb.prepare("SELECT COUNT(*) AS n FROM variant_analyses").get() as { n: number }).n).toBe(0);
  });
});

describe("start-up purges during a deploy handover", () => {
  it("a paused standby leaves the serving version's rows alone, and removes them at its first daily purge once active", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mse-standby-purge-"));
    const dbPath = path.join(dir, "analyses.sqlite");
    vi.stubEnv("DEPLOYMENT_ROLE_PATH", path.join(dir, "role"));
    vi.stubEnv("DEPLOYMENT_STANDBY", "true");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const keys = () => (getOrCreateSqliteDb(dbPath).prepare("SELECT cache_key FROM external_cache ORDER BY cache_key").all() as { cache_key: string }[]).map((r) => r.cache_key);
    const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
    await nextTurn(); // lets purges that earlier tests scheduled run before this one counts them
    const staleVariants = vi.spyOn(AnalysisDatabase.prototype as any, "purgeAnalysesInBackground").mockImplementation(() => {});
    try {
      const insert = getOrCreateSqliteDb(dbPath).prepare(
        "INSERT INTO external_cache (cache_key, data_json, source, fetched_at, expires_at, schema_version) VALUES (?, '{}', 'test', ?, ?, ?)",
      );
      const now = new Date().toISOString();
      insert.run("older-schema", now, null, "v1");
      insert.run("long-expired", now, "2001-01-01T00:00:00.000Z", CURRENT_SCHEMA);

      AnalysisDatabase.resetInstance(dbPath);
      vi.advanceTimersByTime(24 * 60 * 60 * 1000);
      await nextTurn();
      expect(keys()).toEqual(["long-expired", "older-schema"]);
      expect(staleVariants).not.toHaveBeenCalled();

      fs.writeFileSync(path.join(dir, "role"), "active");
      vi.advanceTimersByTime(24 * 60 * 60 * 1000);
      await nextTurn();
      expect(keys()).toEqual([]);
      expect(staleVariants).toHaveBeenCalledTimes(1);
    } finally {
      AnalysisDatabase.resetInstance(":memory:");
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("getOrCreateSqliteDb cold open busy_timeout ordering", () => {
  it("sets PRAGMA busy_timeout before PRAGMA journal_mode = WAL so concurrent cold open waits instead of throwing database is locked", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mse-cold-wal-"));
    const dbPath = path.join(tmpDir, "cold.sqlite");
    let lockWorker: Worker | null = null;
    let releaseWorker: (() => void) | null = null;
    const released = new Promise<void>((resolve) => {
      releaseWorker = resolve;
    });

    try {
      const locked = new Promise<void>((resolve, reject) => {
        lockWorker = new Worker(
          `
            const { DatabaseSync } = require("node:sqlite");
            const { parentPort, workerData } = require("node:worker_threads");
            const db = new DatabaseSync(workerData.dbPath);
            db.exec("BEGIN EXCLUSIVE;");
            parentPort.postMessage("locked");
            setTimeout(() => {
              try {
                db.exec("COMMIT;");
              } finally {
                db.close();
                parentPort.postMessage("released");
              }
            }, 200);
          `,
          { eval: true, workerData: { dbPath } },
        );
        lockWorker.on("message", (msg) => {
          if (msg === "locked") resolve();
          if (msg === "released") releaseWorker?.();
        });
        lockWorker.once("error", reject);
      });

      await locked;
      const coldDb = getOrCreateSqliteDb(dbPath);
      await released;

      const timeoutRow = coldDb.prepare("PRAGMA busy_timeout;").get() as { timeout: number };
      expect(timeoutRow.timeout).toBe(5000);
      const modeRow = coldDb.prepare("PRAGMA journal_mode;").get() as { journal_mode: string };
      expect(modeRow.journal_mode.toLowerCase()).toBe("wal");
    } finally {
      closeSqliteDb(dbPath);
      if (lockWorker) {
        await Promise.race([released, new Promise((r) => setTimeout(r, 1000))]);
        await (lockWorker as Worker).terminate().catch(() => {});
      }
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch (_) {}
    }
  });
});

describe("getOrCreateSqliteDb failed open", () => {
  it("closes the connection when the schema cannot be created, and opens normally on the next call", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mse-failed-open-"));
    const dbPath = path.join(tmpDir, "analyses.sqlite");
    const close = vi.spyOn(DatabaseSync.prototype, "close");
    try {
      fs.writeFileSync(dbPath, "this file is not a SQLite database, so creating the schema fails".repeat(20));
      expect(() => getOrCreateSqliteDb(dbPath)).toThrow("not a database");
      expect(close).toHaveBeenCalledTimes(1);

      fs.rmSync(dbPath);
      expect(getOrCreateSqliteDb(dbPath).prepare("SELECT COUNT(*) AS n FROM variant_analyses_v2").get()).toEqual({ n: 0 });
    } finally {
      close.mockRestore();
      closeSqliteDb(dbPath);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
