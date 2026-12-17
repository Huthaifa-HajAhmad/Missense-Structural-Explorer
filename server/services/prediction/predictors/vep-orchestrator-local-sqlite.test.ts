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
import { closeLocalDbnsfpStore } from "../dbnsfp_local.ts";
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
      input: zlib.gzipSync(HEADER_COLS.join("\t") + "\n" + line(RGS9_ROW)),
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
});
