/**
 * cache-keys.ts — Centralized cache key factory and schema version registry.
 *
 * Provides deterministic, version-tagged cache keys for all cache tiers:
 * Memory LRU, SQLite external_cache, and Biophysical job tables.
 */

import { normalizeGeneSymbol, normalizeVariantTo3Letter } from "./http-client.ts";
import type { GenomeAssembly } from "../../../src/shared/variantNotation.ts";

/**
 * Bumped to v5 when genome-build-awareness was added to the coordinate-bearing keys.
 *
 * The bump must accompany the key change rather than follow it: keys that gained a build
 * component would otherwise leave every entry written under v4 live for its full TTL
 * (14-30 days), and those entries carry no build — so a GRCh38 request could still be served a
 * GRCh37-derived payload while the code looked correct.
 */
/**
 * Payload-shape generation for every persisted cache key.
 *
 * v7 adds the numbering profile's `contested` coverage list and renames its per-entry basis field.
 * Bumped with every shape OR finding change: a profile built by the previous build can call a
 * genuinely ambiguous position "canonical" while having exactly the same shape, so a shape-based guard
 * alone would have kept serving it. Rows of an older generation are purged at startup.
 *
 * v8: the burial word in a cached payload was computed with the retired 5%/25% RSA cutoffs, so a
 * record can carry `burialStatus: "surface"` beside `rsa: 0.30` — a pair the current 15%/35%
 * definition bands as boundary. Same shape, different finding, which is exactly what this version
 * exists to discard; otherwise the panel flags its own stored result as contradictory for up to
 * 30 days.
 */
// v9 retires rounded v2 gene constraint and transcript-unverified regional calls.
// v10 retires pre-remediation payloads (exact-allele ClinVar binding, conditional FGFR3 multimer, BS1/BS2 removal).
// v11 removes allele-unverified ClinVar selections and restores alternate-allele PS1 comparisons.
export const CACHE_SCHEMA_VERSION = "v11";

/**
 * Cache key for a gnomAD allele-frequency lookup.
 *
 * `assembly` participates because the id is a bare `chrom-pos-ref-alt`: gnomAD r4 answers by
 * numeric position, so an hg19 id whose alleles happen to coincide resolves to the GRCh38 locus
 * and returns the wrong population frequency. These frequencies drive PM2 / BA1 / BS1 / PS4 —
 * the highest-impact wrong number this pipeline can produce.
 */
export function buildGnomadFreqKey(variantId: string, assembly: GenomeAssembly | null): string {
  const clean = variantId.trim().replace(/^chr/i, "");
  return `gnomad_freq_${clean}_${assembly ?? "unknown"}_schema:${CACHE_SCHEMA_VERSION}`;
}

export function buildClinvarKey(
  gene: string,
  variant: string,
  notation?: string,
  coord?: { chrom: string; pos: number; ref: string; alt: string } | null
): string {
  const normGene = normalizeGeneSymbol(gene);
  const cleanVar = normalizeVariantTo3Letter(variant);
  const notStr = notation ? `_${notation.trim()}` : "";
  // The allele participates: one protein change can come from several nucleotide alleles, each its own record.
  const alleleStr = coord
    ? `_allele_${coord.chrom.replace(/^chr/i, "").toUpperCase()}:${coord.pos}:${coord.ref.toUpperCase()}>${coord.alt.toUpperCase()}`
    : "_noallele";
  // `allele2`: retires pre-fix ClinVar rows that could record `hasOtherPathogenicVariantSameAA`
  // on unresolved protein-only queries or pick the wrong record on transcript-qualified cDNA queries.
  // `ps1stars2`: retires every row scored before PS1 reached its current shape. `ps1stars1` retired the
  // rows that pre-dated the "established Pathogenic, at least one review star" rule; `ps1stars2` also
  // retires rows scored under that rule but before two later corrections — refusing a low-penetrance
  // assertion, and ranking a qualifying record above a better-reviewed one that cannot support PS1.
  // A row from either era can hold a PS1 the current rule would refuse, or miss one it would allow, and
  // serving it would keep that answer on screen for the row's whole 7-day life.
  // `ps1stars3`: retires rows scored before the non-initiator missense gate (#353), novel
  // ClinVar-absent allele PS1 comparisons (#342), and `obj_type` combination-record exclusion (#354).
  return `clinvar_${normGene}_${cleanVar}${notStr}${alleleStr}_condition-records1_allele2_ps1stars3_schema:${CACHE_SCHEMA_VERSION}`;
}

/**
 * The credential segment of a Gemini result's cache key: whether a key was used, never which.
 *
 * The answer does not depend on whose key asked (the model is its own segment), so a narrative written
 * with one teammate's key serves the others (doc/COMPUTE_ROUTING_PLAN.md WP-I2). Whether there was a key
 * at all does matter: without one the route may answer with a fallback, which must not reach a caller
 * who has a key.
 */
export function geminiCredentialSegment(effectiveKey: string | null | undefined): string {
  return effectiveKey ? "key:any" : "key:none";
}

export function buildUniprotFeaturesKey(uniprotId: string): string {
  const clean = uniprotId.trim().toUpperCase();
  // `subunit2`: entries written before the SUBUNIT text was read from `texts` carry a null
  // subunitComment for every protein (the Multimer tab called all of them monomers) and no
  // interaction partners. Retire them without bumping every other source's schema.
  // `fd1`: entries written before evidence tags, secondary structure and UniParc domain matches were
  // read carry none of them, so the Functional domains tab would call every site "no evidence cited".
  // `fd2`: entries written before the InterPro entry type and the processed chain were read draw PROSITE patterns as
  // domain boxes and cannot give the mature-chain number (SOD1 p.Ala5Val is "A4V" in the literature).
  return `uniprot_features_${clean}_subunit2_fd2_schema:${CACHE_SCHEMA_VERSION}`;
}

export function buildUniprotSequenceKey(uniprotId: string): string {
  const clean = uniprotId.trim().toUpperCase();
  return `uniprot_seq_${clean}_schema:${CACHE_SCHEMA_VERSION}`;
}

export function buildUniprotIdKey(gene: string): string {
  const normGene = normalizeGeneSymbol(gene);
  return `uniprot_id_${normGene}_schema:${CACHE_SCHEMA_VERSION}`;
}

/**
 * Key for a resolved predictor payload.
 *
 * The coordinate participates (normalized, with its build) whenever the caller supplied one:
 * a coordinate-first result is computed at a specific locus, and two different loci must never
 * share a cache entry. The same protein substitution can legitimately sit at two coordinates
 * (`p.Lys272Asn` from C>A and from C>G — same codon position, different nucleotide, different
 * CADD/SpliceAI/gnomAD answer), so keying on gene+variant+uniprot alone lets one request's
 * coordinate-derived result be served to another's (review H2). "nocoord" pins the ladder-only
 * shape so a later coordinate-first result cannot be shadowed by it either.
 */
export function buildPredictorsKey(
  gene: string,
  variant: string,
  uniprotId?: string,
  coord?: { chrom: string; pos: number; ref: string; alt: string; assembly?: GenomeAssembly | null } | null
): string {
  const normGene = normalizeGeneSymbol(gene);
  const cleanVar = normalizeVariantTo3Letter(variant);
  const uId = uniprotId ? `_${uniprotId.trim().toUpperCase()}` : "";
  const coordPart = coord
    ? `_coord_${coord.chrom.toUpperCase()}:${coord.pos}:${coord.ref.toUpperCase()}>${coord.alt.toUpperCase()}_${coord.assembly ?? "unknown"}`
    : "_nocoord";
  return `predictors_${normGene}_${cleanVar}${uId}${coordPart}_schema:${CACHE_SCHEMA_VERSION}`;
}

/**
 * Cache key for a conservation payload.
 *
 * The build participates because several of the sources folded in here are single-build
 * (local dbNSFP, dbnsfp.org, PopEVE, gnomAD r4), so a payload assembled from one
 * build's coordinates is not a valid answer for another's. The coordinate id alone was not
 * sufficient: it is also empty on the progressive path, leaving the key build-blind in practice.
 */
export function buildConservationKey(
  gene: string,
  variant: string,
  pdbId?: string | null,
  chainId?: string | null,
  pos?: number | null,
  gnomadVariantId?: string | null,
  assembly?: GenomeAssembly | null
): string {
  const normGene = normalizeGeneSymbol(gene);
  const cleanVar = normalizeVariantTo3Letter(variant);
  // `ensemble2`: records cached while MetaRNN and ClinPred were read still carry ClinPred, which marks a
  // saved analysis as classified by the retired PP3/BP4 vote; they must not be served again.
  return `conservation_${normGene}_${cleanVar}_${pdbId || ""}_${chainId || ""}_${pos ?? ""}_${gnomadVariantId || ""}_${assembly ?? "unknown"}_ensemble2_schema:${CACHE_SCHEMA_VERSION}`;
}

export function buildStringKey(gene: string): string {
  const normGene = normalizeGeneSymbol(gene);
  return `string_ppi_${normGene}_schema:${CACHE_SCHEMA_VERSION}`;
}

/**
 * Cache key for an AlphaGenome lookup.
 *
 * AlphaGenome is GRCh38-only and answers by numeric position, so the build participates for the
 * same reason as the gnomAD key: a coordinate from another build would fetch a different locus.
 */
export function buildAlphaGenomeKey(
  chrom: string,
  pos: number,
  ref: string,
  alt: string,
  assembly?: GenomeAssembly | null
): string {
  const normChrom = chrom.toLowerCase().startsWith("chr") ? chrom.toLowerCase() : `chr${chrom.toLowerCase()}`;
  return `alphagenome_${normChrom}:${pos}:${ref.toUpperCase()}>${alt.toUpperCase()}_${assembly ?? "unknown"}_schema:${CACHE_SCHEMA_VERSION}`;
}

/**
 * Key for a coordinate lift between two builds.
 *
 * The build PAIR participates (a GRCh37→GRCh38 lift is not an answer for GRCh38→GRCh37).
 * The ALLELES participate too: the cached value is a full LiftedCoordinate carrying ref/alt,
 * and two SNVs at one position (KRAS c.35G>A then c.35G>T) share a chrom:pos — keying without
 * the alleles served the second variant the FIRST one's alt, re-stamped GRCh38, which then
 * passed every build gate downstream (review H3 — the largest silent-wrongness in the
 * surface). Position mappings are identical per locus; the duplicate entry costs one row.
 */
export function buildCoordinateLiftKey(
  chrom: string,
  pos: number,
  ref: string,
  alt: string,
  from: GenomeAssembly,
  to: GenomeAssembly
): string {
  const normChrom = chrom.trim().replace(/^chr/i, "").toUpperCase();
  return `lift_${normChrom}:${pos}:${ref.toUpperCase()}>${alt.toUpperCase()}_${from}>${to}_schema:${CACHE_SCHEMA_VERSION}`;
}

/**
 * Cache key for genomic/cDNA coordinate -> protein resolution.
 *
 * The mapping from a coordinate to a protein substitution is IMMUTABLE (it is a property
 * of the reference sequence and transcript annotation, not of time), so this key
 * deliberately carries no time component and is safe to persist long-term. Including the
 * assembly prevents a GRCh37 and GRCh38 spelling of the same coordinate from colliding.
 */
export function buildCoordinateTranslationKey(assembly: GenomeAssembly, normalizedNotation: string): string {
  // `refcheck1`: rows stored before ProtVar's answers were checked against the submitted allele can
  // hold another protein change for ~10 years. Retired here without re-fetching every other source.
  return `coord_translation_${assembly.toUpperCase()}_${normalizedNotation.trim().toLowerCase()}_refcheck1_schema:${CACHE_SCHEMA_VERSION}`;
}

/**
 * Cache key for a RefSeq protein accession -> UniProt entry + isoform mapping.
 *
 * Schema-suffixed like every other key here: the payload shape changed once already (the
 * mapping gained an isoform basis), and a key without the suffix would serve the old shape for
 * the full 30-day TTL after the next change.
 */
export function buildRefSeqProteinKey(proteinAccession: string): string {
  return `refseq_protein_${proteinAccession.trim().toUpperCase()}_schema:${CACHE_SCHEMA_VERSION}`;
}

/**
 * Cache key for a UniProt entry's isoform sequences (immutable reference data).
 *
 * Every key here carries `CACHE_SCHEMA_VERSION`: a payload-shape change must not be served from the
 * previous shape's entry, and two keys added without the suffix in the same session proved how easily
 * that rule is missed.
 */
export function buildUniprotIsoformKey(uniprotId: string): string {
  // `_gn`: records now carry the GN= gene name; older cached records lacked it.
  return `uniprot_isoforms_gn_${uniprotId.trim().toUpperCase()}_schema:${CACHE_SCHEMA_VERSION}`;
}

/**
 * Cache key for a UniProt ENTRY NAME (mnemonic) -> accession lookup.
 *
 * Ensembl's GRCh37 archive reports VEP's `swissprot` as an entry name (`INT11_HUMAN`) where the
 * GRCh38 host reports the accession (`Q5TA45.162`), so the coordinate pipeline has to convert it
 * before the value can be validated or used to fetch a structure. Keyed by the NAME, not by the
 * coordinate: one entry name is shared by every transcript and every coordinate of that gene.
 */
export function buildUniprotEntryNameKey(entryName: string): string {
  return `uniprot_entry_name_${entryName.trim().toUpperCase()}_schema:${CACHE_SCHEMA_VERSION}`;
}

/** Cache key for the MANE-Select cross-reference lookup of an entry. */
export function buildManeIsoformKey(uniprotId: string): string {
  return `uniprot_mane_isoform_${uniprotId.trim().toUpperCase()}_schema:${CACHE_SCHEMA_VERSION}`;
}

/**
 * Cache key for a UniProt entry's reference data: its gene symbols and the Ensembl
 * transcript -> isoform assignment.
 *
 * Used to repair payloads from Ensembl's GRCh37 archive, whose VEP response predates both
 * `uniprot_isoform` and the current HGNC symbol (it reports `CPSF3L` for INTS11 and
 * `INT11_HUMAN` for `Q5TA45`). Immutable reference data keyed by the canonical accession.
 */
export function buildUniprotEntryReferenceKey(uniprotId: string): string {
  // `tp1`: older records lack the transcript -> protein map.
  return `uniprot_entry_reference_${uniprotId.trim().toUpperCase()}_tp1_schema:${CACHE_SCHEMA_VERSION}`;
}

/** Cache key for the displayed-isoform lookup of an entry. */
export function buildDisplayedIsoformKey(uniprotId: string): string {
  return `uniprot_displayed_isoform_${uniprotId.trim().toUpperCase()}_schema:${CACHE_SCHEMA_VERSION}`;
}

/**
 * Cache key for a gene's numbering profile (which positions a bare notation cannot disambiguate).
 *
 * Schema-suffixed like every other key: a profile whose shape changes must not be served from the
 * previous shape's entry for a month, because an absent `ambiguous` list reads as "nothing is
 * ambiguous" — a silent wrong-residue answer rather than a stale-display problem.
 */
export function buildNumberingProfileKey(uniprotId: string): string {
  return `numbering_profile_${uniprotId.trim().toUpperCase()}_schema:${CACHE_SCHEMA_VERSION}`;
}
