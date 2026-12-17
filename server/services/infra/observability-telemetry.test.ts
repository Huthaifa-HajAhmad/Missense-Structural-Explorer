import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LRUCache } from "lru-cache";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeObservabilityTelemetry,
  flushObservabilityTelemetry,
  getCoreTelemetrySummary,
  getResolverShadowTelemetrySummary,
  recordCoreStageTelemetry,
  recordResolverShadowTelemetry,
  resetObservabilityTelemetryForTests,
} from "./observability-telemetry.ts";
import { newCacheScope, noteRateLimited, runInCacheScope } from "./cache-scope.ts";
import { createCacheRegistry } from "./cache-registry.ts";
import { AnalysisDatabase } from "./analysis-db.ts";
import { getShadowTierStats, runShadowTiers, type ShadowDeps } from "../translation/shadow-tiers.ts";
import type { ResolutionOutcome } from "../translation/types.ts";

describe("observability-telemetry SQLite store (MN-05)", () => {
  let tempDir: string;
  let dbPath: string;
  const savedEnv = {
    OBSERVABILITY_DB_PATH: process.env.OBSERVABILITY_DB_PATH,
    RESOLVER_SHADOW_TIERS: process.env.RESOLVER_SHADOW_TIERS,
    EGRESS_GOVERNOR: process.env.EGRESS_GOVERNOR,
  };

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mse-obs-telemetry-"));
    dbPath = path.join(tempDir, "observability_telemetry.sqlite");
    resetObservabilityTelemetryForTests();
  });

  afterEach(() => {
    closeObservabilityTelemetry();
    resetObservabilityTelemetryForTests();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("persists resolverShadow counts and coreTelemetry summaries across close + reopen on OBSERVABILITY_DB_PATH", () => {
    process.env.OBSERVABILITY_DB_PATH = dbPath;
    resetObservabilityTelemetryForTests();

    recordResolverShadowTelemetry({
      coordinate: "17-7675088-C-T",
      inputCategory: "snv",
      assembly: "GRCh38",
      servedProvider: "ensembl-vep",
      rung: "local",
      verdict: "agree",
      durationMs: 4,
      datasetRelease: "dbNSFP 5.4a (local)",
    });
    recordResolverShadowTelemetry({
      coordinate: "17-7675088-C-T",
      inputCategory: "snv",
      assembly: "GRCh38",
      servedProvider: "ensembl-vep",
      rung: "protvar",
      verdict: "disagree",
      durationMs: 140,
      datasetRelease: "protvar-api",
    });
    recordResolverShadowTelemetry({
      coordinate: "12-102845012-G-A",
      inputCategory: "snv",
      assembly: "GRCh38",
      servedProvider: "ensembl-vep",
      rung: "local",
      verdict: "miss",
      reason: "basis ensembl-canonical",
      durationMs: 12,
      datasetRelease: "dbNSFP 5.4a (local)",
    });
    recordResolverShadowTelemetry({
      coordinate: "12-102845012-G-A",
      inputCategory: "snv",
      assembly: "GRCh38",
      servedProvider: "ensembl-vep",
      rung: "protvar",
      verdict: "agree",
      durationMs: 260,
      datasetRelease: "protvar-api",
    });
    recordResolverShadowTelemetry({
      coordinate: null,
      inputCategory: "indel",
      assembly: "GRCh38",
      servedProvider: "ensembl-vep",
      rung: "gate",
      verdict: "out-of-scope",
      reason: "indel",
    });
    recordResolverShadowTelemetry({
      coordinate: null,
      inputCategory: "snv",
      assembly: "GRCh38",
      servedProvider: "ensembl-vep",
      rung: "gate",
      verdict: "skipped-busy",
      reason: "max_in_flight",
    });

    recordCoreStageTelemetry({
      locusSpeculation: "would-keep",
      totalMs: 420,
      loopBlockedMs: 14,
      stages: [
        {
          stage: "clinvar",
          startOffsetMs: 0,
          settleOffsetMs: 12,
          durationMs: 12,
          status: "ok",
          cacheHit: true,
          cacheSource: "l1",
        },
        {
          stage: "predictorData",
          startOffsetMs: 0,
          settleOffsetMs: 300,
          durationMs: 300,
          status: "ok",
          cacheHit: false,
          cacheSource: "miss",
        },
      ],
    });
    recordCoreStageTelemetry({
      locusSpeculation: "kept",
      totalMs: 180,
      loopBlockedMs: 6,
      stages: [
        {
          stage: "clinvar",
          startOffsetMs: 0,
          settleOffsetMs: 30,
          durationMs: 30,
          status: "ok",
          cacheHit: false,
          cacheSource: "miss",
        },
        {
          stage: "predictorData",
          startOffsetMs: 5,
          settleOffsetMs: 150,
          durationMs: 145,
          status: "ok",
          cacheHit: true,
          cacheSource: "l2",
        },
      ],
    });

    // Unflushed deltas are visible immediately before flushing, without double-counting after flush.
    const preFlushShadow = getResolverShadowTelemetrySummary();
    expect(preFlushShadow.evaluated).toBe(2);
    expect(preFlushShadow.persisted.bufferedRows).toBe(6);
    expect(preFlushShadow.persisted.dbRows).toBe(0);

    flushObservabilityTelemetry();
    const postFlushShadow = getResolverShadowTelemetrySummary();
    expect(postFlushShadow.evaluated).toBe(2);
    expect(postFlushShadow.persisted.bufferedRows).toBe(0);
    expect(postFlushShadow.persisted.dbRows).toBe(6);

    // Simulate process restart: close handle, clear module state, and reopen the same SQLite file.
    closeObservabilityTelemetry();
    resetObservabilityTelemetryForTests();
    process.env.OBSERVABILITY_DB_PATH = dbPath;

    const shadowAfterRestart = getShadowTierStats();
    expect(shadowAfterRestart.evaluated).toBe(2);
    expect(shadowAfterRestart.outOfScope).toBe(1);
    expect(shadowAfterRestart.skippedBusy).toBe(1);
    expect(shadowAfterRestart.local).toEqual({ agree: 1, disagree: 0, miss: 1, "no-reference": 0, error: 0 });
    expect(shadowAfterRestart.protvar).toEqual({ agree: 1, disagree: 1, miss: 0, "no-reference": 0, error: 0 });
    expect(shadowAfterRestart.persisted.dbRows).toBe(6);
    expect(shadowAfterRestart.persisted.bufferedRows).toBe(0);
    expect(shadowAfterRestart.localLatencyMs).toEqual({ p50: 4, p95: 12 });
    expect(shadowAfterRestart.protvarLatencyMs).toEqual({ p50: 140, p95: 260 });

    const coreAfterRestart = getCoreTelemetrySummary();
    expect(coreAfterRestart.totalRuns).toBe(2);
    expect(coreAfterRestart.persistedRows).toBe(4);
    expect(coreAfterRestart.bufferedRows).toBe(0);
    expect(coreAfterRestart.locusSpeculation).toEqual({ "would-keep": 1, kept: 1 });
    expect(coreAfterRestart.loopBlockedMs).toEqual({ p50: 6, p95: 14, max: 14 });
    expect(coreAfterRestart.totalMs).toEqual({ p50: 180, p95: 420 });
    expect(coreAfterRestart.stages.clinvar).toEqual({
      count: 2,
      cacheHits: 1,
      cacheHitRate: 0.5,
      statuses: { ok: 2 },
      durationMs: { p50: 12, p95: 30 },
      startOffsetMs: { p50: 0, p95: 0 },
    });
    expect(coreAfterRestart.stages.predictorData).toEqual({
      count: 2,
      cacheHits: 1,
      cacheHitRate: 0.5,
      statuses: { ok: 2 },
      durationMs: { p50: 145, p95: 300 },
      startOffsetMs: { p50: 0, p95: 5 },
    });
  });

  it("stores ZERO raw variant notations, gene names, or genomic coordinates in SQLite tables", async () => {
    process.env.OBSERVABILITY_DB_PATH = dbPath;
    process.env.RESOLVER_SHADOW_TIERS = "on";
    resetObservabilityTelemetryForTests();

    const tc = {
      transcript_id: "ENST00000269305",
      mane_select: "NM_000546.6",
      hgvsp: "ENSP00000269305.4:p.Arg175His",
      gene_symbol: "TP53",
    };
    const outcome: ResolutionOutcome = {
      consequence: {
        provider: "ensembl-vep",
        seq_region_name: "17",
        start: 7675088,
        allele_string: "C/T",
        transcript_consequences: [tc],
      },
      assembly: "GRCh38",
      attempts: [],
      usedFallback: false,
      cacheHit: false,
      proteinChangeFound: true,
      numbering: { status: "canonical", consequence: tc as any, canonicalAccession: "P04637" } as any,
    };

    const leakingDeps: ShadowDeps = {
      local: async () => {
        throw new Error("HTTP 503 while fetching TP53 p.Arg175His at chr17:7675088 C>T (NM_000546.6)");
      },
      protvar: async () => ({
        status: "absent",
        reason: "ProtVar reports no missense change on a canonical isoform at 17-7675088-C-T (TP53 P04637)",
      }),
    };

    runShadowTiers(outcome, leakingDeps);
    await new Promise(r => setTimeout(r, 30));

    recordCoreStageTelemetry({
      locusSpeculation: "none",
      totalMs: 125,
      loopBlockedMs: 2,
      stages: [
        {
          stage: "clinvar",
          startOffsetMs: 0,
          settleOffsetMs: 40,
          durationMs: 40,
          status: "ok",
          cacheHit: true,
          cacheSource: "l1",
        },
      ],
    });

    flushObservabilityTelemetry();
    closeObservabilityTelemetry();

    const rawDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const shadowRows = rawDb.prepare("SELECT * FROM resolver_shadow_telemetry").all() as Array<Record<string, unknown>>;
      const stageRows = rawDb.prepare("SELECT * FROM core_stage_telemetry").all() as Array<Record<string, unknown>>;

      expect(shadowRows.length).toBe(2);
      expect(stageRows.length).toBe(1);

      const serialized = JSON.stringify({ shadowRows, stageRows });
      for (const forbidden of [
        "TP53",
        "tp53",
        "7675088",
        "17-7675088-C-T",
        "Arg175His",
        "p.Arg175His",
        "NM_000546",
        "ENST00000269305",
        "P04637",
        "C>T",
      ]) {
        expect(serialized).not.toContain(forbidden);
      }

      for (const row of shadowRows) {
        expect(String(row.comparison_hash)).toMatch(/^[0-9a-f]{16}$/);
      }
      const localRow = shadowRows.find(r => r.rung === "local");
      const protvarRow = shadowRows.find(r => r.rung === "protvar");
      expect(localRow?.reason).toBe("http_error");
      expect(protvarRow?.reason).toBe("not_found");
    } finally {
      rawDb.close();
    }
  });

  it("enforces bounded retention (max rows and max age) and performs O(1) non-blocking enqueue", () => {
    resetObservabilityTelemetryForTests(dbPath, {
      maxShadowRows: 4,
      maxCoreStageRows: 5,
      maxAgeMs: 10_000,
    });

    const now = Date.now();
    const enqueueStart = performance.now();
    // 2 expired + 6 fresh shadow rows
    for (let i = 0; i < 8; i++) {
      recordResolverShadowTelemetry({
        coordinate: `17-${7675000 + i}-C-T`,
        inputCategory: "snv",
        assembly: "GRCh38",
        servedProvider: "ensembl-vep",
        rung: "local",
        verdict: "agree",
        durationMs: i + 1,
        createdAt: i < 2 ? now - 60_000 : now - (8 - i) * 10,
      });
    }
    // 2 expired + 7 fresh stage rows
    for (let i = 0; i < 9; i++) {
      recordCoreStageTelemetry({
        locusSpeculation: "none",
        totalMs: 100 + i,
        loopBlockedMs: 1,
        createdAt: i < 2 ? now - 60_000 : now - (9 - i) * 10,
        stages: [
          {
            stage: "clinvar",
            startOffsetMs: 0,
            settleOffsetMs: 10 + i,
            durationMs: 10 + i,
            status: "ok",
            cacheHit: true,
            cacheSource: "l1",
          },
        ],
      });
    }
    const avgEnqueueMs = (performance.now() - enqueueStart) / 17;
    expect(avgEnqueueMs).toBeLessThan(1);
    // Lazy DB open: enqueue did not open or create the SQLite file synchronously on the request path.
    expect(fs.existsSync(dbPath)).toBe(false);

    flushObservabilityTelemetry();
    closeObservabilityTelemetry();

    const rawDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const shadowRows = rawDb
        .prepare("SELECT duration_ms, created_at FROM resolver_shadow_telemetry ORDER BY id ASC")
        .all() as Array<{ duration_ms: number; created_at: number }>;
      const stageRows = rawDb
        .prepare("SELECT duration_ms, created_at FROM core_stage_telemetry ORDER BY id ASC")
        .all() as Array<{ duration_ms: number; created_at: number }>;

      expect(shadowRows).toHaveLength(4);
      expect(shadowRows.map(r => r.duration_ms)).toEqual([5, 6, 7, 8]);
      expect(stageRows).toHaveLength(5);
      expect(stageRows.map(r => r.duration_ms)).toEqual([14, 15, 16, 17, 18]);
    } finally {
      rawDb.close();
    }
  });

  it("records l1, l2, stale, and miss cache-read provenance through CacheRegistry and nested CacheScopes", async () => {
    AnalysisDatabase.resetInstance(":memory:");
    const registry = createCacheRegistry();
    const l1Cache = new LRUCache<string, any>({ max: 50, ttl: 60_000 });

    // 1. Miss -> populates L1 + L2
    const parentScope = newCacheScope();
    const missScope = newCacheScope(parentScope);
    await runInCacheScope(missScope, () =>
      registry.getCachedOrFetch({
        key: "obs-cache-test",
        source: "ClinVar",
        l1Cache,
        ttlSeconds: 60,
        fetcher: async () => ({ classification: "Pathogenic" }),
      })
    );
    expect(missScope.cacheReads).toEqual([{ source: "ClinVar", tier: "miss" }]);

    // 2. L1 hit
    const l1Scope = newCacheScope(parentScope);
    await runInCacheScope(l1Scope, () =>
      registry.getCachedOrFetch({
        key: "obs-cache-test",
        source: "ClinVar",
        l1Cache,
        ttlSeconds: 60,
        fetcher: async () => ({ classification: "Benign" }),
      })
    );
    expect(l1Scope.cacheReads).toEqual([{ source: "ClinVar", tier: "l1" }]);

    // 3. L2 hit (clear L1 only)
    l1Cache.clear();
    const l2Scope = newCacheScope(parentScope);
    await runInCacheScope(l2Scope, () =>
      registry.getCachedOrFetch({
        key: "obs-cache-test",
        source: "ClinVar",
        l1Cache,
        ttlSeconds: 60,
        fetcher: async () => ({ classification: "Benign" }),
      })
    );
    expect(l2Scope.cacheReads).toEqual([{ source: "ClinVar", tier: "l2" }]);

    // 4. Stale fallback under EGRESS_GOVERNOR=on
    process.env.EGRESS_GOVERNOR = "on";
    l1Cache.clear();
    const db = AnalysisDatabase.getInstance();
    await db.saveExternalCacheAsync("obs-stale-key", { classification: "Likely pathogenic" }, "ClinVar", -10);
    const staleScope = newCacheScope(parentScope);
    const staleVal = await runInCacheScope(staleScope, () =>
      registry.getCachedOrFetch({
        key: "obs-stale-key",
        source: "ClinVar",
        l1Cache,
        ttlSeconds: 60,
        fetcher: async () => {
          noteRateLimited("eutils.ncbi.nlm.nih.gov");
          throw new Error("HTTP 429");
        },
      })
    );
    expect(staleVal).toEqual({ classification: "Likely pathogenic" });
    expect(staleScope.cacheReads).toEqual([{ source: "ClinVar", tier: "stale" }]);

    // Parent scope saw every child cache read via eachUp propagation.
    expect(parentScope.cacheReads).toEqual([
      { source: "ClinVar", tier: "miss" },
      { source: "ClinVar", tier: "l1" },
      { source: "ClinVar", tier: "l2" },
      { source: "ClinVar", tier: "stale" },
    ]);
  });
});
