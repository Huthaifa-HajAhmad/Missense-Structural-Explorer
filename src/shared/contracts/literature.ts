import { z } from "zod";

export const literatureSummaryReceiptSchema = z.object({
  citations: z.array(z.object({ id: z.string(), title: z.string(), url: z.string().nullable(), tier: z.number() })),
  scopes: z.object({ gene: z.enum(["complete", "unavailable", "error"]), variant: z.enum(["complete", "unavailable", "error"]), curated: z.enum(["complete", "unavailable", "error"]) }),
  coverage: z.array(z.object({ scope: z.string(), query: z.string(), loaded: z.number(), matched: z.number().nullable(), state: z.enum(["complete", "error"]), truncated: z.boolean() }))
});

export const verifiedLiteratureAliasSchema = z.object({
  notation: z.string().max(200), gene: z.string(), proteinVariant: z.string(), uniprotId: z.string(),
  source: z.enum(["ensembl-vep", "variant-validator"])
});

export type VerifiedLiteratureAlias = z.infer<typeof verifiedLiteratureAliasSchema>;
