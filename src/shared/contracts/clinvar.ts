import { z } from "zod";
import { nullableFiniteNumber } from "./numeric.ts";

export const KNOWN_CLINICAL_SIGNIFICANCES = [
  "Pathogenic",
  "Likely Pathogenic",
  "Uncertain Significance",
  "Likely Benign",
  "Benign",
  "Pathogenic/Likely pathogenic",
  "Benign/Likely benign",
  "Conflicting interpretations of pathogenicity",
  "not found",
] as const;

export type KnownClinicalSignificance = (typeof KNOWN_CLINICAL_SIGNIFICANCES)[number];

/** Preserves literal union autocomplete while allowing rare/novel ClinVar assertion phrases. */
export type ClinicalSignificance = KnownClinicalSignificance | (string & {});

export const clinicalSignificanceSchema: z.ZodType<ClinicalSignificance> = z.string();

export const clinVarDataSchema = z.object({
  classification: clinicalSignificanceSchema,
  lastEvaluated: z.string(),
  reviewStatus: z.string(),
  alleleFrequencies: z.array(z.object({
    source: z.string(),
    value: z.preprocess(
      (val) => {
        if (val === null || val === undefined) return null;
        const parsed = typeof val === "number" ? val : parseFloat(String(val));
        return isNaN(parsed) ? null : parsed;
      },
      nullableFiniteNumber
    )
  })),
  trait: z.string(),
  /** Raw condition identifiers retained for an explicit disease choice; no label-based matching. */
  conditions: z.array(z.object({
    label: z.string(), xrefs: z.array(z.object({ source: z.string(), id: z.string() })),
    /** ClinVar's own record for this condition (RCV). Present only when the full variant record was read. */
    record: z.object({
      accession: z.string().regex(/^RCV\d{9}$/),
      classification: z.string(), reviewStatus: z.string(), lastEvaluated: z.string(),
      /** Whether the record counts toward the variant-level aggregate; null when ClinVar's file does not say. */
      inAggregate: z.boolean().nullable(),
    }).optional(),
  })).optional(),
  /** Where `conditions` came from. `full-record`: ClinVar's variant record, every condition. `summary-only`: the
   * summary endpoint, which lists only conditions behind the aggregate. Absent on analyses saved before this field. */
  conditionsRead: z.enum(['full-record', 'summary-only']).optional(),
  uid: z.string().nullable(),
  /** True only when a record at this residue met every PS1 condition. See `otherSameAaRecord`. */
  hasOtherPathogenicVariantSameAA: z.boolean().optional(),
  /**
   * The strongest ClinVar record at this residue with a DIFFERENT nucleotide change — the record PS1
   * reads. Present whether or not it qualified: `counted` says which, and `reason` says why not, so a
   * withheld PS1 can state its case instead of simply not appearing.
   *
   * Absent on analyses saved before the review-star requirement, which is how `recordsUnverifiedPs1`
   * recognises a PS1 recorded under the old rule and asks for the analysis again.
   */
  otherSameAaRecord: z.object({
    uid: z.string(),
    classification: z.string(),
    reviewStatus: z.string(),
    stars: z.number().int().min(0).max(4),
    counted: z.boolean(),
    reason: z.string(),
  }).optional()
});

export type ClinVarData = z.infer<typeof clinVarDataSchema>;
