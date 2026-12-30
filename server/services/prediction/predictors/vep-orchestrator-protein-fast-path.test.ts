import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(), transcripts: vi.fn(), rows: vi.fn(), localGenomic: vi.fn(), available: vi.fn(),
  useRealDb: false,
  setTestDb: (_db: DatabaseSync | null | undefined) => {},
  l2: new Map<string, unknown>(),
}));
vi.mock("../../infra/http-client.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../infra/http-client.ts")>(), fetchWithRetry: mocks.fetch,
}));
vi.mock("./transcript-resolver.ts", () => ({ getTranscriptsForProtein: mocks.transcripts }));
vi.mock("../dbnsfp_local.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../dbnsfp_local.ts")>();
  mocks.setTestDb = actual.setLocalDbnsfpForTesting;
  return {
    ...actual,
    isLocalDbnsfpAvailable: () => (mocks.useRealDb ? actual.isLocalDbnsfpAvailable() : mocks.available()),
    isLocalDbnsfpStoreUnreadable: () => (mocks.useRealDb ? actual.isLocalDbnsfpStoreUnreadable() : false),
    queryLocalDbnsfpProteinAlleles: (...args: Parameters<typeof actual.queryLocalDbnsfpProteinAlleles>) =>
      mocks.useRealDb ? actual.queryLocalDbnsfpProteinAlleles(...args) : mocks.rows(...args),
    queryLocalDbnsfpVariant: (...args: Parameters<typeof actual.queryLocalDbnsfpVariant>) =>
      mocks.useRealDb ? actual.queryLocalDbnsfpVariant(...args) : Promise.resolve(null),
    queryLocalDbnsfpByGenomic: (...args: Parameters<typeof actual.queryLocalDbnsfpByGenomic>) =>
      mocks.useRealDb ? actual.queryLocalDbnsfpByGenomic(...args) : mocks.localGenomic(...args),
    queryLocalDbnsfpCoordinateReading: async (...args: Parameters<typeof actual.queryLocalDbnsfpCoordinateReading>) => {
      if (mocks.useRealDb) return actual.queryLocalDbnsfpCoordinateReading(...args);
      const record = await mocks.localGenomic(...args);
      return record ? { record, basis: "mane" as const } : null;
    },
    readLocalDbnsfpVersion: () => (mocks.useRealDb ? actual.readLocalDbnsfpVersion() : "dbNSFP 5.4a (local)"),
  };
});
vi.mock("../../translation/liftover.ts", () => ({ liftCoordinateToCanonical: async () => null }));
vi.mock("./locus-resolver.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("./locus-resolver.ts")>(),
  recoverCanonicalLocus: async (id: string) => ({ id, assembly: "GRCh37", canonicalBy: null, retryable: false, steps: [] }),
}));
vi.mock("../../infra/analysis-db.ts", () => ({ AnalysisDatabase: { getInstance: () => ({
  getExternalCacheAsync: async (key: string) => mocks.l2.has(key) ? { data: mocks.l2.get(key) } : null,
  saveExternalCacheAsync: async (key: string, data: unknown) => { mocks.l2.set(key, data); },
}) } }));

import { fetchPredictorData, isUsablePredictorResult } from "./vep-orchestrator.ts";
import { predictorCache } from "../../infra/cache.ts";
import { buildPredictorsKey } from "../../infra/cache-keys.ts";
import { LOCUS_POLICY_VERSION } from "../../../../src/shared/locusResolution.ts";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** One stored row: a D116G allele of TEST on chromosome 1, position 200. */
const row = (alt = "A", over: Record<string, unknown> = {}) => ({
  gene: "TEST", chr: "1", pos_genomic: 200, ref: "C", alt, aaref: "D", aaalt: "G", pos: 116,
  alphamissense: 0.8, cadd: alt === "A" ? 24 : 23, transcript: "ENST1", ...over,
});

/** ProtVar's mapping answer: GRCh38 alleles on the canonical isoform P1. */
const protvar = (alts: string[], last = true) => ({ content: { last, inputs: [{ derivedGenomicVariants: alts.map(alt => ({
  chromosome: "1", position: 200, refBase: "C", altBase: alt,
  genes: [{ geneName: "TEST", caddScore: 20, isoforms: [{
    accession: "P1", canonical: true, isoformPosition: 116, refAA: "Asp", variantAA: "Gly",
    refCodon: "gAc", variantCodon: alt === "A" ? "gGc" : "gTc", codonPosition: 2, transcripts: [{ enst: "ENST2.1" }],
  }] }],
})) }] } });

const vep = () => [{
  seq_region_name: "1", start: 200, allele_string: "C/A", strand: 1,
  transcript_consequences: [{ gene_symbol: "TEST", transcript_id: "ENST2", canonical: 1, amino_acids: "D/G", protein_start: 116,
    alphamissense: { am_pathogenicity: 0.7 }, cadd_phred: 21 }],
}];

/** ProtVar answers with `alts`; VEP answers its protein-notation lookups; MyVariant has nothing. */
function serve(alts: string[] | "down" | "partial", vepAnswer: (url: string) => Response = () => json(vep())) {
  mocks.fetch.mockImplementation(async (url: string) => {
    if (url.includes("ProtVar")) {
      if (alts === "down") return json({}, 503);
      return json(alts === "partial" ? protvar(["A"], false) : protvar(alts));
    }
    if (url.includes("myvariant")) return json({ total: 0, hits: [] });
    return vepAnswer(url);
  });
}
const urls = () => mocks.fetch.mock.calls.map(([url]) => String(url));
const hgvsCalls = () => urls().filter(u => u.includes("/vep/human/hgvs/"));

beforeEach(() => {
  vi.clearAllMocks();
  predictorCache.clear();
  mocks.l2.clear();
  mocks.useRealDb = false;
  mocks.setTestDb(undefined);
  mocks.available.mockReturnValue(true);
  mocks.transcripts.mockResolvedValue({ refseqId: "NM_1.1", ensemblId: "ENST1.1", canonicalEnsemblId: "ENST1.1", isManeSelect: true });
  mocks.rows.mockResolvedValue([row()]);
  mocks.localGenomic.mockImplementation(async (_c: string, _p: number, _r: string, alt: string) => row(alt));
  serve(["A"]);
});

describe("one verified allele", () => {
  it("answers from the local store and ProtVar with no VEP or MyVariant call, and caches the result", async () => {
    const result = await fetchPredictorData("TEST", "p.Asp116Gly", "P1");

    expect(mocks.rows).toHaveBeenCalledWith("TEST", 116, "D", "G");
    expect(urls()).toHaveLength(1);
    expect(urls()[0]).toContain("ProtVar");
    expect(result).toMatchObject({
      gnomadVariantId: "1-200-C-A", gnomadVariantAssembly: "GRCh38", amPathogenicity: 0.8, caddPhred: 24,
      transcriptId: "ENST1", isManeSelect: true, maneRefSeqId: "NM_1.1", canonicalEnsemblId: "ENST1.1",
      source: "dbNSFP 5.4a (local) (coordinate)",
      locusResolution: { route: "vep-coordinate", canonicalBy: "vep", retryable: false, policyVersion: LOCUS_POLICY_VERSION },
    });
    expect(result.locusResolution?.steps.map(s => [s.step, s.outcome])).toEqual([["protvar", "ok"], ["vep-coordinate", "ok"]]);
    const key = buildPredictorsKey("TEST", "p.Asp116Gly", "P1");
    expect(mocks.l2.get(key)).toEqual(result);
  });

  it("gives ProtVar a short limit of its own that does not count against its circuit breaker", async () => {
    await fetchPredictorData("TEST", "D116G", "P1");
    const [, options] = mocks.fetch.mock.calls[0];
    expect(options.cappedByCaller).toBe(true);
    expect(options.deadlineAt - Date.now()).toBeLessThanOrEqual(2500);
  });

  it("does not name a RefSeq match for a transcript UniProt did not list as MANE Select", async () => {
    mocks.transcripts.mockResolvedValue({ refseqId: "NM_9.1", ensemblId: "ENST9.1", canonicalEnsemblId: "ENST9.1", isManeSelect: true });
    const result = await fetchPredictorData("TEST", "D116G", "P1");
    expect(result.maneRefSeqId).toBeUndefined();
  });

  it("is not blocked by a retired MANE transcript that VEP would reject", async () => {
    mocks.transcripts.mockResolvedValue({ refseqId: "NM_RETIRED.1", ensemblId: "ENST_RETIRED.1", canonicalEnsemblId: "ENST2.1", isManeSelect: true });
    serve(["A"], () => json({ error: "No transcript found" }, 400));
    const result = await fetchPredictorData("TEST", "D116G", "P1");
    expect(result.gnomadVariantId).toBe("1-200-C-A");
    expect(hgvsCalls()).toHaveLength(0);
  });
});

describe("several verified alleles", () => {
  beforeEach(() => {
    mocks.rows.mockResolvedValue([row("A"), row("T")]);
    serve(["A", "T"]);
  });

  it("keeps every candidate with its own CADD and cDNA, and states no single-allele value", async () => {
    const result = await fetchPredictorData("TEST", "D116G", "P1");

    expect(urls()).toHaveLength(1);
    expect(result).toMatchObject({
      gnomadVariantId: null, gnomadVariantAssembly: null, caddPhred: null, amPathogenicity: 0.8,
      amClass: "likely_pathogenic", amProvenance: "dbNSFP 5.4a (local)", transcriptId: "ENST1.1", canonicalEnsemblId: "ENST1.1",
    });
    expect(result.locusResolution).toMatchObject({
      route: "fallback", canonicalBy: null, retryable: false, failureKind: "multiple-candidates", policyVersion: LOCUS_POLICY_VERSION,
      candidates: [
        { grch37Id: null, id: "1-200-C-A", canonicalBy: "protvar", retryable: false, caddPhred: 24, caddSource: "dbNSFP 5.4a (local)", cdna: "ENST2.1:c.347A>G" },
        { grch37Id: null, id: "1-200-C-T", canonicalBy: "protvar", retryable: false, caddPhred: 23, caddSource: "dbNSFP 5.4a (local)", cdna: "ENST2.1:c.347A>T" },
      ],
    });
    expect(isUsablePredictorResult(result, "D116G")).toBe(true);
    expect(mocks.l2.get(buildPredictorsKey("TEST", "D116G", "P1"))).toEqual(result);
  });

  it("keeps the candidates of an intrinsically ambiguous change", async () => {
    const qh = (alt: string) => row(alt, { aaref: "Q", aaalt: "H", pos: 867 });
    mocks.rows.mockResolvedValue([qh("A"), qh("T")]);
    mocks.fetch.mockImplementation(async (url: string) => {
      const body = protvar(["A", "T"]);
      for (const v of body.content.inputs[0].derivedGenomicVariants) {
        Object.assign(v.genes[0].isoforms[0], { isoformPosition: 867, refAA: "Gln", variantAA: "His" });
      }
      return url.includes("ProtVar") ? json(body) : json({}, 503);
    });
    const result = await fetchPredictorData("TEST", "Q867H", "P1");
    expect(urls()).toHaveLength(1);
    expect(result.locusResolution).toMatchObject({ failureKind: "multiple-candidates" });
    expect(result.gnomadVariantId).toBeNull();
    expect(result.caddPhred).toBeNull();
  });

  it("states no AlphaMissense value when the stored rows disagree on it", async () => {
    mocks.rows.mockResolvedValue([row("A"), row("T", { alphamissense: 0.2 })]);
    const result = await fetchPredictorData("TEST", "D116G", "P1");
    expect(result.amPathogenicity).toBeNull();
    expect(result.amClass).toBeNull();
  });

  it.each(["GBA", "GBA1"])("keeps ProtVar CADD when a genomic allele has a second numbered reading under %s", async (secondGene) => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`
        CREATE TABLE build_meta (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE gene_numbering (gene TEXT PRIMARY KEY, transcript TEXT, basis TEXT NOT NULL);
        CREATE TABLE variant_scores (
          gene TEXT NOT NULL, chr TEXT, pos_genomic INTEGER, pos INTEGER NOT NULL,
          ref TEXT, alt TEXT, aaref TEXT, aaalt TEXT, aa_change TEXT,
          transcript TEXT, transcript_basis TEXT, alphamissense REAL, cadd REAL
        );
        INSERT INTO build_meta VALUES ('dbnsfp_version', '5.4a');
        INSERT INTO gene_numbering VALUES ('GBA1', 'ENST1', 'mane');
        INSERT INTO variant_scores VALUES
          ('GBA1', '1', 200, 116, 'C', 'A', 'D', 'G', 'p.Asp116Gly', 'ENST1', 'mane', 0.8, 24),
          ('GBA1', '1', 200, 116, 'C', 'T', 'D', 'G', 'p.Asp116Gly', 'ENST1', 'mane', 0.8, 23);
      `);
      db.prepare("INSERT INTO variant_scores VALUES (?, '1', 200, 155, 'C', 'T', 'E', 'K', 'p.Glu155Lys', 'ENST1', 'mane', 0.8, 29)").run(secondGene);
      mocks.useRealDb = true;
      mocks.setTestDb(db);
      mocks.fetch.mockImplementation(async (url: string) => {
        if (!url.includes("ProtVar")) return json({ total: 0, hits: [] });
        const body = protvar(["A", "T"]);
        for (const v of body.content.inputs[0].derivedGenomicVariants) {
          v.genes[0].geneName = "GBA1";
        }
        return json(body);
      });

      const result = await fetchPredictorData("GBA1", "D116G", "P1");

      expect(result.locusResolution?.candidates?.map(c => [c.id, c.caddPhred, c.caddSource])).toEqual([
        ["1-200-C-A", 24, "dbNSFP 5.4a (local)"],
        ["1-200-C-T", 20, "ProtVar"],
      ]);
    } finally {
      mocks.useRealDb = false;
      mocks.setTestDb(undefined);
      db.close();
    }
  });

  it("preserves ProtVar CADD and source when local genomic rows have explicit cadd: null", async () => {
    mocks.rows.mockResolvedValue([row("A", { cadd: null }), row("T", { cadd: null })]);
    mocks.localGenomic.mockImplementation(async (_c: string, _p: number, _r: string, alt: string) => row(alt, { cadd: null }));
    mocks.fetch.mockImplementation(async (url: string) => {
      if (!url.includes("ProtVar")) return json({ total: 0, hits: [] });
      const body = protvar(["A", "T"]);
      body.content.inputs[0].derivedGenomicVariants[0].genes[0].caddScore = 20;
      (body.content.inputs[0].derivedGenomicVariants[1].genes[0] as { caddScore: number | null }).caddScore = null;
      return json(body);
    });

    const result = await fetchPredictorData("TEST", "D116G", "P1");

    expect(result.locusResolution?.candidates?.map(c => [c.id, c.caddPhred, c.caddSource])).toEqual([
      ["1-200-C-A", 20, "ProtVar"],
      ["1-200-C-T", null, null],
    ]);
  });
});

describe("cases that stay on the VEP protein ladder", () => {
  const expectLadder = async (variant = "D116G") => {
    const result = await fetchPredictorData("TEST", variant, "P1");
    expect(hgvsCalls().length).toBeGreaterThan(0);
    expect(result.locusResolution?.route).not.toBe("vep-coordinate");
    return result;
  };

  it("an isoform offset: the store has no row at this residue number", async () => {
    mocks.rows.mockResolvedValue([]);
    const result = await expectLadder();
    expect(result.gnomadVariantId).toBe("1-200-C-A");
  });

  it.each([
    ["the store names an allele ProtVar does not list", [row("G")], ["A"]],
    ["the store names one more allele than ProtVar", [row("A"), row("G")], ["A"]],
    ["a stored row has no genomic position", [row("A", { pos_genomic: null })], ["A"]],
  ])("contradicting evidence: %s", async (_label, rows, alts) => {
    mocks.rows.mockResolvedValue(rows);
    serve(alts);
    await expectLadder();
  });

  it.each(["down", "partial"] as const)("ProtVar %s", async state => {
    serve(state);
    await expectLadder();
  });

  it("ProtVar lists no allele for this residue on the canonical isoform", async () => {
    serve([]);
    await expectLadder();
  });

  it("an intrinsically ambiguous change for which only one allele is named", async () => {
    mocks.rows.mockResolvedValue([row("A", { aaref: "Q", aaalt: "H", pos: 867 })]);
    mocks.fetch.mockImplementation(async (url: string) => {
      const body = protvar(["A"]);
      Object.assign(body.content.inputs[0].derivedGenomicVariants[0].genes[0].isoforms[0], { isoformPosition: 867, refAA: "Gln", variantAA: "His" });
      return url.includes("ProtVar") ? json(body) : url.includes("myvariant") ? json({ hits: [] }) : json(vep());
    });
    await fetchPredictorData("TEST", "Q867H", "P1");
    expect(hgvsCalls().length).toBeGreaterThan(0);
  });

  it("a provider outage everywhere stays retryable and is not cached", async () => {
    mocks.fetch.mockImplementation(async () => json({}, 503));
    const result = await expectLadder();
    expect(result.locusResolution).toMatchObject({ retryable: true, failureKind: "transient-provider" });
    expect(mocks.l2.size).toBe(0);
  });
});

describe("cases that never ask the store or ProtVar ahead of VEP", () => {
  it.each(["p.Asp116del", "p.Glu746_Ala750del", "p.Asp116Ter", "p.Asp116=", "p.Asp116Asp", "p.Asp116delinsGly", "c.347A>G"])(
    "non-missense notation %s", async variant => {
      await fetchPredictorData("TEST", variant, "P1");
      expect(mocks.rows).not.toHaveBeenCalled();
      expect(hgvsCalls().length).toBeGreaterThan(0);
    });

  it.each([
    ["the local store is not installed", () => mocks.available.mockReturnValue(false), "P1"],
    ["UniProt's canonical transcript could not be read", () => mocks.transcripts.mockResolvedValue({ refseqId: null, ensemblId: null }), "P1"],
    ["no UniProt accession was given", () => undefined, undefined],
  ])("when %s", async (_label, arrange, accession) => {
    arrange();
    await fetchPredictorData("TEST", "D116G", accession);
    expect(mocks.rows).not.toHaveBeenCalled();
    expect(hgvsCalls().length).toBeGreaterThan(0);
  });
});
