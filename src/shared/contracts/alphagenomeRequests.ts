import { z } from "zod";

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
