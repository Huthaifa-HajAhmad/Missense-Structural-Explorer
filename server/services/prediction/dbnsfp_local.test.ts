import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import fs from "fs";
import os from "os";
import path from "path";
import zlib from "zlib";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import * as local from "./dbnsfp_local.ts";
import { computeGeneNumbering, resolveStoredGeneSymbols } from "./dbnsfp-reader-core.ts";
import { getDbnsfpReaderPool } from "./dbnsfp-reader-pool.ts";
import { aggregateLandscape } from "./landscape-aggregate.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const ingestScript = path.join(repoRoot, "tools", "ingest_dbnsfp.ts");

// A small fixture in the real dbNSFP v5 column layout that tools/ingest_dbnsfp.ts reads.
const HEADER_COLS = [
  "#chr", "pos(1-based)", "ref", "alt", "aaref", "aaalt", "aapos", "genename",
  "Ensembl_transcriptid", "MANE", "VEP_canonical", "aachange",
  "REVEL_score", "AlphaMissense_score", "GERP++_RS", "phyloP100way_vertebrate",
  "BayesDel_noAF_score", "MetaRNN_score", "ClinPred_score", "DANN_score", "Eigen-phred", "ESM1b_score", "CADD_phred",
  "gnomAD_exomes_AC", "gnomAD_exomes_AN", "gnomAD_genomes_AC", "gnomAD_genomes_AN",
  "gnomAD_exomes_nhomalt", "gnomAD_genomes_nhomalt", "AoU_AC", "AoU_AN",
];
const line = (r: Record<string, string>) => HEADER_COLS.map(c => r[c] ?? ".").join("\t") + "\n";
const header = HEADER_COLS.join("\t") + "\n";

const R1 = { "#chr": "1", "pos(1-based)": "100", ref: "C", alt: "A", aaref: "Q", aaalt: "H", aapos: "867", genename: "TEST", Ensembl_transcriptid: "ENST00000002", aachange: "p.Gln867His", REVEL_score: "0.912345", AlphaMissense_score: "0.8", gnomAD_exomes_AC: "2", gnomAD_genomes_AC: "1", gnomAD_exomes_AN: "1000", gnomAD_genomes_AN: "500", AoU_AC: "3", AoU_AN: "100" };
// Multi-transcript: the MANE Select entry (second) must be the one stored.
const R2 = { "#chr": "1", "pos(1-based)": "101", ref: "G", alt: "T", aaref: "Q", aaalt: "H", aapos: "500;867", genename: "TEST;TEST", Ensembl_transcriptid: "ENST00000009;ENST00000002", MANE: ".;MANE_Select", VEP_canonical: ".;.", aachange: "p.Ala500Thr;p.Gln867His", REVEL_score: "0.1;0.2", AlphaMissense_score: "0.3;0.4" };
const R3 = { "#chr": "2", "pos(1-based)": "5", ref: "A", alt: "G", aaref: "N", aaalt: "S", aapos: "42", genename: "OTHER", Ensembl_transcriptid: "ENST00000003", aachange: "p.Asn42Ser", CADD_phred: "25.55555" };

/** Ingest a static fixture once into a clean checkpointed SQLite seed for cheap per-test copies. */
function ingestToSeed(input: Buffer, version: string): { dir: string; seedDbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dbnsfp-seed-"));
  const seedDbPath = path.join(dir, "seed.sqlite");
  const res = spawnSync(process.execPath, ["--import", "tsx", ingestScript, "-", "--db", seedDbPath, "--version", version], {
    cwd: repoRoot, input, encoding: "utf8", timeout: 120000,
    env: { ...process.env, DBNSFP_VERSION: "" },
  });
  if (res.status !== 0) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error(`ingest failed: ${res.stderr}`);
  }
  expect(fs.existsSync(`${seedDbPath}-wal`)).toBe(false);
  return { dir, seedDbPath };
}

let baseSeed: { dir: string; seedDbPath: string };

beforeAll(() => {
  const input = Buffer.concat([
    zlib.gzipSync(header + line(R1)),
    zlib.gzipSync(line(R2) + line(R3)),
  ]);
  baseSeed = ingestToSeed(input, "5.3a");
});

afterAll(() => {
  fs.rmSync(baseSeed.dir, { recursive: true, force: true });
});

/** Copy the pre-ingested 5.3a fixture (two gzip members, real CLI path) into a private per-test DB. */
function ingestFixture(targetDbPath: string): void {
  fs.copyFileSync(baseSeed.seedDbPath, targetDbPath);
}

const ENV_KEYS = ["ENABLE_LOCAL_DBNSFP", "DBNSFP_SQLITE_PATH", "DBNSFP_WORKER_MIN_BYTES", "DBNSFP_WORKER_WINDOW_RESIDUES"] as const;
let saved: Record<string, string | undefined>;
let tmp: string;
let dbPath: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dbnsfp-local-"));
  dbPath = path.join(tmp, "dbnsfp_v5.sqlite");
  delete process.env.ENABLE_LOCAL_DBNSFP;
  process.env.DBNSFP_SQLITE_PATH = dbPath;
});

afterEach(async () => {
  await local.closeLocalDbnsfpStore();
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("local dbNSFP store availability", () => {
  it("treats a 0-byte placeholder as unusable without the env flag", () => {
    fs.writeFileSync(dbPath, "");
    expect(local.isLocalDbnsfpAvailable()).toBe(false);
    expect(local.getDbInstance()).toBeNull();
    const info = local.inspectLocalDbnsfpFile();
    expect(info).toMatchObject({ path: dbPath, present: true, sizeBytes: 0, enabled: true, usable: false, version: null, rowCount: null });
    expect(info.reason).toMatch(/placeholder/);
  });

  it("reports a missing file as absent, not as an error", () => {
    expect(local.isLocalDbnsfpAvailable()).toBe(false);
    expect(local.inspectLocalDbnsfpFile()).toMatchObject({ present: false, sizeBytes: 0, usable: false, reason: "database file not found" });
  });

  it("refuses a store that has the table but no variant rows", () => {
    const d = new DatabaseSync(dbPath);
    d.exec("CREATE TABLE variant_scores (gene TEXT, pos INTEGER)");
    d.exec("CREATE TABLE pad (x TEXT)");
    const ins = d.prepare("INSERT INTO pad VALUES (?)");
    for (let i = 0; i < 200; i++) ins.run("x".repeat(100)); // clear the size threshold
    d.close();
    expect(fs.statSync(dbPath).size).toBeGreaterThan(4096);
    expect(local.isLocalDbnsfpAvailable()).toBe(false);
    expect(local.inspectLocalDbnsfpFile().reason).toMatch(/empty/);
  });

  it("refuses a large file that has no variant_scores table", () => {
    const d = new DatabaseSync(dbPath);
    d.exec("CREATE TABLE pad (x TEXT)");
    const ins = d.prepare("INSERT INTO pad VALUES (?)");
    for (let i = 0; i < 200; i++) ins.run("x".repeat(100));
    d.close();
    expect(local.isLocalDbnsfpAvailable()).toBe(false);
    expect(local.inspectLocalDbnsfpFile().reason).toMatch(/variant_scores table is missing/);
  });

  it("disables a populated store when ENABLE_LOCAL_DBNSFP=false", async () => {
    ingestFixture(dbPath);
    process.env.ENABLE_LOCAL_DBNSFP = "false";
    expect(local.isLocalDbnsfpAvailable()).toBe(false);
    expect(local.getDbInstance()).toBeNull();
    expect(await local.queryLocalDbnsfpVariant("TEST", 867, "C", "A")).toBeNull();
    expect(local.inspectLocalDbnsfpFile()).toMatchObject({ enabled: false, usable: false, reason: "disabled by ENABLE_LOCAL_DBNSFP=false" });
  });

  it("flips on a runtime env change without touching the file", () => {
    ingestFixture(dbPath);
    expect(local.isLocalDbnsfpAvailable()).toBe(true);
    process.env.ENABLE_LOCAL_DBNSFP = "false";
    expect(local.isLocalDbnsfpAvailable()).toBe(false);
    delete process.env.ENABLE_LOCAL_DBNSFP;
    expect(local.isLocalDbnsfpAvailable()).toBe(true);
  });

  it("picks up a store ingested after the server first looked, without a restart", () => {
    fs.writeFileSync(dbPath, "");
    expect(local.isLocalDbnsfpAvailable()).toBe(false);
    ingestFixture(dbPath);
    expect(local.isLocalDbnsfpAvailable()).toBe(true);
  });
});

describe("local dbNSFP store, ingested by tools/ingest_dbnsfp.ts and queried", () => {
  beforeEach(() => {
    ingestFixture(dbPath);
  });

  it("is usable without ENABLE_LOCAL_DBNSFP and serves allele-exact lookups", async () => {
    expect(local.isLocalDbnsfpAvailable()).toBe(true);

    const cAtoA = await local.queryLocalDbnsfpVariant("TEST", 867, "C", "A");
    expect(cAtoA).toMatchObject({ gene: "TEST", pos: 867, ref: "C", alt: "A", transcript: "ENST00000002", revel: 0.9123, gnomad_ac: 3, aou_ac: 3 });

    // The MANE Select transcript carries the second entry of each list.
    const gToT = await local.queryLocalDbnsfpVariant("TEST", 867, "G", "T");
    expect(gToT).toMatchObject({ transcript: "ENST00000002", revel: 0.2 });
  });

  it("returns null for an amino-acid change whose alleles are ambiguous, rather than picking one", async () => {
    expect(await local.queryLocalDbnsfpVariant("TEST", 867, null, null, "Q867H")).toBeNull();
  });

  it("serves genomic (chr, pos_genomic, ref, alt) lookups, with or without the chr prefix", async () => {
    expect(await local.queryLocalDbnsfpByGenomic("chr1", 101, "G", "T")).toMatchObject({ gene: "TEST", pos: 867 });
    expect(await local.queryLocalDbnsfpByGenomic("2", 5, "A", "G")).toMatchObject({ gene: "OTHER", pos: 42 });
    expect(await local.queryLocalDbnsfpByGenomic("1", 999, "A", "C")).toBeNull();
  });

  it("feeds the landscape query and reports the recorded transcript policy", async () => {
    const landscape = await local.queryLocalDbnsfpLandscapeRows("TEST");
    expect(landscape?.candidates).toHaveLength(2);
    expect(landscape?.transcriptBasis).toBe("mane");
  });

  it("reports provenance and per-chromosome row counts from build_meta", () => {
    expect(local.getLocalDbnsfpVersion()).toBe("5.3a");
    expect(local.readLocalDbnsfpVersion()).toBe("dbNSFP 5.3a (local)");
    const info = local.inspectLocalDbnsfpFile();
    expect(info).toMatchObject({ enabled: true, usable: true, version: "5.3a", rowCount: 3 });
    expect(info.sizeBytes).toBeGreaterThan(4096);
    expect(info.reason).toBeUndefined();
  });
});

/**
 * Per-row transcript basis. A gene that lists neither a MANE Select nor a canonical transcript is stored
 * on its FIRST-listed transcript, whose residue numbers belong to an arbitrary isoform (~4% of a 5.4a
 * build). Those rows must never be served as canonical numbering.
 */
describe("local dbNSFP store, transcript basis per row", () => {
  // Two transcripts, neither MANE nor canonical: the residue is 10 on one isoform and 20 on the other.
  const NO_MANE = {
    "#chr": "3", "pos(1-based)": "50", ref: "A", alt: "G", aaref: "K", aaalt: "R", aapos: "10;20",
    genename: "NOMANE;NOMANE", Ensembl_transcriptid: "ENST00000010;ENST00000011", MANE: ".;.", VEP_canonical: ".;.",
    aachange: "p.Lys10Arg;p.Lys20Arg", REVEL_score: "0.5;0.6", CADD_phred: "20",
  };

  let seed: { dir: string; seedDbPath: string };

  beforeAll(() => {
    const input = Buffer.concat([zlib.gzipSync(header + line(R1) + line(R2) + line(R3) + line(NO_MANE))]);
    seed = ingestToSeed(input, "5.4a");
  });

  afterAll(() => {
    fs.rmSync(seed.dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    fs.copyFileSync(seed.seedDbPath, dbPath);
  });

  const raw = () => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return {
        bases: db.prepare("SELECT gene, ref, transcript_basis AS basis FROM variant_scores ORDER BY rowid").all(),
        total: (db.prepare("SELECT count(*) AS n FROM variant_scores").get() as { n: number }).n,
        picks: JSON.parse((db.prepare("SELECT value FROM build_meta WHERE key = 'transcript_pick_counts'").get() as { value: string }).value),
      };
    } finally {
      db.close();
    }
  };

  it("records how every stored row's transcript was chosen, and counts that sum to the table", () => {
    const { bases, total, picks } = raw();
    expect(bases).toEqual([
      { gene: "TEST", ref: "C", basis: "single" },
      { gene: "TEST", ref: "G", basis: "mane" },
      { gene: "OTHER", ref: "A", basis: "single" },
      { gene: "NOMANE", ref: "A", basis: "first-listed" },
    ]);
    expect(Object.values(picks as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(total);
  });

  it("never serves a first-listed row: not by residue, not by coordinate, not in a landscape window", async () => {
    expect(await local.queryLocalDbnsfpVariant("NOMANE", 10, "A", "G")).toBeNull();
    expect(await local.queryLocalDbnsfpVariant("NOMANE", 10, null, null, "K10R")).toBeNull();
    expect(await local.queryLocalDbnsfpByGenomic("3", 50, "A", "G")).toBeNull();
    expect(await local.queryLocalDbnsfpLandscapeRows("NOMANE")).toBeNull();
  });

  it("still serves MANE and single-transcript rows, and reports the window's basis from the gene's MANE transcript", async () => {
    expect(await local.queryLocalDbnsfpByGenomic("1", 101, "G", "T")).toMatchObject({ gene: "TEST", pos: 867 });
    // R1 is a lone line on TEST's MANE transcript, so its numbering is MANE's.
    const landscape = await local.queryLocalDbnsfpLandscapeRows("TEST");
    expect(landscape?.candidates).toHaveLength(2);
    expect(landscape?.transcriptBasis).toBe("mane");
    // OTHER has one transcript and no MANE/canonical flag: served, but its basis is not claimed as MANE.
    expect(await local.queryLocalDbnsfpByGenomic("2", 5, "A", "G")).toMatchObject({ gene: "OTHER", pos: 42 });
    expect((await local.queryLocalDbnsfpLandscapeRows("OTHER"))?.transcriptBasis).toBe("unknown");
  });
});

describe("local dbNSFP store, residue numbering is the gene's MANE transcript's", () => {
  // dbNSFP writes one line per transcript that translates an SNV differently, so a line naming only an
  // alternative isoform is stored as `single`. Measured on 5.4a: BRAF ENST00000469930 p.Ser170Arg sits
  // beside MANE residue 170 = Pro. These lines reproduce that shape.
  const mk = (o: Record<string, string>) => ({ MANE: ".", VEP_canonical: ".", REVEL_score: "0.5", AlphaMissense_score: "0.5", ...o });
  const ISO_MANE = mk({ "#chr": "4", "pos(1-based)": "10", ref: "C", alt: "T", aaref: "P", aaalt: "L", aapos: "100;100", genename: "ISO;ISO", Ensembl_transcriptid: "ENST00000020;ENST00000022", MANE: "MANE_Select;.", VEP_canonical: ".;.", aachange: "p.Pro100Leu;p.Pro100Leu", REVEL_score: "0.5;0.5", AlphaMissense_score: "0.9;0.9" });
  const ISO_ALT_SAME_SNV = mk({ "#chr": "4", "pos(1-based)": "10", ref: "C", alt: "T", aaref: "S", aaalt: "F", aapos: "60", genename: "ISO", Ensembl_transcriptid: "ENST00000021", aachange: "p.Ser60Phe" });
  const ISO_ALT_EXON = mk({ "#chr": "4", "pos(1-based)": "500", ref: "G", alt: "A", aaref: "S", aaalt: "N", aapos: "100", genename: "ISO", Ensembl_transcriptid: "ENST00000021", aachange: "p.Ser100Asn", AlphaMissense_score: "0.1" });
  const OVA = mk({ "#chr": "5", "pos(1-based)": "20", ref: "A", alt: "G", aaref: "K", aaalt: "R", aapos: "5", genename: "OVA", Ensembl_transcriptid: "ENST00000030", MANE: "MANE_Select", aachange: "p.Lys5Arg" });
  const OVB = mk({ "#chr": "5", "pos(1-based)": "20", ref: "A", alt: "G", aaref: "E", aaalt: "G", aapos: "7", genename: "OVB", Ensembl_transcriptid: "ENST00000031", MANE: "MANE_Select", aachange: "p.Glu7Gly" });

  let seed: { dir: string; seedDbPath: string };

  beforeAll(() => {
    const input = zlib.gzipSync(header + [ISO_MANE, ISO_ALT_SAME_SNV, ISO_ALT_EXON, OVA, OVB].map(line).join(""));
    seed = ingestToSeed(input, "5.4a");
  });

  afterAll(() => {
    fs.rmSync(seed.dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    fs.copyFileSync(seed.seedDbPath, dbPath);
  });

  it("stores the alternative-isoform lines as single (the line-level label this rule corrects)", () => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const bases = db.prepare("SELECT transcript, transcript_basis AS basis FROM variant_scores WHERE gene = 'ISO' ORDER BY rowid").all();
      expect(bases).toEqual([
        { transcript: "ENST00000020", basis: "mane" },
        { transcript: "ENST00000021", basis: "single" },
        { transcript: "ENST00000021", basis: "single" },
      ]);
    } finally {
      db.close();
    }
  });

  it("answers a coordinate with the MANE reading, whichever line was stored first", async () => {
    expect(await local.queryLocalDbnsfpByGenomic("4", 10, "C", "T")).toMatchObject({ gene: "ISO", pos: 100, aa_change: "p.Pro100Leu" });
    expect(await local.queryLocalDbnsfpByGenomic("4", 500, "G", "A")).toBeNull();
  });

  it("never serves another isoform's residue by gene and position", async () => {
    expect(await local.queryLocalDbnsfpVariant("ISO", 60, null, null, "S60F")).toBeNull();
    expect(await local.queryLocalDbnsfpVariant("ISO", 100, null, null, "S100N")).toBeNull();
    expect(await local.queryLocalDbnsfpVariant("ISO", 100, null, null, "P100L")).toMatchObject({ alphamissense: 0.9 });
  });

  it("keeps an alternative exon's scores out of the MANE residue with the same number", async () => {
    const landscape = await local.queryLocalDbnsfpLandscapeRows("ISO");
    expect(landscape?.candidates).toHaveLength(1);
    expect(landscape?.candidates[0]).toMatchObject({ aaref: "P", readings: [{ transcript: "ENST00000020", pos: 100, am: 0.9 }] });
    expect(landscape?.transcript).toBe("ENST00000020");
  });

  it("refuses an SNV shared by two genes unless the caller names the gene", async () => {
    expect(await local.queryLocalDbnsfpByGenomic("5", 20, "A", "G")).toBeNull();
    expect(await local.queryLocalDbnsfpByGenomic("5", 20, "A", "G", "OVB")).toMatchObject({ gene: "OVB", pos: 7 });
  });

  it("precomputes gene_numbering at ingest with exactly the reader's own derivation, for every gene", () => {
    const d = new DatabaseSync(dbPath);
    try {
      const table = d.prepare("SELECT gene, transcript, basis FROM gene_numbering ORDER BY gene").all() as Array<{ gene: string; transcript: string | null; basis: string }>;
      expect(table).toEqual([
        { gene: "ISO", transcript: "ENST00000020", basis: "mane" },
        // Lone transcripts carry no MANE or canonical flag: unambiguous numbering, unconfirmed basis.
        { gene: "OVA", transcript: "ENST00000030", basis: "unknown" },
        { gene: "OVB", transcript: "ENST00000031", basis: "unknown" },
      ]);
      // Drift guard: tools/ingest_dbnsfp.ts repeats the derivation (it runs without server/ sources).
      const genes = (d.prepare("SELECT DISTINCT gene FROM variant_scores ORDER BY gene").all() as Array<{ gene: string }>).map(r => r.gene);
      for (const gene of genes) {
        const scanned = computeGeneNumbering(d, gene);
        const row = table.find(t => t.gene === gene);
        if (scanned.transcript === undefined) expect(row).toBeUndefined();
        else expect(row).toEqual({ gene, transcript: scanned.transcript, basis: scanned.basis });
      }
    } finally {
      d.close();
    }
  });

  it("derives a gene's numbering from a whole-gene window read first in the worker, identically to the scan", async () => {
    const d = new DatabaseSync(dbPath);
    d.exec("DROP TABLE gene_numbering;");
    const scanned = Object.fromEntries(["ISO", "OVA", "OVB"].map(g => [g, computeGeneNumbering(d, g)]));
    d.close();
    await local.closeLocalDbnsfpStore();
    process.env.DBNSFP_WORKER_MIN_BYTES = "1";
    for (const g of ["ISO", "OVA", "OVB"]) {
      // The window is this process's first read of the gene: no cached numbering, no prior scan.
      const window = await local.queryLocalDbnsfpLandscapeRows(g);
      expect(window?.numbering).toEqual(scanned[g]);
    }
    // ...and the derived numbering then filters point reads exactly as the scanned one would.
    expect(await local.queryLocalDbnsfpVariant("ISO", 100, null, null, "S100N")).toBeNull();
    expect(await local.queryLocalDbnsfpByGenomic("4", 10, "C", "T")).toMatchObject({ gene: "ISO", pos: 100 });
  });

  it("returns identical answers whether the gene-sized reads run inline or in the reader worker", async () => {
    // Without the precomputed table, so the GROUP BY itself runs on both paths.
    const d = new DatabaseSync(dbPath);
    d.exec("DROP TABLE gene_numbering;");
    d.close();
    const sequence = "A".repeat(99) + "P";
    const ask = async () => ({
      coordinate: await local.queryLocalDbnsfpByGenomic("4", 10, "C", "T"),
      sharedSnv: await local.queryLocalDbnsfpByGenomic("5", 20, "A", "G"),
      sharedSnvNamed: await local.queryLocalDbnsfpByGenomic("5", 20, "A", "G", "OVB"),
      reading: await local.queryLocalDbnsfpCoordinateReading("4", 10, "C", "T", "ISO"),
      residue: await local.queryLocalDbnsfpVariant("ISO", 100, null, null, "P100L"),
      otherIsoform: await local.queryLocalDbnsfpVariant("ISO", 100, null, null, "S100N"),
      window: await local.queryLocalDbnsfpLandscapeRows("ISO"),
      aggregated: await local.queryLocalDbnsfpLandscapeRows("ISO", 100, 100, { aggregate: { start: 100, end: 100, sequence } }),
    });

    await local.closeLocalDbnsfpStore();
    process.env.DBNSFP_WORKER_MIN_BYTES = String(Number.MAX_SAFE_INTEGER);
    const inline = await ask();

    await local.closeLocalDbnsfpStore();
    process.env.DBNSFP_WORKER_MIN_BYTES = "1";
    process.env.DBNSFP_WORKER_WINDOW_RESIDUES = "0"; // every window through the worker, even the 1-residue one
    const viaWorker = await ask();
    expect(getDbnsfpReaderPool().completed).toBeGreaterThan(0);

    expect(viaWorker).toEqual(inline);
    expect(inline.coordinate).toMatchObject({ gene: "ISO", pos: 100, aa_change: "p.Pro100Leu" });
    expect(inline.otherIsoform).toBeNull();
    expect(inline.window).toMatchObject({ transcript: "ENST00000020", transcriptBasis: "mane" });
    // The aggregation done beside the read is aggregateLandscape over the same candidates.
    const window = inline.window!;
    expect(inline.aggregated?.aggregated).toEqual(aggregateLandscape(window.candidates, {
      start: 100, end: 100, sequence, choice: { transcript: window.transcript, basis: window.transcriptBasis },
    }));
    expect(inline.aggregated?.aggregated?.positions[0]).toMatchObject({ residx: 100, aaref: "P", refMismatch: false });
  });
});

describe("inspectLocalDbnsfpFileForPublic", () => {
  const saved = process.env.DBNSFP_SQLITE_PATH;
  afterEach(() => {
    if (saved === undefined) delete process.env.DBNSFP_SQLITE_PATH;
    else process.env.DBNSFP_SQLITE_PATH = saved;
  });

  it("publishes the store's file name, never the host's directory layout", () => {
    process.env.DBNSFP_SQLITE_PATH = path.join(os.tmpdir(), "private-layout", "dbnsfp_v5.sqlite");
    expect(local.inspectLocalDbnsfpFile().path).toContain("private-layout");
    expect(local.inspectLocalDbnsfpFileForPublic().path).toBe("dbnsfp_v5.sqlite");
  });
});

describe("strict MANE reading, gene symbol spelling", () => {
  it("returns a mixed-case symbol as the store spells it", async () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE variant_scores (gene TEXT, chr TEXT, pos_genomic INTEGER, transcript TEXT, aaref TEXT,
        aaalt TEXT, pos INTEGER, ref TEXT, alt TEXT, transcript_basis TEXT);
      CREATE TABLE gene_numbering (gene TEXT PRIMARY KEY, transcript TEXT, basis TEXT NOT NULL);
      INSERT INTO variant_scores VALUES ('C9orf72', '9', 27560000, 'ENST00000380003', 'R', 'H', 10, 'C', 'T', 'mane');
      INSERT INTO gene_numbering VALUES ('C9ORF72', 'ENST00000380003', 'mane');
    `);
    local.setLocalDbnsfpForTesting(db);
    const reading = await local.queryLocalDbnsfpStrictManeReading("9", 27560000, "C", "T");
    local.setLocalDbnsfpForTesting(undefined);
    db.close();
    expect(reading?.gene).toBe("C9orf72");
  });
});

describe("local dbNSFP store, mixed-case gene symbols and retired aliases (#327)", () => {
  const mk = (o: Record<string, string>) => ({ MANE: ".", VEP_canonical: ".", REVEL_score: "0.5", AlphaMissense_score: "0.5", ...o });
  const C9_MANE = mk({
    "#chr": "9", "pos(1-based)": "27560000", ref: "C", alt: "T", aaref: "R", aaalt: "H",
    aapos: "10;10", genename: "C9orf72;C9orf72", Ensembl_transcriptid: "ENST00000380003;ENST00000600002", MANE: "MANE_Select;.",
    aachange: "p.Arg10His;p.Arg10His", REVEL_score: "0.88;0.88", AlphaMissense_score: "0.91;0.91",
  });
  const C9_ALT = mk({
    "#chr": "9", "pos(1-based)": "27560500", ref: "G", alt: "A", aaref: "S", aaalt: "N",
    aapos: "15", genename: "C9orf72", Ensembl_transcriptid: "ENST00000600001",
    aachange: "p.Ser15Asn", REVEL_score: "0.12", AlphaMissense_score: "0.15",
  });
  const GBA_MANE = mk({
    "#chr": "1", "pos(1-based)": "155235252", ref: "G", alt: "A", aaref: "N", aaalt: "S",
    aapos: "409;409", genename: "GBA;GBA", Ensembl_transcriptid: "ENST00000368373;ENST00000368374", MANE: "MANE_Select;.",
    aachange: "p.Asn409Ser;p.Asn409Ser", REVEL_score: "0.81;0.81", AlphaMissense_score: "0.79;0.79",
  });

  let seed: { dir: string; seedDbPath: string };

  beforeAll(() => {
    const input = zlib.gzipSync(header + [C9_MANE, C9_ALT, GBA_MANE].map(line).join(""));
    seed = ingestToSeed(input, "5.4a");
  });

  afterAll(() => {
    fs.rmSync(seed.dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    fs.copyFileSync(seed.seedDbPath, dbPath);
  });

  async function assertAllReadersResolve() {
    for (const symbol of ["C9ORF72", "C9orf72", "c9orf72"]) {
      const single = await local.queryLocalDbnsfpVariant(symbol, 10, "C", "T");
      expect(single).toMatchObject({ gene: "C9orf72", pos: 10, revel: 0.88 });
      expect(await local.queryLocalDbnsfpVariant(symbol, 15, "G", "A")).toBeNull();

      const alleles = await local.queryLocalDbnsfpProteinAlleles(symbol, 10, "R", "H");
      expect(alleles).toHaveLength(1);
      expect(alleles[0]).toMatchObject({ gene: "C9orf72", ref: "C", alt: "T" });

      process.env.DBNSFP_WORKER_MIN_BYTES = String(Number.MAX_SAFE_INTEGER);
      const inlineLandscape = await local.queryLocalDbnsfpLandscapeRows(symbol);
      expect(inlineLandscape?.candidates).toHaveLength(1);
      expect(inlineLandscape?.transcript).toBe("ENST00000380003");
      expect(inlineLandscape?.transcriptBasis).toBe("mane");

      await local.closeLocalDbnsfpStore();
      process.env.DBNSFP_WORKER_MIN_BYTES = "1";
      process.env.DBNSFP_WORKER_WINDOW_RESIDUES = "0";
      const workerLandscape = await local.queryLocalDbnsfpLandscapeRows(symbol);
      expect(workerLandscape?.candidates).toHaveLength(1);
      expect(workerLandscape?.transcript).toBe("ENST00000380003");
      expect(workerLandscape?.transcriptBasis).toBe("mane");
      await local.closeLocalDbnsfpStore();
    }

    expect(await local.queryLocalDbnsfpVariant("GBA1", 409, "G", "A")).toMatchObject({ gene: "GBA", revel: 0.81 });
    expect(await local.queryLocalDbnsfpProteinAlleles("GBA1", 409, "N", "S")).toHaveLength(1);
    expect((await local.queryLocalDbnsfpLandscapeRows("GBA1"))?.candidates).toHaveLength(1);

    expect(await local.queryLocalDbnsfpByGenomic("9", 27560000, "C", "T", "C9ORF72")).toMatchObject({ gene: "C9orf72", pos: 10 });
    expect(await local.queryLocalDbnsfpByGenomic("9", 27560500, "G", "A")).toBeNull();
    expect(await local.queryLocalDbnsfpStrictManeReading("9", 27560000, "C", "T")).toMatchObject({ gene: "C9orf72", pos: 10, wt: "R", mut: "H" });
  }

  it("resolves mixed-case C*orf* symbols and retired aliases with gene_numbering present", async () => {
    await assertAllReadersResolve();
  });

  it("resolves mixed-case C*orf* symbols and retired aliases when gene_numbering is absent", async () => {
    const d = new DatabaseSync(dbPath);
    d.exec("DROP TABLE gene_numbering;");
    d.close();
    await assertAllReadersResolve();
  });

  it("maps uppercased readthrough C*orf* queries to stored mixed-case spellings", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE variant_scores (gene TEXT NOT NULL, pos INTEGER NOT NULL);
      CREATE INDEX idx_gene_pos ON variant_scores (gene, pos);
      INSERT INTO variant_scores VALUES ('RPL17-C18orf32', 1), ('ZHX1-C8orf76', 1);
    `);
    expect(resolveStoredGeneSymbols(db, "RPL17-C18ORF32")).toEqual(["RPL17-C18orf32"]);
    expect(resolveStoredGeneSymbols(db, "ZHX1-C8ORF76")).toEqual(["ZHX1-C8orf76"]);
    db.close();
  });

  it("unions rows across multiple stored spellings of the same gene in landscape reads (inline and worker)", async () => {
    const mixedDb = path.join(tmp, "mixed-gba.sqlite");
    const gba410 = mk({
      "#chr": "1", "pos(1-based)": "155235255", ref: "C", alt: "T", aaref: "S", aaalt: "N",
      aapos: "410;410", genename: "GBA1;GBA1", Ensembl_transcriptid: "ENST00000368373;ENST00000368374", MANE: "MANE_Select;.",
      aachange: "p.Ser410Asn;p.Ser410Asn", REVEL_score: "0.92;0.92", AlphaMissense_score: "0.94;0.94",
    });
    const input = zlib.gzipSync(header + [GBA_MANE, gba410].map(line).join(""));
    const res = spawnSync(process.execPath, ["--import", "tsx", ingestScript, "-", "--db", mixedDb, "--version", "5.4a"], {
      cwd: repoRoot, input, encoding: "utf8", timeout: 120000,
      env: { ...process.env, DBNSFP_VERSION: "" },
    });
    if (res.status !== 0) throw new Error(`ingest failed: ${res.stderr}`);
    process.env.DBNSFP_SQLITE_PATH = mixedDb;

    const verifyModes = async () => {
      for (const query of ["GBA1", "GBA"]) {
        await local.closeLocalDbnsfpStore();
        process.env.DBNSFP_WORKER_MIN_BYTES = String(Number.MAX_SAFE_INTEGER);
        const inlineFull = await local.queryLocalDbnsfpLandscapeRows(query);
        expect(inlineFull?.candidates).toHaveLength(2);
        expect(inlineFull?.maxPos).toBe(410);
        expect(inlineFull?.transcriptBasis).toBe("mane");

        const inlinePartial = await local.queryLocalDbnsfpLandscapeRows(query, 409, 410);
        expect(inlinePartial?.candidates).toHaveLength(2);

        await local.closeLocalDbnsfpStore();
        process.env.DBNSFP_WORKER_MIN_BYTES = "1";
        process.env.DBNSFP_WORKER_WINDOW_RESIDUES = "0";
        const workerFull = await local.queryLocalDbnsfpLandscapeRows(query);
        expect(workerFull?.candidates).toHaveLength(2);
        expect(workerFull?.maxPos).toBe(410);
        expect(workerFull?.transcriptBasis).toBe("mane");

        const workerPartial = await local.queryLocalDbnsfpLandscapeRows(query, 409, 410);
        expect(workerPartial?.candidates).toHaveLength(2);
      }
    };

    await verifyModes();
    const d = new DatabaseSync(mixedDb);
    d.exec("DROP TABLE gene_numbering;");
    d.close();
    await verifyModes();
  });
});
