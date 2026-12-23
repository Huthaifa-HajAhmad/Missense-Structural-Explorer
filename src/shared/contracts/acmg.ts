import { z } from "zod";

// ============================================================================
// 1. ACMG & Clinical Types
// ============================================================================
export const acmgEvidenceCodeSchema = z.enum([
  "PVS1", "PS1", "PS2", "PS3", "PS4",
  "PM1", "PM2", "PM3", "PM4", "PM5", "PM6",
  "PP1", "PP2", "PP3", "PP4",
  "BA1", "BS1", "BS2", "BS3", "BS4",
  "BP1", "BP2", "BP3", "BP4", "BP5", "BP7"
]);

export type AcmgEvidenceCode = z.infer<typeof acmgEvidenceCodeSchema>;

export const acmgCriteriaItemSchema = z.object({
  code: z.string(),
  reason: z.string(),
  source: z.enum(["database_verified", "ai_suggested"]).optional()
});

export type ACMGCriteriaItem = z.infer<typeof acmgCriteriaItemSchema>;
