import { z } from "zod";
import { coordinateLiftSchema } from "./coordinateLift.ts";
import { runtimeTimingFields } from "./runtimeTiming.ts";
import { verifiedLiteratureAliasSchema, literatureSummaryReceiptSchema } from "./literature.ts";

// ============================================================================
// 7. Biophysical Analysis Contract
// ============================================================================
export const biophysicalAnalysisRequestSchema = z.object({
  gene: z.string(),
  uniprotId: z.string(),
  variant: z.string(),
  wtPdb: z.string().optional(),
  /**
   * The genomic coordinate the protein notation was translated FROM, plus the build it belongs
   * to. Forwarded by the client whenever the user entered a genomic/cDNA notation, so the
   * predictor can query VEP by COORDINATE instead of re-deriving it from protein HGVS (which
   * Ensembl rejects for codon-ambiguous substitutions — the root of the unmapping defect).
   * `assembly` must accompany it: a coordinate without its declared build is not trusted.
   */
  genomicCoordinates: z.string().max(64).optional(),
  assembly: z.enum(["GRCh37", "GRCh38"]).optional(),
  /**
   * The CANONICAL-build locus and build, when the translation step verified them.
   *
   * Forwarded alongside the submitted pair, never instead of it: `genomicCoordinates`/`assembly`
   * describe what the user entered (and are what a report cites), while these describe the locus
   * the annotation actually came from. Consumers must prefer these for coordinate-first queries —
   * they are already on the build every coordinate-consuming source is pinned to, so no second lift
   * is needed and the annotation basis provably equals the locus being scored.
   */
  liftedGenomicCoordinates: z.string().max(64).optional(),
  resolvedAssembly: z.enum(["GRCh37", "GRCh38"]).optional(),
  /**
   * The build decision the translation step took (verified lift, or why none was possible).
   * Carried through to the payload so a result and a report can state the trail — and, when a
   * coordinate could not be verified on the canonical build, name the reason instead of leaving a
   * reader to guess why the annotation came from an older release.
   */
  coordinateLift: coordinateLiftSchema.optional(),
  /** The reader's answer to an ambiguity refusal: these residue numbers ARE canonical. */
  numberingBasis: z.enum(["canonical"]).optional(),
  /** The translate route's signed numbering proof, sent back unchanged. */
  numberingProof: z.string().max(1024).optional(),
  options: z.any().optional()
});

export const biophysicalAnalysisResponseSchema = z.object({
  ...runtimeTimingFields,
  analysis: z.string().nullable().optional(),
  biochemicalShift: z.string().optional(),
  structuralImpact: z.string().optional(),
  /**
   * The genome-build trail, declared here because THIS is the schema the client actually parses
   * (`biophysicsApi.getBiophysicalAnalysis` / `streamBiophysicalAnalysis`). The same four fields
   * were declared on `analyzeVariantResponseSchema`, which nothing parses at runtime, so they
   * survived this parse only through `passthrough()` — typed `unknown`, which is how a field that
   * travels with every payload ends up unreachable from the API's own declared return type.
   */
  assembly: z.enum(["GRCh37", "GRCh38"]).nullable().optional(),
  resolvedAssembly: z.enum(["GRCh37", "GRCh38"]).nullable().optional(),
  liftedGenomicCoordinates: z.string().nullable().optional(),
  coordinateLift: coordinateLiftSchema.nullable().optional(),
  literatureAliases: z.array(verifiedLiteratureAliasSchema).optional(),
  insights: z.object({
    literature: literatureSummaryReceiptSchema.optional(),
    biochemicalShift: z.string().optional(),
    structuralImpact: z.string().optional(),
    plausibility: z.string().optional(),
    acmgCriteria: z.array(z.object({
      code: z.string(),
      reason: z.string()
    })).optional()
  }).nullable().optional(),
  ruleBasedInsights: z.object({
    plausibility: z.string().optional(),
    acmgVerdict: z.string().optional(),
    acmgCriteria: z.array(z.object({
      code: z.string(),
      reason: z.string()
    })).optional(),
    insilicoHasPvs1: z.boolean().optional(),
  }).nullable().optional(),
  metadata: z.object({
    ...runtimeTimingFields,
    gene: z.string().optional(),
    variant: z.string().optional(),
    uniprotId: z.string().optional(),
    residueIndex: z.number().nullable().optional(),
    wildType: z.string().optional(),
    mutant: z.string().optional(),
    /**
     * The rest of what the server's builders put in `metadata` and what the client reads:
     * the structure viewer and the report name `pdbId`/`pdbSource`, the inspector shows
     * `mutatedSequence`, the narrative re-synthesis sends `sequence`, and `pdbId` gates the
     * 3D view's source. They were absent here, and a zod object strips what it does not
     * declare — so the parse at the end of both `biophysicsApi` calls deleted every one of
     * them before the store saw the payload, while the TypeScript types said they were
     * present. Declared to match `VariantMetadata`, with `passthrough` so the next field the
     * server adds is not silently dropped the same way.
     */
    sequence: z.string().nullable().optional(),
    mutatedSequence: z.string().nullable().optional(),
    pdbId: z.string().nullable().optional(),
    pdbSource: z.string().nullable().optional()
  }).passthrough().optional()
}).passthrough().transform((data: any) => {
  const shift = data.insights?.biochemicalShift || data.biochemicalShift;
  const impact = data.insights?.structuralImpact || data.structuralImpact;
  return {
    ...data,
    insights: data.insights || (shift || impact ? {
      biochemicalShift: shift || "",
      structuralImpact: impact || "",
      plausibility: data.insights?.plausibility,
      acmgCriteria: data.insights?.acmgCriteria || []
    } : null)
  };
});

export type BiophysicalAnalysisRequest = z.infer<typeof biophysicalAnalysisRequestSchema>;

export type BiophysicalAnalysisResponse = z.infer<typeof biophysicalAnalysisResponseSchema>;
