import { z } from "zod";
import { alphagenomeAviSchema } from "./predictor.ts";
import { locusFailureKindSchema } from "../locusResolution";

/** Lifecycle of one model inside the conservation composite. */
export const conservationModelStateSchema = z.enum(["pending", "settled", "timeout"]);

export type ConservationModelState = z.infer<typeof conservationModelStateSchema>;

/** The models of the conservation composite; `modelStatus` is keyed by exactly these. */
export const CONSERVATION_MODEL_KEYS = ["base", "scorecons", "spliceai", "spliceProximity", "alphagenome", "popeve"] as const;

export type ConservationModelKey = (typeof CONSERVATION_MODEL_KEYS)[number];

/**
 * Which protein and substitution popEVE scored. popEVE scores one protein per gene, not always
 * UniProt's main isoform, so the residue number can differ from the query (ABCG1 Gly358 is G369 on
 * NP_997057.1). `displayed`: the main isoform's own file. `dna`: popEVE's GRCh38 file, matched on the
 * exact DNA change. `other-isoform`: another isoform's file, the residue renumbered by its neighbourhood.
 * `dbnsfp`: dbNSFP's popEVE column, used only when popEVE's own lookup gave nothing. It names no
 * protein, so `transcript` records the Ensembl transcript of the dbNSFP row it was read from.
 */
export const popEveSourceSchema = z.object({
  protein: z.string().nullable(),
  substitution: z.string().nullable(),
  match: z.enum(["displayed", "dna", "other-isoform", "dbnsfp"]),
  transcript: z.string().nullable().optional(),
});

export type PopEveSource = z.infer<typeof popEveSourceSchema>;

export const conservationDataSchema = z.object({
  available: z.boolean().optional(),
  revel: z.number().nullable(),
  /**
   * Where the variant-level REVEL score was read from (tier + release when known). Additive
   * provenance only; see `predictorDataSchema.revelProvenance`.
   */
  revelProvenance: z.string().nullable().optional(),
  gerp: z.number().nullable(),
  phylop: z.number().nullable(),
  /**
   * Residue conservation from ProtVar (VarSite ScoreCons over UniRef90 homologues), 0 variable to 1
   * fully conserved. Optional, so analyses saved before it existed still parse.
   */
  scorecons: z.number().nullable().optional(),
  bayesdel: z.number().nullable().optional(),
  esm1b: z.number().nullable().optional(),
  esm1bPred: z.string().nullable().optional(),
  popeve: z.number().nullable().optional(),
  /** Where `popeve` came from; null when there is no score, or on a result saved before this was recorded. */
  popeveSource: popEveSourceSchema.nullable().optional(),
  aouFrequency: z.object({
    aouAC: z.number().nullable(),
    aouAN: z.number().nullable(),
    aouHet: z.number().nullable(),
    aouHom: z.number().nullable(),
    aouAF: z.number().nullable().optional()
  }).nullable().optional(),
  spliceProximity: z.object({
    distance: z.number(),
    isNearSpliceSite: z.boolean(),
    /**
     * Nearest boundary is a genuine exon/intron junction (donor/acceptor), not a
     * transcript terminus. Optional so payloads predating the field still parse.
     */
    isCanonicalJunction: z.boolean().optional(),
    exonNumber: z.number().nullable().optional(),
    totalExons: z.number().nullable().optional(),
    exonId: z.string().nullable().optional(),
    exonStart: z.number().nullable().optional(),
    exonEnd: z.number().nullable().optional(),
    exonLength: z.number().nullable().optional(),
    /**
     * The transcript's exons within reach of the splice map (±2.5 kb of the variant), numbered in
     * transcript order, 1-based inclusive genomic coordinates. Absent on payloads from before the
     * map drew neighbouring exons; the map then draws only the nearest exon from `exonLength`.
     */
    nearbyExons: z.array(z.object({ number: z.number(), start: z.number(), end: z.number() })).optional(),
    intronNumber: z.number().nullable().optional(),
    junctionType: z.enum(["donor", "acceptor", "terminal"]).nullable().optional(),
    adjacentIntronNumber: z.number().nullable().optional(),
    regionType: z.enum(["exonic", "intronic"]).nullable().optional(),
    strand: z.enum(["+", "-"]).nullable().optional(),
    transcriptId: z.string().nullable().optional(),
    genomicPos: z.number().nullable().optional(),
    nearestJunctionCoord: z.number().nullable().optional(),
    mutationPosition: z.number().nullable().optional(),
    closestBoundary: z.enum(["start", "end", "unknown"]).optional(),
    closestSpliceType: z.enum(["acceptor", "donor", "unknown"]).optional()
  }).nullable().optional(),
  spliceai: z.object({
    ds_ag: z.number().nullable(),
    ds_al: z.number().nullable(),
    ds_dg: z.number().nullable(),
    ds_dl: z.number().nullable(),
    max_ds: z.number().nullable(),
    /**
     * Where splicing changes relative to the variant (negative = upstream). A large |dp|
     * alongside a small delta score is the signature of a variant far from any junction,
     * which the delta score alone cannot convey. Absent for payloads scored before the
     * Broad Lookup API became the source.
     */
    dp: z.object({
      ds_ag: z.number().nullable(),
      ds_al: z.number().nullable(),
      ds_dg: z.number().nullable(),
      ds_dl: z.number().nullable()
    }).optional(),
    /**
     * Provenance for the score, so a reader can tell a live model computation from a
     * frozen precomputed table. Illumina's precomputed columns were generated against
     * GENCODE v24 with a 50 bp reporting window; the Broad Lookup API computes against a
     * current annotation. Those differences move scores, so the source must be visible.
     */
    provenance: z.object({
      /** "broad-lookup" (live) or "precomputed-dbnsfp" (frozen table). */
      source: z.preprocess(
        // Analyses saved on a development machine carry "genos", a source that no longer exists: its
        // scores were precomputed dbNSFP columns.
        v => (v === "genos" ? "precomputed-dbnsfp" : v),
        z.enum(["broad-lookup", "precomputed-dbnsfp"])
      ),
      /** Reporting window the score was produced under (SpliceAI -D). */
      distanceBp: z.number().nullable().optional(),
      /** 1 = masked (recommended for interpretation), 0 = raw. */
      masked: z.number().nullable().optional(),
      /** True when the model ran for this request rather than a table answering. */
      computedLive: z.boolean().optional(),
      annotationSet: z.string().nullable().optional(),
      /** The transcript the model's own annotation names, when the service answered for one. */
      transcriptId: z.string().nullable().optional()
    }).optional()
  }).nullable().optional(),
  /**
   * Why the live SpliceAI request produced no score, when one was made. Absent on a payload
   * that carries a score, and on payloads from before this field existed (the tab then says
   * the reason was not recorded rather than inferring one). `coordinate-rejected` is the
   * service refusing the variant itself — most often a REF that does not match the genome.
   */
  spliceaiFailure: z.object({
    kind: z.enum(["rate-limited", "coordinate-rejected", "upstream-error", "timeout", "network", "unreadable", "no-transcript"]),
    httpStatus: z.number().nullable(),
    detail: z.string().nullable()
  }).nullable().optional(),
  alphagenome: alphagenomeAviSchema.optional(),
  /**
   * Per-source build refusals that produced this payload (unmapping defect F-13).
   *
   * When the assembly gate declines a source ("alphagenome covers GRCh38; this coordinate is
   * GRCh37 and was not scored"), the ABSENCE used to reach the client with no reason attached,
   * and each surface filled the vacuum with its own guess — "Awaiting API key", "Outside
   * Consensus Zone", "Transcript coordinates mapped". The reason now travels on the payload so
   * the panes can state what actually happened. Carried as a reason list rather than as
   * fabricated status objects: "never asked" must stay distinguishable from "asked and
   * unavailable" (see splicingEvidence's hasAlphaGenome contract).
   */
  assemblyRefusals: z.array(z.object({
    source: z.string(),
    reason: z.string(),
    /**
     * True when the refusal is a consequence of a FALLBACK locus (the GRCh38 lookup failed on this
     * run) rather than of a build the user chose. Surfaces read it as retryable, not "Not covered".
     */
    retryable: z.boolean().optional(),
    /** Same locus failure vocabulary across coordinate-keyed evidence sources. */
    failureKind: locusFailureKindSchema.optional(),
    /** The remedy is an original nucleotide allele, not another provider request. */
    inputRequired: z.boolean().optional()
  })).nullable().optional(),
  source: z.string().optional(),
  /**
   * Per-model lifecycle of a STREAMED conservation snapshot (see `conservationProgress.ts`).
   *
   * Present only while the composite is still assembling, or when its budget expired before every
   * model answered. Absent means every model in this payload has settled. A `pending` model's null
   * field means "not yet assessed"; a `timeout` model's null means "not assessed in time". Neither is
   * a measured absence.
   */
  modelStatus: z
    .record(z.string(), conservationModelStateSchema)
    // Stored results can name a model the app has since retired (GPN-MSA's `gpnStar`); keep the rest.
    .transform((status) => Object.fromEntries(
      Object.entries(status).filter(([key]) => (CONSERVATION_MODEL_KEYS as readonly string[]).includes(key))
    ) as Partial<Record<ConservationModelKey, ConservationModelState>>)
    .optional()
});

export type ConservationData = z.infer<typeof conservationDataSchema>;
