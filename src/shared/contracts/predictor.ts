import { z } from "zod";
import { locusResolutionSchema } from "../locusResolution";

// ============================================================================
// 10. Predictor & Conservation Canonical Domain Contracts
// ============================================================================
/**
 * What the All of Us lookup actually consulted, so an empty row can say which absence it is.
 *
 * Without it, "The local All of Us frequency table holds no entry" was printed for every empty row —
 * including when no local table is installed in the deployment and when the lookup never finished.
 *   - `localTable`: the local dbNSFP ingest (`server/services/prediction/local-population.ts`).
 *   - `remoteDbnsfp`: whether the dbNSFP record reached through the conservation lookup carried counts.
 */
export const aouLookupSchema = z.object({
  localTable: z.enum(["found", "absent", "not-installed", "failed", "timed-out"]),
  remoteDbnsfp: z.enum(["found", "not-reported"]),
});

export type AouLookup = z.infer<typeof aouLookupSchema>;

export const predictorDataSchema = z.object({
  available: z.boolean().optional(),
  amPathogenicity: z.number().nullable(),
  amClass: z.string().nullable(),
  caddPhred: z.number().nullable(),
  /**
   * Where the variant-level AlphaMissense / REVEL score was read from — the service tier and the
   * data release it carries, when known (e.g. "VEP AlphaMissense plugin", "local dbNSFP 5.0",
   * "myvariant.info dbNSFP (release not stated)"). Purely additive provenance: it never changes
   * the score itself. The Landscape tab's rank cross-check reads it to name a release gap when
   * its own table — also dbNSFP, via its own fetch path — disagrees with this score.
   */
  amProvenance: z.string().nullable().optional(),
  revelProvenance: z.string().nullable().optional(),
  gnomadVariantId: z.string().nullable().optional(),
  /**
   * Genome build that `gnomadVariantId`'s numeric coordinates belong to.
   *
   * REQUIRED TO BE EXPLICIT, and deliberately nullable. The id is produced two ways and they
   * disagree: the Ensembl VEP path queries the GRCh38 host, while the MyVariant.info fallback
   * parses `hit._id`, which is hg19 by default and carries no build marker. Several downstream
   * sources are single-build (local dbNSFP, dbnsfp.org, gnomAD r4, AlphaGenome,
   * and one SpliceAI service per build), and a wrong-build coordinate does not merely miss —
   * when the other build's base at that numeric position coincides, it scores a DIFFERENT LOCUS
   * and the result is attributed to this variant.
   *
   * `null` therefore means "build unknown" and must never be treated as a default: an inferred
   * build is indistinguishable from a verified one, which is exactly how the wrong-locus case
   * slipped through. Consumers refuse a coordinate with an unknown or unsupported build.
   */
  gnomadVariantAssembly: z.enum(["GRCh37", "GRCh38"]).nullable().optional(),
  /**
   * How the locus above was established on this run: which route answered, how the GRCh38 locus
   * was verified (or why it was not), and whether a re-run could change that. Optional — payloads
   * written before it existed are read through `isFallbackLocus` (src/shared/locusResolution.ts).
   */
  locusResolution: locusResolutionSchema.nullable().optional(),
  proteinName: z.string().nullable().optional(),
  transcriptId: z.string().optional(),
  /**
   * Ensembl transcript of the UniProt CANONICAL isoform — the sequence this platform models.
   * `transcriptId` is the selected (usually MANE) consequence's transcript, which for genes like
   * ACOT9 is a DIFFERENT isoform's model; splice-junction geometry must be resolved against the
   * canonical model so "Exon N of M" describes the same numbering the protein evidence does
   * (unmapping defect F-16).
   */
  canonicalEnsemblId: z.string().nullable().optional(),
  isManeSelect: z.boolean().optional(),
  isManePlusClinical: z.boolean().optional(),
  isCanonical: z.boolean().optional(),
  maneRefSeqId: z.string().optional(),
  transcriptWarning: z.string().nullable().optional(),
  source: z.string().optional()
});

export const alphagenomeAviSchema = z.object({
  status: z.enum(["live", "unavailable", "pending"]).default("unavailable"),
  aviPhred: z.number().nullable().optional(),
  aviRaw: z.number().nullable().optional(),
  aviQuantile: z.number().nullable().optional(),
  /** A percentage from 0 to 100, not a fraction: 0.229 means the top 0.229% of possible changes. */
  topPercentile: z.number().nullable().optional(),
  topModality: z.string().nullable().optional(),
  topFeatureImportance: z.number().nullable().optional(),
  featureAttributions: z.record(z.string(), z.number()).nullable().optional(),
  /**
   * An app-defined banding of the AVI Phred rank, NOT a ClinGen-calibrated ACMG strength (none exists
   * for the AVI). The engine never counts it; the name is kept only because payloads persist it.
   */
  acmgStrength: z.enum([
    "PP3_Strong",
    "PP3_Moderate",
    "PP3_Supporting",
    "BP4_Supporting",
    "BP4_Moderate",
    "indeterminate"
  ]).default("indeterminate"),
  atlasUrl: z.string().optional(),
  message: z.string().nullable().optional()
}).nullable();

export type AlphaGenomeAviData = z.infer<typeof alphagenomeAviSchema>;

export type PredictorData = z.infer<typeof predictorDataSchema>;
