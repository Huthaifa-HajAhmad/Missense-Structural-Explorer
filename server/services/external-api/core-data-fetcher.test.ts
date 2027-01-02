import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fetchCoreVariantData } from "./core-data-fetcher.ts";
import type { ParsedVariantContext } from "../orchestration/variant-context.ts";
import { noteCacheRead } from "../infra/cache-scope.ts";
import { hasRetryableSourceFailure } from "../../../src/shared/serviceStatus.ts";
import {
  flushObservabilityTelemetry,
  getCoreTelemetrySummary,
  resetObservabilityTelemetryForTests,
} from "../infra/observability-telemetry.ts";

vi.mock("./clinvar.ts", () => ({
  fetchClinVarData: vi.fn(async () => ({
    classification: "Pathogenic",
    conditions: "Phenylketonuria",
    reviewStatus: "criteria provided, multiple submitters, no conflicts",
    lastEvaluated: "2023-01-01"
  }))
}));

vi.mock("../prediction/index.ts", () => ({
  fetchPredictorData: vi.fn(async () => ({
    caddPhred: 28.5,
    revel: 0.85,
    amPathogenicity: 0.92,
    amClass: "pathogenic",
    gnomadVariantId: "12-102845012-G-A",
    // The gnomAD frequency lookup is now gated on the coordinate's build: the endpoint is
    // gnomAD r4 (GRCh38-only) and answers by numeric position, so an untagged coordinate is
    // refused rather than sent. Fixtures must declare the build they mean.
    gnomadVariantAssembly: "GRCh38"
  })),
  fetchConservationData: vi.fn(async () => ({
    revel: 0.85,
    bayesdel: 0.45,
    phylop: 7.2
  })),
  fetchConservationDataProgressive: vi.fn(async () => ({}))
}));

vi.mock("../structure/structure-fetcher.ts", () => ({
  fetchBestPdbStructure: vi.fn(async () => ({
    pdbId: "2PAH",
    chainId: "A",
    unpStart: 1,
    structStart: 1,
    resolution: 1.8
  })),
  fetchAlphafoldPdb: vi.fn(async () => "MOCK_AF_PDB"),
  fetchPdbFromRcsb: vi.fn(async () => "MOCK_RCSB_PDB")
}));

vi.mock("./string.ts", () => ({
  fetchStringInteractionsWithStatus: vi.fn(async () => ({
    partners: [{ preferredName: "QDPR", score: 0.95 }],
    status: "ok"
  }))
}));

vi.mock("./gnomad.ts", () => ({
  fetchGnomadGeneConstraint: vi.fn(async () => ({
    missense_z: 1.8,
    oe_mis: 0.72,
    pli: 0.95,
    isPP2Constrained: true
  })),
  fetchGnomadVariantFrequency: vi.fn(async () => ({
    maxAF: 0.00002,
    groupMaxAF: 0.00002,
    genomeAF: 0.00001,
    exomeAF: 0.00003,
    nHomozygous: 0,
    dataset: "gnomad_v4"
  })),
  fetchLocalPopulationFrequencies: vi.fn(async () => null)
}));

vi.mock("./uniprot.ts", () => ({
  fetchUniprotFeatures: vi.fn(async () => ({
    features: [
      { type: "Active site", start: 408, end: 408, description: "Catalytic core" }
    ]
  }))
}));

vi.mock("../stability/biophysics.ts", () => ({
  predictStructuralDisruption: vi.fn(async () => ({
    plddt: 92.5
  })),
  runEsm2Eval: vi.fn(async () => ({
    llr: -7.5,
    verdict: "deleterious"
  }))
}));


vi.mock("../prediction/landscape.ts", () => ({
  fetchLocalPopulationFrequencies: vi.fn(async () => null),
}));

vi.mock("../prediction/dbnsfp_local.ts", () => ({
  isLocalDbnsfpAvailable: vi.fn(() => false),
  isLocalDbnsfpStoreUnreadable: vi.fn(() => false),
  queryLocalDbnsfpVariant: vi.fn(async () => null),
  readLocalDbnsfpVersion: vi.fn(() => null)
}));

vi.mock("../orchestration/self-healer.ts", () => ({
  healCachedAnalysisIfPossible: vi.fn()
}));

vi.mock("../infra/analysis-db.ts", () => ({
  AnalysisDatabase: {
    getInstance: vi.fn(() => ({
      getVariantAnalysisAsync: vi.fn(async () => null),
      saveVariantAnalysisAsync: vi.fn(async () => {}),
      getExternalCacheAsync: vi.fn(async () => null),
      saveExternalCacheAsync: vi.fn(async () => {})
    }))
  }
}));

describe("Core Data Fetcher Service Unit Tests", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const baseContext: ParsedVariantContext = {
    gene: "PAH",
    variant: "p.Arg408Trp",
    uniprotId: "P00439",
    originalNotation: "p.Arg408Trp",
    acmgWeighting: "standard",
    sequence: "MKVLIVGLGNCGVFSLLDKN",
    pos: 408,
    residueIndex: "408",
    wildType: "Arg",
    mutant: "Trp",
    wt1Letter: "R",
    mut1Letter: "W"
  };

  it("measures burial using AlphaFold when experimental coordinates are unavailable", async () => {
    const { fetchPdbFromRcsb, fetchAlphafoldPdb } = await import("../structure/structure-fetcher.ts");
    const { predictStructuralDisruption } = await import("../stability/biophysics.ts");
    vi.mocked(fetchPdbFromRcsb).mockResolvedValueOnce(null);
    const result = await fetchCoreVariantData(baseContext, 2000);
    expect(fetchAlphafoldPdb).toHaveBeenCalledWith("P00439");
    expect(predictStructuralDisruption).toHaveBeenCalledWith("MOCK_AF_PDB", 408, "A", "alphafold");
    expect(result.disruptionPredictor?.structureLabel).toBe("AlphaFold model");
  });


  it("starts the AlphaFold download while the template lookup is still pending", async () => {
    const { fetchBestPdbStructure, fetchAlphafoldPdb } = await import("../structure/structure-fetcher.ts");
    let finishMapping = () => {};
    vi.mocked(fetchBestPdbStructure).mockImplementationOnce(() => new Promise(resolve => { finishMapping = () => resolve(null); }));
    const run = fetchCoreVariantData(baseContext, 2000);
    await vi.waitFor(() => expect(fetchAlphafoldPdb).toHaveBeenCalledWith("P00439"));
    finishMapping();

    expect((await run).disruptionPredictor?.structureLabel).toBe("AlphaFold model");
    expect(fetchAlphafoldPdb).toHaveBeenCalledTimes(1);
  });

  it("uses the experimental template even when the AlphaFold download fails first", async () => {
    const { fetchAlphafoldPdb } = await import("../structure/structure-fetcher.ts");
    const { predictStructuralDisruption } = await import("../stability/biophysics.ts");
    vi.mocked(fetchAlphafoldPdb).mockRejectedValueOnce(new Error("AlphaFold is down"));
    const result = await fetchCoreVariantData(baseContext, 2000);

    expect(predictStructuralDisruption).toHaveBeenCalledWith("MOCK_RCSB_PDB", 408, "A", "experimental");
    expect(result.serviceStatus.disruptionPredictor).toBe("ok");
  });

  it("should successfully fetch and assemble all core data components", async () => {
    const result = await fetchCoreVariantData(baseContext, 2000);

    expect(result).toBeDefined();
    expect(result.clinvar?.classification).toBe("Pathogenic");
    expect(result.predictorData?.caddPhred).toBe(28.5);
    expect(result.gnomadConstraint?.isPP2Constrained).toBe(true);
    expect(result.gnomadFrequency?.maxAF).toBe(0.00002);
    expect(result.resolvedPdbId).toBe("2PAH");
    expect(result.resolvedPdbSource).toBe("RCSB PDB");
    expect(result.ruleBasedInsights?.acmgVerdict).toBeDefined();

    // Verify service status map
    expect(result.serviceStatus.clinvar).toBe("ok");
    expect(result.serviceStatus.predictorData).toBe("ok");
    expect(result.serviceStatus.gnomadConstraint).toBe("ok");
    expect(result.serviceStatus.gnomadFrequency).toBe("ok");
    expect(result.serviceStatus.pdbMapping).toBe("ok");
  });

  /**
   * ─────────────────────────────────────────────────────────────────────────────
   * THE PREDICTOR'S COORDINATE, PAIRED WITH ITS BUILD
   * ─────────────────────────────────────────────────────────────────────────────
   * The predictors query Ensembl VEP BY POSITION, so a coordinate sent beside the wrong build is
   * the wrong-locus hazard `src/shared/assembly.ts` exists to prevent: a GRCh37 position handed to
   * a GRCh38 index either misses, or — where the reference base coincides — scores a DIFFERENT
   * locus and returns plausible numbers attributed to this variant.
   *
   * Two call sites used to build this pair by hand from the SUBMITTED fields
   * (`core-data-fetcher.ts` and `analysis-orchestrator.ts`), so a GRCh37 input reached the
   * predictor tagged GRCh37 and was lifted a second time downstream (or refused outright by every
   * GRCh38-only source). Both now call `predictorCoordinateFromContext`, and this test pins the
   * pair the TRANSLATION step verified — a by-hand pairing of `genomicCoordinates` + `assembly`
   * (the old behaviour, and the obvious "simplification") fails it.
   */
  it("queries the predictor with the lift-verified canonical pair, not the submitted GRCh37 pair", async () => {
    const { fetchPredictorData } = await import("../prediction/index.ts");
    /**
     * The real shape the translate route returns for `Chr1(GRCh37):g.1256452C>A`: the submitted
     * GRCh37 locus beside the verified canonical one (chr1:1,321,072, the INTS11/CPSF3L locus).
     */
    const liftedContext: ParsedVariantContext = {
      ...baseContext,
      assembly: "GRCh37",
      genomicCoordinates: "1-1256452-C-A",
      resolvedAssembly: "GRCh38",
      liftedGenomicCoordinates: "1-1321072-C-A"
    };

    await fetchCoreVariantData(liftedContext, 2000);

    expect(vi.mocked(fetchPredictorData)).toHaveBeenCalled();
    const coordinate = vi.mocked(fetchPredictorData).mock.calls[0][3];
    // Canonical position, canonical build — the pair, not one field of each.
    expect(coordinate).toEqual({ chrom: "1", pos: 1321072, ref: "C", alt: "A", assembly: "GRCh38" });
  });

  it("falls back to the submitted pair when the canonical locus arrives without its build", async () => {
    /**
     * A canonical coordinate with NO build is not ours to assume canonical (the same rule
     * `variant-parser` applies at intake): the pair is dropped and the submitted pair is used, so
     * the predictor lifts it itself exactly as it did before lift-first existed. Defaulting the
     * missing build to GRCh38 is `probably` right — which is why the guard, not the default, is
     * what the safety rests on.
     */
    const { fetchPredictorData } = await import("../prediction/index.ts");
    const unpairedContext: ParsedVariantContext = {
      ...baseContext,
      assembly: "GRCh37",
      genomicCoordinates: "1-1256452-C-A",
      liftedGenomicCoordinates: "1-1321072-C-A"
      // resolvedAssembly deliberately absent.
    };

    await fetchCoreVariantData(unpairedContext, 2000);

    const coordinate = vi.mocked(fetchPredictorData).mock.calls[0][3];
    expect(coordinate).toEqual({ chrom: "1", pos: 1256452, ref: "C", alt: "A", assembly: "GRCh37" });
  });

  /**
   * ─────────────────────────────────────────────────────────────────────────────
   * THE GENE-LEVEL CONSTRAINT IS NOT A LOCUS-DEPENDENT SOURCE
   * ─────────────────────────────────────────────────────────────────────────────
   * The pinned gnomAD v4.1.2 constraint snapshot is a local file the GENE SYMBOL alone indexes.
   * It used to wait behind the locus like every other gnomAD-derived source, so a run whose
   * Ensembl VEP ladder never settled inside the core budget recorded the LOCAL, offline dataset
   * as `timeout` and the header announced "gnomAD did not answer" for a provider that was never
   * the problem (FGFR3 p.Gly380Arg, 2026-11-08; gnomAD itself answers its frequency query in
   * 155–285 ms). Now: the gene-level record answers from the symbol, the locus only REFINES it
   * (transcript-matched row + regional O/E), and the record that answers fine-grained-when-late
   * must never cost us the answer that was already in hand.
   */
  it("serves the gene-level constraint from the symbol when the locus never settles", async () => {
    const { fetchPredictorData } = await import("../prediction/index.ts");
    const { fetchGnomadGeneConstraint } = await import("./gnomad.ts");
    vi.mocked(fetchGnomadGeneConstraint).mockClear();
    // The locus is stuck beyond the run's whole budget: the exact outage shape the RCA describes.
    vi.mocked(fetchPredictorData).mockReturnValueOnce(new Promise(() => {}) as never);

    const result = await fetchCoreVariantData(baseContext, 2000);

    expect(fetchGnomadGeneConstraint).toHaveBeenCalledOnce();
    expect(result.gnomadConstraint?.pli).toBe(0.95);
    expect(result.serviceStatus.gnomadConstraint).toBe("ok");
  }, 15_000);

  it("still refines the constraint with the locus-verified transcript and regional record", async () => {
    const { fetchPredictorData } = await import("../prediction/index.ts");
    const { fetchGnomadGeneConstraint } = await import("./gnomad.ts");
    vi.mocked(fetchGnomadGeneConstraint).mockClear();
    vi.mocked(fetchPredictorData).mockResolvedValueOnce({
      caddPhred: 28.5, revel: 0.85, amPathogenicity: 0.92, amClass: "pathogenic",
      transcriptId: "NM_000477.4",
      gnomadVariantId: "12-102845012-G-A",
      gnomadVariantAssembly: "GRCh38",
    } as never);

    const result = await fetchCoreVariantData(baseContext, 5000);

    const refined = vi.mocked(fetchGnomadGeneConstraint).mock.calls.find(call => call[2]?.transcriptId === "NM_000477.4");
    expect(refined).toBeDefined();
    expect(refined![2]!.coordinate).toEqual({ chrom: "12", pos: 102845012, ref: "G", alt: "A", assembly: "GRCh38" });
    // The refined read is the one the payload carries.
    expect(result.gnomadConstraint?.pli).toBe(0.95);
    expect(result.serviceStatus.gnomadConstraint).toBe("ok");
  }, 15_000);

  /**
   * The frequency lookup borrows the run's OWN deadline instead of living on a private 15 s that
   * two 15 s attempts can outlive (a run whose locus settled at second 40 expired its 45 s budget
   * while gnomAD's fetch was still retrying). The budget is OUR scheduling cap, not evidence about
   * the provider, so it must also be flagged `cappedByCaller` — the flag that keeps a budget-induced
   * timeout out of gnomAD's per-host circuit breaker.
   */
  it("passes the run's deadline into the gnomAD frequency fetch, capped against the provider's health", async () => {
    const { fetchGnomadVariantFrequency } = await import("./gnomad.ts");
    vi.mocked(fetchGnomadVariantFrequency).mockClear();

    await fetchCoreVariantData(baseContext, 5000);

    expect(vi.mocked(fetchGnomadVariantFrequency)).toHaveBeenCalled();
    const options = vi.mocked(fetchGnomadVariantFrequency).mock.calls[0]![1] as any;
    expect(typeof options.deadlineAt).toBe("number");
    expect(options.deadlineAt).toBeGreaterThan(Date.now() - 5000);
    expect(options.cappedByCaller).toBe(true);
  }, 15_000);

  it("does not query gnomAD with a coordinate whose build is unknown", async () => {
    // gnomAD r4 is GRCh38-only and answers by numeric position, so an id from another build whose
    // alleles coincide returns a DIFFERENT locus's frequency. Those frequencies drive
    // PM2/BA1/BS1/PS4, making this the highest-impact wrong number the pipeline can produce.
    // An untagged coordinate must therefore yield no frequency rather than a confident wrong one.
    // Both modules are already mocked at module scope; no dynamic import is needed.
    const { fetchPredictorData } = await import("../prediction/index.ts");
    const { fetchGnomadVariantFrequency } = await import("./gnomad.ts");
    vi.mocked(fetchGnomadVariantFrequency).mockClear();
    vi.mocked(fetchPredictorData).mockResolvedValueOnce({
      caddPhred: 28.5, revel: 0.85, amPathogenicity: 0.92, amClass: "pathogenic",
      gnomadVariantId: "12-102845012-G-A"
      // gnomadVariantAssembly deliberately absent.
    } as any);

    const result = await fetchCoreVariantData(baseContext, 2000);

    expect(fetchGnomadVariantFrequency).not.toHaveBeenCalled();
    expect(result.gnomadFrequency).toBeNull();
    /**
     * ...and the refusal must be RECORDED as one.
     *
     * This assertion is the one that matters clinically. The gate used to return `null` with no flag,
     * so the status became `not_found` — the same value a genuine confirmed absence carries — and the
     * ACMG classifier read it as one: a zero frequency and **PM2 awarded for a variant gnomAD was
     * never asked about**.
     */
    expect(result.serviceStatus.gnomadFrequency).toBe("unsupported-build");
  });

  describe("allele-bound local population evidence", () => {
    it.each(["ambiguous-allele", "incomplete-evidence", "transient-provider"])("withholds local and conservation AoU/gnomAD on %s without awarding frequency criteria", async (failureKind) => {
      const { fetchPredictorData, fetchConservationDataProgressive } = await import("../prediction/index.ts");
      const { fetchLocalPopulationFrequencies } = await import("../prediction/landscape.ts");
      const { isLocalDbnsfpAvailable } = await import("../prediction/dbnsfp_local.ts");
      const { fetchGnomadVariantFrequency } = await import("./gnomad.ts");
      vi.mocked(isLocalDbnsfpAvailable).mockReturnValueOnce(true);
      // A matching protein row exists locally, but its allele is not established by VEP.
      vi.mocked(fetchLocalPopulationFrequencies).mockResolvedValueOnce({
        gnomad: { maxAF: 0, genomeAC: 0, genomeAN: 100000 },
        aou: { aouAC: 0, aouAN: 100000, aouHet: 0, aouHom: 0 },
      });
      vi.mocked(fetchPredictorData).mockResolvedValueOnce({
        available: true, amPathogenicity: 0.8, caddPhred: null,
        gnomadVariantId: null, gnomadVariantAssembly: null,
        locusResolution: { route: "fallback", canonicalBy: null, retryable: failureKind === "transient-provider", failureKind, policyVersion: 2, steps: [] },
      } as any);
      vi.mocked(fetchConservationDataProgressive).mockResolvedValueOnce({
        revel: null, gerp: null, phylop: null,
        aouFrequency: { aouAC: 0, aouAN: 100000, aouHet: 0, aouHom: 0 },
      } as any);
      const previews: any[] = [];
      const result = await fetchCoreVariantData({ ...baseContext, variant: "p.Gln867His", pos: 867 }, 2000, undefined, partial => previews.push(partial));
      expect(fetchLocalPopulationFrequencies).not.toHaveBeenCalled();
      expect(fetchGnomadVariantFrequency).not.toHaveBeenCalled();
      expect(result.gnomadFrequency).toBeNull();
      expect(result.aouFrequency).toBeNull();
      expect(result.aouLookup).toBeNull(); // withheld is not local absence or an installation failure
      expect(result.conservationData?.aouFrequency).toBeNull();
      expect(result.serviceStatus.gnomadFrequency).toBe("unsupported-build");
      expect(result.ruleBasedInsights).not.toBeNull();
      expect(result.ruleBasedInsights!.acmgCriteria.some(c => ["PM2", "BA1", "BS1", "BS2"].includes(c.code))).toBe(false);
      expect(previews.some(p => p.data.aouFrequency || p.data.conservationData?.aouFrequency)).toBe(false);
      // The withheld lookup never consumed this queued value.
      vi.mocked(fetchLocalPopulationFrequencies).mockReset();
      vi.mocked(fetchLocalPopulationFrequencies).mockResolvedValue(null);
    });

    it("passes the canonical verified allele into the local lookup and prefers the remote gnomAD record", async () => {
      const { fetchLocalPopulationFrequencies } = await import("../prediction/landscape.ts");
      const { isLocalDbnsfpAvailable } = await import("../prediction/dbnsfp_local.ts");
      const { fetchGnomadVariantFrequency } = await import("./gnomad.ts");
      vi.mocked(isLocalDbnsfpAvailable).mockReturnValueOnce(true);
      const local = { gnomad: { maxAF: 0.01, genomeAC: 10, genomeAN: 1000, dataset: "gnomad_r4_local" }, aou: { aouAC: 3, aouAN: 1000, aouHet: 3, aouHom: 0 } };
      vi.mocked(fetchLocalPopulationFrequencies).mockResolvedValueOnce(local);
      const result = await fetchCoreVariantData(baseContext, 2000);
      expect(fetchLocalPopulationFrequencies).toHaveBeenCalledWith("PAH", 408, "p.Arg408Trp", { chrom: "12", pos: 102845012, ref: "G", alt: "A", assembly: "GRCh38" });
      // The remote gnomAD record is preferred: the local ingest has no ancestry groups or FAF95, so its
      // combined AF missed UROD p.Gly318Arg's 1.7% African-ancestry frequency (BS1). Local AoU stays.
      /**
       * The call now carries the run's deadline (`cappedByCaller: true` — our scheduling, not a
       * verdict on gnomAD's health), so the assertion is on the parts that matter here: the exact
       * allele id and the build tag the gate verified.
       */
      expect(fetchGnomadVariantFrequency).toHaveBeenCalledWith(
        "12-102845012-G-A",
        expect.objectContaining({ assembly: "GRCh38", cappedByCaller: true }),
      );
      expect(result.gnomadFrequency?.dataset).not.toBe("gnomad_r4_local");
      expect(result.aouFrequency).toEqual(local.aou);
      expect(result.aouLookup?.localTable).toBe("found");
    });

    it("queries gnomAD once per candidate allele of a protein-only input, selecting none", async () => {
      const { fetchPredictorData } = await import("../prediction/index.ts");
      const { fetchLocalPopulationFrequencies } = await import("../prediction/landscape.ts");
      const { isLocalDbnsfpAvailable } = await import("../prediction/dbnsfp_local.ts");
      const { fetchGnomadVariantFrequency } = await import("./gnomad.ts");
      const { LOCUS_POLICY_VERSION } = await import("../../../src/shared/locusResolution.ts");
      const candidate = (alt: string) => ({ grch37Id: `4-1806119-G-${alt}`, id: `4-1804392-G-${alt}`, canonicalBy: "ensembl-lift" as const, retryable: false });
      vi.mocked(isLocalDbnsfpAvailable).mockReturnValue(true); // the store stays installed for the whole run
      vi.mocked(fetchLocalPopulationFrequencies).mockResolvedValueOnce({
        gnomad: { maxAF: 0.05, genomeAC: 50, genomeAN: 1000, dataset: "gnomad_r4_local" },
        aou: null,
      });
      vi.mocked(fetchPredictorData).mockResolvedValueOnce({
        available: true, amPathogenicity: 0.9, amClass: null, caddPhred: null, gnomadVariantId: null, gnomadVariantAssembly: null,
        locusResolution: { route: "fallback", canonicalBy: null, retryable: false, failureKind: "multiple-candidates", policyVersion: LOCUS_POLICY_VERSION, steps: [], candidates: [candidate("A"), candidate("C")] },
      } as any);
      vi.mocked(fetchGnomadVariantFrequency).mockClear();
      vi.mocked(fetchGnomadVariantFrequency).mockResolvedValueOnce(null).mockResolvedValueOnce(null);
      const result = await fetchCoreVariantData({ ...baseContext, gene: "FGFR3", variant: "p.Gly380Arg", pos: 380 }, 2000);
      expect(vi.mocked(fetchGnomadVariantFrequency).mock.calls.map(c => c[0])).toEqual(["4-1804392-G-A", "4-1804392-G-C"]);
      // The local store is read once per candidate for All of Us; its single-allele gnomAD row is never used.
      expect(vi.mocked(fetchLocalPopulationFrequencies).mock.calls.map(c => c[3])).toEqual([
        { chrom: "4", pos: 1804392, ref: "G", alt: "A", assembly: "GRCh38" },
        { chrom: "4", pos: 1804392, ref: "G", alt: "C", assembly: "GRCh38" },
      ]);
      expect(result.gnomadFrequency?.candidates?.map(c => c.outcome)).toEqual(["not-found", "not-found"]);
      expect(result.gnomadFrequency?.candidates?.map(c => c.allOfUs?.localTable)).toEqual(["absent", "absent"]);
      vi.mocked(isLocalDbnsfpAvailable).mockReturnValue(false);
      expect(result.gnomadFrequency?.standIn).toBeUndefined();
      expect(result.serviceStatus.gnomadFrequency).toBe("ok");
      // Absent for every candidate, so PM2 holds whichever allele the person carries.
      expect(result.ruleBasedInsights!.acmgCriteria.map(c => c.code)).toContain("PM2");
      vi.mocked(fetchLocalPopulationFrequencies).mockReset();
      vi.mocked(fetchLocalPopulationFrequencies).mockResolvedValue(null);
    });

    it("falls back to the local combined counts when gnomAD itself is unreachable", async () => {
      const { fetchLocalPopulationFrequencies } = await import("../prediction/landscape.ts");
      const { isLocalDbnsfpAvailable } = await import("../prediction/dbnsfp_local.ts");
      const { fetchGnomadVariantFrequency } = await import("./gnomad.ts");
      vi.mocked(isLocalDbnsfpAvailable).mockReturnValueOnce(true);
      const local = { gnomad: { maxAF: 0.01, genomeAC: 10, genomeAN: 1000, dataset: "gnomad_r4_local" }, aou: null };
      vi.mocked(fetchLocalPopulationFrequencies).mockResolvedValueOnce(local);
      vi.mocked(fetchGnomadVariantFrequency).mockRejectedValueOnce(new Error("gnomAD down"));
      const result = await fetchCoreVariantData(baseContext, 2000);
      expect(result.gnomadFrequency).toEqual({ ...local.gnomad, standIn: "fault" });
      expect(result.serviceStatus.gnomadFrequency).toBe("stand-in");
    });

    it("prefers gnomAD's confirmed absence over the local ingest's stale row", async () => {
      const { fetchLocalPopulationFrequencies } = await import("../prediction/landscape.ts");
      const { isLocalDbnsfpAvailable } = await import("../prediction/dbnsfp_local.ts");
      const { fetchGnomadVariantFrequency } = await import("./gnomad.ts");
      vi.mocked(isLocalDbnsfpAvailable).mockReturnValueOnce(true);
      vi.mocked(fetchLocalPopulationFrequencies).mockResolvedValueOnce({
        gnomad: { maxAF: 0.01, genomeAC: 10, genomeAN: 1000, dataset: "gnomad_r4_local" }, aou: null,
      });
      // The only shape a confirmed absence takes: gnomAD's own "Variant not found" resolves `null`.
      // The local derivative must not overturn it — that manufactured a frequency from an absence
      // and could flip a defensible PM2 (absence = 0 ≤ ceiling) into "none".
      vi.mocked(fetchGnomadVariantFrequency).mockResolvedValueOnce(null as any);
      const result = await fetchCoreVariantData(baseContext, 2000);
      expect(result.gnomadFrequency).toBeNull();
      expect(result.serviceStatus.gnomadFrequency).toBe("not_found");
    });

    it("names the grace deadline, not a fault, when the local ingest stands in for a slow gnomAD", async () => {
      const { fetchLocalPopulationFrequencies } = await import("../prediction/landscape.ts");
      const { isLocalDbnsfpAvailable } = await import("../prediction/dbnsfp_local.ts");
      const { fetchGnomadVariantFrequency } = await import("./gnomad.ts");
      vi.mocked(isLocalDbnsfpAvailable).mockReturnValueOnce(true);
      const local = { gnomad: { maxAF: 0.01, genomeAC: 10, genomeAN: 1000, dataset: "gnomad_r4_local" }, aou: null };
      vi.mocked(fetchLocalPopulationFrequencies).mockResolvedValueOnce(local);
      // A slow-but-healthy gnomAD: the 8 s grace window fires first, so the two must not be in
      // the same vocabulary as a refused query or a transport failure. Fake timers advance the
      // window instead of letting the test wait 8 real seconds.
      vi.mocked(fetchGnomadVariantFrequency).mockImplementationOnce(() => new Promise(() => {}));
      vi.useFakeTimers();
      try {
        // A core budget larger than the grace window — the real run orders them this way, and the
        // test's 2 s default would expire before the 8 s grace the behaviour lives on.
        const pending = fetchCoreVariantData(baseContext, 10_000);
        await vi.advanceTimersByTimeAsync(8_000);
        const result = await pending;
        expect(result.gnomadFrequency).toEqual({ ...local.gnomad, standIn: "grace" });
        expect(result.serviceStatus.gnomadFrequency).toBe("stand-in");
      } finally {
        vi.useRealTimers();
      }
    });

    it("reports a gnomAD outage as an error, never as an absence, when there is no local row", async () => {
      const { fetchGnomadVariantFrequency } = await import("./gnomad.ts");
      vi.mocked(fetchGnomadVariantFrequency).mockRejectedValueOnce(new Error("gnomAD down"));
      const result = await fetchCoreVariantData(baseContext, 2000);
      expect(result.gnomadFrequency).toBeNull();
      expect(result.serviceStatus.gnomadFrequency).toBe("error");
    });

    it("never binds protein-selected ALT A AoU to a healthy explicit ALT B, including partial frames", async () => {
      const { fetchPredictorData, fetchConservationDataProgressive } = await import("../prediction/index.ts");
      const { fetchLocalPopulationFrequencies } = await import("../prediction/landscape.ts");
      const { isLocalDbnsfpAvailable } = await import("../prediction/dbnsfp_local.ts");
      vi.mocked(isLocalDbnsfpAvailable).mockReturnValueOnce(true);
      vi.mocked(fetchLocalPopulationFrequencies).mockResolvedValueOnce(null);
      vi.mocked(fetchPredictorData).mockResolvedValueOnce({
        available: true, amPathogenicity: 0.8, caddPhred: 24,
        gnomadVariantId: "12-102845012-G-T", gnomadVariantAssembly: "GRCh38",
        locusResolution: { route: "vep-coordinate", canonicalBy: "vep", retryable: false, steps: [] },
      } as any);
      vi.mocked(fetchConservationDataProgressive).mockResolvedValueOnce({
        revel: null, gerp: null, phylop: null,
        aouFrequency: { aouAC: 100, aouAN: 1000, aouHet: 0, aouHom: 50 },
      } as any);
      const previews: any[] = [];
      const result = await fetchCoreVariantData({ ...baseContext, assembly: "GRCh38", genomicCoordinates: "12-102845012-G-T" },
        2000, undefined, partial => previews.push(partial));
      expect(fetchLocalPopulationFrequencies).toHaveBeenCalledWith("PAH", 408, "p.Arg408Trp",
        { chrom: "12", pos: 102845012, ref: "G", alt: "T", assembly: "GRCh38" });
      expect(result.aouFrequency).toBeNull();
      expect(result.conservationData?.aouFrequency).toBeNull();
      expect(result.aouLookup?.remoteDbnsfp).toBe("not-reported");
      expect(result.ruleBasedInsights!.acmgCriteria.some(c => c.code === "BS2")).toBe(false);
      expect(previews.some(p => p.data.aouFrequency || p.data.conservationData?.aouFrequency)).toBe(false);
    });

    it("retries remote gnomAD after invalid local counts and does not describe invalid AoU as absent", async () => {
      const { fetchLocalPopulationFrequencies } = await import("../prediction/landscape.ts");
      const { isLocalDbnsfpAvailable } = await import("../prediction/dbnsfp_local.ts");
      const { fetchGnomadVariantFrequency } = await import("./gnomad.ts");
      vi.mocked(isLocalDbnsfpAvailable).mockReturnValueOnce(true);
      vi.mocked(fetchLocalPopulationFrequencies).mockResolvedValueOnce({ gnomad: null, aou: null, aouInvalidCounts: true });
      const result = await fetchCoreVariantData(baseContext, 2000);
      /**
       * The call now carries the run's deadline (`cappedByCaller: true` — our scheduling, not a
       * verdict on gnomAD's health), so the assertion is on the parts that matter here: the exact
       * allele id and the build tag the gate verified.
       */
      expect(fetchGnomadVariantFrequency).toHaveBeenCalledWith(
        "12-102845012-G-A",
        expect.objectContaining({ assembly: "GRCh38", cappedByCaller: true }),
      );
      expect(result.gnomadFrequency?.maxAF).toBe(0.00002);
      expect(result.aouFrequency).toBeNull();
      expect(result.aouLookup).toBeNull();
    });

    it("does not let an all-null local object suppress the remote gnomAD lookup", async () => {
      const { fetchLocalPopulationFrequencies } = await import("../prediction/landscape.ts");
      const { isLocalDbnsfpAvailable } = await import("../prediction/dbnsfp_local.ts");
      const { fetchGnomadVariantFrequency } = await import("./gnomad.ts");
      vi.mocked(isLocalDbnsfpAvailable).mockReturnValueOnce(true);
      vi.mocked(fetchLocalPopulationFrequencies).mockResolvedValueOnce({
        gnomad: { maxAF: null, groupMaxAF: null, genomeAC: null, genomeAN: null, nHomozygous: null }, aou: null,
      });
      const result = await fetchCoreVariantData(baseContext, 2000);
      /**
       * The call now carries the run's deadline (`cappedByCaller: true` — our scheduling, not a
       * verdict on gnomAD's health), so the assertion is on the parts that matter here: the exact
       * allele id and the build tag the gate verified.
       */
      expect(fetchGnomadVariantFrequency).toHaveBeenCalledWith(
        "12-102845012-G-A",
        expect.objectContaining({ assembly: "GRCh38", cappedByCaller: true }),
      );
      expect(result.gnomadFrequency?.maxAF).toBe(0.00002);
    });
  });

  it("should handle service errors gracefully and report status as error/not_found without throwing", async () => {
    const { fetchClinVarData } = await import("./clinvar.ts");
    vi.mocked(fetchClinVarData).mockRejectedValueOnce(new Error("ClinVar network timeout"));

    const result = await fetchCoreVariantData(baseContext, 2000);

    expect(result).toBeDefined();
    expect(result.clinvar).toBeNull();
    expect(result.serviceStatus.clinvar).toBe("error");
    // Other independent services should still succeed
    expect(result.predictorData?.caddPhred).toBe(28.5);
    expect(result.serviceStatus.predictorData).toBe("ok");
  });

  it("treats numeric zero predictor scores as ok rather than not_found", async () => {
    const { fetchPredictorData } = await import("../prediction/index.ts");
    vi.mocked(fetchPredictorData).mockResolvedValueOnce({
      available: true,
      amPathogenicity: 0,
      caddPhred: 0,
      siftScore: 0,
      polyphenScore: 0,
    } as any);

    const result = await fetchCoreVariantData(baseContext, 2000);

    expect(result.serviceStatus.predictorData).toBe("ok");
    expect(result.predictorData?.amPathogenicity).toBe(0);
    expect(result.predictorData?.caddPhred).toBe(0);
  });

  it("treats secondary conservation fields (bayesdel/popeve) as ok when revel/gerp/phylop are null", async () => {
    const { fetchConservationDataProgressive } = await import("../prediction/index.ts");
    vi.mocked(fetchConservationDataProgressive).mockResolvedValueOnce({
      revel: null,
      gerp: null,
      phylop: null,
      bayesdel: 0.42,
      popeve: -1.8,
    } as any);

    const result = await fetchCoreVariantData(baseContext, 2000);

    expect(result.serviceStatus.conservationData).toBe("ok");
    expect(result.conservationData?.bayesdel).toBe(0.42);
  });

  /**
   * ─────────────────────────────────────────────────────────────────────────────
   * PROGRESSIVE EMISSION — one preview per settled source
   * ─────────────────────────────────────────────────────────────────────────────
   * The stream route used to receive nothing from this function until ALL eleven sources had
   * settled, so the second frame the reader ever saw waited on the slowest source. The listener
   * below is what makes each source paintable the moment it answers.
   *
   * The status invariant is the important half: ONE function derives each status, so the running
   * map a preview carries and the final map can never describe the same source differently.
   */
  describe("progressive emission", () => {
    /**
     * The falsifiable half: a preview must exist WHILE a source is still in flight.
     *
     * The assertions below are deliberately about ORDER and PRESENCE, because every "one preview per
     * source" claim is also satisfied by an implementation that buffers all ten and flushes them at
     * the end — which is the defect (a reader waiting on the slowest source) wearing the fix's shape.
     * Holding STRING open behind a gate makes the difference observable: no preview can be flushed
     * for it, so the previews that exist can only come from sources that already settled.
     */
    it("announces a source while another is still in flight, with the running map", async () => {
      const { fetchStringInteractionsWithStatus } = await import("./string.ts");
      let openStringGate: () => void = () => {};
      const gate = new Promise<void>(resolve => { openStringGate = resolve; });
      vi.mocked(fetchStringInteractionsWithStatus).mockImplementationOnce(async () => {
        await gate;
        return { partners: [{ preferredName: "QDPR", score: 0.95 }], status: "ok" } as any;
      });

      const previews: any[] = [];
      const pending = fetchCoreVariantData(baseContext, 2000, undefined, (partial) => {
        previews.push(partial);
      });

      // Let microtasks drain: everything except the gated source can settle, but nothing may be
      // flushed for it, and the fetch itself cannot complete.
      await new Promise(resolve => setTimeout(resolve, 20));

      expect(previews.length, "nothing was announced before the slowest source finished").toBeGreaterThan(0);
      const beforeGate = previews[previews.length - 1];
      expect(
        beforeGate.serviceStatus.stringInteractions,
        "the running map must keep a pending marker for a source that has not answered"
      ).toBe("pending");
      expect(beforeGate.data.stringInteractions).toBeUndefined();
      // A source that HAS answered is already there, without waiting for the gate.
      expect(beforeGate.serviceStatus.clinvar).toBe("ok");

      openStringGate();
      const result = await pending;

      // The final payload is the authority, and the previews never contradicted it.
      expect(result.serviceStatus.stringInteractions).toBe("ok");
      expect(previews[previews.length - 1].serviceStatus.stringInteractions).toBe("ok");

      /**
       * The offset is REAL. STRING was held behind a gate for at least 20 ms, so the settle offset
       * reported for it cannot be smaller than that — and it is not the same number as the duration
       * by construction, because they are measured from two different starts (the source's attach
       * point and the run's start). A fabricated 0, or a duration reused as an offset, fails here.
       */
      const settledString = previews[previews.length - 1];
      expect(settledString.serviceTimingOffsets.stringInteractions).toBeGreaterThanOrEqual(20);
      expect(typeof settledString.serviceTimingOffsets.stringInteractions).toBe("number");
    });

    it("publishes a total status map: every source is pending until it answers", async () => {
      const previews: any[] = [];
      const result = await fetchCoreVariantData(baseContext, 2000, undefined, (partial) => {
        previews.push(partial);
      });

      const keys = Object.keys(result.serviceStatus);
      for (const preview of previews) {
        expect(
          Object.keys(preview.serviceStatus).sort(),
          "a preview that omits a source is indistinguishable from one that measured it as empty"
        ).toEqual([...keys].sort());
        expect(preview.data.serviceStatus).toEqual(preview.serviceStatus);
        expect(preview.data.metadata.serviceStatus).toEqual(preview.serviceStatus);
      }

      // The FIRST preview still accounts for sources that have not answered — nothing is dropped.
      expect(previews[0].serviceStatus.conservationData).toBe("pending");

      // Each status the final payload reports appeared in a preview first, with the same value.
      for (const [key, status] of Object.entries(result.serviceStatus)) {
        const announced = previews.some(p => p.serviceStatus[key] === status);
        expect(announced, `${key} was decided in the payload but never announced`).toBe(true);
      }
    });

    it("works with no listener at all (the non-streaming route)", async () => {
      const result = await fetchCoreVariantData(baseContext, 2000);
      expect(result.clinvar?.classification).toBe("Pathogenic");
      expect(result.serviceStatus.clinvar).toBe("ok");
    });
  });

  /**
   * ─────────────────────────────────────────────────────────────────────────────
   * RACE BUDGETS, REAL TIMINGS, AND THE RUNNING VERDICT
   * ─────────────────────────────────────────────────────────────────────────────
   */
  describe("timeout budgets and per-source timings", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("leaves no armed race timer behind once the run completes", async () => {
      vi.useFakeTimers();

      await fetchCoreVariantData(baseContext, 2000);

      /**
       * `vi.getTimerCount()` counts every armed timer in the process, not only this run's. The
       * telemetry store arms a 100 ms batched-write timer when a run records a stage, so this test
       * used to pass only when an earlier test in the file had already left that timer waiting — run
       * on its own it failed with "expected 1 to be +0" (issue #336). Writing the batch out first
       * clears that timer (`flushStore` calls `clearScheduledFlush`), which leaves only the timers
       * this run is answerable for.
       */
      flushObservabilityTelemetry();

      /**
       * The defect this pins: the budgets were two `setTimeout` promises shared by twelve races, and
       * neither was ever cleared — so a run that answered in 20 ms still held a 45 s and a 15 s timer,
       * per request. `vi.getTimerCount()` was 2 here before the fix.
       */
      expect(vi.getTimerCount(), "a completed run must keep no budget timer armed").toBe(0);
    });

    it("clears the event-loop lag timer when runCoreFetch throws (#366)", async () => {
      vi.useFakeTimers();

      await expect(
        fetchCoreVariantData(baseContext, 2000, undefined, undefined, () => {
          throw new Error("simulated failure inside runCoreFetch");
        })
      ).rejects.toThrow("simulated failure inside runCoreFetch");

      flushObservabilityTelemetry();
      expect(vi.getTimerCount(), "a failed run must leave no lag or budget timer armed").toBe(0);
    });

    it("clears inner grace timers when the outer core budget expires first (#360, #366)", async () => {
      vi.useFakeTimers();
      const { fetchGnomadGeneConstraint, fetchGnomadVariantFrequency } = await import("./gnomad.ts");
      const { fetchLocalPopulationFrequencies } = await import("../prediction/landscape.ts");
      const { isLocalDbnsfpAvailable } = await import("../prediction/dbnsfp_local.ts");
      const { fetchClinVarData } = await import("./clinvar.ts");

      let releaseRemote = () => {};
      let releaseRefined = () => {};
      // Enable the local table so fetchLocalPopulationFrequencies runs and arms REMOTE_GNOMAD_GRACE_MS.
      vi.mocked(isLocalDbnsfpAvailable).mockReturnValueOnce(true);
      // First call resolves the gene-level constraint immediately; the second call (locus refinement)
      // stalls past the 100 ms outer budget so CONSTRAINT_REFINE_GRACE_MS (500 ms) is armed.
      vi.mocked(fetchGnomadGeneConstraint)
        .mockResolvedValueOnce({
          missense_z: 1.8,
          oe_mis: 0.72,
          pli: 0.95,
          isPP2Constrained: true
        })
        .mockImplementationOnce(() => new Promise(resolve => { releaseRefined = () => resolve(null); }));
      // Local observation triggers the 8 s REMOTE_GNOMAD_GRACE_MS wait on remote gnomAD.
      vi.mocked(fetchLocalPopulationFrequencies).mockResolvedValueOnce({
        gnomad: { maxAF: 0.0001, groupMaxAF: null, genomeAF: null, exomeAF: 0.0001, nHomozygous: 0, dataset: "dbnsfp_local" }
      } as any);
      vi.mocked(fetchGnomadVariantFrequency).mockImplementationOnce(() => new Promise(resolve => { releaseRemote = () => resolve(null); }));
      vi.mocked(fetchClinVarData).mockResolvedValueOnce({ classification: "Not found in ClinVar" } as any);

      try {
        const run = fetchCoreVariantData(baseContext, 100);
        await vi.advanceTimersByTimeAsync(100);
        await run;

        expect(fetchLocalPopulationFrequencies).toHaveBeenCalledTimes(1);
        expect(fetchGnomadGeneConstraint).toHaveBeenCalledTimes(2);
        flushObservabilityTelemetry();
        expect(vi.getTimerCount(), "outer budget expiry must leave no inner grace timer armed").toBe(0);
      } finally {
        releaseRefined();
        releaseRemote();
      }
    });

    it("times a PREFETCHED source from its own start, and places it on this run's clock", async () => {
      const { fetchClinVarData } = await import("./clinvar.ts");
      vi.mocked(fetchClinVarData).mockImplementationOnce(async () => {
        await new Promise(resolve => setTimeout(resolve, 30));
        return { classification: "Pathogenic", conditions: null, reviewStatus: null, lastEvaluated: null } as any;
      });

      /**
       * A source the caller started 300 ms before this fetch — the shape the stream's fast triage
       * produces. Attaching a clock HERE would report only the ~30 ms tail as the source's whole
       * latency; the real start is handed down instead, so the reported duration covers all of it.
       * The OFFSET is measured from this run's start, which is why it must be the smaller of the two:
       * they are different quantities, and both are measured rather than reconstructed.
       */
      const startedAt = performance.now() - 300;
      const prefetched = {
        clinvarPromise: fetchClinVarData(baseContext.gene, baseContext.variant, baseContext.originalNotation) as any,
        clinvarStartedAt: startedAt
      };

      const result = await fetchCoreVariantData(baseContext, 2000, prefetched as any);

      expect(result.serviceTimings!.clinvar).toBeGreaterThanOrEqual(300);
      expect(result.serviceTimingOffsets!.clinvar).toBeGreaterThanOrEqual(0);
      expect(result.serviceTimingOffsets!.clinvar).toBeLessThan(result.serviceTimings!.clinvar);
      // Every settled source is placed on the timeline, not just the prefetched one.
      for (const key of Object.keys(result.serviceStatus)) {
        expect(typeof result.serviceTimingOffsets![key]).toBe("number");
      }
    });

    it("carries a recomputed, clinically safe ACMG verdict on every preview", async () => {
      const previews: any[] = [];
      await fetchCoreVariantData(baseContext, 2000, undefined, partial => previews.push(partial));

      expect(previews.length).toBeGreaterThan(0);

      for (const preview of previews) {
        expect(preview.data.ruleBasedInsights, "a preview must carry a verdict, not a blank").toBeTruthy();
        expect(typeof preview.data.ruleBasedInsights.acmgVerdict).toBe("string");

        /**
         * THE SAFETY INVARIANT. A preview's verdict is computed from the preview's OWN statuses, so a
         * source that has not answered withholds its criterion instead of inventing one: PM2 may not
         * be awarded while gnomAD is anything other than a measured answer. Getting this wrong is the
         * defect `ServiceFetchStatus` was created for — "not asked" read as "confirmed absent".
         */
        const gnomadStatus = preview.serviceStatus.gnomadFrequency;
        const codes = preview.data.ruleBasedInsights.acmgCriteria.map((c: any) => c.code);
        if (gnomadStatus === "pending" || gnomadStatus === "timeout" || gnomadStatus === "error" || gnomadStatus === "unsupported-build") {
          expect(codes, `PM2 must be withheld while gnomAD is ${gnomadStatus}`).not.toContain("PM2");
        }
      }
    });
  });

  /**
   * ─────────────────────────────────────────────────────────────────────────────
   * THE FAST-TRIAGE HAND-OUT — what a joining route is allowed to reuse
   * ─────────────────────────────────────────────────────────────────────────────
   * A route that joins this run (the stream arriving after the structural tab opened it) builds its
   * first frame from these two answers. They must therefore be the SAME data and the SAME verdict the
   * final payload will carry, or the two surfaces would describe ClinVar differently — and the
   * verdict must be this pipeline's own derivation, including the outage/absence distinction.
   */
  describe("fast-triage hand-out", () => {
    it("hands out ClinVar and predictors, synchronously, with the status the payload will report", async () => {
      let handedOut: any = null;
      let handedOutBeforeFirstAwait = false;

      const run = fetchCoreVariantData(
        baseContext,
        2000,
        undefined,
        undefined,
        triage => {
          handedOut = triage;
          // Called before this function's first await, so a caller that joins in the same tick sees it.
          handedOutBeforeFirstAwait = true;
        }
      );

      expect(handedOutBeforeFirstAwait, "the hand-out must be synchronous").toBe(true);
      expect(handedOut?.clinvar).toBeInstanceOf(Promise);
      expect(handedOut?.predictorData).toBeInstanceOf(Promise);

      const result = await run;
      const [clinvar, predictors] = await Promise.all([handedOut.clinvar, handedOut.predictorData]);

      // The same data the payload carries...
      expect(clinvar.data).toEqual(result.clinvar);
      expect(predictors.data).toEqual(result.predictorData);
      // ...and the same STATUS, derived once by the same rules.
      expect(clinvar.status).toBe(result.serviceStatus.clinvar);
      expect(predictors.status).toBe(result.serviceStatus.predictorData);
    });

    it("reports an outage to a joining route as an error, never as a measured absence", async () => {
      const { fetchClinVarData } = await import("./clinvar.ts");
      vi.mocked(fetchClinVarData).mockRejectedValueOnce(new Error("ClinVar network timeout"));

      let handedOut: any = null;
      const run = fetchCoreVariantData(baseContext, 2000, undefined, undefined, triage => { handedOut = triage; });
      await run;

      const clinvar = await handedOut.clinvar;
      expect(clinvar.data).toBeNull();
      expect(clinvar.status, "a failed query is not a confirmed absence").toBe("error");
    });

    /**
     * STRING already distinguishes "unreachable" from "no partners" in its own answer, but the pipeline
     * read that answer through a rows-only wrapper that dropped the status, so an outage arrived as an
     * empty partner list and was reported as `not_found` — "STRING holds no interactors for this gene".
     */
    it("reports a STRING outage as an error, not as a gene with no interactors", async () => {
      const { fetchStringInteractionsWithStatus } = await import("./string.ts");
      vi.mocked(fetchStringInteractionsWithStatus).mockImplementationOnce(async () => (
        { partners: [], status: "failed" } as any
      ));

      const result = await fetchCoreVariantData(baseContext, 2000);
      expect(
        result.serviceStatus.stringInteractions,
        "an unreachable STRING is not a gene without interactors"
      ).toBe("error");
    });

    /**
     * The whole point of a reader throwing, asserted at the end of the chain rather than at its start.
     *
     * A reader that rejects is only useful if the rejection reaches the decision about whether the
     * saved analysis is finished. Everything in between — the per-source `.catch`, the status mapper,
     * `isUnansweredSource` — is implementation; what has to hold is that the run is asked again.
     */
    it("carries a rejected UniProt read all the way to the retry decision", async () => {
      const { fetchUniprotFeatures } = await import("./uniprot.ts");
      vi.mocked(fetchUniprotFeatures).mockRejectedValueOnce(new Error("UniProt did not answer (HTTP 503)."));

      const result = await fetchCoreVariantData(baseContext, 2000);
      expect(result.serviceStatus.uniprotFeatures).toBe("error");
      expect(
        hasRetryableSourceFailure(result),
        "an analysis missing its feature table is not a finished analysis"
      ).toBe(true);
    });

    /**
     * The structure lookup is not a criterion source, so it needs its own clause to be retried. Read
     * as finished, the run keeps a stability measurement taken on the predicted model, chosen without
     * knowing whether an experimental chain existed.
     */
    it("carries a rejected PDBe read all the way to the retry decision", async () => {
      const { fetchBestPdbStructure } = await import("../structure/structure-fetcher.ts");
      vi.mocked(fetchBestPdbStructure).mockRejectedValueOnce(new Error("PDBe did not answer (HTTP 503)."));

      const result = await fetchCoreVariantData(baseContext, 2000);
      expect(result.serviceStatus.pdbMapping).toBe("error");
      expect(
        hasRetryableSourceFailure(result),
        "a structure chosen without knowing is not a finished analysis"
      ).toBe(true);
    });
  });

  describe("curated snapshot that cannot be read", () => {
    const saved = { gencc: process.env.GENCC_CONTEXT_PATH, g2p: process.env.G2P_CONTEXT_PATH };
    let directory = "";
    beforeEach(async () => {
      directory = await mkdtemp(path.join(tmpdir(), "mse-core-snapshot-"));
      process.env.GENCC_CONTEXT_PATH = path.join(directory, "gencc.json");
      process.env.G2P_CONTEXT_PATH = path.join(directory, "g2p.json");
      vi.spyOn(console, "error").mockImplementation(() => {});
    });
    afterEach(async () => {
      vi.mocked(console.error).mockRestore();
      if (saved.gencc === undefined) delete process.env.GENCC_CONTEXT_PATH; else process.env.GENCC_CONTEXT_PATH = saved.gencc;
      if (saved.g2p === undefined) delete process.env.G2P_CONTEXT_PATH; else process.env.G2P_CONTEXT_PATH = saved.g2p;
      await rm(directory, { recursive: true, force: true });
    });

    it.each(["GENCC_CONTEXT_PATH", "G2P_CONTEXT_PATH"])("records a corrupt %s file as an unanswered source, with the same ACMG reading", async variable => {
      const missing = await fetchCoreVariantData(baseContext, 2000);
      expect(missing.serviceStatus, "no snapshot installed is a normal state").not.toHaveProperty("curatedSnapshots");

      await writeFile(process.env[variable]!, '{"schemaVersion":1,');
      const corrupt = await fetchCoreVariantData(baseContext, 2000);
      expect(corrupt.serviceStatus).toMatchObject({ curatedSnapshots: "error" });
      expect(hasRetryableSourceFailure(missing)).toBe(false);
      expect(hasRetryableSourceFailure(corrupt), "a run without its curated records is not finished").toBe(true);
      expect(corrupt.ruleBasedInsights).toEqual(missing.ruleBasedInsights);
    });
  });

  describe("core stage telemetry persistence (MN-05)", () => {
    it("records per-stage timings, statuses, and child-scope cache provenance into coreTelemetry", async () => {
      const { fetchClinVarData } = await import("./clinvar.ts");
      const { fetchStringInteractionsWithStatus } = await import("./string.ts");

      resetObservabilityTelemetryForTests();
      vi.mocked(fetchClinVarData).mockImplementationOnce(async () => {
        noteCacheRead("ClinVar", "l1");
        return {
          classification: "Pathogenic",
          conditions: "Phenylketonuria",
          reviewStatus: "criteria provided, multiple submitters, no conflicts",
          lastEvaluated: "2023-01-01",
        } as any;
      });
      vi.mocked(fetchStringInteractionsWithStatus).mockImplementationOnce(async () => {
        noteCacheRead("STRING", "miss");
        return { partners: [{ partner: "QDPR", preferredName: "QDPR", score: 0.95 }], status: "ok" } as any;
      });

      await fetchCoreVariantData(baseContext, 2000);
      flushObservabilityTelemetry();

      const summary = getCoreTelemetrySummary();
      expect(summary.totalRuns).toBe(1);
      expect(summary.persistedRows).toBe(10);
      expect(summary.stages.clinvar).toMatchObject({
        count: 1,
        cacheHits: 1,
        cacheHitRate: 1,
        statuses: { ok: 1 },
      });
      expect(summary.stages.stringInteractions).toMatchObject({
        count: 1,
        cacheHits: 0,
        cacheHitRate: 0,
        statuses: { ok: 1 },
      });
      expect(summary.stages.pdbMapping).toMatchObject({
        count: 1,
        cacheHits: 0,
        cacheHitRate: null,
        statuses: { ok: 1 },
      });
      expect(typeof summary.totalMs.p50).toBe("number");
      expect(typeof summary.loopBlockedMs.max).toBe("number");
      resetObservabilityTelemetryForTests();
    });
  });
});
