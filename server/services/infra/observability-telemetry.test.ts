import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LRUCache } from "lru-cache";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeObservabilityTelemetry,
  flushObservabilityTelemetry,
  getCoreTelemetrySummary,
  getResolverShadowTelemetrySummary,
  recordCoreStageTelemetry,
  recordResolverShadowTelemetry,
  resetObservabilityTelemetryForTests,
} from "./observability-telemetry.ts";
import {
  type CacheScope,
  mergeIntoCurrentScope,
  newCacheScope,
  noteCacheRead,
  noteRateLimited,
  runInCacheScope,
} from "./cache-scope.ts";
import { createCacheRegistry } from "./cache-registry.ts";
import { AnalysisDatabase } from "./analysis-db.ts";
import { getShadowTierStats, runShadowTiers, type ShadowDeps } from "../translation/shadow-tiers.ts";
import type { ResolutionOutcome } from "../translation/types.ts";

const readsOf = (scope: CacheScope) => [...scope.cacheReads.values()];

const stageEntry = (durationMs: number) => ({
  stage: "clinvar",
  startOffsetMs: 0,
  settleOffsetMs: durationMs,
  durationMs,
  status: "ok",
  cacheHit: true,
  cacheSource: "l1" as const,
});

const recordRun = (durationMs: number) =>
  recordCoreStageTelemetry({ locusSpeculation: "none", totalMs: durationMs, loopBlockedMs: 1, stages: [stageEntry(durationMs)] });

const recordLocal = (coordinate: string) =>
  recordResolverShadowTelemetry({ coordinate, inputCategory: "snv", assembly: "GRCh38", rung: "local", verdict: "agree" });

/** Adds rows through a second connection, so the module only sees them when it reads SQLite again. */
function insertBehindTheStore(dbPath: string, runs: number, durationMs: number, firstRun = 0): void {
  const other = new DatabaseSync(dbPath);
  try {
    const insert = other.prepare(
      `INSERT INTO core_stage_telemetry (run_id, created_at, stage, start_offset_ms, settle_offset_ms,
         duration_ms, status, cache_hit, cache_source, locus_speculation, total_ms, loop_blocked_ms)
       VALUES (?, ?, 'clinvar', 0, ?, ?, 'ok', 1, 'l1', 'none', ?, 1)`
    );
    other.exec("BEGIN");
    for (let i = firstRun; i < firstRun + runs; i++) {
      insert.run(`external-${i}`, Date.now(), durationMs, durationMs, durationMs);
    }
    other.exec("COMMIT");
  } finally {
    other.close();
  }
}

describe("observability-telemetry SQLite store (MN-05)", () => {
  let tempDir: string;
  let dbPath: string;
  const savedEnv = {
    OBSERVABILITY_DB_PATH: process.env.OBSERVABILITY_DB_PATH,
    RESOLVER_SHADOW_TIERS: process.env.RESOLVER_SHADOW_TIERS,
    APP_SESSION_SECRET: process.env.APP_SESSION_SECRET,
    EGRESS_GOVERNOR: process.env.EGRESS_GOVERNOR,
  };

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mse-obs-telemetry-"));
    dbPath = path.join(tempDir, "observability_telemetry.sqlite");
    resetObservabilityTelemetryForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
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
    expect(readsOf(missScope)).toEqual([{ source: "ClinVar", tier: "miss", count: 1 }]);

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
    expect(readsOf(l1Scope)).toEqual([{ source: "ClinVar", tier: "l1", count: 1 }]);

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
    expect(readsOf(l2Scope)).toEqual([{ source: "ClinVar", tier: "l2", count: 1 }]);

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
    expect(readsOf(staleScope)).toEqual([{ source: "ClinVar", tier: "stale", count: 1 }]);

    // Parent scope saw every child cache read via eachUp propagation.
    expect(readsOf(parentScope)).toEqual([
      { source: "ClinVar", tier: "miss", count: 1 },
      { source: "ClinVar", tier: "l1", count: 1 },
      { source: "ClinVar", tier: "l2", count: 1 },
      { source: "ClinVar", tier: "stale", count: 1 },
    ]);
  });

  it("holds one cache-read entry per source and tier, however often it repeats, and merges the counts", () => {
    const shared = newCacheScope();
    runInCacheScope(shared, () => {
      noteCacheRead("STRING", "miss");
      for (let i = 0; i < 1000; i++) noteCacheRead("ClinVar", "l1");
    });

    const request = newCacheScope();
    const caller = newCacheScope(request);
    runInCacheScope(caller, () => {
      noteCacheRead("ClinVar", "l1");
      mergeIntoCurrentScope(shared);
    });

    const expected = [
      { source: "ClinVar", tier: "l1", count: 1001 },
      { source: "STRING", tier: "miss", count: 1 },
    ];
    expect(readsOf(caller)).toEqual(expected);
    expect(readsOf(request)).toEqual(expected);
  });

  it("reads SQLite at most once per 60 s, while rows this process writes still show at once", () => {
    process.env.OBSERVABILITY_DB_PATH = dbPath;
    resetObservabilityTelemetryForTests();
    recordRun(10);
    recordLocal("1-100-A-G");
    flushObservabilityTelemetry();

    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
    expect(getCoreTelemetrySummary().persistedRows).toBe(1);
    expect(getResolverShadowTelemetrySummary().persisted.dbRows).toBe(1);

    insertBehindTheStore(dbPath, 3, 10);
    recordRun(20);
    recordLocal("1-101-A-G");
    expect(getCoreTelemetrySummary()).toMatchObject({ persistedRows: 1, bufferedRows: 1, totalRuns: 2 });
    flushObservabilityTelemetry();

    vi.setSystemTime(start + 59_999);
    expect(getCoreTelemetrySummary()).toMatchObject({ persistedRows: 2, bufferedRows: 0, totalRuns: 2 });
    expect(getCoreTelemetrySummary().stages.clinvar.durationMs).toEqual({ p50: 10, p95: 20 });
    expect(getResolverShadowTelemetrySummary().persisted.dbRows).toBe(2);
    expect(getResolverShadowTelemetrySummary().local.agree).toBe(2);

    vi.setSystemTime(start + 60_000);
    expect(getCoreTelemetrySummary()).toMatchObject({ persistedRows: 5, totalRuns: 5 });

    insertBehindTheStore(dbPath, 1, 10, 3);
    expect(getCoreTelemetrySummary().persistedRows).toBe(5);
    closeObservabilityTelemetry();
    expect(getCoreTelemetrySummary().persistedRows).toBe(6);

    insertBehindTheStore(dbPath, 1, 10, 4);
    resetObservabilityTelemetryForTests();
    expect(getCoreTelemetrySummary().persistedRows).toBe(7);
  });

  it("counts every row but takes percentiles only from the newest 10,000", () => {
    process.env.OBSERVABILITY_DB_PATH = dbPath;
    resetObservabilityTelemetryForTests();
    recordRun(1);
    flushObservabilityTelemetry();
    insertBehindTheStore(dbPath, 1_000, 900_000);
    insertBehindTheStore(dbPath, 10_000, 5, 1_000);

    const summary = getCoreTelemetrySummary();
    expect(summary.persistedRows).toBe(11_001);
    expect(summary.totalRuns).toBe(11_001);
    expect(summary.stages.clinvar.count).toBe(11_001);
    expect(summary.stages.clinvar.durationMs).toEqual({ p50: 5, p95: 5 });
    expect(summary.totalMs).toEqual({ p50: 5, p95: 5 });
  });

  it("hashes coordinates with a random per-process key when APP_SESSION_SECRET is unset", () => {
    const hashTwice = (): string[] => {
      resetObservabilityTelemetryForTests(dbPath);
      recordLocal("17-7675088-C-T");
      recordLocal("17-7675088-C-T");
      flushObservabilityTelemetry();
      closeObservabilityTelemetry();
      const raw = new DatabaseSync(dbPath);
      try {
        const rows = raw.prepare("SELECT comparison_hash FROM resolver_shadow_telemetry").all();
        raw.exec("DELETE FROM resolver_shadow_telemetry");
        return rows.map(row => String(row.comparison_hash));
      } finally {
        raw.close();
      }
    };
    const hmac = (key: string) =>
      crypto.createHmac("sha256", key).update("17-7675088-C-T").digest("hex").slice(0, 16);

    delete process.env.APP_SESSION_SECRET;
    const [first, again] = hashTwice();
    const [afterReset] = hashTwice();
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    expect(again).toBe(first);
    expect(afterReset).not.toBe(first);
    expect([first, afterReset]).not.toContain(hmac("mse-telemetry-local"));

    process.env.APP_SESSION_SECRET = "operator-held-secret";
    expect(hashTwice()).toEqual([hmac("operator-held-secret"), hmac("operator-held-secret")]);
  });

  it("throttles pruneTable on steady-state flushes and re-prunes on cap breach or row expiry", () => {
    const executedSql: string[] = [];
    // oxlint-disable-next-line typescript/unbound-method -- invoked with explicit receiver inside spy wrapper
    const origPrepare = DatabaseSync.prototype.prepare;
    const wrappedStmts = new WeakSet<object>();
    vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
      this: DatabaseSync,
      ...args: Parameters<typeof origPrepare>
    ) {
      const sql = String(args[0]);
      const stmt = origPrepare.apply(this, args);
      if (!wrappedStmts.has(stmt)) {
        wrappedStmts.add(stmt);
        // oxlint-disable-next-line typescript/unbound-method -- invoked with explicit receiver inside spy wrapper
        const origRun = stmt.run;
        // oxlint-disable-next-line typescript/unbound-method -- invoked with explicit receiver inside spy wrapper
        const origGet = stmt.get;
        stmt.run = function (this: typeof stmt, ...runArgs: Parameters<typeof origRun>) {
          executedSql.push(sql);
          return origRun.apply(this, runArgs);
        } as typeof origRun;
        stmt.get = function (this: typeof stmt, ...getArgs: Parameters<typeof origGet>) {
          executedSql.push(sql);
          return origGet.apply(this, getArgs);
        } as typeof origGet;
      }
      return stmt;
    });

    const hasCount = (table: string) =>
      executedSql.some(sql => sql.includes("SELECT COUNT(*)") && sql.includes(table));
    const hasAgeDelete = (table: string) =>
      executedSql.some(sql => sql.includes(`DELETE FROM ${table} WHERE created_at < ?`));
    const hasCapDelete = (table: string) =>
      executedSql.some(sql => sql.includes(`DELETE FROM ${table} WHERE id <=`));

    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t0);

    // 1. Row-cap breach and post-prune summary reload.
    resetObservabilityTelemetryForTests(dbPath, { maxShadowRows: 4, maxCoreStageRows: 4, maxAgeMs: 10_000 });
    recordLocal("1-1-A-G");
    recordLocal("1-2-A-G");
    recordRun(10);
    recordRun(20);
    flushObservabilityTelemetry();

    expect(hasCount("resolver_shadow_telemetry")).toBe(true);
    expect(hasCount("core_stage_telemetry")).toBe(true);
    expect(hasAgeDelete("resolver_shadow_telemetry")).toBe(true);
    expect(hasAgeDelete("core_stage_telemetry")).toBe(true);
    expect(getCoreTelemetrySummary().persistedRows).toBe(2);
    expect(getResolverShadowTelemetrySummary().persisted.dbRows).toBe(2);

    // Steady-state second flush under maxRows with fresh timestamps skips pruneTable entirely.
    vi.setSystemTime(t0 + 1_000);
    executedSql.length = 0;
    recordLocal("1-3-A-G");
    recordRun(30);
    flushObservabilityTelemetry();

    expect(executedSql.some(sql => sql.includes("SELECT COUNT(*)"))).toBe(false);
    expect(executedSql.some(sql => sql.includes("DELETE FROM"))).toBe(false);
    expect(getCoreTelemetrySummary().persistedRows).toBe(3);
    expect(getResolverShadowTelemetrySummary().persisted.dbRows).toBe(3);

    // Crossing maxRows triggers pruneTable immediately and drops/reloads summaries to post-prune counts.
    vi.setSystemTime(t0 + 2_000);
    executedSql.length = 0;
    recordLocal("1-4-A-G");
    recordLocal("1-5-A-G");
    recordRun(40);
    recordRun(50);
    flushObservabilityTelemetry();

    expect(hasCount("resolver_shadow_telemetry")).toBe(true);
    expect(hasCount("core_stage_telemetry")).toBe(true);
    expect(hasCapDelete("resolver_shadow_telemetry")).toBe(true);
    expect(hasCapDelete("core_stage_telemetry")).toBe(true);
    expect(getCoreTelemetrySummary().persistedRows).toBe(4);
    expect(getResolverShadowTelemetrySummary().persisted.dbRows).toBe(4);

    // 2. Existing persisted row expiry (oldestCreatedAtLb < cutoffMs) and expired incoming batch row.
    const expiryDbPath = path.join(tempDir, "expiry.sqlite");
    vi.setSystemTime(t0);
    resetObservabilityTelemetryForTests(expiryDbPath, { maxShadowRows: 100, maxCoreStageRows: 100, maxAgeMs: 10_000 });
    recordLocal("2-1-A-G");
    recordLocal("2-2-A-G");
    recordRun(10);
    recordRun(20);
    flushObservabilityTelemetry();

    vi.setSystemTime(t0 + 5_000);
    executedSql.length = 0;
    recordLocal("2-3-A-G");
    recordRun(30);
    flushObservabilityTelemetry();
    expect(executedSql.some(sql => sql.includes("SELECT COUNT(*)"))).toBe(false);
    expect(executedSql.some(sql => sql.includes("DELETE FROM"))).toBe(false);
    expect(getCoreTelemetrySummary().persistedRows).toBe(3);
    expect(getResolverShadowTelemetrySummary().persisted.dbRows).toBe(3);

    // Advance past maxAgeMs for the t0 rows while staying under the 60 s summary TTL and 5 m prune interval.
    vi.setSystemTime(t0 + 10_001);
    executedSql.length = 0;
    recordLocal("2-4-A-G");
    recordRun(40);
    flushObservabilityTelemetry();
    expect(hasCount("resolver_shadow_telemetry")).toBe(true);
    expect(hasCount("core_stage_telemetry")).toBe(true);
    expect(hasAgeDelete("resolver_shadow_telemetry")).toBe(true);
    expect(hasAgeDelete("core_stage_telemetry")).toBe(true);
    expect(getCoreTelemetrySummary().persistedRows).toBe(2);
    expect(getResolverShadowTelemetrySummary().persisted.dbRows).toBe(2);

    // Subsequent fresh flush skips pruneTable again because oldestCreatedAtLb refreshed to t0 + 5_000.
    vi.setSystemTime(t0 + 11_000);
    executedSql.length = 0;
    recordLocal("2-5-A-G");
    recordRun(50);
    flushObservabilityTelemetry();
    expect(executedSql.some(sql => sql.includes("SELECT COUNT(*)"))).toBe(false);
    expect(executedSql.some(sql => sql.includes("DELETE FROM"))).toBe(false);

    // An incoming batch containing an expired row triggers pruneTable immediately.
    vi.setSystemTime(t0 + 11_500);
    executedSql.length = 0;
    recordResolverShadowTelemetry({
      coordinate: "2-old-A-G",
      inputCategory: "snv",
      assembly: "GRCh38",
      rung: "local",
      verdict: "agree",
      createdAt: t0,
    });
    recordCoreStageTelemetry({
      locusSpeculation: "none",
      totalMs: 15,
      loopBlockedMs: 1,
      createdAt: t0,
      stages: [stageEntry(15)],
    });
    flushObservabilityTelemetry();
    expect(hasCount("resolver_shadow_telemetry")).toBe(true);
    expect(hasCount("core_stage_telemetry")).toBe(true);
    expect(hasAgeDelete("resolver_shadow_telemetry")).toBe(true);
    expect(hasAgeDelete("core_stage_telemetry")).toBe(true);
    expect(getCoreTelemetrySummary().persistedRows).toBe(3);
    expect(getResolverShadowTelemetrySummary().persisted.dbRows).toBe(3);
  });

  it("memoizes repeated telemetry summaries without re-sorting and isolates returned copies from mutation", () => {
    resetObservabilityTelemetryForTests(dbPath);
    recordResolverShadowTelemetry({ coordinate: "1-1-A-G", inputCategory: "snv", assembly: "GRCh38", rung: "local", verdict: "agree", durationMs: 10 });
    recordResolverShadowTelemetry({ coordinate: "1-2-A-G", inputCategory: "snv", assembly: "GRCh38", rung: "protvar", verdict: "agree", durationMs: 20 });
    recordCoreStageTelemetry({
      locusSpeculation: "none",
      totalMs: 20,
      loopBlockedMs: 1,
      stages: [stageEntry(10), { ...stageEntry(20), stage: "predictorData" }],
    });
    flushObservabilityTelemetry();

    recordResolverShadowTelemetry({ coordinate: "1-3-A-G", inputCategory: "snv", assembly: "GRCh38", rung: "local", verdict: "agree", durationMs: 30 });
    recordRun(30);

    const sortSpy = vi.spyOn(Array.prototype, "sort");
    const core1 = getCoreTelemetrySummary();
    const shadow1 = getResolverShadowTelemetrySummary();
    expect(sortSpy.mock.calls.length).toBeGreaterThan(0);

    const expectedCore = structuredClone(core1);
    const expectedShadow = structuredClone(shadow1);

    sortSpy.mockClear();
    const core2 = getCoreTelemetrySummary();
    const shadow2 = getResolverShadowTelemetrySummary();
    const core3 = getCoreTelemetrySummary();
    const shadow3 = getResolverShadowTelemetrySummary();

    expect(sortSpy).toHaveBeenCalledTimes(0);
    expect(core2).toEqual(expectedCore);
    expect(core3).toEqual(expectedCore);
    expect(shadow2).toEqual(expectedShadow);
    expect(shadow3).toEqual(expectedShadow);

    core1.totalRuns = 9999;
    core1.stages.clinvar.count = 0;
    core1.totalMs.p50 = -1;
    core2.locusSpeculation.none = 9999;
    shadow1.local.agree = 9999;
    shadow1.persisted.dbRows = 9999;
    shadow1.localLatencyMs.p50 = -1;
    shadow2.protvar.agree = 9999;

    expect(getCoreTelemetrySummary()).toEqual(expectedCore);
    expect(getResolverShadowTelemetrySummary()).toEqual(expectedShadow);
    expect(sortSpy).toHaveBeenCalledTimes(0);
  });

  it("invalidates summary memos immediately on unflushed rows (including at the 10,000-row cap) and tracks stages-only flushes", () => {
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t0);
    resetObservabilityTelemetryForTests(dbPath);

    recordResolverShadowTelemetry({ coordinate: "1-1-A-G", inputCategory: "snv", assembly: "GRCh38", rung: "local", verdict: "agree", durationMs: 10 });
    recordRun(10);
    expect(getResolverShadowTelemetrySummary()).toMatchObject({ persisted: { bufferedRows: 1 }, local: { agree: 1 }, localLatencyMs: { p95: 10 } });
    expect(getCoreTelemetrySummary()).toMatchObject({ bufferedRows: 1, totalRuns: 1, totalMs: { p95: 10 } });

    recordResolverShadowTelemetry({ coordinate: "1-2-A-G", inputCategory: "snv", assembly: "GRCh38", rung: "local", verdict: "agree", durationMs: 50 });
    recordRun(50);
    expect(getResolverShadowTelemetrySummary()).toMatchObject({ persisted: { bufferedRows: 2 }, local: { agree: 2 }, localLatencyMs: { p95: 50 } });
    expect(getCoreTelemetrySummary()).toMatchObject({ bufferedRows: 2, totalRuns: 2, totalMs: { p95: 50 } });

    vi.setSystemTime(t0 + 1_000);
    flushObservabilityTelemetry();
    expect(getResolverShadowTelemetrySummary().persisted.lastFlushedAt).toBe(new Date(t0 + 1_000).toISOString());

    // A stages-only flush still updates resolverShadow.persisted.lastFlushedAt.
    vi.setSystemTime(t0 + 5_000);
    recordRun(25);
    flushObservabilityTelemetry();
    expect(getResolverShadowTelemetrySummary().persisted.lastFlushedAt).toBe(new Date(t0 + 5_000).toISOString());

    // Fill both pending buffers to the 10,000-row cap, warm memos, then enqueue 1 more row in each.
    resetObservabilityTelemetryForTests(path.join(tempDir, "cap.sqlite"));
    for (let i = 0; i < 10_000; i++) {
      const durationMs = i < 9_500 ? 10 : 500;
      recordResolverShadowTelemetry({
        coordinate: `3-${i}-A-G`,
        inputCategory: "snv",
        assembly: "GRCh38",
        rung: "local",
        verdict: "agree",
        durationMs,
      });
      recordRun(durationMs);
    }

    expect(getResolverShadowTelemetrySummary()).toMatchObject({
      persisted: { bufferedRows: 10_000 },
      local: { agree: 10_000, disagree: 0 },
      localLatencyMs: { p95: 10 },
    });
    expect(getCoreTelemetrySummary()).toMatchObject({
      bufferedRows: 10_000,
      stages: { clinvar: { statuses: { ok: 10_000 } } },
      totalMs: { p95: 10 },
    });

    recordResolverShadowTelemetry({
      coordinate: "3-overflow-A-G",
      inputCategory: "snv",
      assembly: "GRCh38",
      rung: "local",
      verdict: "disagree",
      durationMs: 500,
    });
    recordCoreStageTelemetry({
      locusSpeculation: "none",
      totalMs: 500,
      loopBlockedMs: 1,
      stages: [{ ...stageEntry(500), status: "error" }],
    });

    expect(getResolverShadowTelemetrySummary()).toMatchObject({
      persisted: { bufferedRows: 10_000 },
      local: { agree: 9_999, disagree: 1 },
      localLatencyMs: { p95: 500 },
    });
    expect(getCoreTelemetrySummary()).toMatchObject({
      bufferedRows: 10_000,
      stages: { clinvar: { statuses: { ok: 9_999, error: 1 } } },
      totalMs: { p95: 500 },
    });
  });

  it("resets prune state when an external SQLite writer mutates the database and keeps steady-state throttling after self-commits", () => {
    const executedSql: string[] = [];
    // oxlint-disable-next-line typescript/unbound-method -- invoked with explicit receiver inside spy wrapper
    const origPrepare = DatabaseSync.prototype.prepare;
    const wrappedStmts = new WeakSet<object>();
    vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
      this: DatabaseSync,
      ...args: Parameters<typeof origPrepare>
    ) {
      const sql = String(args[0]);
      const stmt = origPrepare.apply(this, args);
      if (!wrappedStmts.has(stmt)) {
        wrappedStmts.add(stmt);
        // oxlint-disable-next-line typescript/unbound-method -- invoked with explicit receiver inside spy wrapper
        const origRun = stmt.run;
        // oxlint-disable-next-line typescript/unbound-method -- invoked with explicit receiver inside spy wrapper
        const origGet = stmt.get;
        stmt.run = function (this: typeof stmt, ...runArgs: Parameters<typeof origRun>) {
          executedSql.push(sql);
          return origRun.apply(this, runArgs);
        } as typeof origRun;
        stmt.get = function (this: typeof stmt, ...getArgs: Parameters<typeof origGet>) {
          executedSql.push(sql);
          return origGet.apply(this, getArgs);
        } as typeof origGet;
      }
      return stmt;
    });

    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t0);

    resetObservabilityTelemetryForTests(dbPath, {
      maxShadowRows: 5,
      maxCoreStageRows: 4,
      maxAgeMs: 10_000,
    });

    // Prime both tables' prune states with 1 fresh row each (knownRows = 1, oldestCreatedAtLb = t0).
    recordLocal("1-1-A-G");
    recordRun(10);
    flushObservabilityTelemetry();

    // External writer inserts expired rows into both tables while keeping row counts below maxRows (1 + 2 = 3).
    const insertExpiredExternally = (createdAt: number) => {
      const other = new DatabaseSync(dbPath);
      try {
        other.exec("BEGIN IMMEDIATE");
        const insertShadow = other.prepare(
          `INSERT INTO resolver_shadow_telemetry (
             created_at, revision, comparison_hash, input_category, assembly,
             served_provider, rung, verdict, reason, duration_ms, dataset_release
           ) VALUES (?, NULL, ?, 'snv', 'GRCh38', 'ensembl-vep', 'local', 'agree', NULL, 5, 'local')`
        );
        const insertStage = other.prepare(
          `INSERT INTO core_stage_telemetry (
             run_id, created_at, stage, start_offset_ms, settle_offset_ms,
             duration_ms, status, cache_hit, cache_source, locus_speculation, total_ms, loop_blocked_ms
           ) VALUES (?, ?, 'clinvar', 0, 5, 5, 'ok', 1, 'l1', 'none', 5, 1)`
        );
        for (let i = 0; i < 2; i++) {
          insertShadow.run(createdAt, `deadbeef0000000${i}`);
          insertStage.run(`ext-expired-${i}`, createdAt);
        }
        other.exec("COMMIT");
      } finally {
        other.close();
      }
    };

    const countRows = (table: "resolver_shadow_telemetry" | "core_stage_telemetry"): number => {
      const reader = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = reader.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as { cnt: number };
        return Number(row.cnt);
      } finally {
        reader.close();
      }
    };

    insertExpiredExternally(t0 - 60_000);
    expect(countRows("resolver_shadow_telemetry")).toBe(3);
    expect(countRows("core_stage_telemetry")).toBe(3);

    // Flush only a fresh stage row well within PRUNE_INTERVAL_MS and maxCoreStageRows:
    // PRAGMA data_version change must reset both tables' prune states and prune expired stage rows now.
    vi.setSystemTime(t0 + 1_000);
    recordRun(20);
    flushObservabilityTelemetry();
    expect(countRows("core_stage_telemetry")).toBe(2);

    // Subsequent shadow-only flush (with no further external writes) must still prune the expired shadow rows
    // because shadowPruneState was also reset when the external write was detected.
    vi.setSystemTime(t0 + 2_000);
    recordLocal("1-2-A-G");
    flushObservabilityTelemetry();
    expect(countRows("resolver_shadow_telemetry")).toBe(2);

    // Steady-state flush of both tables after our own commits must NOT falsely trigger a prune reset.
    vi.setSystemTime(t0 + 2_500);
    executedSql.length = 0;
    recordLocal("1-3-A-G");
    recordRun(25);
    flushObservabilityTelemetry();
    expect(executedSql.some(sql => sql.includes("SELECT COUNT(*)"))).toBe(false);
    expect(executedSql.some(sql => sql.includes("DELETE FROM"))).toBe(false);
    expect(countRows("resolver_shadow_telemetry")).toBe(3);
    expect(countRows("core_stage_telemetry")).toBe(3);

    // External writer pushes core_stage_telemetry over maxCoreStageRows (3 + 4 = 7 > 4) while knownRows is still 3.
    insertBehindTheStore(dbPath, 4, 15, 100);
    expect(countRows("core_stage_telemetry")).toBe(7);

    // Next fresh stage flush detects the external write and prunes back to maxCoreStageRows = 4.
    vi.setSystemTime(t0 + 3_000);
    recordRun(30);
    flushObservabilityTelemetry();
    expect(countRows("core_stage_telemetry")).toBe(4);
  });

  it("caps telemetry rows via forward ORDER BY id ASC cutoff with exact retention across gapped IDs and data_version resets", () => {
    const capCalls: Array<{ sql: string; args: unknown[] }> = [];
    const executedSql: string[] = [];
    // oxlint-disable-next-line typescript/unbound-method -- invoked with explicit receiver inside spy wrapper
    const origPrepare = DatabaseSync.prototype.prepare;
    const wrappedStmts = new WeakSet<object>();
    vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
      this: DatabaseSync,
      ...args: Parameters<typeof origPrepare>
    ) {
      const sql = String(args[0]);
      const stmt = origPrepare.apply(this, args);
      if (!wrappedStmts.has(stmt)) {
        wrappedStmts.add(stmt);
        // oxlint-disable-next-line typescript/unbound-method -- invoked with explicit receiver inside spy wrapper
        const origRun = stmt.run;
        // oxlint-disable-next-line typescript/unbound-method -- invoked with explicit receiver inside spy wrapper
        const origGet = stmt.get;
        stmt.run = function (this: typeof stmt, ...runArgs: Parameters<typeof origRun>) {
          executedSql.push(sql);
          if (sql.includes("DELETE FROM") && sql.includes("WHERE id <=")) {
            capCalls.push({ sql, args: [...runArgs] });
          }
          return origRun.apply(this, runArgs);
        } as typeof origRun;
        stmt.get = function (this: typeof stmt, ...getArgs: Parameters<typeof origGet>) {
          executedSql.push(sql);
          return origGet.apply(this, getArgs);
        } as typeof origGet;
      }
      return stmt;
    });

    const insertGappedRows = (
      table: "resolver_shadow_telemetry" | "core_stage_telemetry",
      entries: Array<{ id: number; createdAt: number; durationMs: number }>
    ) => {
      const other = new DatabaseSync(dbPath);
      try {
        other.exec("BEGIN IMMEDIATE");
        if (table === "resolver_shadow_telemetry") {
          const stmt = other.prepare(
            `INSERT INTO resolver_shadow_telemetry (
               id, created_at, revision, comparison_hash, input_category, assembly,
               served_provider, rung, verdict, reason, duration_ms, dataset_release
             ) VALUES (?, ?, NULL, ?, 'snv', 'GRCh38', 'ensembl-vep', 'local', 'agree', NULL, ?, 'local')`
          );
          for (const e of entries) {
            stmt.run(e.id, e.createdAt, e.id.toString(16).padStart(16, "0"), e.durationMs);
          }
        } else {
          const stmt = other.prepare(
            `INSERT INTO core_stage_telemetry (
               id, run_id, created_at, stage, start_offset_ms, settle_offset_ms,
               duration_ms, status, cache_hit, cache_source, locus_speculation, total_ms, loop_blocked_ms
             ) VALUES (?, ?, ?, 'clinvar', 0, ?, ?, 'ok', 1, 'l1', 'none', ?, 1)`
          );
          for (const e of entries) {
            stmt.run(e.id, `gap-${e.id}`, e.createdAt, e.durationMs, e.durationMs, e.durationMs);
          }
        }
        other.exec("COMMIT");
      } finally {
        other.close();
      }
    };

    const readRows = (table: "resolver_shadow_telemetry" | "core_stage_telemetry") => {
      const reader = new DatabaseSync(dbPath, { readOnly: true });
      try {
        return reader
          .prepare(`SELECT id, created_at, duration_ms FROM ${table} ORDER BY id ASC`)
          .all() as Array<{ id: number; created_at: number; duration_ms: number }>;
      } finally {
        reader.close();
      }
    };

    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t0);

    resetObservabilityTelemetryForTests(dbPath, {
      maxShadowRows: 3,
      maxCoreStageRows: 4,
      maxAgeMs: 60_000,
    });

    // Prime DB handle + prune state with 1 row in each table (id = 1).
    recordResolverShadowTelemetry({
      coordinate: "4-1-A-G",
      inputCategory: "snv",
      assembly: "GRCh38",
      rung: "local",
      verdict: "agree",
      durationMs: 11,
      createdAt: t0 - 1_000,
    });
    recordCoreStageTelemetry({
      locusSpeculation: "none",
      totalMs: 101,
      loopBlockedMs: 1,
      createdAt: t0 - 1_000,
      stages: [stageEntry(101)],
    });
    flushObservabilityTelemetry();

    // Case 1: cnt === maxRows + 1 with non-contiguous/gapped IDs (external writer triggers data_version reset).
    // Shadow IDs before flush: [1, 10, 25]; flush adds id=26 -> cnt=4, maxRows=3, overflowOffset=0 (deletes only id=1).
    // Stage IDs before flush: [1, 7, 40, 99]; flush adds id=100 -> cnt=5, maxRows=4, overflowOffset=0 (deletes only id=1).
    insertGappedRows("resolver_shadow_telemetry", [
      { id: 10, createdAt: t0 - 500, durationMs: 12 },
      { id: 25, createdAt: t0 - 400, durationMs: 13 },
    ]);
    insertGappedRows("core_stage_telemetry", [
      { id: 7, createdAt: t0 - 500, durationMs: 102 },
      { id: 40, createdAt: t0 - 400, durationMs: 103 },
      { id: 99, createdAt: t0 - 300, durationMs: 104 },
    ]);

    capCalls.length = 0;
    executedSql.length = 0;
    vi.setSystemTime(t0 + 100);
    recordResolverShadowTelemetry({
      coordinate: "4-26-A-G",
      inputCategory: "snv",
      assembly: "GRCh38",
      rung: "local",
      verdict: "agree",
      durationMs: 14,
      createdAt: t0 - 200,
    });
    recordCoreStageTelemetry({
      locusSpeculation: "none",
      totalMs: 105,
      loopBlockedMs: 1,
      createdAt: t0 - 200,
      stages: [stageEntry(105)],
    });
    flushObservabilityTelemetry();

    const shadowAfterOneOverflow = readRows("resolver_shadow_telemetry");
    const stageAfterOneOverflow = readRows("core_stage_telemetry");
    expect(shadowAfterOneOverflow.map(r => r.id)).toEqual([10, 25, 26]);
    expect(stageAfterOneOverflow.map(r => r.id)).toEqual([7, 40, 99, 100]);
    expect(getResolverShadowTelemetrySummary().persisted.dbRows).toBe(3);
    expect(getCoreTelemetrySummary().persistedRows).toBe(4);

    expect(capCalls).toEqual([
      {
        sql: "DELETE FROM resolver_shadow_telemetry WHERE id <= (SELECT id FROM resolver_shadow_telemetry ORDER BY id ASC LIMIT 1 OFFSET ?)",
        args: [0],
      },
      {
        sql: "DELETE FROM core_stage_telemetry WHERE id <= (SELECT id FROM core_stage_telemetry ORDER BY id ASC LIMIT 1 OFFSET ?)",
        args: [0],
      },
    ]);

    // Verify SQLite uses a forward PK scan for the cutoff subquery without temp B-tree sorting.
    const planDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      for (const call of capCalls) {
        const plan = planDb.prepare(`EXPLAIN QUERY PLAN ${call.sql}`).all(call.args[0] as number) as Array<{
          detail: string;
        }>;
        const details = plan.map(step => step.detail);
        expect(details.some(d => d.includes("USING INTEGER PRIMARY KEY"))).toBe(true);
        expect(details.some(d => d.includes("SCALAR SUBQUERY"))).toBe(true);
        expect(details.some(d => /^SCAN (resolver_shadow_telemetry|core_stage_telemetry)\b/.test(d))).toBe(true);
        expect(details.some(d => d.includes("USE TEMP B-TREE"))).toBe(false);
      }
    } finally {
      planDb.close();
    }

    // Case 2: cnt === maxRows + K (K=3) with large ID gaps.
    // Shadow IDs before flush: [10, 25, 26, 200, 500]; flush adds id=501 -> cnt=6, maxRows=3, overflowOffset=2 (deletes 10, 25, 26).
    // Stage IDs before flush: [7, 40, 99, 100, 300, 700]; flush adds id=701 -> cnt=7, maxRows=4, overflowOffset=2 (deletes 7, 40, 99).
    insertGappedRows("resolver_shadow_telemetry", [
      { id: 200, createdAt: t0 - 150, durationMs: 15 },
      { id: 500, createdAt: t0 - 100, durationMs: 16 },
    ]);
    insertGappedRows("core_stage_telemetry", [
      { id: 300, createdAt: t0 - 150, durationMs: 106 },
      { id: 700, createdAt: t0 - 100, durationMs: 107 },
    ]);

    capCalls.length = 0;
    vi.setSystemTime(t0 + 200);
    recordResolverShadowTelemetry({
      coordinate: "4-501-A-G",
      inputCategory: "snv",
      assembly: "GRCh38",
      rung: "local",
      verdict: "agree",
      durationMs: 17,
      createdAt: t0 - 50,
    });
    recordCoreStageTelemetry({
      locusSpeculation: "none",
      totalMs: 108,
      loopBlockedMs: 1,
      createdAt: t0 - 50,
      stages: [stageEntry(108)],
    });
    flushObservabilityTelemetry();

    expect(readRows("resolver_shadow_telemetry").map(r => r.id)).toEqual([200, 500, 501]);
    expect(readRows("core_stage_telemetry").map(r => r.id)).toEqual([100, 300, 700, 701]);
    expect(capCalls).toEqual([
      {
        sql: "DELETE FROM resolver_shadow_telemetry WHERE id <= (SELECT id FROM resolver_shadow_telemetry ORDER BY id ASC LIMIT 1 OFFSET ?)",
        args: [2],
      },
      {
        sql: "DELETE FROM core_stage_telemetry WHERE id <= (SELECT id FROM core_stage_telemetry ORDER BY id ASC LIMIT 1 OFFSET ?)",
        args: [2],
      },
    ]);

    // Steady-state expiry tracking stays exact: the oldest surviving row is at t0 - 150 (shadow) / t0 - 200 (stage).
    // Advancing to t0 + 59_801 expires stage id=100 (created_at = t0 - 200) while keeping all 3 shadow rows (oldest t0 - 150).
    vi.setSystemTime(t0 + 59_801);
    capCalls.length = 0;
    executedSql.length = 0;
    recordResolverShadowTelemetry({
      coordinate: "4-502-A-G",
      inputCategory: "snv",
      assembly: "GRCh38",
      rung: "local",
      verdict: "agree",
      durationMs: 18,
      createdAt: t0 + 59_800,
    });
    recordCoreStageTelemetry({
      locusSpeculation: "none",
      totalMs: 109,
      loopBlockedMs: 1,
      createdAt: t0 + 59_800,
      stages: [stageEntry(109)],
    });
    flushObservabilityTelemetry();

    expect(readRows("resolver_shadow_telemetry").map(r => r.id)).toEqual([500, 501, 502]);
    expect(readRows("core_stage_telemetry").map(r => r.id)).toEqual([300, 700, 701, 702]);
    // Stage expired id=100 by age (cnt drops to 4 <= maxRows=4), so only shadow hits the cap cutoff (overflowOffset=0).
    expect(capCalls).toEqual([
      {
        sql: "DELETE FROM resolver_shadow_telemetry WHERE id <= (SELECT id FROM resolver_shadow_telemetry ORDER BY id ASC LIMIT 1 OFFSET ?)",
        args: [0],
      },
    ]);

    // Next flush after pruning stays throttled when under maxRows after an age-based window or with no new overflow.
    // Re-prime with maxRows=10 and fresh rows to confirm steady-state throttling still holds.
    vi.setSystemTime(t0 + 60_000);
    resetObservabilityTelemetryForTests(path.join(tempDir, "throttle-after-asc.sqlite"), {
      maxShadowRows: 4,
      maxCoreStageRows: 4,
      maxAgeMs: 60_000,
    });
    recordLocal("5-1-A-G");
    recordLocal("5-2-A-G");
    recordRun(10);
    recordRun(20);
    flushObservabilityTelemetry();

    // Push both to maxRows + 1 = 5 -> triggers ASC cap delete (overflowOffset = 0).
    capCalls.length = 0;
    recordLocal("5-3-A-G");
    recordLocal("5-4-A-G");
    recordLocal("5-5-A-G");
    recordRun(30);
    recordRun(40);
    recordRun(50);
    flushObservabilityTelemetry();
    expect(capCalls).toEqual([
      {
        sql: "DELETE FROM resolver_shadow_telemetry WHERE id <= (SELECT id FROM resolver_shadow_telemetry ORDER BY id ASC LIMIT 1 OFFSET ?)",
        args: [0],
      },
      {
        sql: "DELETE FROM core_stage_telemetry WHERE id <= (SELECT id FROM core_stage_telemetry ORDER BY id ASC LIMIT 1 OFFSET ?)",
        args: [0],
      },
    ]);

    // Reset with room under maxRows to verify steady-state flush skips pruneTable entirely.
    resetObservabilityTelemetryForTests(path.join(tempDir, "throttle-headroom.sqlite"), {
      maxShadowRows: 10,
      maxCoreStageRows: 10,
      maxAgeMs: 60_000,
    });
    recordLocal("6-1-A-G");
    recordRun(10);
    flushObservabilityTelemetry();

    executedSql.length = 0;
    capCalls.length = 0;
    recordLocal("6-2-A-G");
    recordRun(20);
    flushObservabilityTelemetry();
    expect(executedSql.some(sql => sql.includes("SELECT COUNT(*)"))).toBe(false);
    expect(capCalls).toHaveLength(0);
  });
});
