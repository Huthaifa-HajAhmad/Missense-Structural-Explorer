import { z } from "zod";
import { gnomadCandidateReadingSchema, gnomadFrequencyRecordSchema } from "./gnomadRecords.ts";

export const alphaGenomeRegionSaturationRequestSchema = z.object({
  chrom: z.string(),
  start: z.number().int().positive(),
  end: z.number().int().positive(),
  transcriptId: z.string().optional(),
  strand: z.enum(["+", "-"]).optional(),
  exonNumber: z.number().int().optional(),
  exonStart: z.number().int().optional(),
  exonEnd: z.number().int().optional()
}).refine((data) => data.start <= data.end, {
  message: "start must be less than or equal to end",
  path: ["end"]
}).refine((data) => (data.end - data.start) <= 5000, {
  message: "Genomic window size cannot exceed 5,000 bp",
  path: ["end"]
});

export type AlphaGenomeRegionSaturationRequest = z.infer<typeof alphaGenomeRegionSaturationRequestSchema>;

/** The range the Broad SpliceAI Lookup accepts for its reporting window (-D); its own limit is 10,000. */
export const SPLICEAI_DISTANCE_RANGE = { min: 50, max: 10_000 } as const;

const spliceAiAcmgContextSchema = z.object({
  gene: z.string().trim().min(1).max(64),
  variant: z.string().trim().min(1).max(200),
  residueIndex: z.number().int().positive().max(1_000_000).nullable().optional(),
  clinvar: z.object({
    classification: z.string().max(500).nullable().optional(),
    reviewStatus: z.string().max(300).nullable().optional(),
    uid: z.string().max(64).nullable().optional(),
    alleleFrequencies: z.array(z.object({
      source: z.string().max(120).optional(),
      value: z.union([z.number().finite(), z.string().max(64)]).nullable(),
    })).max(64).optional(),
    hasOtherPathogenicVariantSameAA: z.boolean().optional(),
    otherSameAaRecord: z.object({
      uid: z.string().max(64),
      classification: z.string().max(300),
      reviewStatus: z.string().max(300),
      stars: z.number().int().min(0).max(4),
      counted: z.boolean(),
      reason: z.string().max(1000),
    }).nullable().optional(),
  }).nullable().optional(),
  predictorData: z.object({
    available: z.boolean().optional(),
    amPathogenicity: z.number().finite().nullable().optional(),
    amClass: z.string().max(120).nullable().optional(),
    caddPhred: z.number().finite().nullable().optional(),
    gnomadVariantId: z.string().max(200).nullable().optional(),
    gnomadVariantAssembly: z.enum(["GRCh37", "GRCh38"]).nullable().optional(),
    locusResolution: z.object({
      canonicalBy: z.string().max(120).nullable().optional(),
      failureKind: z.string().max(64).nullable().optional(),
    }).nullable().optional(),
  }).nullable().optional(),
  conservationData: z.object({
    available: z.boolean().optional(),
    revel: z.number().finite().nullable().optional(),
    gerp: z.number().finite().nullable().optional(),
    phylop: z.number().finite().nullable().optional(),
    scorecons: z.number().finite().nullable().optional(),
    bayesdel: z.number().finite().nullable().optional(),
    esm1b: z.number().finite().nullable().optional(),
    esm1bPred: z.string().max(64).nullable().optional(),
    popeve: z.number().finite().nullable().optional(),
    alphagenome: z.object({
      aviPhred: z.number().finite().nullable().optional(),
    }).nullable().optional(),
    assemblyRefusals: z.array(z.object({
      source: z.string().max(120),
      reason: z.string().max(1000),
      retryable: z.boolean().optional(),
      failureKind: z.string().max(64).optional(),
      inputRequired: z.boolean().optional(),
    })).max(32).nullable().optional(),
    modelStatus: z.record(z.string().max(64), z.enum(["pending", "settled", "timeout"]).nullable().optional()).optional(),
  }).nullable().optional(),
  gnomadConstraint: z.object({
    missense_z: z.number().finite().nullable().optional(),
    oe_mis: z.number().finite().nullable().optional(),
    pli: z.number().finite().nullable().optional(),
    isPP2Constrained: z.boolean().optional(),
    pp2Code: z.enum(["PP2", "PP2_Moderate"]).nullable().optional(),
    regionalRelease: z.string().max(64).optional(),
    regionalConstraint: z.object({
      isConstrained: z.boolean().optional(),
      oeRatio: z.number().finite().nullable(),
      pValue: z.number().finite().nullable().optional(),
      regionText: z.string().max(200).nullable(),
    }).nullable().optional(),
  }).nullable().optional(),
  gnomadFrequency: gnomadFrequencyRecordSchema.partial().extend({
    candidates: z.array(gnomadCandidateReadingSchema).max(12).nullable().optional(),
  }).nullable().optional(),
  curatedInheritance: z.object({
    source: z.literal("GenCC"),
    modes: z.array(z.string().max(120)).max(32),
    recessiveOnly: z.boolean(),
    sexOrMitoOnly: z.boolean(),
    records: z.number().int().min(0).max(10_000),
  }).nullable().optional(),
  curatedLofMechanism: z.object({
    source: z.enum(["Gene2Phenotype", "ClinGen", "ClinGen/Gene2Phenotype"]),
    lofEstablished: z.boolean(),
    nonLofOnly: z.boolean(),
    mechanisms: z.array(z.string().max(120)).max(32),
    records: z.number().int().min(0).max(10_000),
  }).nullable().optional(),
  aouFrequency: z.object({
    aouAC: z.number().finite().nullable().optional(),
    aouAN: z.number().finite().nullable().optional(),
    aouHet: z.number().finite().nullable().optional(),
    aouHom: z.number().finite().nullable().optional(),
  }).nullable().optional(),
  acmgWeighting: z.enum(["standard", "conservative", "strict-structural"]).optional(),
  uniprotFeatures: z.object({
    features: z.array(z.object({
      type: z.string().max(120),
      start: z.number().finite().min(0).max(1_000_000),
      end: z.number().finite().min(0).max(1_000_000),
      description: z.string().max(2000).nullable().optional(),
      evidence: z.array(z.object({
        code: z.string().max(64),
        source: z.string().max(120).optional(),
        id: z.string().max(120).optional(),
      })).max(64).optional(),
    })).max(10_000).optional(),
  }).nullable().optional(),
  sequence: z.string().max(50_000).nullable().optional(),
  serviceStatus: z.record(z.string().max(64), z.string().max(64))
    .refine((record) => Object.keys(record).length <= 64, { message: "serviceStatus has too many entries" })
    .nullable()
    .optional(),
});

/**
 * `POST /spliceai/score` — re-score ONE variant under a chosen reporting window. Shared by the route and
 * by the RNA splicing tab's inline window control, so what the client sends is checked against what the
 * server accepts by the same definition.
 */
export const spliceAiScoreRequestSchema = z.object({
  /** `chrom-pos-ref-alt`, the form `metadata.genomicCoordinates` carries. */
  coordinates: z.string().min(5).max(200),
  assembly: z.enum(["GRCh37", "GRCh38"]).default("GRCh38"),
  distance: z.number().int().min(SPLICEAI_DISTANCE_RANGE.min).max(SPLICEAI_DISTANCE_RANGE.max),
  /** Optional ACMG evidence context so the server re-evaluates rule-based criteria under the new SpliceAI score. */
  acmgContext: spliceAiAcmgContextSchema.optional(),
});

export type SpliceAiScoreRequest = z.input<typeof spliceAiScoreRequestSchema>;

export const alphaGenomeSaturationVariantSchema = z.object({
  alt: z.enum(["A", "C", "G", "T"]),
  phred: z.number().nullable(),
  raw: z.number().nullable().optional(),
  acmgStrength: z.enum([
    "PP3_Strong",
    "PP3_Moderate",
    "PP3_Supporting",
    "BP4_Supporting",
    "BP4_Moderate",
    "indeterminate"
  ]),
  topModality: z.string().nullable().optional()
});

export type AlphaGenomeSaturationVariant = z.infer<typeof alphaGenomeSaturationVariantSchema>;

export const alphaGenomeSaturationPositionSchema = z.object({
  pos: z.number().int().positive(),
  ref: z.enum(["A", "C", "G", "T"]),
  isExonic: z.boolean(),
  codonIndex: z.number().int().nullable().optional(),
  codonPosition: z.number().int().min(1).max(3).nullable().optional(),
  variants: z.record(z.string(), alphaGenomeSaturationVariantSchema),
  meanPhred: z.number().nullable(),
  maxPhred: z.number().nullable(),
  topModality: z.string().nullable().optional()
});

export type AlphaGenomeSaturationPosition = z.infer<typeof alphaGenomeSaturationPositionSchema>;

export const alphaGenomeRegionSaturationResponseSchema = z.object({
  status: z.enum(["live", "unavailable", "pending"]),
  chrom: z.string(),
  start: z.number(),
  end: z.number(),
  strand: z.enum(["+", "-"]).nullable().optional(),
  transcriptId: z.string().nullable().optional(),
  exonNumber: z.number().nullable().optional(),
  exonStart: z.number().nullable().optional(),
  exonEnd: z.number().nullable().optional(),
  positions: z.array(alphaGenomeSaturationPositionSchema),
  atlasLocusUrl: z.string().optional(),
  message: z.string().nullable().optional()
});

export type AlphaGenomeRegionSaturationResponse = z.infer<typeof alphaGenomeRegionSaturationResponseSchema>;
