import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createHash } from "crypto";
import { DatabaseSync } from "node:sqlite";
import {
  lookupPrecomputedRaspScore,
  closeRaspResources,
  initializeRaspDatabase,
  hasLoaderVerifiedRaspIndex,
  runRaspLocal,
  enrichBiophysicalResult,
  RASP_STORE_UNAVAILABLE_REASON,
  submitThermoMpnnJob,
  clearEnergyModelCaches,
  inspectRaspIndexFile,
} from "./energy-models.ts";
import { buildRaspSqliteDatabase } from "./build-rasp-sqlite.ts";

const workerTestHooks = vi.hoisted(() => ({
  beforeConstruct: null as ((filename: string | URL, options?: import("node:worker_threads").WorkerOptions) => void) | null,
  afterConstruct: null as ((worker: import("node:worker_threads").Worker) => void) | null,
}));

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  class HookableWorker extends actual.Worker {
    constructor(filename: string | URL, options?: import("node:worker_threads").WorkerOptions) {
      workerTestHooks.beforeConstruct?.(filename, options);
      super(filename, options);
      workerTestHooks.afterConstruct?.(this);
    }
  }
  return {
    ...actual,
    Worker: HookableWorker,
  };
});

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * WHAT THE CLIENT ACTUALLY RECEIVES FROM THE FOLDX LEG
 * ─────────────────────────────────────────────────────────────────────────────
 * `enrichBiophysicalResult` rebuilds `energetics` from a whitelist, and BOTH client paths go through
 * it (the poll route on completion, the generation route on a cache hit). A field the runner produces
 * and this builder omits does not exist as far as every surface is concerned — which is exactly what
 * happened to the repair disclosure and to the ensemble spread: they were written, shipped to the
 * server, and silently dropped, so the row that explains the ΔΔG's footing could never appear.
 *
 * These assertions are about the WIRE, not about the runner: they are the half that makes the
 * runner's `foldxRepairSkipped`/`foldxRepairCached`/`foldxSd` mean anything to a reader.
 */
describe("enrichBiophysicalResult — FoldX disclosure survives the response builder", () => {
  const baseFoldx = {
    pdb: "MUTANT_PDB",
    ddG: 1.2,
    status: "success" as const,
    foldedResidueIndex: 489,
  };

  it("carries the ensemble mean, spread and seed", () => {
    const out = enrichBiophysicalResult(
      { ...baseFoldx, energetics: { foldxMean: 1.2, foldxSd: 0.31, seed: 12345 } },
      null,
      null,
      489
    );
    expect(out.energetics.foldxMean).toBe(1.2);
    expect(out.energetics.foldxSd, "the spread the UI prints as ± must reach the UI").toBe(0.31);
    expect(out.energetics.seed).toBe(12345);
  });

  it("carries a skipped repair and the reason it was skipped", () => {
    const out = enrichBiophysicalResult(
      {
        ...baseFoldx,
        energetics: { foldxMean: 1.2, foldxRepairFailed: false, foldxRepairSkipped: true, foldxRepairSkippedReason: "large-structure" },
      },
      null,
      null,
      489
    );
    expect(out.energetics.foldxRepairSkipped).toBe(true);
    expect(out.energetics.foldxRepairSkippedReason).toBe("large-structure");
    // A skipped repair is NOT an exclusion: the consensus counts these values, and saying otherwise
    // on the row would misstate the arithmetic.
    expect(out.energetics.foldxRepairFailed).toBe(false);
  });

  it("carries reuse of a cached repair", () => {
    const out = enrichBiophysicalResult(
      { ...baseFoldx, energetics: { foldxMean: 1.2, foldxRepairCached: true } },
      null,
      null,
      489
    );
    expect(out.energetics.foldxRepairCached).toBe(true);
    // A reused repair is a repair: it must not be reported as skipped or failed.
    expect(out.energetics.foldxRepairSkipped).toBe(false);
    expect(out.energetics.foldxRepairFailed).toBe(false);
  });

  it("omits the reason and the reuse flag when they do not apply", () => {
    const out = enrichBiophysicalResult(
      { ...baseFoldx, energetics: { foldxMean: 1.2 } },
      null,
      null,
      489
    );
    expect(out.energetics.foldxRepairSkipped).toBe(false);
    expect(out.energetics.foldxRepairSkippedReason).toBeUndefined();
    expect(out.energetics.foldxRepairCached).toBeUndefined();
  });
});

describe("RaSP SQLite Database & Lookups Unit Tests", () => {
  // These resolve to the OS temp directory under test (setup.ts sets RASP_CSV_PATH /
  // RASP_SQLITE_PATH). They previously pointed at the repository, so this suite overwrote the
  // real 414 MB data/df_rasp_gnomad_clinvar.csv with the fixture below and restored it only in
  // afterAll — an interrupt or OOM destroyed it permanently.
  const dataDir = path.dirname(process.env.RASP_CSV_PATH ?? path.join(process.cwd(), "data", "x"));
  const tempCsvPath = process.env.RASP_CSV_PATH ?? path.join(dataDir, "df_rasp_gnomad_clinvar.csv");
  const tempSqlitePath = process.env.RASP_SQLITE_PATH ?? path.join(dataDir, "df_rasp_gnomad_clinvar.sqlite");

  let originalCsvExists = false;
  let originalSqliteExists = false;
  let originalCsvContent: Buffer | null = null;
  let originalSqliteContent: Buffer | null = null;

  beforeAll(async () => {
    closeRaspResources();

    if (fs.existsSync(tempCsvPath)) {
      originalCsvExists = true;
      originalCsvContent = fs.readFileSync(tempCsvPath);
    }
    if (fs.existsSync(tempSqlitePath)) {
      originalSqliteExists = true;
      originalSqliteContent = fs.readFileSync(tempSqlitePath);
    }

    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }

    // Write a mock CSV database
    const mockCsvContent = [
      "uniprot_id,pdb_chain,pdb,chain_id,variant,RaSP;score_ml,clinvar;Clinvar_signifiance,gnomad;AF",
      "P00439,X,X,X,R408H,1.45,Pathogenic,0.0001",
      "P00439,X,X,X,D12E,-0.32,Benign,0.05",
      "P01112,X,X,X,G12V,2.54,Pathogenic,0.00001",
      "P01112,X,X,X,Q61H,0.98,Likely pathogenic,0.00002",
      "P02340,X,X,X,V150F,3.12,Uncertain_significance,0.001"
    ].join("\n") + "\n";

    fs.writeFileSync(tempCsvPath, mockCsvContent);

    // Build SQLite database from mock CSV
    await buildRaspSqliteDatabase(tempCsvPath, tempSqlitePath);
    closeRaspResources();
  });

  afterAll(() => {
    closeRaspResources();

    const safeWrite = (filePath: string, content: Buffer) => {
      try {
        fs.writeFileSync(filePath, content);
      } catch (e) {
        console.warn(`[Test Cleanup] Failed to restore ${filePath}:`, e);
      }
    };

    const safeUnlink = (filePath: string) => {
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch (e) {
        console.warn(`[Test Cleanup] Failed to unlink ${filePath}:`, e);
      }
    };

    if (originalCsvExists && originalCsvContent) {
      safeWrite(tempCsvPath, originalCsvContent);
    } else {
      safeUnlink(tempCsvPath);
    }

    if (originalSqliteExists && originalSqliteContent) {
      safeWrite(tempSqlitePath, originalSqliteContent);
    } else {
      safeUnlink(tempSqlitePath);
    }
  });

  it("should successfully lookup score in SQLite database for first protein", async () => {
    const result = await lookupPrecomputedRaspScore("P00439", 408, "Arg", "His");
    expect(result.score).toBeCloseTo(1.45, 2);
  });

  it("should successfully lookup negative (destabilizing) score in SQLite database", async () => {
    const result = await lookupPrecomputedRaspScore("P00439", 12, "Asp", "Glu");
    expect(result.score).toBeCloseTo(-0.32, 2);
  });

  it("should successfully lookup score in SQLite database for middle protein", async () => {
    const result = await lookupPrecomputedRaspScore("P01112", 12, "Gly", "Val");
    expect(result.score).toBeCloseTo(2.54, 2);
  });

  it("should successfully lookup score in SQLite database for last protein", async () => {
    const result = await lookupPrecomputedRaspScore("P02340", 150, "Val", "Phe");
    expect(result.score).toBeCloseTo(3.12, 2);
  });

  it("should return null for missing position in existing protein", async () => {
    const result = await lookupPrecomputedRaspScore("P00439", 999, "Ala", "Gly");
    expect(result.score).toBeNull();
    expect(result.reason).toBe("Residue position is not present in the pre-computed database");
  });

  it("should return null for missing protein in SQLite database", async () => {
    const result = await lookupPrecomputedRaspScore("P53000", 50, "Cys", "Trp");
    expect(result.score).toBeNull();
    expect(result.reason).toBe("Residue position is not present in the pre-computed database");
  });

  it("should initialize database without error when SQLite exists", async () => {
    await expect(initializeRaspDatabase()).resolves.toBeUndefined();
  });
});

/**
 * Durability of the index verdict and of the lookup cache.
 *
 * The failure these guard against is the one the whole RaSP contract exists to prevent: an engine
 * that produced a usable answer is *silently* reported as having nothing, with nothing logged and
 * nothing failing. The loader used to latch a one-shot `checked` boolean, conflating "this file is
 * bad" (a fact about the file) with "there is no usable file" (a fact about the deployment, which
 * changes the moment somebody rebuilds) — so a boot with a truncated index left RaSP off for the
 * life of the process, even after a correct index was in place.
 */
describe("RaSP index durability", () => {
  const dataDir = path.dirname(process.env.RASP_CSV_PATH ?? path.join(process.cwd(), "data", "x"));
  const tempCsvPath = process.env.RASP_CSV_PATH ?? path.join(dataDir, "df_rasp_gnomad_clinvar.csv");
  const tempSqlitePath = process.env.RASP_SQLITE_PATH ?? path.join(dataDir, "df_rasp_gnomad_clinvar.sqlite");

  const FULL_CSV = [
    "uniprot_id,pdb_chain,pdb,chain_id,variant,RaSP;score_ml,clinvar;Clinvar_signifiance,gnomad;AF",
    "P00439,X,X,X,R408H,1.45,Pathogenic,0.0001",
    "P01112,X,X,X,G12V,2.54,Pathogenic,0.00001",
  ].join("\n") + "\n";

  /** Rebuilds the shared fixture index WITHOUT touching the loader's cached verdict. */
  async function rebuildFixture(): Promise<void> {
    fs.writeFileSync(tempCsvPath, FULL_CSV);
    await buildRaspSqliteDatabase(tempCsvPath, tempSqlitePath);
  }

  it("stops reporting a store failure once an index appears, with no restart or reset", async () => {
    closeRaspResources();
    if (fs.existsSync(tempSqlitePath)) fs.rmSync(tempSqlitePath);

    // A fresh deployment: the index is absent.
    const before = await lookupPrecomputedRaspScore("P00439", 408, "R", "H");
    expect(before.score).toBeNull();
    expect(before.reason).toBe(RASP_STORE_UNAVAILABLE_REASON);

    // The index arrives. Note: deliberately NO closeRaspResources() here — the point is that the
    // loader notices on its own, the way it must when someone runs `npm run migrate:rasp` against a
    // live server.
    await rebuildFixture();

    const after = await lookupPrecomputedRaspScore("P00439", 408, "R", "H");
    expect(after.score).toBeCloseTo(1.45, 2);
  });

  it("stops rejecting a truncated index once it has been rebuilt", async () => {
    closeRaspResources();
    await rebuildFixture();

    // Truncate the completeness record, which is what the loader verifies against.
    const { DatabaseSync } = await import("node:sqlite");
    const broken = new DatabaseSync(tempSqlitePath, { open: true });
    broken.exec("DROP TABLE rasp_index_meta");
    broken.close();

    const rejected = await lookupPrecomputedRaspScore("P00439", 408, "R", "H");
    expect(rejected.score).toBeNull();
    expect(rejected.reason).toBe(RASP_STORE_UNAVAILABLE_REASON);

    // Repair it — again with no reset, because a rebuild is exactly what the verdict must not
    // outlive. The old one-shot flag made this impossible without a process restart.
    closeRaspResources(); // release the handle so the replacement can be swapped in
    await rebuildFixture();

    const repaired = await lookupPrecomputedRaspScore("P00439", 408, "R", "H");
    expect(repaired.score).toBeCloseTo(1.45, 2);
  });

  it("does not memoise a store-unavailable miss", async () => {
    closeRaspResources();
    if (fs.existsSync(tempSqlitePath)) fs.rmSync(tempSqlitePath);

    // Through the CACHING entry point, while the store is unusable. This LRU has no TTL, so a
    // memoised store failure would keep RaSP (a weight-1.5 consensus engine) silent for the life of
    // the process even after the index was repaired.
    const miss = await runRaspLocal("", "", "X", 408, "R", "H", "P00439");
    expect(miss?.reason).toBe(RASP_STORE_UNAVAILABLE_REASON);

    await rebuildFixture();

    const hit = await runRaspLocal("", "", "X", 408, "R", "H", "P00439");
    expect(hit?.score).toBeCloseTo(1.45, 2);
  });

  it("still memoises a genuine coverage miss, which is a property of the variant", async () => {
    // The opposite policy, pinned so the fix above cannot be "solved" by disabling the cache.
    closeRaspResources();
    await rebuildFixture();

    const first = await runRaspLocal("", "", "X", 999, "A", "G", "P00439");
    expect(first?.score).toBeNull();
    expect(first?.reason).toContain("position");

    const second = await runRaspLocal("", "", "X", 999, "A", "G", "P00439");
    expect(second).toEqual(first);
  });
});

/**
 * Two RaSP sources in one index, and an index from before sources existed.
 *
 * The AlphaFold-proteome row must win over the experimental-set row: it is UniProt-numbered by
 * construction, whereas the authors note some experimental positions follow the structure's numbering.
 * And a v2 index (no `source` column) must keep working, or an upgrade would switch RaSP off in every
 * deployment that has not rebuilt.
 */
describe("RaSP sources", () => {
  const dataDir = path.dirname(process.env.RASP_CSV_PATH ?? path.join(process.cwd(), "data", "x"));
  const csvPath = process.env.RASP_CSV_PATH ?? path.join(dataDir, "df_rasp_gnomad_clinvar.csv");
  const sqlitePath = process.env.RASP_SQLITE_PATH ?? path.join(dataDir, "df_rasp_gnomad_clinvar.sqlite");
  const proteomeDir = path.join(dataDir, "rasp-proteome-test");
  const saved: Record<string, Buffer | null> = {};

  beforeAll(() => {
    closeRaspResources();
    for (const p of [csvPath, sqlitePath]) saved[p] = fs.existsSync(p) ? fs.readFileSync(p) : null;
    fs.mkdirSync(dataDir, { recursive: true });
  });

  afterAll(() => {
    closeRaspResources();
    for (const [p, content] of Object.entries(saved)) {
      try {
        if (content) fs.writeFileSync(p, content);
        else if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {}
    }
    fs.rmSync(proteomeDir, { recursive: true, force: true });
  });

  it("prefers the AlphaFold-proteome row and reports its source and the coverage", async () => {
    fs.writeFileSync(
      csvPath,
      "uniprot_id,pdb_chain,pdb,chain_id,variant,RaSP;score_ml,clinvar;Clinvar_signifiance,gnomad;AF\n" +
        "P00439,A,1pdb,A,R2W,1.45,,\nP01112,A,2pdb,A,G12V,2.54,,\n"
    );
    fs.mkdirSync(proteomeDir, { recursive: true });
    fs.writeFileSync(
      path.join(proteomeDir, "AF-P00439-F1-model_v2.txt"),
      "# --------------------\n#     sequence: MRAG\n# --------------------\n#\nvariant score_ml_fermi score_ml\nR2W 0.81 2.40\n"
    );
    await buildRaspSqliteDatabase(csvPath, sqlitePath, { proteomeDir });
    closeRaspResources();

    const { getRaspCoverage } = await import("./energy-models.ts");
    const both = await lookupPrecomputedRaspScore("P00439", 2, "R", "W");
    expect(both).toEqual({ score: 2.4, source: "alphafold" });
    const experimentalOnly = await lookupPrecomputedRaspScore("P01112", 12, "G", "V");
    expect(experimentalOnly).toEqual({ score: 2.54, source: "experimental" });
    expect(getRaspCoverage()).toEqual({ proteins: 2, sources: { experimental: 2, alphafold: 1 } });
  });

  it("still serves a v2 index that has no source column", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    closeRaspResources();
    if (fs.existsSync(sqlitePath)) fs.unlinkSync(sqlitePath);
    const db = new DatabaseSync(sqlitePath, { open: true });
    db.exec(`
      CREATE TABLE rasp_variants (uniprot_id TEXT NOT NULL, pos INTEGER NOT NULL, wt TEXT NOT NULL, mut TEXT NOT NULL,
        pdb TEXT, pdb_chain TEXT, chain_id TEXT, rasp_score REAL, clinvar_significance TEXT, gnomad_af REAL) STRICT;
      CREATE TABLE rasp_index_meta (schema_version INTEGER NOT NULL, rows INTEGER NOT NULL, proteins INTEGER NOT NULL,
        source_file TEXT, source_bytes INTEGER, built_at TEXT NOT NULL) STRICT;
      INSERT INTO rasp_variants VALUES ('P00439', 408, 'R', 'H', NULL, NULL, NULL, 1.45, NULL, NULL);
      INSERT INTO rasp_index_meta VALUES (2, 1, 1, 'df.csv', 0, '2026-01-01');
    `);
    // Pad past the loader's 1 KB placeholder floor, as a real index always is.
    db.exec(`CREATE TABLE pad (x TEXT); INSERT INTO pad VALUES ('${"x".repeat(4096)}');`);
    db.close();

    const { getRaspCoverage } = await import("./energy-models.ts");
    expect(await lookupPrecomputedRaspScore("P00439", 408, "Arg", "His")).toEqual({ score: 1.45, source: "experimental" });
    expect(getRaspCoverage()).toEqual({ proteins: 1, sources: { experimental: 1 } });
  });
});

/**
 * ProtVar's precomputed FoldX rides on the energetics payload for display, but it is FoldX again: it
 * must never enter the consensus, and a pending lookup must never hold the verdict provisional.
 */
describe("enrichBiophysicalResult — ProtVar reference value", () => {
  const foldxRaw = { ddG: 2.6, status: "success", energetics: { foldxMean: 2.6 } };

  it("carries the ProtVar fields and leaves the consensus to the counted engines", () => {
    const withIt = enrichBiophysicalResult(foldxRaw, {
      protvarStatus: "done", protvarVal: 2.09, protvarPlddt: 49.5, protvarModel: "AF-P15056-F1", protvarReason: null, protvarError: null,
    });
    const without = enrichBiophysicalResult(foldxRaw, {});
    expect(withIt.energetics).toMatchObject({ protvar: 2.09, protvarStatus: "done", protvarPlddt: 49.5, protvarModel: "AF-P15056-F1" });
    expect(withIt.energetics.consensusEnginesCounted).toBe(without.energetics.consensusEnginesCounted);
    expect(withIt.energetics.consensusVerdict).toBe(without.energetics.consensusVerdict);
  });

  it("does not list a pending ProtVar lookup as a pending tool", () => {
    const result = enrichBiophysicalResult(foldxRaw, { protvarStatus: "pending", protvarVal: null });
    expect(result.energetics.pendingTools).not.toContain("ProtVar");
    expect(result.energetics.evidenceComplete).toBe(true);
  });

  it("keeps a ProtVar value already on the cached payload", () => {
    const cached = { ...foldxRaw, energetics: { ...foldxRaw.energetics, protvar: 1.1, protvarStatus: "done", protvarModel: "AF-X-F1" } };
    expect(enrichBiophysicalResult(cached, {}).energetics).toMatchObject({ protvar: 1.1, protvarStatus: "done", protvarModel: "AF-X-F1" });
  });
});

/**
 * ThermoMPNN runs strictly against the local Python sidecar (Tamarind paid cloud fallback was
 * retired in Phase 6). A warming or unreachable sidecar returns `unavailable` with no pollable id;
 * a busy or timed-out sidecar returns `busy` cleanly without attempting any remote fallback.
 */
describe("ThermoMPNN status contract", () => {
  const PDB = "ATOM      1  CA  ALA A   1       1.000   1.000   1.000  1.00 20.00           C\nEND";

  beforeEach(() => {
    clearEnergyModelCaches();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns prediction when the local sidecar answers", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(
      JSON.stringify({ ddG: 0.42 }),
      { status: 200 }
    ) as any);

    const result = await submitThermoMpnnJob(PDB, "AA1V");
    expect(result).toMatchObject({ status: "done", prediction: 0.42 });
  });

  it("reports a warming sidecar as unavailable with no pollable id", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(
      JSON.stringify({ detail: "ThermoMPNN model is warming up" }),
      { status: 503 }
    ) as any);

    const result = await submitThermoMpnnJob(PDB, "AA1V");
    expect(result.status).toBe("unavailable");
    expect(result.jobId).toBeNull();
    expect(result.error).toContain("warming up");
  });

  it("tells the model server how long it waits, and reports a busy answer as busy, not as warming up", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(
      JSON.stringify({ status: "busy", message: "The model server was too busy to start this pass." }),
      { status: 503 }
    ) as any);

    const result = await submitThermoMpnnJob(PDB, "AA1V");
    const headers = new Headers((fetchSpy.mock.calls[0][1] as RequestInit).headers);
    expect(headers.get("X-Budget-Ms")).toBe("120000");
    // The server is there, so this is not an engine the deployment lacks and not a genuine error: it is busy.
    expect(result.status).toBe("busy");
    expect(result.jobId).toBeNull();
    expect(result.error).toContain("busy");
    expect(result.error).not.toContain("warming up");
  });

  it("reports a wait that ran out as busy with its retry hint and makes no Tamarind cloud fallback", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(
      new DOMException("The operation was aborted due to timeout", "TimeoutError")
    );

    const result = await submitThermoMpnnJob(PDB, "AA1V");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("busy");
    expect(result.jobId).toBeNull();
    expect(result.error).toContain("did not answer within 150 s");
    expect(result.error).toContain("Retrying ThermoMPNN on its own usually succeeds");
  });

  it("reports an unreachable sidecar as unavailable", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("ECONNREFUSED"));

    const result = await submitThermoMpnnJob(PDB, "AA1V");
    expect(result.status).toBe("unavailable");
    expect(result.error).toContain("ECONNREFUSED");
  });
});

describe("RaSP index skip-scan and off-thread startup verification", () => {
  const dataDir = path.dirname(process.env.RASP_CSV_PATH ?? path.join(process.cwd(), "data", "x"));
  const csvPath = process.env.RASP_CSV_PATH ?? path.join(dataDir, "df_rasp_gnomad_clinvar.csv");
  const sqlitePath = process.env.RASP_SQLITE_PATH ?? path.join(dataDir, "df_rasp_gnomad_clinvar.sqlite");

  beforeEach(() => {
    closeRaspResources();
    fs.mkdirSync(dataDir, { recursive: true });
  });

  afterEach(() => {
    workerTestHooks.beforeConstruct = null;
    workerTestHooks.afterConstruct = null;
    closeRaspResources();
    for (const p of [csvPath, sqlitePath]) {
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {}
    }
  });

  it("uses a strict BINARY ascending non-partial index skip-scan and rejects partial/NOCASE indexes", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { hasUniprotLeadingIndex } = await import("./energy-models.ts");

    const good = new DatabaseSync(":memory:");
    good.exec(`
      CREATE TABLE rasp_variants (uniprot_id TEXT NOT NULL, pos INTEGER NOT NULL, wt TEXT NOT NULL, mut TEXT NOT NULL, rasp_score REAL) STRICT;
      CREATE INDEX idx_rasp_protein ON rasp_variants(uniprot_id, pos);
    `);
    expect(hasUniprotLeadingIndex(good)).toBe(true);
    good.close();

    const partial = new DatabaseSync(":memory:");
    partial.exec(`
      CREATE TABLE rasp_variants (uniprot_id TEXT NOT NULL, pos INTEGER NOT NULL, wt TEXT NOT NULL, mut TEXT NOT NULL, rasp_score REAL) STRICT;
      CREATE INDEX idx_rasp_partial ON rasp_variants(uniprot_id, pos) WHERE pos > 0;
    `);
    expect(hasUniprotLeadingIndex(partial)).toBe(false);
    partial.close();

    const nocase = new DatabaseSync(":memory:");
    nocase.exec(`
      CREATE TABLE rasp_variants (uniprot_id TEXT NOT NULL, pos INTEGER NOT NULL, wt TEXT NOT NULL, mut TEXT NOT NULL, rasp_score REAL) STRICT;
      CREATE INDEX idx_rasp_nocase ON rasp_variants(uniprot_id COLLATE NOCASE, pos);
    `);
    expect(hasUniprotLeadingIndex(nocase)).toBe(false);
    nocase.close();
  });

  it("verifies a valid index off-thread during initializeRaspDatabase and still rejects truncated indexes", async () => {
    const csv = [
      "uniprot_id,pdb_chain,pdb,chain_id,variant,RaSP;score_ml,clinvar;Clinvar_signifiance,gnomad;AF",
      "P00439,X,X,X,R408H,1.45,Pathogenic,0.0001",
      "P01112,X,X,X,G12V,2.54,Pathogenic,0.00001",
    ].join("\n") + "\n";
    fs.writeFileSync(csvPath, csv);
    await buildRaspSqliteDatabase(csvPath, sqlitePath);
    closeRaspResources();

    await initializeRaspDatabase();
    const hit = await lookupPrecomputedRaspScore("P00439", 408, "R", "H");
    expect(hit.score).toBeCloseTo(1.45, 2);

    // Truncate row data while leaving metadata claiming 2 rows.
    const { DatabaseSync } = await import("node:sqlite");
    closeRaspResources();
    const broken = new DatabaseSync(sqlitePath, { open: true });
    broken.exec("DELETE FROM rasp_variants WHERE uniprot_id = 'P01112'");
    broken.close();
    const prevAuto = process.env.RASP_AUTO_INIT;
    process.env.RASP_AUTO_INIT = "false";
    try {
      await initializeRaspDatabase();
      const miss = await lookupPrecomputedRaspScore("P00439", 408, "R", "H");
      expect(miss.score).toBeNull();
      expect(miss.reason).toBe(RASP_STORE_UNAVAILABLE_REASON);
    } finally {
      if (prevAuto === undefined) delete process.env.RASP_AUTO_INIT;
      else process.env.RASP_AUTO_INIT = prevAuto;
    }
  });

  it("retries superseded worker checks up to 3x before falling back to a CSV rebuild", async () => {
    const originalCsv = [
      "uniprot_id,pdb_chain,pdb,chain_id,variant,RaSP;score_ml,clinvar;Clinvar_signifiance,gnomad;AF",
      "P00439,X,X,X,R408H,1.45,Pathogenic,0.0001",
      "P01112,X,X,X,G12V,2.54,Pathogenic,0.00001",
    ].join("\n") + "\n";
    fs.writeFileSync(csvPath, originalCsv);
    await buildRaspSqliteDatabase(csvPath, sqlitePath);
    closeRaspResources();

    const sentinelCsv = [
      "uniprot_id,pdb_chain,pdb,chain_id,variant,RaSP;score_ml,clinvar;Clinvar_signifiance,gnomad;AF",
      "P00439,X,X,X,R408H,9.99,Pathogenic,0.0001",
      "P01112,X,X,X,G12V,2.54,Pathogenic,0.00001",
    ].join("\n") + "\n";
    fs.writeFileSync(csvPath, sentinelCsv);

    let spawns = 0;
    workerTestHooks.afterConstruct = () => {
      spawns++;
      if (spawns === 1) {
        queueMicrotask(() => closeRaspResources());
      } else if (spawns <= 3) {
        const next = new Date(Date.now() + spawns * 10_000);
        fs.utimesSync(sqlitePath, next, next);
      }
    };

    await initializeRaspDatabase();
    expect(spawns).toBe(4);
    expect(hasLoaderVerifiedRaspIndex()).toBe(true);
    expect((await lookupPrecomputedRaspScore("P00439", 408, "R", "H")).score).toBeCloseTo(1.45, 2);

    // Exhaust all 3 retries (4 total attempts): fallback CSV rebuild should now run.
    closeRaspResources();
    spawns = 0;
    workerTestHooks.afterConstruct = () => {
      spawns++;
      const next = new Date(Date.now() + (spawns + 10) * 10_000);
      fs.utimesSync(sqlitePath, next, next);
    };

    await initializeRaspDatabase();
    expect(spawns).toBe(4);
    expect((await lookupPrecomputedRaspScore("P00439", 408, "R", "H")).score).toBeCloseTo(9.99, 2);
  });

  it("does not poison raspVerifyInFlight when new Worker throws synchronously", async () => {
    const csv = [
      "uniprot_id,pdb_chain,pdb,chain_id,variant,RaSP;score_ml,clinvar;Clinvar_signifiance,gnomad;AF",
      "P00439,X,X,X,R408H,1.45,Pathogenic,0.0001",
      "P01112,X,X,X,G12V,2.54,Pathogenic,0.00001",
    ].join("\n") + "\n";
    fs.writeFileSync(csvPath, csv);
    await buildRaspSqliteDatabase(csvPath, sqlitePath);
    closeRaspResources();

    const stat1 = fs.statSync(sqlitePath);
    let attempts = 0;
    workerTestHooks.beforeConstruct = () => {
      attempts++;
      if (attempts <= 2) {
        throw new Error("ERR_WORKER_INIT_FAILED");
      }
    };

    // Attempt 1 (key1): synchronous throw falls back cleanly to sync verification.
    await initializeRaspDatabase();
    expect(hasLoaderVerifiedRaspIndex()).toBe(true);

    // Attempt 2 (key2): must not hit a TDZ error from a poisoned in-flight promise.
    const t2 = new Date(stat1.mtimeMs + 10_000);
    fs.utimesSync(sqlitePath, t2, t2);
    await expect(initializeRaspDatabase()).resolves.toBeUndefined();
    expect(hasLoaderVerifiedRaspIndex()).toBe(true);

    // Attempt 3 (back to key1): must actually launch a worker instead of reusing a stale entry.
    fs.utimesSync(sqlitePath, stat1.atime, stat1.mtime);
    await initializeRaspDatabase();
    expect(attempts).toBe(3);
    expect(hasLoaderVerifiedRaspIndex()).toBe(true);
    expect((await lookupPrecomputedRaspScore("P00439", 408, "R", "H")).score).toBeCloseTo(1.45, 2);
  });
});

/**
 * A download or build that dies must never leave a partial file under the name the next start trusts:
 * a cut-off CSV would be indexed as if it were the whole database.
 */
describe("RaSP download and leftover files", () => {
  const csvPath = process.env.RASP_CSV_PATH as string;
  const sqlitePath = process.env.RASP_SQLITE_PATH as string;
  const partPath = `${csvPath}.part`;
  const buildingPath = `${sqlitePath}.building`;
  const csv =
    "uniprot_id,pdb_chain,pdb,chain_id,variant,RaSP;score_ml,clinvar;Clinvar_signifiance,gnomad;AF\n" +
    "P00439,X,X,X,R408H,1.45,Pathogenic,0.0001\n";

  const clearFiles = () => {
    closeRaspResources();
    for (const file of [csvPath, sqlitePath, partPath, buildingPath]) fs.rmSync(file, { force: true });
  };

  beforeEach(() => {
    clearFiles();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    clearFiles();
  });

  /** Zenodo answers the record query, then hands `body` out as the file. */
  function stubZenodo(body: ReadableStream<Uint8Array>): void {
    const checksum = `md5:${createHash("md5").update(csv).digest("hex")}`;
    const record = { files: [{ key: "df_rasp_gnomad_clinvar.csv", size: csv.length, checksum, links: { self: "https://zenodo.org/file" } }] };
    vi.stubGlobal("fetch", vi.fn(async (url: unknown) =>
      String(url).includes("/api/records/") ? new Response(JSON.stringify(record)) : new Response(body)
    ));
  }

  function heldBody() {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (c) => { controller = c; } });
    controller.enqueue(new TextEncoder().encode(csv.slice(0, 40)));
    return { body, controller: () => controller };
  }

  it("writes to a .part file and gives it the CSV name only when complete and verified", async () => {
    const held = heldBody();
    stubZenodo(held.body);

    await initializeRaspDatabase();
    await vi.waitFor(() => expect(fs.existsSync(partPath)).toBe(true));
    expect(fs.existsSync(csvPath)).toBe(false);

    held.controller().enqueue(new TextEncoder().encode(csv.slice(40)));
    held.controller().close();
    await vi.waitFor(() => expect(fs.existsSync(sqlitePath)).toBe(true));
    expect(fs.readFileSync(csvPath, "utf8")).toBe(csv);
    expect(fs.existsSync(partPath)).toBe(false);
  });

  it("leaves neither a CSV nor a .part file when the download is cut off", async () => {
    const held = heldBody();
    stubZenodo(held.body);

    await initializeRaspDatabase();
    await vi.waitFor(() => expect(fs.existsSync(partPath) || fs.existsSync(csvPath)).toBe(true));
    held.controller().error(new Error("connection reset"));

    await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith(expect.stringContaining("Failed to download"), "connection reset"));
    expect(fs.existsSync(csvPath)).toBe(false);
    expect(fs.existsSync(partPath)).toBe(false);
  });

  it("removes abandoned .part and .building files at startup but not ones still being written", async () => {
    fs.writeFileSync(csvPath, csv);
    await buildRaspSqliteDatabase(csvPath, sqlitePath);
    const hourAgo = new Date(Date.now() - 60 * 60_000);
    for (const file of [partPath, buildingPath]) {
      fs.writeFileSync(file, "cut off");
      fs.utimesSync(file, hourAgo, hourAgo);
    }

    await initializeRaspDatabase();
    expect([partPath, buildingPath].map((f) => fs.existsSync(f))).toEqual([false, false]);

    for (const file of [partPath, buildingPath]) fs.writeFileSync(file, "in progress");
    await initializeRaspDatabase();
    expect([partPath, buildingPath].map((f) => fs.existsSync(f))).toEqual([true, true]);
  });
});

describe("inspectRaspIndexFile memo", () => {
  const HEADER = "uniprot_id,pdb_chain,pdb,chain_id,variant,RaSP;score_ml,clinvar;Clinvar_signifiance,gnomad;AF";
  let dir: string;
  let indexPath: string;

  async function buildIndex(proteins: string[]): Promise<void> {
    const csvPath = path.join(dir, "rasp.csv");
    fs.writeFileSync(csvPath, [HEADER, ...proteins.map(p => `${p},X,X,X,R408H,1.45,Pathogenic,0.0001`)].join("\n") + "\n");
    await buildRaspSqliteDatabase(csvPath, indexPath);
  }

  /** Every inspection that reads the file opens one handle and closes it. */
  function countOpens(run: () => void): number {
    const close = vi.spyOn(DatabaseSync.prototype, "close");
    try {
      run();
      return close.mock.calls.length;
    } finally {
      close.mockRestore();
    }
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mse-rasp-memo-"));
    indexPath = path.join(dir, "rasp.sqlite");
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("opens an unchanged index once, whichever way its path is written", async () => {
    await buildIndex(["P00439"]);

    const opens = countOpens(() => {
      expect(inspectRaspIndexFile(indexPath)).toMatchObject({ usable: true, rows: 1 });
      expect(inspectRaspIndexFile(indexPath)).toMatchObject({ usable: true, rows: 1 });
      expect(inspectRaspIndexFile(path.relative(process.cwd(), indexPath))).toMatchObject({ usable: true, rows: 1 });
    });
    expect(opens).toBe(1);
  });

  it("reads a replaced, truncated or deleted index again", async () => {
    await buildIndex(["P00439"]);
    expect(inspectRaspIndexFile(indexPath)).toMatchObject({ usable: true, rows: 1 });

    await buildIndex(["P00439", "P01112"]);
    expect(inspectRaspIndexFile(indexPath)).toMatchObject({ usable: true, rows: 2 });

    fs.truncateSync(indexPath, 100);
    expect(inspectRaspIndexFile(indexPath).usable).toBe(false);

    fs.rmSync(indexPath);
    expect(inspectRaspIndexFile(indexPath)).toEqual({
      usable: false, rows: 0, proteins: 0, meta: null, reason: "the index file is not present"
    });
  });

});
