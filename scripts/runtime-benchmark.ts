import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { AnalysisDatabase } from "../server/services/infra/analysis-db.ts";
import { SQLiteQueue } from "../server/services/infra/biophysical-queue.ts";
import { computeStructureSasa } from "../server/services/structure/shrake-rupley.ts";
import { executeSasaAll } from "../server/services/structure/sasa-runner.ts";
import {
  createSequencePositionMapper,
  mapPositionAcrossSequences,
} from "../server/services/translation/isoform-remap.ts";
import { SPATIAL_DEFAULTS, spatialClustering } from "../src/shared/spatialClustering.ts";

interface BenchmarkEntry {
  name: string;
  category: string;
  iterations: number;
  totalMs: number;
  meanMs: number;
  opsPerSec: number;
  speedupVsBaseline?: number;
  notes: string;
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AA_ALPHABET = "ACDEFGHIKLMNPQRSTVWY";

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function makeEntry(
  name: string,
  category: string,
  iterations: number,
  totalMs: number,
  notes: string,
  baselineMeanMs?: number
): BenchmarkEntry {
  const meanMs = totalMs / Math.max(1, iterations);
  const opsPerSec = meanMs > 0 ? 1000 / meanMs : 0;
  return {
    name,
    category,
    iterations,
    totalMs: round2(totalMs),
    meanMs: round4(meanMs),
    opsPerSec: round2(opsPerSec),
    ...(baselineMeanMs !== undefined && meanMs > 0
      ? { speedupVsBaseline: round2(baselineMeanMs / meanMs) }
      : {}),
    notes,
  };
}

function buildDeterministicSequence(length: number, seedInit = 1337): string {
  let state = seedInit >>> 0;
  const chars: string[] = [];
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    chars.push(AA_ALPHABET[state % AA_ALPHABET.length]);
  }
  return chars.join("");
}

async function runSasaBenchmarks(sod1Pdb: string): Promise<BenchmarkEntry[]> {
  const coldRuns = 5;
  // Warm JS JIT once before timing.
  const warmup = computeStructureSasa(sod1Pdb);
  if ("error" in warmup) {
    throw new Error(`SOD1 SASA warmup failed: ${warmup.error}`);
  }

  const coldStart = performance.now();
  for (let i = 0; i < coldRuns; i++) {
    const out = computeStructureSasa(sod1Pdb);
    if ("error" in out) throw new Error(out.error);
  }
  const coldTotalMs = performance.now() - coldStart;

  const firstCache = await executeSasaAll(sod1Pdb, "A");
  if (firstCache.status !== "success") {
    throw new Error(`executeSasaAll warmup failed: ${firstCache.message}`);
  }
  const warmRuns = 100;
  const warmStart = performance.now();
  for (let i = 0; i < warmRuns; i++) {
    const cached = await executeSasaAll(sod1Pdb, "A");
    if (cached.status !== "success") throw new Error(cached.message);
  }
  const warmTotalMs = performance.now() - warmStart;

  const residueCount = warmup.byChain.get("A")?.length ?? firstCache.residues.length;
  return [
    makeEntry(
      "sasa_shrake_rupley_cold_ts",
      "structure",
      coldRuns,
      coldTotalMs,
      `In-process TS Shrake-Rupley on SOD1 (${residueCount} aa, ${warmup.atomCount} atoms, no Python subprocess)`
    ),
    makeEntry(
      "sasa_sha256_cache_hit",
      "structure",
      warmRuns,
      warmTotalMs,
      "executeSasaAll SHA-256 LRU cache hit for entire chain",
      coldTotalMs / coldRuns
    ),
  ];
}

function runIsoformBenchmarks(): BenchmarkEntry[] {
  const canonicalSeq = buildDeterministicSequence(1500, 4242);
  // Alternate N-terminal exon (both prefix and canonical head differ) puts residues 50..1450
  // on the non-pure-indel path so interior 51-mer k-mer anchoring runs.
  const altNterm = buildDeterministicSequence(22, 9999);
  const basisSeq = `${altNterm}${canonicalSeq.slice(15)}`;
  const positions: number[] = [];
  for (let p = 50; p <= 1450; p += 7) {
    positions.push(p);
  }

  // Baseline: unindexed stateless per-position scan.
  const baseStart = performance.now();
  let mappedBase = 0;
  for (const position of positions) {
    const out = mapPositionAcrossSequences({
      position,
      basisSequence: basisSeq,
      canonicalSequence: canonicalSeq,
    });
    if (out.status === "mapped") mappedBase++;
  }
  const baseMs = performance.now() - baseStart;

  // Optimized: shared mapper reusing affix check + lazy O(L) 51-mer index.
  const optStart = performance.now();
  const mapper = createSequencePositionMapper(basisSeq, canonicalSeq);
  let mappedOpt = 0;
  for (const pos of positions) {
    if (mapper(pos).status === "mapped") mappedOpt++;
  }
  const optMs = performance.now() - optStart;

  if (mappedBase === 0 || mappedBase !== mappedOpt) {
    throw new Error(`Isoform mapper count mismatch: ${mappedBase} !== ${mappedOpt}`);
  }

  return [
    makeEntry(
      "isoform_remap_batch_200",
      "translation",
      1,
      optMs,
      `${positions.length} interior+affix queries (${mappedOpt} mapped) on 1,500-aa sequence via O(L) k-mer index`,
      baseMs
    ),
  ];
}

function runSpatialClusteringBenchmark(): BenchmarkEntry[] {
  const n = 600;
  const residues: number[] = [];
  const coords = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) {
    residues.push(i + 1);
    const angle = i * 0.25;
    coords[i * 3] = Math.cos(angle) * 14 + (i % 17) * 0.6;
    coords[i * 3 + 1] = Math.sin(angle) * 14 + (i % 13) * 0.5;
    coords[i * 3 + 2] = i * 0.45;
  }
  const pathogenic: number[] = [];
  for (let i = 20; i < 600; i += 10) pathogenic.push(residues[i]);
  const neutral: number[] = [];
  for (let i = 5; i < 600; i += 5) neutral.push(residues[i]);

  const start = performance.now();
  const result = spatialClustering({
    residues,
    coords,
    pathogenic,
    neutral,
    permutations: SPATIAL_DEFAULTS.permutations,
    steps: SPATIAL_DEFAULTS.steps,
    seed: SPATIAL_DEFAULTS.seed,
  });
  const totalMs = performance.now() - start;
  if (!result) {
    throw new Error("Spatial clustering returned null for 600-residue benchmark input");
  }

  return [
    makeEntry(
      "spatial_clustering_600aa_2000perm",
      "hotspots",
      1,
      totalMs,
      `600 residues, ${SPATIAL_DEFAULTS.permutations} permutations, ${SPATIAL_DEFAULTS.steps} grid steps`
    ),
  ];
}

async function runSqliteAndQueueBenchmarks(sod1Pdb: string): Promise<BenchmarkEntry[]> {
  AnalysisDatabase.resetInstance(":memory:");
  try {
    const db = AnalysisDatabase.getInstance(":memory:");
    for (let i = 0; i < 50; i++) {
      db.saveVariantAnalysis({
        gene: "TP53",
        variant: `R${100 + i}W`,
        uniprotId: "P04637",
        pos: 100 + i,
        wildType: "R",
        mutant: "W",
        acmgWeighting: "standard",
        acmgVerdict: "Pathogenic",
        payload: { summary: `TP53 R${100 + i}W`, scores: { revel: 0.91 } },
      });
    }

    const reads = 500;
    const readStart = performance.now();
    for (let i = 0; i < reads; i++) {
      const hit = await db.getVariantAnalysisAsync("TP53", `R${100 + (i % 50)}W`, "standard");
      if (!hit) throw new Error("Expected seeded TP53 analysis row");
    }
    const readTotalMs = performance.now() - readStart;

    const queue = new SQLiteQueue(":memory:", 1, async () => ({}), true);
    try {
      const largeWtPdb = sod1Pdb.repeat(16);
      await queue.addJob("bench-job-1", "foldx", {
        wtPdb: largeWtPdb,
        mutation: "RA100W",
        phase: "modelling",
        remoteJobs: { thermompnnStatus: "done", thermompnnVal: 1.42 },
      });

      const pollIterations = 100;
      const fullStart = performance.now();
      for (let i = 0; i < pollIterations; i++) {
        const job = await queue.getJob("bench-job-1");
        if (!job) throw new Error("Missing bench-job-1");
      }
      const fullTotalMs = performance.now() - fullStart;

      const snapStart = performance.now();
      for (let i = 0; i < pollIterations; i++) {
        const snap = queue.getJobPollSnapshot("bench-job-1");
        if (!snap) throw new Error("Missing bench-job-1 snapshot");
      }
      const snapTotalMs = performance.now() - snapStart;

      return [
        makeEntry(
          "analysis_db_point_reads_500",
          "sqlite",
          reads,
          readTotalMs,
          "Direct WAL statement-cached point reads via getVariantAnalysisAsync"
        ),
        makeEntry(
          "queue_poll_snapshot_vs_full_1500kb",
          "queue",
          pollIterations,
          snapTotalMs,
          `getJobPollSnapshot (poll_meta) vs 1x getJob on ${(largeWtPdb.length / 1024).toFixed(0)} KB wtPdb`,
          fullTotalMs / pollIterations
        ),
      ];
    } finally {
      await queue.drainAndShutdown(0);
    }
  } finally {
    AnalysisDatabase.closeInstance();
  }
}

async function main(): Promise<void> {
  const jsonOutput = process.argv.includes("--json");
  const pdbPath = path.join(REPO_ROOT, "tools", "structure-focus", "sod1-afdb.pdb");
  const sod1Pdb = fs.readFileSync(pdbPath, "utf8");

  const origLog = console.log;
  if (jsonOutput) {
    // Keep stdout clean valid JSON for automated agents / CI pipelines.
    console.log = () => {};
  }
  let results: BenchmarkEntry[];
  try {
    results = [
      ...(await runSasaBenchmarks(sod1Pdb)),
      ...runIsoformBenchmarks(),
      ...runSpatialClusteringBenchmark(),
      ...(await runSqliteAndQueueBenchmarks(sod1Pdb)),
    ];
  } finally {
    console.log = origLog;
  }

  const report = {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    benchmarks: results,
  };

  if (jsonOutput) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  console.log(`\nRuntime Pipeline Benchmark (${report.platform}/${report.arch}, Node ${report.nodeVersion})\n`);
  for (const row of results) {
    const speedup = row.speedupVsBaseline !== undefined ? ` | ${row.speedupVsBaseline}x vs baseline` : "";
    console.log(
      `  [${row.category}] ${row.name}: ${row.meanMs.toFixed(4)} ms/op (${row.totalMs.toFixed(2)} ms total, ${row.opsPerSec.toFixed(1)} ops/s${speedup}) — ${row.notes}`
    );
  }
  console.log("");
}

await main();
