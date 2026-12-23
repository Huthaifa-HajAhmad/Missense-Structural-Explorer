import { z } from "zod";

/** gnomAD's record for one allele, as the response carries it. */
export const gnomadFrequencyRecordSchema = z.object({
  maxAF: z.number().nullable(),
  groupMaxAF: z.number().nullable().optional(),
  genomeAF: z.number().nullable(),
  exomeAF: z.number().nullable(),
  genomeAC: z.number().nullable().optional(),
  exomeAC: z.number().nullable().optional(),
  genomeAN: z.number().nullable().optional(),
  exomeAN: z.number().nullable().optional(),
  nHomozygous: z.number().nullable(),
  dataset: z.string(),
  // Declared so the client keeps them: an undeclared key is stripped by this schema, which is
  // how `groupMaxAFIsFallback` used to vanish before the fallback note could render.
  groupMaxAFIsFallback: z.boolean().optional(),
  groupMaxPopulation: z.string().nullable().optional(),
  faf95: z.number().nullable().optional(),
  faf95Population: z.string().nullable().optional(),
  standIn: z.enum(["grace", "fault"]).nullable().optional(),
});

export const gnomadCandidateReadingSchema = z.object({
  id: z.string().nullable(),
  grch37Id: z.string().nullable(),
  outcome: z.enum(["found", "not-found", "not-lifted", "failed"]),
  frequency: gnomadFrequencyRecordSchema.omit({ standIn: true }).nullable(),
  detail: z.string().nullable().optional(),
  cdna: z.string().nullable().optional(),
  allOfUs: z.object({
    localTable: z.enum(["found", "absent", "not-installed", "failed", "invalid"]),
    frequency: z.object({
      aouAC: z.number().nullable(), aouAN: z.number().nullable(), aouHet: z.number().nullable(), aouHom: z.number().nullable(),
    }).nullable(),
  }).nullable().optional(),
});
