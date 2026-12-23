import { z } from "zod";

/**
 * One residue of the Landscape tab, read on ONE transcript (see
 * server/services/prediction/landscape-aggregate.ts). Counts are distinct missense substitutions
 * (alternative amino acids reachable by one SNV), so never
 * above 9; `gerp` / `phylop` are means over the codon's distinct nucleotides.
 */
export const landscapeResidueSchema = z.object({
  residx: z.number(),
  aaref: z.string().nullable().optional(),
  refMismatch: z.boolean().optional(),
  revelMean: z.number().nullable().optional(),
  revelMin: z.number().nullable().optional(),
  revelMax: z.number().nullable().optional(),
  revelCount: z.number().optional(),
  amMean: z.number().nullable().optional(),
  amMin: z.number().nullable().optional(),
  amMax: z.number().nullable().optional(),
  amCount: z.number().optional(),
  gerp: z.number().nullable(),
  phylop: z.number().nullable(),
  nucleotideCount: z.number().optional(),
  substitutions: z.array(z.object({ alt: z.string(), am: z.number().nullable(), revel: z.number().nullable(), revelSnvs: z.array(z.number()).optional() })).optional()
});

/** Where the landscape rows came from, on which transcript, and what went wrong reading them. */
export const landscapeMetaSchema = z.object({
  source: z.enum(["dbnsfp-local", "myvariant", "none"]),
  sourceVersion: z.string().nullable(),
  transcript: z.string().nullable(),
  transcriptBasis: z.enum(["mane", "ensembl-canonical", "sequence-match", "most-covered", "unknown"]),
  window: z.object({ start: z.number(), end: z.number() }).nullable(),
  referenceSequence: z.string().nullable(),
  qualityFlags: z.array(z.string()),
  cached: z.boolean(),
  retrievedAt: z.string()
});

export type LandscapeMeta = z.infer<typeof landscapeMetaSchema>;

/** Gene-wide context for the Landscape overview (server/services/prediction/landscape-context.ts). */
export const landscapeContextSchema = z.object({
  clinvar: z.array(z.object({
    pos: z.number(),
    cls: z.enum(["plp", "blb", "other"]),
    significance: z.string(),
    stars: z.number().nullable(),
    hgvsp: z.string()
  })).nullable(),
  gnomad: z.array(z.object({ pos: z.number(), variants: z.number(), maxAc: z.number() })).nullable(),
  regions: z.array(z.object({ start: z.number(), end: z.number(), oe: z.number().nullable(), pValue: z.number().nullable() })).nullable(),
  /**
   * Why `regions` holds what it holds, so the lane never calls a withheld map "not loaded":
   *   available        — protein-mapped intervals are present;
   *   none             — the source answered; this transcript has no constrained interval;
   *   withheld-mapping — intervals exist but no verified transcript→protein mapping is available;
   *   unavailable      — the constraint source did not answer.
   */
  regionsStatus: z.enum(["available", "none", "withheld-mapping", "unavailable"]),
  transcript: z.string().nullable(),
  regionsBasis: z.string(),
  errors: z.array(z.string())
});

export type LandscapeContext = z.infer<typeof landscapeContextSchema>;

export const landscapeOverviewResponseSchema = z.object({
  positions: z.array(landscapeResidueSchema),
  meta: landscapeMetaSchema,
  context: landscapeContextSchema.optional().nullable()
});

export type LandscapeOverview = z.infer<typeof landscapeOverviewResponseSchema>;

export const landscapeContextResponseSchema = z.object({
  context: landscapeContextSchema
});

export type LandscapeContextResponse = z.infer<typeof landscapeContextResponseSchema>;

export interface LandscapeResidueItem {
  residx: number;
  aaref?: string | null;
  refMismatch?: boolean;
  revelMean?: number | null;
  revelMin?: number | null;
  revelMax?: number | null;
  revelCount?: number;
  amMean?: number | null;
  amMin?: number | null;
  amMax?: number | null;
  amCount?: number;
  gerp: number | null;
  phylop: number | null;
  nucleotideCount?: number;
  substitutions?: Array<{ alt: string; am: number | null; revel: number | null; revelSnvs?: number[] }>;
  residue?: string;
}
