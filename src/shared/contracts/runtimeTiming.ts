import { z } from "zod";

export const runtimeTimingFields = {
  serviceTimings: z.record(z.string(), z.number().finite().nonnegative()).optional(),
  /** Offsets mark settlement; consumers derive start = offset - duration. */
  serviceTimingOffsets: z.record(z.string(), z.number().finite().nonnegative()).optional(),
  structuralTimings: z.record(z.string(), z.number().finite().nonnegative()).optional(),
  structuralTimingOffsets: z.record(z.string(), z.number().finite().nonnegative()).optional(),
  cacheHit: z.boolean().optional(),
  cacheLayer: z.string().nullable().optional()
};
