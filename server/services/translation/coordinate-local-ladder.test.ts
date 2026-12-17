import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { coordinateLocalLadderEnabled } from "./fast-rungs.ts";
import {
  parseEligibleGrch38Snv,
  resolveCoordinate,
} from "./coordinate-resolver.ts";
import { CoordinateResolutionError, TRANSLATION_PROVIDER_LABELS } from "./types.ts";
import { clearAllCaches } from "../infra/cache.ts";
import { resetHostStateForTests } from "../infra/http-client.ts";
import {
  queryLocalDbnsfpStrictManeReading,
  setLocalDbnsfpForTesting,
} from "../prediction/dbnsfp_local.ts";
import { computeRuleBasedACMG } from "../prediction/acmg.ts";
import { makeLocusRunner } from "../prediction/predictors/speculative-locus.ts";
import { LOCUS_POLICY_VERSION } from "../../../src/shared/locusResolution.ts";
import type { PredictorData } from "../../../src/shared/contracts.ts";

const jsonResponse = (body: unknown, status = 200) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  }) as any;

const textResponse = (body: string, status = 200) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => body,
  }) as any;

function createTestDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE variant_scores (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      gene TEXT NOT NULL,
      chr TEXT,
      pos_genomic INTEGER,
      transcript TEXT,
      aaref TEXT,
      aaalt TEXT,
      pos INTEGER NOT NULL,
      ref TEXT,
      alt TEXT,
      aa_change TEXT,
      revel REAL,
      alphamissense REAL,
      gerp REAL,
      phylop REAL,
      bayesdel REAL,
      esm1b REAL,
      popeve REAL,
      cadd REAL,
      gnomad_ac INTEGER,
      gnomad_an INTEGER,
      gnomad_hom INTEGER,
      aou_ac INTEGER,
      aou_an INTEGER,
      aou_het INTEGER,
      aou_hom INTEGER,
      transcript_basis TEXT
    );
    CREATE TABLE gene_numbering (
      gene TEXT PRIMARY KEY,
      transcript TEXT,
      basis TEXT NOT NULL
    );
    CREATE TABLE build_meta (
      key TEXT PRIMARY KEY,
      value TEXT
    );
    INSERT INTO build_meta (key, value) VALUES ('dbnsfp_version', '5.4a');
  `);
  return db;
}

function insertRow(
  db: DatabaseSync,
  row: {
    gene: string;
    chr: string;
    pos_genomic: number;
    transcript: string;
    aaref: string;
    aaalt: string;
    pos: number;
    ref: string;
    alt: string;
    aa_change: string;
    transcript_basis: string;
  }
) {
  db.prepare(
    `INSERT INTO variant_scores
      (gene, chr, pos_genomic, transcript, aaref, aaalt, pos, ref, alt, aa_change, transcript_basis)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    row.gene,
    row.chr,
    row.pos_genomic,
    row.transcript,
    row.aaref,
    row.aaalt,
    row.pos,
    row.ref,
    row.alt,
    row.aa_change,
    row.transcript_basis
  );
}

// Synthetic 40-aa ACOT9 canonical vs +9 aa inserted MANE isoform (anchored unambiguously at K272 / K281)
// Prefix (12 aa) + 9-aa insertion in isoform-4 + Suffix (28 aa) where residue 22 in canonical == 31 in isoform-4 is K.
const ACOT9_PREFIX = "MDFGHTYKLQWP";
const ACOT9_INSERT = "VVVVVVVVV";
const ACOT9_SUFFIX = "ASDFGHJKLKMNQRSTVWYACDEFGHIK";
// Position 22 (1-based) in canonical is 'K' (index 21: 12 prefix + 9 into suffix -> index 9 of suffix is 'K'!)
const ACOT9_CANONICAL_SEQ = ACOT9_PREFIX + ACOT9_SUFFIX;
const ACOT9_ISOFORM4_SEQ = ACOT9_PREFIX + ACOT9_INSERT + ACOT9_SUFFIX;
const ACOT9_ISOFORMS_FASTA = [
  `>sp|Q9Y305|ACOT9_HUMAN Acyl-coenzyme A thioesterase 9 OS=Homo sapiens OX=9606 GN=ACOT9 PE=1 SV=2`,
  ACOT9_CANONICAL_SEQ,
  `>sp|Q9Y305-4|ACOT9_HUMAN Isoform 4 of Acyl-coenzyme A thioesterase 9 OS=Homo sapiens OX=9606 GN=ACOT9`,
  ACOT9_ISOFORM4_SEQ,
].join("\n");

function protvarPayload(
  genes: Array<{
    geneName: string;
    isoforms: Array<{
      accession: string;
      canonical: boolean;
      isoformPosition: number;
      refAA: string;
      variantAA: string;
      consequences?: string;
    }>;
  }>,
  coordinate: string
) {
  const [chromosome, position, refBase, altBase] = coordinate.split("-");
  const allele = { chromosome, position: Number(position), refBase, altBase };
  return {
    content: {
      inputs: [
        {
          type: "GENOMIC",
          ...allele,
          derivedGenomicVariants: [{ ...allele, genes }],
        },
      ],
    },
  };
}

describe("RN-12 coordinate local ladder (local-dbnsfp -> protvar -> ensembl-vep -> variant-validator)", () => {
  let db: DatabaseSync;
  let fetchSpy: any;
  const savedLadderFlag = process.env.COORDINATE_LOCAL_LADDER;

  beforeEach(() => {
    clearAllCaches(true);
    resetHostStateForTests();
    vi.restoreAllMocks();
    db = createTestDb();
    setLocalDbnsfpForTesting(db);
    process.env.COORDINATE_LOCAL_LADDER = "on";
  });

  afterEach(() => {
    fetchSpy?.mockRestore();
    setLocalDbnsfpForTesting(undefined);
    try {
      db.close();
    } catch {
      // ignore already closed
    }
    if (savedLadderFlag === undefined) delete process.env.COORDINATE_LOCAL_LADDER;
    else process.env.COORDINATE_LOCAL_LADDER = savedLadderFlag;
  });

  it("exposes human-facing labels for local-dbnsfp and protvar and honours COORDINATE_LOCAL_LADDER flag", () => {
    expect(TRANSLATION_PROVIDER_LABELS["local-dbnsfp"]).toBe("Local dbNSFP (MANE Select)");
    expect(TRANSLATION_PROVIDER_LABELS.protvar).toBe("EMBL-EBI ProtVar (ebi.ac.uk)");

    delete process.env.COORDINATE_LOCAL_LADDER;
    expect(coordinateLocalLadderEnabled()).toBe(false); // off by default under Vitest
    process.env.COORDINATE_LOCAL_LADDER = "on";
    expect(coordinateLocalLadderEnabled()).toBe(true);
    process.env.COORDINATE_LOCAL_LADDER = "off";
    expect(coordinateLocalLadderEnabled()).toBe(false);
    process.env.COORDINATE_LOCAL_LADDER = "0";
    expect(coordinateLocalLadderEnabled()).toBe(false);
    process.env.COORDINATE_LOCAL_LADDER = "true";
    expect(coordinateLocalLadderEnabled()).toBe(true);
  });

  it("strictly parses eligible GRCh38 SNVs and rejects cDNA, indels, MNVs and GRCh37", () => {
    expect(parseEligibleGrch38Snv("12-102851753-C-T", "GRCh38")).toEqual({
      chrom: "12",
      pos: 102851753,
      ref: "C",
      alt: "T",
    });
    expect(parseEligibleGrch38Snv("chr12:g.102851753C>T", "GRCh38")).toEqual({
      chrom: "12",
      pos: 102851753,
      ref: "C",
      alt: "T",
    });
    expect(parseEligibleGrch38Snv("NC_000012.12:g.102851753C>T", "GRCh38")).toEqual({
      chrom: "12",
      pos: 102851753,
      ref: "C",
      alt: "T",
    });

    // Reject GRCh37, GRCh37 RefSeq accessions, cDNA, indels, MNVs, and same-base no-ops
    expect(parseEligibleGrch38Snv("chr12:g.102851753C>T", "GRCh37")).toBeNull();
    expect(parseEligibleGrch38Snv("NC_000012.11:g.102851753C>T", "GRCh38")).toBeNull();
    expect(parseEligibleGrch38Snv("NM_000546.6:c.524G>A", "GRCh38")).toBeNull();
    expect(parseEligibleGrch38Snv("ENST00000269305.9:c.524G>A", "GRCh38")).toBeNull();
    expect(parseEligibleGrch38Snv("chr7:g.140753335_140753336delinsTT", "GRCh38")).toBeNull();
    expect(parseEligibleGrch38Snv("7-117559590-ATCT-A", "GRCh38")).toBeNull();
    expect(parseEligibleGrch38Snv("chr12:g.102851753C>C", "GRCh38")).toBeNull();
  });

  it("resolves a cold GRCh38 SNV via local-dbnsfp (MANE == canonical) in < 200 ms with 0 Ensembl/VV calls", async () => {
    insertRow(db, {
      gene: "TP53",
      chr: "17",
      pos_genomic: 7675088,
      transcript: "ENST00000269305",
      aaref: "R",
      aaalt: "H",
      pos: 175,
      ref: "C",
      alt: "T",
      aa_change: "p.Arg175His",
      transcript_basis: "mane",
    });
    db.prepare("INSERT INTO gene_numbering (gene, transcript, basis) VALUES (?, ?, ?)").run(
      "TP53",
      "ENST00000269305",
      "mane"
    );

    const calledUrls: string[] = [];
    fetchSpy = vi.spyOn(global, "fetch").mockImplementation(async (url: any) => {
      const u = String(url);
      calledUrls.push(u);
      if (u.includes("rest.uniprot.org/uniprotkb/search")) {
        return jsonResponse({ results: [{ primaryAccession: "P04637" }] });
      }
      if (u.includes("rest.uniprot.org/uniprotkb/P04637.json")) {
        return jsonResponse({
          primaryAccession: "P04637",
          genes: [{ geneName: { value: "TP53" } }],
          uniProtKBCrossReferences: [
            {
              database: "Ensembl",
              id: "ENST00000269305.9",
              isoformId: "P04637-1",
              properties: [{ key: "ProteinId", value: "ENSP00000269305.4" }],
            },
          ],
        });
      }
      throw new Error(`Unexpected outbound call: ${u}`);
    });

    const t0 = performance.now();
    const outcome = await resolveCoordinate("chr17:g.7675088C>T", "GRCh38");
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(200);
    expect(outcome.consequence.provider).toBe("local-dbnsfp");
    expect(outcome.usedFallback).toBe(false);
    expect(outcome.cacheHit).toBe(false);
    expect(outcome.proteinChangeFound).toBe(true);
    expect(outcome.numbering?.status).toBe("canonical");
    expect(outcome.numbering?.canonicalAccession).toBe("P04637");
    expect(outcome.numbering?.consequence.hgvsp).toBe("p.Arg175His");
    expect(calledUrls.some((u) => u.includes("ensembl.org") || u.includes("variantvalidator.org"))).toBe(false);
  });

  it("resolves a cold GRCh38 SNV via local-dbnsfp when MANE != canonical (remapped onto canonical UniProt) with 0 Ensembl/VV calls", async () => {
    insertRow(db, {
      gene: "ACOT9",
      chr: "X",
      pos_genomic: 23705858,
      transcript: "ENST00000379303",
      aaref: "K",
      aaalt: "N",
      pos: 31, // position 31 on Q9Y305-4 -> position 22 on canonical Q9Y305-1
      ref: "C",
      alt: "A",
      aa_change: "p.Lys31Asn",
      transcript_basis: "mane",
    });
    db.prepare("INSERT INTO gene_numbering (gene, transcript, basis) VALUES (?, ?, ?)").run(
      "ACOT9",
      "ENST00000379303",
      "mane"
    );

    const calledUrls: string[] = [];
    fetchSpy = vi.spyOn(global, "fetch").mockImplementation(async (url: any) => {
      const u = String(url);
      calledUrls.push(u);
      if (u.includes("rest.uniprot.org/uniprotkb/search?query=gene_exact:ACOT9")) {
        return jsonResponse({ results: [{ primaryAccession: "Q9Y305" }] });
      }
      if (u.includes("rest.uniprot.org/uniprotkb/Q9Y305.json")) {
        return jsonResponse({
          primaryAccession: "Q9Y305",
          genes: [{ geneName: { value: "ACOT9" } }],
          uniProtKBCrossReferences: [
            { database: "Ensembl", id: "ENST00000379303.7", isoformId: "Q9Y305-4" },
            { database: "Ensembl", id: "ENST00000379300.5", isoformId: "Q9Y305-1" },
          ],
        });
      }
      if (u.includes("format=fasta") && u.includes("includeIsoform=true")) {
        return textResponse(ACOT9_ISOFORMS_FASTA);
      }
      throw new Error(`Unexpected outbound call: ${u}`);
    });

    const t0 = performance.now();
    const outcome = await resolveCoordinate("chrX:g.23705858C>A", "GRCh38");
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(200);
    expect(outcome.consequence.provider).toBe("local-dbnsfp");
    expect(outcome.usedFallback).toBe(false);
    expect(outcome.numbering?.status).toBe("remapped");
    expect(outcome.numbering?.canonicalAccession).toBe("Q9Y305");
    expect(outcome.numbering?.fromIsoform).toBe("Q9Y305-4");
    expect(outcome.numbering?.consequence.hgvsp).toBe("p.Lys22Asn");
    expect(calledUrls.some((u) => u.includes("ensembl.org") || u.includes("variantvalidator.org"))).toBe(false);
  });

  it("treats an unverified local MANE hit as a MISS (never returning unverified) and continues down the ladder", async () => {
    insertRow(db, {
      gene: "PAH",
      chr: "12",
      pos_genomic: 102851753,
      transcript: "ENST00000553106",
      aaref: "R",
      aaalt: "W",
      pos: 408,
      ref: "G",
      alt: "A",
      aa_change: "p.Arg408Trp",
      transcript_basis: "mane",
    });
    db.prepare("INSERT INTO gene_numbering (gene, transcript, basis) VALUES (?, ?, ?)").run(
      "PAH",
      "ENST00000553106",
      "mane"
    );

    fetchSpy = vi.spyOn(global, "fetch").mockImplementation(async (url: any) => {
      const u = String(url);
      // Single-isoform UniProt entry returns no isoformId xrefs -> local-dbnsfp is unverified -> MISS
      if (u.includes("rest.uniprot.org/uniprotkb/P00439.json")) {
        return jsonResponse({
          primaryAccession: "P00439",
          genes: [{ geneName: { value: "PAH" } }],
          uniProtKBCrossReferences: [{ database: "Ensembl", id: "ENST00000553106.5" }],
        });
      }
      if (u.includes("ebi.ac.uk/ProtVar/api/mapping")) {
        return jsonResponse(
          protvarPayload([
            {
              geneName: "PAH",
              isoforms: [
                { accession: "P00439", canonical: true, isoformPosition: 408, refAA: "Arg", variantAA: "Trp" },
              ],
            },
          ], "12-102851753-G-A")
        );
      }
      throw new Error(`Unexpected call: ${u}`);
    });

    const outcome = await resolveCoordinate("12-102851753-G-A", "GRCh38");
    expect(outcome.consequence.provider).toBe("protvar");
    expect(outcome.usedFallback).toBe(false);
    expect(outcome.numbering?.status).toBe("canonical");
    expect(outcome.attempts.map((a) => a.provider)).toEqual(["local-dbnsfp", "protvar"]);
    expect(outcome.attempts[0].ok).toBe(false);
    expect(outcome.attempts[1].ok).toBe(true);
    // ProtVar keeps absent MANE/HGVSc fields honestly absent.
    const tc = outcome.consequence.transcript_consequences[0];
    expect(tc.swissprot).toEqual(["P00439"]);
    expect(tc.uniprot_isoform).toEqual(["P00439"]);
    expect(tc.mane_select).toBeUndefined();
    expect(tc.hgvsc).toBeUndefined();
  });

  it("defers overlapping 2-gene loci, readthrough hyphenated genes, and ENSG/LOC placeholders to remote", async () => {
    // 1. Overlapping 2-gene locus (PDF + COG8)
    insertRow(db, {
      gene: "PDF",
      chr: "16",
      pos_genomic: 69362000,
      transcript: "ENST00000297261",
      aaref: "A",
      aaalt: "V",
      pos: 50,
      ref: "C",
      alt: "T",
      aa_change: "p.Ala50Val",
      transcript_basis: "mane",
    });
    insertRow(db, {
      gene: "COG8",
      chr: "16",
      pos_genomic: 69362000,
      transcript: "ENST00000334455",
      aaref: "G",
      aaalt: "R",
      pos: 88,
      ref: "C",
      alt: "T",
      aa_change: "p.Gly88Arg",
      transcript_basis: "ensembl-canonical",
    });
    // 2. Readthrough hyphenated gene
    insertRow(db, {
      gene: "ANKHD1-EIF4EBP3",
      chr: "5",
      pos_genomic: 140415000,
      transcript: "ENST00000394722",
      aaref: "R",
      aaalt: "Q",
      pos: 100,
      ref: "G",
      alt: "A",
      aa_change: "p.Arg100Gln",
      transcript_basis: "mane",
    });
    // 3. Unnamed ENSG placeholder
    insertRow(db, {
      gene: "ENSG00000259001",
      chr: "1",
      pos_genomic: 1234567,
      transcript: "ENST00000555555",
      aaref: "L",
      aaalt: "P",
      pos: 12,
      ref: "T",
      alt: "C",
      aa_change: "p.Leu12Pro",
      transcript_basis: "mane",
    });
    db.prepare("INSERT INTO gene_numbering (gene, transcript, basis) VALUES (?, ?, ?)").run("PDF", "ENST00000297261", "mane");
    db.prepare("INSERT INTO gene_numbering (gene, transcript, basis) VALUES (?, ?, ?)").run("ANKHD1-EIF4EBP3", "ENST00000394722", "mane");
    db.prepare("INSERT INTO gene_numbering (gene, transcript, basis) VALUES (?, ?, ?)").run("ENSG00000259001", "ENST00000555555", "mane");

    expect(await queryLocalDbnsfpStrictManeReading("16", 69362000, "C", "T")).toBeNull();
    expect(await queryLocalDbnsfpStrictManeReading("5", 140415000, "G", "A")).toBeNull();
    expect(await queryLocalDbnsfpStrictManeReading("1", 1234567, "T", "C")).toBeNull();

    // Verify full ladder defers to ensembl-vep on overlapping locus
    fetchSpy = vi.spyOn(global, "fetch").mockImplementation(async (url: any) => {
      const u = String(url);
      if (u.includes("ebi.ac.uk/ProtVar/api/mapping")) {
        return jsonResponse(protvarPayload([], "16-69362000-C-T"));
      }
      if (u.includes("rest.ensembl.org/vep")) {
        return jsonResponse([
          {
            seq_region_name: "16",
            start: 69362000,
            allele_string: "C/T",
            transcript_consequences: [
              {
                transcript_id: "ENST00000334455",
                mane_select: "NM_032382.5",
                hgvsp: "ENSP00000334455.2:p.Gly88Arg",
                amino_acids: "G/R",
                uniprot_isoform: ["Q96MW5-1"],
                gene_symbol: "COG8",
                swissprot: ["Q96MW5.1"],
              },
            ],
          },
        ]);
      }
      throw new Error(`Unexpected call: ${u}`);
    });

    const outcome = await resolveCoordinate("chr16:g.69362000C>T", "GRCh38");
    expect(outcome.consequence.provider).toBe("ensembl-vep");
    expect(outcome.usedFallback).toBe(false);
    expect(outcome.attempts.map((a) => a.provider)).toEqual(["local-dbnsfp", "protvar", "ensembl-vep"]);
    expect(outcome.attempts[0].ok).toBe(false);
    expect(outcome.attempts[1].ok).toBe(false);
    expect(outcome.attempts[2].ok).toBe(true);
  });

  it("continues from canonical-synonymous ProtVar locus down to ensembl-vep non-MANE missense", async () => {
    fetchSpy = vi.spyOn(global, "fetch").mockImplementation(async (url: any) => {
      const u = String(url);
      if (u.includes("ebi.ac.uk/ProtVar/api/mapping")) {
        return jsonResponse(
          protvarPayload([
            {
              geneName: "UGT2B7",
              isoforms: [
                { accession: "P16662", canonical: true, isoformPosition: 120, refAA: "Arg", variantAA: "Arg", consequences: "synonymous" },
              ],
            },
          ], "4-69098595-A-C")
        );
      }
      if (u.includes("rest.ensembl.org/vep")) {
        return jsonResponse([
          {
            seq_region_name: "4",
            start: 69098595,
            allele_string: "A/C",
            transcript_consequences: [
              {
                transcript_id: "ENST00000508661",
                canonical: 0,
                hgvsp: "ENSP00000422414.1:p.Arg115Ser",
                amino_acids: "R/S",
                uniprot_isoform: ["P16662-1"],
                gene_symbol: "UGT2B7",
                swissprot: ["P16662.2"],
              },
            ],
          },
        ]);
      }
      throw new Error(`Unexpected call: ${u}`);
    });

    const outcome = await resolveCoordinate("chr4:g.69098595A>C", "GRCh38");
    expect(outcome.consequence.provider).toBe("ensembl-vep");
    expect(outcome.numbering?.consequence.hgvsp).toBe("ENSP00000422414.1:p.Arg115Ser");
    expect(outcome.attempts.map((a) => a.provider)).toEqual(["local-dbnsfp", "protvar", "ensembl-vep"]);
    expect(outcome.attempts[1].ok).toBe(false);
    expect(outcome.attempts[2].ok).toBe(true);
  });

  it("falls through smoothly when ProtVar fails or times out to ensembl-vep -> variant-validator, and preserves upstream_unavailable on total outage", async () => {
    // 1. ProtVar 503 + Ensembl 500 -> VariantValidator answers cleanly
    fetchSpy = vi.spyOn(global, "fetch").mockImplementation(async (url: any) => {
      const u = String(url);
      if (u.includes("ebi.ac.uk/ProtVar/api/mapping")) {
        return jsonResponse({ error: "unavailable" }, 503);
      }
      if (u.includes("rest.ensembl.org/vep")) {
        return jsonResponse({ error: "bad request" }, 400);
      }
      if (u.includes("rest.variantvalidator.org")) {
        return jsonResponse({
          "NM_000546.6:c.524G>A": {
            gene_symbol: "TP53",
            hgvs_predicted_protein_consequence: { tlr: "NP_000537.3:p.(Arg175His)" },
            annotations: { chromosome: "17", mane_select: true },
            primary_assembly_loci: { grch38: { vcf: { alt: "T", chr: "17", pos: "7675088", ref: "C" } } },
          },
        });
      }
      throw new Error(`Unexpected call: ${u}`);
    });

    const outcome = await resolveCoordinate("chr17:g.7675088C>T", "GRCh38");
    expect(outcome.consequence.provider).toBe("variant-validator");
    expect(outcome.usedFallback).toBe(true);
    expect(outcome.attempts.map((a) => a.provider)).toEqual([
      "local-dbnsfp",
      "protvar",
      "ensembl-vep",
      "variant-validator",
    ]);

    // 2. Hanging ProtVar times out within its bounded 2.5s window and falls through cleanly to ensembl-vep
    clearAllCaches(true);
    resetHostStateForTests();
    fetchSpy.mockImplementation(async (url: any, init: any) => {
      const u = String(url);
      if (u.includes("ebi.ac.uk/ProtVar/api/mapping")) {
        return await new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      }
      if (u.includes("rest.ensembl.org/vep")) {
        return jsonResponse([
          {
            seq_region_name: "17",
            start: 7675088,
            allele_string: "C/T",
            transcript_consequences: [
              {
                transcript_id: "ENST00000269305",
                mane_select: "NM_000546.6",
                hgvsp: "ENSP00000269305.4:p.Arg175His",
                amino_acids: "R/H",
                uniprot_isoform: ["P04637-1"],
                gene_symbol: "TP53",
                swissprot: ["P04637.1"],
              },
            ],
          },
        ]);
      }
      throw new Error(`Unexpected call: ${u}`);
    });

    const t0 = performance.now();
    const afterTimeout = await resolveCoordinate("chr17:g.7675088C>T", "GRCh38", undefined, {
      budgetMs: 10_000,
    });
    const timeoutElapsedMs = performance.now() - t0;
    expect(timeoutElapsedMs).toBeLessThan(5_000);
    expect(afterTimeout.consequence.provider).toBe("ensembl-vep");
    expect(afterTimeout.usedFallback).toBe(false);
    expect(afterTimeout.attempts.map((a) => a.provider)).toEqual([
      "local-dbnsfp",
      "protvar",
      "ensembl-vep",
    ]);
    expect(afterTimeout.attempts[1].ok).toBe(false);
    expect(afterTimeout.attempts[2].ok).toBe(true);

    // 3. Local miss + ProtVar outage + VEP outage + VV outage -> must classify as upstream_unavailable (503), NOT not_found (404)!
    clearAllCaches(true);
    resetHostStateForTests();
    fetchSpy.mockImplementation(async () => {
      throw new Error("fetch failed");
    });

    try {
      await resolveCoordinate("chr17:g.7675089C>T", "GRCh38", undefined, { budgetMs: 5_000 });
      expect.unreachable("should have thrown CoordinateResolutionError");
    } catch (err: any) {
      expect(err).toBeInstanceOf(CoordinateResolutionError);
      expect(err.kind).toBe("upstream_unavailable");
    }
  });

  it("bypasses local-dbnsfp and protvar completely for cDNA, indels/MNVs, and GRCh37", async () => {
    const calledUrls: string[] = [];
    fetchSpy = vi.spyOn(global, "fetch").mockImplementation(async (url: any) => {
      const u = String(url);
      calledUrls.push(u);
      if (u.includes("ensembl.org/vep")) {
        return jsonResponse([
          {
            seq_region_name: "17",
            start: 7675088,
            allele_string: "C/T",
            transcript_consequences: [
              {
                transcript_id: "ENST00000269305",
                mane_select: "NM_000546.6",
                hgvsp: "ENSP00000269305.4:p.Arg175His",
                amino_acids: "R/H",
                uniprot_isoform: ["P04637-1"],
                gene_symbol: "TP53",
                swissprot: ["P04637.1"],
              },
            ],
          },
        ]);
      }
      throw new Error(`Unexpected call: ${u}`);
    });

    const cases: Array<[string, "GRCh38" | "GRCh37"]> = [
      ["NM_000546.6:c.524G>A", "GRCh38"],
      ["ENST00000269305.9:c.524G>A", "GRCh38"],
      ["chr7:g.140753335_140753336delinsTT", "GRCh38"],
      ["chr17:g.7578406C>T", "GRCh37"],
    ];

    for (const [notation, assembly] of cases) {
      calledUrls.length = 0;
      const outcome = await resolveCoordinate(notation, assembly);
      expect(outcome.consequence.provider).toBe("ensembl-vep");
      expect(outcome.usedFallback).toBe(false);
      expect(outcome.attempts.map((a) => a.provider)).toEqual(["ensembl-vep"]);
      expect(calledUrls.some((u) => u.includes("ProtVar"))).toBe(false);
    }
  });

  it("proves end-to-end ACMG clinical & predictor equivalence across local-dbnsfp, protvar, ensembl-vep, and speculative-locus kept/discarded/off", async () => {
    insertRow(db, {
      gene: "TP53",
      chr: "17",
      pos_genomic: 7675088,
      transcript: "ENST00000269305",
      aaref: "R",
      aaalt: "H",
      pos: 175,
      ref: "C",
      alt: "T",
      aa_change: "p.Arg175His",
      transcript_basis: "mane",
    });
    db.prepare("INSERT INTO gene_numbering (gene, transcript, basis) VALUES (?, ?, ?)").run(
      "TP53",
      "ENST00000269305",
      "mane"
    );

    const resolveViaProvider = async (mode: "local-dbnsfp" | "protvar" | "ensembl-vep") => {
      clearAllCaches(true);
      resetHostStateForTests();
      setLocalDbnsfpForTesting(mode === "local-dbnsfp" ? db : null);
      process.env.COORDINATE_LOCAL_LADDER = mode === "ensembl-vep" ? "off" : "on";

      fetchSpy = vi.spyOn(global, "fetch").mockImplementation(async (url: any) => {
        const u = String(url);
        if (u.includes("rest.uniprot.org/uniprotkb/search")) {
          return jsonResponse({ results: [{ primaryAccession: "P04637" }] });
        }
        if (u.includes("rest.uniprot.org/uniprotkb/P04637.json")) {
          return jsonResponse({
            primaryAccession: "P04637",
            genes: [{ geneName: { value: "TP53" } }],
            uniProtKBCrossReferences: [
              { database: "Ensembl", id: "ENST00000269305.9", isoformId: "P04637-1" },
            ],
          });
        }
        if (u.includes("ebi.ac.uk/ProtVar/api/mapping")) {
          return jsonResponse(
            protvarPayload([
              {
                geneName: "TP53",
                isoforms: [
                  { accession: "P04637", canonical: true, isoformPosition: 175, refAA: "Arg", variantAA: "His" },
                ],
              },
            ], "17-7675088-C-T")
          );
        }
        if (u.includes("rest.ensembl.org/vep")) {
          return jsonResponse([
            {
              seq_region_name: "17",
              start: 7675088,
              allele_string: "C/T",
              transcript_consequences: [
                {
                  transcript_id: "ENST00000269305",
                  mane_select: "NM_000546.6",
                  hgvsp: "ENSP00000269305.4:p.Arg175His",
                  amino_acids: "R/H",
                  uniprot_isoform: ["P04637-1"],
                  gene_symbol: "TP53",
                  swissprot: ["P04637.1"],
                },
              ],
            },
          ]);
        }
        throw new Error(`Unexpected call in ${mode}: ${u}`);
      });

      const outcome = await resolveCoordinate("chr17:g.7675088C>T", "GRCh38");
      expect(outcome.consequence.provider).toBe(mode);
      return outcome;
    };

    const localOutcome = await resolveViaProvider("local-dbnsfp");
    const protvarOutcome = await resolveViaProvider("protvar");
    const vepOutcome = await resolveViaProvider("ensembl-vep");

    // All three providers resolve the exact same canonical gene, UniProt accession, and protein change
    const canonicalTuple = (o: Awaited<ReturnType<typeof resolveCoordinate>>) => ({
      gene: o.numbering!.consequence.gene_symbol,
      uniprotId: o.numbering!.canonicalAccession,
      hgvsp: o.numbering!.consequence.hgvsp.split(":").pop(),
      coordinate: `${o.consequence.seq_region_name}-${o.consequence.start}-${o.consequence.allele_string?.replace("/", "-")}`,
    });
    expect(canonicalTuple(localOutcome)).toEqual(canonicalTuple(vepOutcome));
    expect(canonicalTuple(protvarOutcome)).toEqual(canonicalTuple(vepOutcome));

    // Speculative-locus runner: kept vs discarded vs off produce identical locus-dependent evidence
    const realPred: PredictorData = {
      available: true,
      amPathogenicity: 0.98,
      amClass: "likely_pathogenic",
      caddPhred: 31,
      gnomadVariantId: "17-7675088-C-T",
      gnomadVariantAssembly: "GRCh38",
      transcriptId: "ENST00000269305",
      isManeSelect: true,
      isManePlusClinical: false,
      isCanonical: true,
      canonicalEnsemblId: null,
      source: "Ensembl VEP API (coordinate)",
      locusResolution: {
        route: "vep-coordinate",
        canonicalBy: "vep",
        retryable: false,
        policyVersion: LOCUS_POLICY_VERSION,
        steps: [],
      },
    } as PredictorData;

    const matchingSpec: PredictorData = {
      ...realPred,
      amPathogenicity: null,
      amClass: null,
      caddPhred: null,
      isCanonical: false,
      source: "speculative locus (local store; superseded by Ensembl VEP)",
    };
    const mismatchingSpec: PredictorData = {
      ...matchingSpec,
      transcriptId: "ENST00000999999",
    };

    const runDependent = async (locusPromise: Promise<PredictorData | null>) => {
      const p = await locusPromise;
      return {
        gnomadFrequency: p?.gnomadVariantId === "17-7675088-C-T" ? 0 : 0.05,
        gnomadStatus: "absent" as const,
        revelScore: 0.96,
        bayesDelScore: 0.58,
        esm1bScore: -13.2,
      };
    };

    const keptRunner = makeLocusRunner(Promise.resolve(matchingSpec), Promise.resolve(realPred), true);
    const discardedRunner = makeLocusRunner(Promise.resolve(mismatchingSpec), Promise.resolve(realPred), true);
    const offRunner = makeLocusRunner(Promise.resolve(null), Promise.resolve(realPred), false);

    const [keptCons, discardedCons, offCons] = await Promise.all([
      keptRunner.run(runDependent),
      discardedRunner.run(runDependent),
      offRunner.run(runDependent),
    ]);
    expect(keptRunner.outcome()).toBe("kept");
    expect(discardedRunner.outcome()).toBe("discarded");
    expect(offRunner.outcome()).toBe("none");

    const buildAcmg = (
      o: Awaited<ReturnType<typeof resolveCoordinate>>,
      cons: Awaited<ReturnType<typeof runDependent>>
    ) => {
      const t = canonicalTuple(o);
      return computeRuleBasedACMG({
        gene: t.gene!,
        variant: t.hgvsp!,
        predictorData: realPred,
        conservationData: {
          available: true,
          gnomadFrequency: cons.gnomadFrequency,
          gnomadStatus: cons.gnomadStatus,
          revelScore: cons.revelScore,
          bayesDelScore: cons.bayesDelScore,
          esm1bScore: cons.esm1bScore,
          caddPhred: 31,
          phyloP100way: 9.1,
        },
        clinvar: { classification: "Pathogenic", uid: "12374", reviewStatus: "reviewed by expert panel" },
        structuralEvidence: { foldxDdg: 3.8, plddt: 92 },
      } as any);
    };

    const acmgLocalKept = buildAcmg(localOutcome, keptCons);
    const acmgProtvarDiscarded = buildAcmg(protvarOutcome, discardedCons);
    const acmgVepOff = buildAcmg(vepOutcome, offCons);

    expect(acmgLocalKept).toEqual(acmgVepOff);
    expect(acmgProtvarDiscarded).toEqual(acmgVepOff);
  });
});
