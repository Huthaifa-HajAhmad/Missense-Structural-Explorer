import type { GenomeAssembly } from "../variantNotation";
import { type AssemblyTaggedCoordinate, CANONICAL_ASSEMBLY } from "../assembly";

export interface AtlasUrls {
  variantUrl: string;
  trackPredictionsUrl: string;
  locusUrl: string;
  variantStr: string;
}

/**
 * Robustly parses genomic coordinate strings in hyphen, colon, or Ensembl notation:
 * e.g., "chr9:128225994:G>A", "9-128225994-G-A", "chr11:5225488:A-T".
 *
 * The output feeds URL path segments and cache keys downstream, so it is strictly shaped:
 * exactly four components (trailing junk like "X-100-C-A-extra" is a malformed input, not a
 * variant), and a bounded position — the largest human chromosome is ~250 Mb, and an
 * unbounded parseInt("9".repeat(21)) interpolates "1e+21" into a URL (review L-3/L-10).
 */
export function parseGenomicCoordinateString(rawId?: string | null): { chrom: string; pos: number; ref: string; alt: string } | null {
  if (!rawId || typeof rawId !== "string") return null;
  const parts = rawId.trim().replace(/[:>/_]/g, "-").split("-");
  if (parts.length === 4) {
    const chrom = parts[0];
    const pos = parseInt(parts[1], 10);
    const ref = parts[2].toUpperCase();
    const alt = parts[3].toUpperCase();
    const validChrom = /^(chr)?([1-9]|1\d|2[0-2]|X|Y|M|MT)$/i.test(chrom);
    const validBases = /^[ACGTN]+$/.test(ref) && /^[ACGTN]+$/.test(alt);
    if (validChrom && !isNaN(pos) && pos > 0 && pos <= 400_000_000 && validBases) {
      return { chrom, pos, ref, alt };
    }
  }
  return null;
}

/**
 * The coordinate a coordinate-first predictor query should use, paired with its build.
 *
 * WHY IT LIVES IN SHARED
 * ----------------------
 * Two server call sites built this by hand, and both read only the SUBMITTED pair — so a GRCh37
 * input reached the predictor tagged GRCh37 and was lifted a second time downstream (or refused by
 * every GRCh38-only source). The whole job here is PAIRING, and a coordinate paired with the wrong
 * build is the wrong-locus hazard `src/shared/assembly.ts` exists to prevent: a GRCh37 position
 * handed to a GRCh38 index either misses or, when the reference base coincides, scores a different
 * locus and returns plausible numbers attributed to this variant.
 *
 * The lifted pair wins when present because it is the one the translation step VERIFIED, and a
 * lifted coordinate is canonical by construction. Anything unparseable is ignored — never coerced.
 */
export function predictorCoordinateFromContext(context: {
  genomicCoordinates?: string | null;
  assembly?: GenomeAssembly | null;
  liftedGenomicCoordinates?: string | null;
  resolvedAssembly?: GenomeAssembly | null;
}): AssemblyTaggedCoordinate | null {
  /**
   * The lifted pair is used only when BOTH halves are present.
   *
   * This is the same rule the analysis intake applies (`variant-parser` drops an unpaired canonical
   * coordinate) and the one `doc/API.md` states — "a canonical coordinate sent without its build is
   * dropped, never assumed canonical". An earlier version defaulted the missing build to
   * `CANONICAL_ASSEMBLY`, which was *probably* right but put the safety in a doc sentence rather
   * than in the helper: a coordinate's build is never ours to infer. Falling through to the
   * submitted pair is not a loss — the predictor lifts that coordinate itself, exactly as it did
   * before lift-first existed.
   */
  const lifted = context.liftedGenomicCoordinates
    ? parseGenomicCoordinateString(context.liftedGenomicCoordinates)
    : null;
  if (lifted && context.resolvedAssembly) {
    return { ...lifted, assembly: context.resolvedAssembly };
  }

  const submitted = context.genomicCoordinates
    ? parseGenomicCoordinateString(context.genomicCoordinates)
    : null;
  return submitted ? { ...submitted, assembly: context.assembly ?? CANONICAL_ASSEMBLY } : null;
}

/**
 * Constructs validated deep-link URLs to the Google DeepMind AlphaGenome Atlas with RFC 3986 encoding.
 */
export function generateAtlasUrls(
  chrom: string,
  pos: number,
  ref: string,
  alt: string,
  flankBp = 20000
): AtlasUrls {
  const normChrom = chrom.toLowerCase().startsWith("chr") ? chrom : `chr${chrom}`;
  const variantStr = `${normChrom}:${pos}:${ref.toUpperCase()}>${alt.toUpperCase()}`;
  const encodedVariant = variantStr.replace(/>/g, "%3E");

  const startCoord = Math.max(1, pos - flankBp);
  const endCoord = pos + flankBp;
  const intervalStr = `${normChrom}:${startCoord}-${endCoord}`;

  return {
    variantUrl: `https://deepmind.google.com/science/alphagenome/atlas/variant/${encodedVariant}`,
    trackPredictionsUrl: `https://deepmind.google.com/science/alphagenome/atlas/track-predictions?v=${encodedVariant}`,
    locusUrl: `https://deepmind.google.com/science/alphagenome/atlas/locus?interval=${intervalStr}`,
    variantStr
  };
}
