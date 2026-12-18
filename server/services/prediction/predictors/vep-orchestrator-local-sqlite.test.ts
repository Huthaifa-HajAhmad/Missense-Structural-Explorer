import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import zlib from "zlib";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import { performance } from "perf_hooks";
import type { PredictorData } from "../../../../src/shared/contracts.ts";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  transcripts: vi.fn(),
  l2: new Map<string, unknown>(),
}));

vi.mock("../../infra/http-client.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../infra/http-client.ts")>(),
  fetchWithRetry: mocks.fetch,
}));
vi.mock("./transcript-resolver.ts", () => ({ getTranscriptsForProtein: mocks.transcripts }));
vi.mock("../../infra/analysis-db.ts", () => ({
  AnalysisDatabase: {
    getInstance: () => ({
      getExternalCacheAsync: async (key: string) => (mocks.l2.has(key) ? { data: mocks.l2.get(key) } : null),
      saveExternalCacheAsync: async (key: string, data: unknown) => {
        mocks.l2.set(key, data);
      },
    }),
  },
}));

import { fetchPredictorData, isUsablePredictorResult } from "./vep-orchestrator.ts";
import { closeLocalDbnsfpStore, queryLocalDbnsfpProteinAlleles } from "../dbnsfp_local.ts";
import { predictorCache } from "../../infra/cache.ts";
import { computeRuleBasedACMG } from "../acmg.ts";
import { LOCUS_POLICY_VERSION } from "../../../../src/shared/locusResolution.ts";
import { locusInputs, speculativeCoordinateLocus } from "./speculative-locus.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const ingestScript = path.join(repoRoot, "tools", "ingest_dbnsfp.ts");
const HEADER_COLS = [
  "#chr", "pos(1-based)", "ref", "alt", "aaref", "aaalt", "aapos", "genename",
  "Ensembl_transcriptid", "MANE", "VEP_canonical", "aachange",
  "REVEL_score", "AlphaMissense_score", "GERP++_RS", "phyloP100way_vertebrate",
  "BayesDel_noAF_score", "MetaRNN_score", "ClinPred_score", "DANN_score", "Eigen-phred", "ESM1b_score", "CADD_phred",
  "gnomAD_exomes_AC", "gnomAD_exomes_AN", "gnomAD_genomes_AC", "gnomAD_genomes_AN",
  "gnomAD_exomes_nhomalt", "gnomAD_genomes_nhomalt", "AoU_AC", "AoU_AN",
];
const line = (r: Record<string, string>) => HEADER_COLS.map((c) => r[c] ?? ".").join("\t") + "\n";

const RGS9_ROW = {
  "#chr": "17",
  "pos(1-based)": "65168243",
  ref: "T",
  alt: "A",
  aaref: "C",
  aaalt: "S",
  aapos: "182;182",
  genename: "RGS9;RGS9",
  Ensembl_transcriptid: "ENST00000262406;ENST00000449996",
  MANE: "MANE_Select;.",
  VEP_canonical: "YES;.",
  aachange: "p.Cys182Ser;p.Cys182Ser",
  REVEL_score: "0.75;0.75",
  AlphaMissense_score: "0.912;0.880",
  CADD_phred: "26.4",
};

/** FGFR3 p.Gly380Arg: codon GGG, so G>A and G>C at one base both give Arg. */
const FGFR3_ROWS = [["A", "25.7"], ["C", "24.5"]].map(([alt, cadd]) => ({
  "#chr": "4", "pos(1-based)": "1804392", ref: "G", alt, aaref: "G", aaalt: "R", aapos: "380", genename: "FGFR3",
  Ensembl_transcriptid: "ENST00000440486", MANE: "MANE_Select", aachange: "p.Gly380Arg",
  AlphaMissense_score: "0.981", CADD_phred: cadd,
}));

/** Like a real BRAF row, it lists a second transcript with another residue number; MANE's is kept. */
const BRAF_ROW = {
  "#chr": "7", "pos(1-based)": "140753336", ref: "A", alt: "T", aaref: "V;V", aaalt: "E;E", aapos: "600;208", genename: "BRAF;BRAF",
  Ensembl_transcriptid: "ENST00000646891;ENST00000469930", MANE: "MANE_Select;.", aachange: "p.Val600Glu;p.Val208Glu",
  AlphaMissense_score: "0.993;0.5", CADD_phred: "31",
};

/** Stored under legacy HGNC symbol `GBA`, queried as current HGNC symbol `GBA1`. */
const GBA_ALIAS_ROW = {
  "#chr": "1", "pos(1-based)": "155235843", ref: "T", alt: "C", aaref: "N", aaalt: "S", aapos: "409", genename: "GBA",
  Ensembl_transcriptid: "ENST00000368373", MANE: "MANE_Select", aachange: "p.Asn409Ser",
  AlphaMissense_score: "0.875", CADD_phred: "24.2",
};

/** ProtVar's mapping answer for one protein change on a canonical accession. */
const protvarAnswer = (
  accession: string, isoformPosition: number, refAA: string, variantAA: string,
  alleles: Array<{ chromosome: string; position: number; refBase: string; altBase: string }>,
) => new Response(JSON.stringify({ content: { last: true, inputs: [{ derivedGenomicVariants: alleles.map(allele => ({
  ...allele, genes: [{ isoforms: [{ accession, canonical: true, isoformPosition, refAA, variantAA }] }],
})) }] } }));

describe("fetchPredictorData against a real ingested dbnsfp_v5.sqlite store", () => {
  let tmp: string;
  let savedPath: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    predictorCache.clear();
    mocks.l2.clear();
    mocks.transcripts.mockResolvedValue({
      refseqId: "NM_003835.4",
      ensemblId: "ENST00000262406.10",
      canonicalEnsemblId: "ENST00000262406.10",
    });
    mocks.fetch.mockImplementation(async (url: string) => {
      throw new Error(`Unexpected outbound network call: ${url}`);
    });
    savedPath = process.env.DBNSFP_SQLITE_PATH;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vep-local-sqlite-"));
    const dbPath = path.join(tmp, "dbnsfp_v5.sqlite");
    const res = spawnSync(process.execPath, ["--import", "tsx", ingestScript, "-", "--db", dbPath, "--version", "5.4a"], {
      cwd: repoRoot,
      input: zlib.gzipSync(HEADER_COLS.join("\t") + "\n" + [RGS9_ROW, ...FGFR3_ROWS, BRAF_ROW, GBA_ALIAS_ROW].map(line).join("")),
      encoding: "utf8",
      timeout: 120000,
      env: { ...process.env, DBNSFP_VERSION: "" },
    });
    if (res.status !== 0) throw new Error(`ingest failed: ${res.stderr}`);
    process.env.DBNSFP_SQLITE_PATH = dbPath;
  });

  afterEach(async () => {
    await closeLocalDbnsfpStore();
    if (savedPath === undefined) delete process.env.DBNSFP_SQLITE_PATH;
    else process.env.DBNSFP_SQLITE_PATH = savedPath;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("serves cold coordinate predictors under 100 ms with zero network calls and preserves ACMG classification and speculative-locus equivalence", async () => {
    const coordinate = { chrom: "17", pos: 65168243, ref: "T", alt: "A", assembly: "GRCh38" as const };
    const t0 = performance.now();
    const localResult = await fetchPredictorData("RGS9", "p.Cys182Ser", "O75916", coordinate);
    const coldMs = performance.now() - t0;

    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(coldMs).toBeLessThan(100);
    expect(localResult).toMatchObject({
      available: true,
      amPathogenicity: 0.912,
      amClass: "likely_pathogenic",
      amProvenance: "dbNSFP 5.4a (local)",
      caddPhred: 26.4,
      gnomadVariantId: "17-65168243-T-A",
      gnomadVariantAssembly: "GRCh38",
      transcriptId: "ENST00000262406",
      isManeSelect: true,
      source: "dbNSFP 5.4a (local) (coordinate)",
      locusResolution: {
        route: "vep-coordinate",
        canonicalBy: "vep",
        retryable: false,
        policyVersion: LOCUS_POLICY_VERSION,
      },
    });
    expect(isUsablePredictorResult(localResult, "p.Cys182Ser", coordinate, "RGS9")).toBe(true);

    const spec = await speculativeCoordinateLocus("RGS9", "p.Cys182Ser", "O75916", coordinate);
    expect(spec).not.toBeNull();
    expect(locusInputs(spec)).toBe(locusInputs(localResult));

    const concordantVepPayload: PredictorData = {
      available: true,
      amPathogenicity: 0.912,
      amClass: "likely_pathogenic",
      amProvenance: "VEP AlphaMissense plugin",
      caddPhred: 26.4,
      gnomadVariantId: "17-65168243-T-A",
      gnomadVariantAssembly: "GRCh38",
      transcriptId: "ENST00000262406",
      canonicalEnsemblId: "ENST00000262406.10",
      isManeSelect: true,
      isManePlusClinical: false,
      isCanonical: true,
      source: "Ensembl VEP API (coordinate)",
      locusResolution: {
        route: "vep-coordinate",
        canonicalBy: "vep",
        retryable: false,
        policyVersion: LOCUS_POLICY_VERSION,
        steps: [{ step: "vep-coordinate", outcome: "ok", detail: "region 17:65168243 via Ensembl VEP API (coordinate)" }],
      },
    };

    const sharedEvidence = {
      gene: "RGS9",
      variant: "p.Cys182Ser",
      residueIndex: 182,
      gnomadFrequency: { maxAF: 0, groupMaxAF: 0, genomeAF: 0, exomeAF: 0, nHomozygous: 0, dataset: "gnomAD v4" },
    };
    const acmgFromLocal = computeRuleBasedACMG({ ...sharedEvidence, predictorData: localResult });
    const acmgFromVep = computeRuleBasedACMG({ ...sharedEvidence, predictorData: concordantVepPayload });
    expect(acmgFromLocal).toEqual(acmgFromVep);
  });

  it("lists every stored allele of one protein change, and none for another residue or substitution", async () => {
    const fgfr3 = await queryLocalDbnsfpProteinAlleles("FGFR3", 380, "G", "R");
    expect(fgfr3.map(r => `${r.chr}-${r.pos_genomic}-${r.ref}-${r.alt}`).sort()).toEqual(["4-1804392-G-A", "4-1804392-G-C"]);
    expect(await queryLocalDbnsfpProteinAlleles("FGFR3", 381, "G", "R")).toEqual([]);
    expect(await queryLocalDbnsfpProteinAlleles("FGFR3", 380, "G", "E")).toEqual([]);
    // RGS9's second transcript is not the gene's numbering transcript, so only the MANE reading counts.
    expect(await queryLocalDbnsfpProteinAlleles("RGS9", 182, "C", "S")).toHaveLength(1);
  });

  it("resolves a protein-only BRAF p.Val600Glu under 200 ms with ProtVar as the only outbound call", async () => {
    mocks.transcripts.mockResolvedValue({ refseqId: "NM_004333.6", ensemblId: "ENST00000646891.2", canonicalEnsemblId: "ENST00000646891.2", isManeSelect: true });
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url.includes("ProtVar")) return protvarAnswer("P15056", 600, "Val", "Glu", [{ chromosome: "7", position: 140753336, refBase: "A", altBase: "T" }]);
      throw new Error(`Unexpected outbound network call: ${url}`);
    });
    const t0 = performance.now();
    const result = await fetchPredictorData("BRAF", "p.Val600Glu", "P15056");
    expect(performance.now() - t0).toBeLessThan(200);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      gnomadVariantId: "7-140753336-A-T", gnomadVariantAssembly: "GRCh38", amPathogenicity: 0.993, caddPhred: 31,
      transcriptId: "ENST00000646891", maneRefSeqId: "NM_004333.6", source: "dbNSFP 5.4a (local) (coordinate)",
    });
    expect(isUsablePredictorResult(result, "p.Val600Glu", null, "BRAF")).toBe(true);
  });

  it("keeps both FGFR3 p.Gly380Arg alleles under 200 ms with ProtVar as the only outbound call", async () => {
    mocks.transcripts.mockResolvedValue({ refseqId: "NM_000142.5", ensemblId: "ENST00000440486.8", canonicalEnsemblId: "ENST00000440486.8", isManeSelect: true });
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url.includes("ProtVar")) return protvarAnswer("P22607", 380, "Gly", "Arg", ["C", "A"].map(altBase => ({ chromosome: "4", position: 1804392, refBase: "G", altBase })));
      throw new Error(`Unexpected outbound network call: ${url}`);
    });
    const t0 = performance.now();
    const result = await fetchPredictorData("FGFR3", "p.Gly380Arg", "P22607");
    expect(performance.now() - t0).toBeLessThan(200);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ gnomadVariantId: null, caddPhred: null, amPathogenicity: 0.981 });
    expect(result.locusResolution?.candidates?.map(c => [c.id, c.caddPhred, c.caddSource])).toEqual([
      ["4-1804392-G-C", 24.5, "dbNSFP 5.4a (local)"],
      ["4-1804392-G-A", 25.7, "dbNSFP 5.4a (local)"],
    ]);
  });

  it("resolves a coordinate predictor locally when requested under a gene symbol alias (GBA1 vs stored GBA)", async () => {
    mocks.transcripts.mockResolvedValue({ refseqId: "NM_000157.4", ensemblId: "ENST00000368373.8", canonicalEnsemblId: "ENST00000368373.8", isManeSelect: true });
    const coordinate = { chrom: "1", pos: 155235843, ref: "T", alt: "C", assembly: "GRCh38" as const };
    const result = await fetchPredictorData("GBA1", "p.Asn409Ser", "P04062", coordinate);

    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      available: true,
      amPathogenicity: 0.875,
      caddPhred: 24.2,
      gnomadVariantId: "1-155235843-T-C",
      gnomadVariantAssembly: "GRCh38",
      source: "dbNSFP 5.4a (local) (coordinate)",
    });
  });
});
