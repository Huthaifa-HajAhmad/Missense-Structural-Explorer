/**
 * broad-liftover.ts — the fast GRCh37 → GRCh38 lift, asked of the Broad Institute's liftover service.
 *
 * The service runs `bcftools +liftover`, which reads both reference genomes, so one answer says where
 * the variant lands AND whether its alleles still hold there. It answers in under a second, where the
 * three Ensembl calls take several (`liftover.ts` keeps them as the fallback).
 *
 * Every refusal it can express arrives as HTTP 200, so the body is what decides:
 *   - a `REF_MISMATCH` warning: the service replaced the submitted REF and lifted another variant;
 *   - `output_reverse_complemented`: the alleles were flipped to the other strand;
 *   - `output_ref_alt_swap`: the GRCh38 reference base is not the submitted REF.
 */
import { z } from "zod";
import { fetchWithRetry } from "../infra/http-client.ts";
import { normalizeContigName } from "../../../src/shared/assembly.ts";

const BROAD_LIFTOVER_URL = "https://liftover-xwkwwwxdwq-uc.a.run.app/liftover/";

/** Time for both directions together. A normal answer takes 0.3–0.8 s, and the fallback needs the rest. */
const BROAD_BUDGET_MS = 3_000;

export interface BroadVariant {
  chrom: string;
  pos: number;
  ref: string;
  alt: string;
}

type BroadRefusal =
  | "no-mapping"
  | "ambiguous-mapping"
  | "contig-changed"
  | "reference-discontinuity"
  | "round-trip-failed";

/** `unavailable`: Broad could not decide, so the caller must ask the Ensembl assembly map instead. */
type BroadAnswer = { pos: number } | { failure: BroadRefusal } | { unavailable: true };

const UNAVAILABLE = { unavailable: true } as const;

const errorSchema = z.object({ error: z.string() });
const warningsSchema = z.object({ warnings: z.array(z.object({ code: z.string() })) });
const mappingSchema = z.object({
  output_chrom: z.string(),
  output_pos: z.number().int().positive(),
  output_ref: z.string(),
  output_alt: z.string(),
  output_reverse_complemented: z.boolean(),
  output_ref_alt_swap: z.number().nullable(),
  // For some inputs the service falls back to a tool that moves positions without checking alleles.
  liftover_tool: z.literal("bcftools liftover plugin"),
});

type BroadMapping = z.infer<typeof mappingSchema>;

/** Only the two errors that are facts about the variant are refusals; any other may pass on a retry. */
function classifyBroadError(message: string): BroadAnswer {
  if (/does not match the hg(19|38) reference genome/.test(message)) return { failure: "reference-discontinuity" };
  if (/liftover failed for .* Deleted in new/.test(message)) return { failure: "no-mapping" };
  return UNAVAILABLE;
}

function classifyBroadBody(json: unknown, sent: BroadVariant): BroadAnswer {
  const refused = errorSchema.safeParse(json);
  if (refused.success) return classifyBroadError(refused.data.error);
  const warned = warningsSchema.safeParse(json);
  if (warned.success && warned.data.warnings.some((w) => w.code === "REF_MISMATCH")) {
    return { failure: "reference-discontinuity" };
  }
  const mapping = mappingSchema.safeParse(json);
  return mapping.success ? verifyMapping(mapping.data, sent) : UNAVAILABLE;
}

function verifyMapping(out: BroadMapping, sent: BroadVariant): BroadAnswer {
  const outRef = out.output_ref.toUpperCase();
  const outAlt = out.output_alt.toUpperCase();
  // Broad's GRCh38 reference hides some regions behind "N" (chrY PAR), so it cannot check alleles there.
  if (outRef === "N") return UNAVAILABLE;
  if (normalizeContigName(out.output_chrom) !== sent.chrom) return { failure: "contig-changed" };
  if (out.output_reverse_complemented) return { failure: "ambiguous-mapping" };
  if (out.output_ref_alt_swap !== null || outRef !== sent.ref.toUpperCase() || outAlt !== sent.alt.toUpperCase()) {
    return { failure: "reference-discontinuity" };
  }
  return { pos: out.output_pos };
}

async function askBroad(
  hg: "hg19-to-hg38" | "hg38-to-hg19",
  variant: BroadVariant,
  deadlineAt: number
): Promise<BroadAnswer> {
  const query = new URLSearchParams({
    hg,
    format: "variant",
    chrom: `chr${variant.chrom}`,
    pos: String(variant.pos),
    ref: variant.ref,
    alt: variant.alt,
  });
  let res: Response;
  try {
    res = await fetchWithRetry(
      `${BROAD_LIFTOVER_URL}?${query}`,
      { headers: { Accept: "application/json" }, timeout: BROAD_BUDGET_MS, deadlineAt },
      1
    );
  } catch {
    return UNAVAILABLE;
  }
  if (!res.ok) return UNAVAILABLE;
  return classifyBroadBody(await res.json().catch(() => null), variant);
}

/**
 * Lifts a validated GRCh37 substitution and maps the result back. `pos` is the GRCh38 position, returned
 * only when both directions keep the contig, strand and alleles and the way back ends where it started.
 */
export async function liftThroughBroad(variant: BroadVariant, deadlineAt?: number): Promise<BroadAnswer> {
  // Broad's GRCh37 mitochondrion is UCSC's hg19 chrM, a different sequence with different positions.
  if (variant.chrom === "MT") return UNAVAILABLE;
  const now = Date.now();
  if (deadlineAt !== undefined && deadlineAt <= now) return UNAVAILABLE;
  const until = Math.min(deadlineAt ?? Number.POSITIVE_INFINITY, now + BROAD_BUDGET_MS);
  const forward = await askBroad("hg19-to-hg38", variant, until);
  if (!("pos" in forward)) return forward;
  if (Date.now() >= until) return UNAVAILABLE;
  const back = await askBroad("hg38-to-hg19", { ...variant, pos: forward.pos }, until);
  if (!("pos" in back)) return back;
  return back.pos === variant.pos ? forward : { failure: "round-trip-failed" };
}
