import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import Piscina from "piscina";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  computeGeneNumbering,
  readAndAggregateLandscapeRows,
  readLandscapeRows,
} from "../services/prediction/dbnsfp-reader-core.ts";
import { aggregateLandscape } from "../services/prediction/landscape-aggregate.ts";
import {
  closeSqliteDb,
  executeGetExternalCache,
  executeGetVariantAnalysis,
  executeListRecentAnalyses,
  executeSaveExternalCache,
  executeSaveVariantAnalysis,
  getOrCreateSqliteDb,
} from "../services/infra/analysis-db-core.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const dbnsfpWorkerTs = path.join(here, "dbnsfp-reader-worker.ts");
const analysisWorkerTs = path.join(here, "analysis-db-worker.ts");

function seedDbnsfpFixture(dbPath: string, extraAmScore = 0.91): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE build_meta (key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO build_meta (key, value) VALUES ('transcript_policy', 'mane-or-canonical');
      CREATE TABLE variant_scores (
        gene TEXT NOT NULL,
        chr TEXT,
        pos_genomic INTEGER,
        pos INTEGER NOT NULL,
        ref TEXT,
        alt TEXT,
        aaref TEXT,
        aaalt TEXT,
        aa_change TEXT,
        transcript TEXT,
        transcript_basis TEXT,
        revel REAL,
        alphamissense REAL,
        gerp REAL,
        phylop REAL
      );
      CREATE INDEX idx_variant_scores_gene_pos_ref_alt ON variant_scores(gene, pos, ref, alt);
    `);
    const ins = db.prepare(`
      INSERT INTO variant_scores
      (gene, chr, pos_genomic, pos, ref, alt, aaref, aaalt, aa_change, transcript, transcript_basis, revel, alphamissense, gerp, phylop)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    ins.run("PAH", "12", 102851561, 408, "C", "T", "R", "W", "p.Arg408Trp", "ENST00000553106", "mane", 0.94, extraAmScore, 4.8, 7.2);
    ins.run("PAH", "12", 102851562, 408, "G", "A", "R", "Q", "p.Arg408Gln", "ENST00000553106", "mane", 0.88, 0.85, 4.8, 7.1);
    ins.run("PAH", "12", 102851590, 403, "C", "T", "A", "V", "p.Ala403Val", "ENST00000553106", "mane", 0.12, 0.08, 0.5, 0.3);
  } finally {
    db.close();
  }
}

describe("Piscina worker threads vs inline core differential parity", () => {
  let tmpDir: string;
  let dbnsfpPool: Piscina;
  let analysisPool: Piscina;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mse-worker-diff-"));
    // Force .ts worker source files via tsx so tests never compare against a stale dist/*.cjs bundle.
    dbnsfpPool = new Piscina({
      filename: dbnsfpWorkerTs,
      minThreads: 1,
      maxThreads: 1,
      execArgv: ["--import", "tsx"],
    });
    analysisPool = new Piscina({
      filename: analysisWorkerTs,
      minThreads: 1,
      maxThreads: 1,
      execArgv: ["--import", "tsx"],
    });
  });

  afterAll(async () => {
    await dbnsfpPool.destroy();
    await analysisPool.destroy();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("matches inline dbnsfp-reader-core outputs across thread boundaries and reopens on signature change", async () => {
    const storePath = path.join(tmpDir, "dbnsfp-fixture.sqlite");
    seedDbnsfpFixture(storePath, 0.91);
    const sig1 = `${fs.statSync(storePath).size}:v1`;

    const inlineDb1 = new DatabaseSync(storePath, { open: true, readOnly: true });
    let inlineNum: ReturnType<typeof computeGeneNumbering>;
    let inlineRaw: ReturnType<typeof readLandscapeRows>;
    try {
      inlineNum = computeGeneNumbering(inlineDb1, "PAH");
      inlineRaw = readLandscapeRows(inlineDb1, "PAH", undefined, undefined, inlineNum, () => "mane-or-canonical");
    } finally {
      inlineDb1.close();
    }

    const workerNum = await dbnsfpPool.run({ dbPath: storePath, signature: sig1, gene: "PAH" }, { name: "workerGeneNumbering" });
    expect(workerNum).toEqual(inlineNum);

    const workerRaw = await dbnsfpPool.run(
      { dbPath: storePath, signature: sig1, gene: "PAH", numbering: workerNum },
      { name: "workerLandscape" }
    );
    expect(workerRaw).toEqual(inlineRaw);

    // Aggregated mode elides raw 265k-row candidates across structured clone while matching inline aggregateLandscape.
    const inlineAgg = aggregateLandscape(inlineRaw!.candidates, {
      start: 400,
      end: 410,
      sequence: null,
      choice: { transcript: inlineRaw!.transcript, basis: inlineRaw!.transcriptBasis },
    });
    const workerAgg = await dbnsfpPool.run(
      {
        dbPath: storePath,
        signature: sig1,
        gene: "PAH",
        numbering: null,
        aggregate: { start: 400, end: 410, sequence: null },
      },
      { name: "workerLandscape" }
    );
    expect(workerAgg.candidates).toEqual([]);
    expect(workerAgg.aggregated).toEqual(inlineAgg);

    // Update store contents in-place (Windows forbids unlinking an open SQLite file) and rotate signature:
    // worker must close its cached read-only handle and reopen to observe the updated score (0.99).
    const writer = new DatabaseSync(storePath);
    try {
      writer.prepare("UPDATE variant_scores SET alphamissense = 0.99 WHERE aa_change = 'p.Arg408Trp'").run();
    } finally {
      writer.close();
    }
    const sig2 = `${fs.statSync(storePath).size}:v2`;
    const workerReopened = await dbnsfpPool.run(
      { dbPath: storePath, signature: sig2, gene: "PAH", startPos: 408, endPos: 408, numbering: workerNum },
      { name: "workerLandscape" }
    );
    const r408w = workerReopened.candidates.find((c: any) => c.aaalt === "W");
    expect(r408w.readings[0].am).toBe(0.99);
  });

  it("matches fused inline aggregation across minus-strand ties, mixed null transcripts, narrow windows, and invalid bounds", async () => {
    const edgePath = path.join(tmpDir, "dbnsfp-edge.sqlite");
    seedDbnsfpFixture(edgePath, 0.91);
    const writer = new DatabaseSync(edgePath);
    try {
      const ins = writer.prepare(`
        INSERT INTO variant_scores
        (gene, chr, pos_genomic, pos, ref, alt, aaref, aaalt, aa_change, transcript, transcript_basis, revel, alphamissense, gerp, phylop)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      // Minus-strand duplicate substitution at pos 405 (ref G arrives before C in rowid order; index order keeps C -> am 0.15).
      ins.run("PAH", "12", 102851570, 405, "G", "A", "R", "Q", "p.Arg405Gln", "ENST00000553106", "mane", 0.25, 0.95, 2.0, 3.0);
      ins.run("PAH", "12", 102851571, 405, "C", "A", "R", "Q", "p.Arg405Gln", "ENST00000553106", "mane", 0.12, 0.15, 2.0, 3.0);
      // Mixed (null, null) transcript row must be excluded once sibling rows establish ENST00000553106.
      ins.run("PAH", "12", 102851572, 405, "T", "G", "R", "G", "p.Arg405Gly", null, null, 0.77, 0.88, 2.0, 3.0);
    } finally {
      writer.close();
    }
    const sig = `${fs.statSync(edgePath).size}:edge1`;
    const inlineDb = new DatabaseSync(edgePath, { open: true, readOnly: true });
    try {
      const policy = () => "mane-or-canonical";
      const inlineRaw = readLandscapeRows(inlineDb, "PAH", undefined, undefined, null, policy)!;
      const narrowOpts = { start: 403, end: 408, sequence: null };
      const inlineFused = readAndAggregateLandscapeRows(inlineDb, "PAH", undefined, undefined, null, policy, narrowOpts)!;
      const inlineAgg = aggregateLandscape(inlineRaw.candidates, {
        ...narrowOpts,
        choice: { transcript: inlineRaw.transcript, basis: inlineRaw.transcriptBasis },
      });

      const workerAgg = await dbnsfpPool.run(
        { dbPath: edgePath, signature: sig, gene: "PAH", numbering: null, aggregate: narrowOpts },
        { name: "workerLandscape" }
      );
      expect(workerAgg).toStrictEqual(inlineFused);
      expect(workerAgg).toStrictEqual({ ...inlineRaw, candidates: [], aggregated: inlineAgg });
      expect(workerAgg.aggregated.positions.find((p: any) => p.residx === 405)?.substitutions).toStrictEqual([
        { alt: "Q", am: 0.15, revel: 0.25, revelSnvs: [0.12, 0.25] },
      ]);

      const invalidOpts = { start: 410, end: 400, sequence: null };
      const inlineInvalid = readAndAggregateLandscapeRows(inlineDb, "PAH", undefined, undefined, null, policy, invalidOpts)!;
      const workerInvalid = await dbnsfpPool.run(
        { dbPath: edgePath, signature: sig, gene: "PAH", numbering: null, aggregate: invalidOpts },
        { name: "workerLandscape" }
      );
      expect(workerInvalid).toStrictEqual(inlineInvalid);
      expect(workerInvalid.aggregated).toStrictEqual({ positions: [], qualityFlags: [] });
    } finally {
      inlineDb.close();
    }
  });

  it("matches inline analysis-db-core persistence and external cache semantics across Piscina structured clone", async () => {
    const workerDbPath = path.join(tmpDir, "worker-analyses.sqlite");
    const inlineDbPath = path.join(tmpDir, "inline-analyses.sqlite");

    const sampleParams = {
      gene: "PAH",
      variant: "p.Arg408Trp",
      uniprotId: "P00439",
      pos: 408,
      wildType: "R",
      mutant: "W",
      acmgWeighting: "standard",
      acmgVerdict: "Pathogenic",
      payload: { metadata: { gene: "PAH", variant: "p.Arg408Trp" }, conservationData: { revel: 0.94 } },
      modelVersions: { pipeline: "2026.12" },
    };

    try {
      const workerSaved = await analysisPool.run(
        { dbPath: workerDbPath, params: sampleParams },
        { name: "workerSaveVariantAnalysis" }
      );
      const inlineDb = getOrCreateSqliteDb(inlineDbPath);
      const inlineSaved = executeSaveVariantAnalysis(inlineDb, sampleParams);

      // The worker sends back the id and dates only; the main thread rebuilds the row.
      expect({ ...workerSaved, createdAt: "T", updatedAt: "T" }).toEqual({
        id: inlineSaved.id,
        createdAt: "T",
        updatedAt: "T",
      });

      const workerRead = await analysisPool.run(
        { dbPath: workerDbPath, gene: "PAH", variant: "p.Arg408Trp", acmgWeighting: "standard" },
        { name: "workerGetVariantAnalysis" }
      );
      const inlineRead = executeGetVariantAnalysis(inlineDb, "PAH", "p.Arg408Trp", "standard");
      expect(workerRead?.payload).toEqual(inlineRead?.payload);

      const workerList = await analysisPool.run(
        { dbPath: workerDbPath, limit: 10, offset: 0, includePayload: false },
        { name: "workerListRecentAnalyses" }
      );
      const inlineList = executeListRecentAnalyses(inlineDb, 10, 0, false);
      expect(workerList.map((r: any) => r.variant)).toEqual(inlineList.map((r) => r.variant));
      expect("payload" in workerList[0]).toBe(false);

      // External cache round-trip parity.
      await analysisPool.run(
        {
          dbPath: workerDbPath,
          cacheKey: "uniprot:P00439",
          data: { length: 452 },
          source: "uniprot",
          ttlSeconds: 3600,
          etag: 'W/"123"',
        },
        { name: "workerSaveExternalCache" }
      );
      executeSaveExternalCache(inlineDb, "uniprot:P00439", { length: 452 }, "uniprot", 3600, 'W/"123"');

      const workerCache = await analysisPool.run(
        { dbPath: workerDbPath, cacheKey: "uniprot:P00439" },
        { name: "workerGetExternalCache" }
      );
      const inlineCache = executeGetExternalCache(inlineDb, "uniprot:P00439");
      expect(workerCache?.data).toEqual(inlineCache?.data);
      expect(workerCache?.etag).toBe(inlineCache?.etag);
    } finally {
      closeSqliteDb(inlineDbPath);
      closeSqliteDb(workerDbPath);
    }
  });
});
