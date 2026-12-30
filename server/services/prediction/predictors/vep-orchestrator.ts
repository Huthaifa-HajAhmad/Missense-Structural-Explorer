import { z } from "zod";
import { predictorCache, getCachedOrFetch } from "../../infra/cache.ts";
import { normalizeGeneSymbol, normalizeVariantTo3Letter, fetchWithRetry } from "../../infra/http-client.ts";
import { buildPredictorsKey } from "../../infra/cache-keys.ts";
import { queryLocalDbnsfpByGenomic, queryLocalDbnsfpCoordinateReading, queryLocalDbnsfpVariant, readLocalDbnsfpVersion } from "../dbnsfp_local.ts";
import { dbnsfpGeneTerm, sameGene } from "../../infra/gene-symbols.ts";
import { safeParseFloat, toSingleAa } from "./normalizer.ts";
import { getTranscriptsForProtein, type TranscriptMapping } from "./transcript-resolver.ts";
import { alleleAgreementStep, missenseChange, multipleAllelePayload, readProteinAlleles, type ProteinChange } from "./protein-locus-fast-path.ts";
import { type PredictorData } from "../../../../src/shared/contracts.ts";
import { liftCoordinateToCanonical } from "../../translation/liftover.ts";
import { candidatesFromProtVar, liftAlleleCandidates, proteinChangeOf, withinOneCodon, withLocalCadd, type MyVariantCandidate } from "./allele-candidates.ts";
import { fetchProtVarProteinAlleles } from "../../external-api/protvar-protein.ts";
import { recoverCanonicalLocus, readDbnsfpGrch38, type DbnsfpGrch38, ucscGrch38Base } from "./locus-resolver.ts";
import { LOCUS_POLICY_VERSION, type AlleleCandidate, type LocusResolution, type LocusResolutionStep } from "../../../../src/shared/locusResolution.ts";
import type { AssemblyTaggedCoordinate } from "../../../../src/shared/assembly.ts";
import { isIntrinsicallyAmbiguousProteinChange } from "../../../../src/shared/proteinAlleleIdentity.ts";
export { isIntrinsicallyAmbiguousProteinChange } from "../../../../src/shared/proteinAlleleIdentity.ts";
import { asList, valueAtIndex } from "../landscape-aggregate.ts";
import {
  type GenomeAssembly,
  buildForwardStrandGenomicId,
  reverseComplementDna,
} from "../../../../src/shared/variantNotation.ts";

export const vepResponseSchema = z.array(z.object({
  seq_region_name: z.string().optional(),
  start: z.number().optional(),
  allele_string: z.string().optional(),
  strand: z.union([z.number(), z.string()]).optional(),
  transcript_consequences: z.array(z.object({
    transcript_id: z.string().optional(),
    /**
     * Gene identity of the consequence. VEP annotates neighbors too (a downstream_gene_variant
     * row for an adjacent gene appears in the same response — observed live for ACOT9/PRDX4),
     * so the gene filter in buildPredictorFromVep needs the field present after parsing, and
     * zod strips unknown keys by default.
     */
    gene_symbol: z.string().optional(),
    /** e.g. "K/N" — used to bind a coordinate answer to the requested substitution (review H-2). */
    amino_acids: z.string().optional(),
    protein_start: z.number().optional(),
    canonical: z.union([z.number(), z.boolean()]).optional(),
    mane_select: z.any().optional(),
    mane_plus_clinical: z.any().optional(),
    alphamissense: z.object({
      am_pathogenicity: z.any().optional(),
      am_class: z.string().optional()
    }).optional(),
    cadd_phred: z.any().optional()
  })).optional()
})).min(1);

type VepParsed = z.infer<typeof vepResponseSchema>;
type FailureKind = NonNullable<LocusResolution["failureKind"]>;

// Predictor-local provenance generation: old canonical fallback entries may have promoted an
// arbitrary allele from an incomplete query. Keep healthy VEP entries; retire only that policy.
export function isUsablePredictorResult(res: PredictorData, variant?: string, coord?: AssemblyTaggedCoordinate | null, gene?: string): boolean {
  if (!res || res.gnomadVariantAssembly === "GRCh37" || res.locusResolution?.retryable) return false;
  if (variant && !coord && isIntrinsicallyAmbiguousProteinChange(variant, gene) && (res.gnomadVariantId || res.caddPhred != null)) return false;
  const fallback = res.locusResolution?.route === "fallback" || /Fallback|MyVariant|dbNSFP/i.test(res.source ?? "");
  return !fallback || res.locusResolution?.policyVersion === LOCUS_POLICY_VERSION;
}

function isAlleleAmbiguity(message: string): boolean {
  return /could not uniquely determine nucleotide|ambiguous.*(?:nucleotide|allele)|multiple.*nucleotide changes/i.test(message);
}

/**
 * Consequence selection, in the platform's documented preference order:
 * MANE Select → MANE Plus Clinical → Ensembl canonical → RefSeq NM_ → any scored → first.
 */
function pickPredictorConsequence(consequences: NonNullable<VepParsed[number]["transcript_consequences"]>): any | null {
  const hasPredictor = (c: any) => c.alphamissense || c.cadd_phred !== undefined;
  let tc = consequences.find((c: any) => c.mane_select && hasPredictor(c));
  if (!tc) tc = consequences.find((c: any) => c.mane_plus_clinical && hasPredictor(c));
  if (!tc) tc = consequences.find((c: any) => (c.canonical === 1 || c.canonical === true || String(c.canonical) === "1") && hasPredictor(c));
  if (!tc) tc = consequences.find((c: any) => typeof c.transcript_id === "string" && c.transcript_id.startsWith("NM_") && hasPredictor(c));
  if (!tc) tc = consequences.find(hasPredictor);
  if (!tc) tc = consequences[0];
  return tc ?? null;
}

/**
 * Build the predictor payload from a VEP response, on EITHER query route.
 *
 * Shared by the coordinate (region) path and the protein-HGVS ladder so the two can never
 * drift in consequence preference, coordinate stamping, or MANE extraction. `assembly` is the
 * build of the host that answered — the coordinate derived from the response belongs to it, and
 * the build must travel WITH the coordinate (see the gnomadVariantAssembly contract).
 *
 * `expectedGene` filters the consequence list BEFORE selection (review H-2): VEP answers a
 * region query with every overlapping gene's transcripts — a neighbor's `downstream_gene_variant`
 * row (observed live: PRDX4 in ACOT9's response) could otherwise win the `consequences[0]`
 * fallback and stamp the payload with the wrong gene's transcript. Zero matching consequences
 * is a refusal, not a fallback.
 */
function buildPredictorFromVep(
  parsed: VepParsed,
  assembly: GenomeAssembly,
  source: string,
  canonicalEnsemblId: string | null,
  expectedGene?: string | null
): PredictorData | null {
  const first = parsed[0];
  let consequences = first?.transcript_consequences;
  if (!consequences || consequences.length === 0) return null;
  if (expectedGene) {
    consequences = consequences.filter((c: any) => typeof c.gene_symbol === "string" && sameGene(c.gene_symbol, expectedGene));
    if (consequences.length === 0) return null;
  }
  const tc = pickPredictorConsequence(consequences);
  if (!tc) return null;

  const amPathogenicity = (tc.alphamissense && tc.alphamissense.am_pathogenicity !== undefined) ? safeParseFloat(tc.alphamissense.am_pathogenicity) : null;
  const amClass = (tc.alphamissense && tc.alphamissense.am_class) ? String(tc.alphamissense.am_class) : null;
  const caddPhred = tc.cadd_phred !== undefined ? safeParseFloat(tc.cadd_phred) : null;
  // Provenance for the Landscape tab's rank cross-check: which release this score came from.
  const amProvenance = amPathogenicity !== null ? "VEP AlphaMissense plugin" : undefined;

  const chr = first.seq_region_name;
  const startPos = first.start;
  const alleleStr = first.allele_string;
  const strand = first.strand;
  let gnomadVariantId: string | null = null;
  if (chr && startPos && typeof alleleStr === "string") {
    const parts = alleleStr.split("/");
    if (parts.length >= 2) {
      gnomadVariantId = buildForwardStrandGenomicId(chr, startPos, parts[0], parts[1], strand);
    }
  }

  let maneRefSeqId: string | undefined = undefined;
  if (tc.mane_select && typeof tc.mane_select === "string") {
    maneRefSeqId = tc.mane_select;
  } else if (tc.mane_select && typeof tc.mane_select === "object") {
    maneRefSeqId = tc.mane_select.refseq_match || tc.mane_select.id || undefined;
  } else if (tc.mane_plus_clinical && typeof tc.mane_plus_clinical === "string") {
    maneRefSeqId = tc.mane_plus_clinical;
  } else if (tc.mane_plus_clinical && typeof tc.mane_plus_clinical === "object") {
    maneRefSeqId = tc.mane_plus_clinical.refseq_match || tc.mane_plus_clinical.id || undefined;
  }

  return {
    available: true,
    amPathogenicity,
    amClass,
    amProvenance,
    caddPhred,
    gnomadVariantId,
    gnomadVariantAssembly: gnomadVariantId ? assembly : null,
    transcriptId: tc.transcript_id,
    isManeSelect: !!tc.mane_select,
    isManePlusClinical: !!tc.mane_plus_clinical,
    isCanonical: !!(tc.canonical === 1 || tc.canonical === true || String(tc.canonical) === "1"),
    maneRefSeqId,
    canonicalEnsemblId,
    source
  };
}

/**
 * Coordinate fallback via MyVariant.info (GRCh38 / hg38).
 *
 * When Ensembl VEP is unavailable, rate-limited, or times out, query MyVariant.info directly
 * by HGVS genomic coordinate on assembly=hg38. Validates echo, gene binding, and substitution
 * binding against dbNSFP before returning predictor data and the verified GRCh38 locus.
 */
async function fetchPredictorsViaCoordinateMyVariant(
  lifted: { chrom: string; pos: number; ref: string; alt: string },
  canonicalEnsemblId: string | null,
  expect: { gene: string; wt: string | null; mut: string | null; pos: number | null },
  deadlineAt?: number
): Promise<PredictorData | null> {
  const normChrom = lifted.chrom.replace(/^chr/i, "");
  const hgvsId = `chr${normChrom}:g.${lifted.pos}${lifted.ref}>${lifted.alt}`;
  const url = `https://myvariant.info/v1/variant/${encodeURIComponent(hgvsId)}?assembly=hg38&fields=dbnsfp.alphamissense,dbnsfp.cadd,cadd,dbnsfp.gene_name,dbnsfp.genename,dbnsfp.hgvsp,dbnsfp.aa,dbnsfp.ensembl,dbnsfp.mane`;
  try {
    const res = await fetchWithRetry(url, { headers: { "Accept": "application/json" }, timeout: 6000, deadlineAt }, 1);
    if (!res.ok) return null;
    const hit = await res.json() as any;
    if (!hit || typeof hit !== "object" || hit.error) return null;

    // 1. Echo: Contig, position, REF and ALT must match
    const rawId = String(hit._id ?? "").replace(/^chr/i, "");
    const wantId = `${normChrom}:g.${lifted.pos}${lifted.ref}>${lifted.alt}`;
    if (rawId.toLowerCase() !== wantId.toLowerCase()) return null;

    // 2. Gene binding check
    const rawGenes = [hit.dbnsfp?.genename, hit.dbnsfp?.gene_name].flat().filter((x: any) => x !== undefined && x !== null);
    if (rawGenes.length > 0) {
      const geneMatches = rawGenes.some((g: any) => typeof g === "string" && sameGene(g, expect.gene));
      if (!geneMatches) return null;
    }

    // 3. Substitution binding check
    if (expect.wt && expect.mut) {
      const aaRef = [hit.dbnsfp?.aa?.ref].flat().filter(Boolean).map(String);
      const aaAlt = [hit.dbnsfp?.aa?.alt].flat().filter(Boolean).map(String);
      const aaPos = [hit.dbnsfp?.aa?.pos].flat().filter(Boolean).map(Number);
      const wantRef = expect.wt.toUpperCase();
      const wantAlt = expect.mut.toUpperCase();
      const refMatches = aaRef.some(r => r.toUpperCase() === wantRef);
      const altMatches = aaAlt.some(a => a.toUpperCase() === wantAlt);
      const posMatches = expect.pos === null || aaPos.includes(expect.pos);

      const hgvspRows = [hit.dbnsfp?.hgvsp].flat().filter(Boolean).map(String);
      const hgvspMatches = hgvspRows.some(h => {
        const hUpper = h.toUpperCase();
        return (expect.pos === null || hUpper.includes(String(expect.pos))) &&
               (hUpper.includes(wantRef) || hUpper.includes(expect.wt!)) &&
               (hUpper.includes(wantAlt) || hUpper.includes(expect.mut!));
      });

      if (aaRef.length > 0 && aaAlt.length > 0) {
        if (!refMatches || !altMatches || !posMatches) return null;
      } else if (hgvspRows.length > 0 && !hgvspMatches) {
        return null;
      }
    }

    // 4. Score extraction, read at the CANONICAL transcript's index.
    //
    // dbNSFP lists AlphaMissense once per transcript, in the same order as the transcript ids
    // MyVariant exposes at `dbnsfp.ensembl.transcriptid`. Taking entry [0] can report a different
    // isoform's score — for RGS9 p.Cys182Ser that is 0.4926 where the canonical transcript
    // (ENST00000262406) scores 0.5136, the value Ensembl VEP returns on the primary path. Match the
    // canonical id the caller resolved; when it is unknown or absent, degrade to the first entry.
    const transcriptIds = asList(hit.dbnsfp?.ensembl?.transcriptid ?? hit.dbnsfp?.ensembl_transcriptid)
      .map((t: unknown) => (typeof t === "string" ? t.trim() : ""));
    const canonicalKey = canonicalEnsemblId ? canonicalEnsemblId.split(".")[0].toUpperCase() : null;
    const canonicalIndex = canonicalKey
      ? transcriptIds.findIndex(t => t.split(".")[0].toUpperCase() === canonicalKey)
      : -1;
    const readIndex = canonicalIndex >= 0 ? canonicalIndex : 0;

    const amData = hit.dbnsfp?.alphamissense;
    let amPathogenicity: number | null = null;
    let amClass: string | null = null;
    if (amData) {
      const rawAm = Array.isArray(amData) ? amData[0] : amData;
      const scoreList = asList(rawAm.score ?? rawAm.am_pathogenicity ?? rawAm.pathogenicity);
      amPathogenicity = safeParseFloat(valueAtIndex(scoreList, readIndex, Math.max(transcriptIds.length, scoreList.length, 1)));
      const predList = asList(rawAm.pred ?? rawAm.am_class);
      const rawPred = predList.length > 1 ? predList[readIndex < predList.length ? readIndex : 0] : predList[0];
      if (rawPred) {
        const predStr = String(rawPred).toUpperCase();
        amClass = predStr === "A" ? "ambiguous" : predStr === "P" ? "pathogenic" : predStr === "B" ? "benign" : String(rawPred);
      }
    }
    // myvariant.info serves the hit but not the dbNSFP release it was built from; the tier is
    // still named so a cross-check mismatch is diagnosable rather than mysterious.
    const amProvenance = amPathogenicity !== null ? "myvariant.info dbNSFP (release not stated)" : undefined;

    const caddData = hit.dbnsfp?.cadd || hit.cadd;
    let caddPhred: number | null = null;
    if (caddData) {
      const rawCadd = Array.isArray(caddData) ? caddData[0] : caddData;
      caddPhred = safeParseFloat(rawCadd.phred ?? rawCadd.cadd_phred ?? hit.cadd_phred ?? hit.cadd?.phred);
    }

    return {
      available: true,
      amPathogenicity,
      amClass,
      amProvenance,
      caddPhred,
      gnomadVariantId: `${normChrom}-${lifted.pos}-${lifted.ref}-${lifted.alt}`,
      gnomadVariantAssembly: "GRCh38",
      transcriptId: canonicalEnsemblId ?? undefined,
      canonicalEnsemblId,
      isManeSelect: false,
      isManePlusClinical: false,
      isCanonical: Boolean(canonicalEnsemblId),
      source: "MyVariant.info & dbNSFP (coordinate fallback)",
    };
  } catch (err: any) {
    console.warn(`[MyVariant Coordinate Fallback Query] Failed for ${lifted.chrom}:${lifted.pos}: ${err?.message ?? err}`);
    return null;
  }
}

/**
 * Primary coordinate predictor lookup via the local dbNSFP store (`dbnsfp_v5.sqlite`) — the same
 * exact GRCh38 allele Ensembl VEP `/region` or MyVariant would be asked for, answered in-process
 * without a network round trip and with the dbNSFP release named in the provenance.
 *
 * Keyed by the EXACT allele (chr, pos, ref, alt), so unlike the protein-row lookup in
 * `fetchPredictorsFallback` its CADD belongs to this nucleotide change and may be reported. Because
 * this runs ahead of Ensembl VEP `/region`, explicit WT/MUT amino-acid expectations are required
 * (`expect.wt && expect.mut`), along with same-gene binding and exact amino-acid substitution +
 * residue position binding against the stored numbering transcript (`tools/ingest_dbnsfp.ts`). Any
 * unparsed notation, gene mismatch, substitution mismatch, or isoform-numbering difference returns
 * null and falls through cleanly to Ensembl VEP `/region`.
 */
async function fetchPredictorsViaCoordinateLocal(
  lifted: { chrom: string; pos: number; ref: string; alt: string },
  canonicalEnsemblId: string | null,
  expect: { gene: string; wt: string | null; mut: string | null; pos: number | null }
): Promise<PredictorData | null> {
  if (!expect.wt || !expect.mut) return null;
  type LocalRow = NonNullable<Awaited<ReturnType<typeof queryLocalDbnsfpByGenomic>>> & {
    aaref?: string | null;
    aaalt?: string | null;
    transcript?: string | null;
  };
  // A local store problem is never a reason to lose the remote tiers below.
  const reading = await queryLocalDbnsfpCoordinateReading(lifted.chrom, lifted.pos, lifted.ref, lifted.alt, expect.gene).catch(() => null);
  const row = (reading?.record ?? null) as LocalRow | null;
  if (!row) return null;
  if (!row.gene || !sameGene(row.gene, expect.gene)) return null;
  const bound =
    row.aaref?.toUpperCase() === expect.wt.toUpperCase() &&
    row.aaalt?.toUpperCase() === expect.mut.toUpperCase() &&
    (expect.pos === null || row.pos === expect.pos);
  if (!bound) return null;

  const amPathogenicity = safeParseFloat(row.alphamissense);
  const caddPhred = safeParseFloat(row.cadd);
  if (amPathogenicity === null && caddPhred === null) return null;
  // `readLocalDbnsfpVersion` already reads "dbNSFP 5.3a (local)", so it is used as the label as is.
  const version = readLocalDbnsfpVersion() ?? "local dbNSFP (version not recorded)";
  const normChrom = lifted.chrom.replace(/^chr/i, "");
  /**
   * The transcript, as VEP's answer would name it. A row the store reads in the gene's MANE Select
   * numbering IS on the MANE transcript (measured: the same ENST as VEP's chosen consequence for 21 of
   * 21 panel variants). Reporting the UniProt-canonical ENST instead made the payload, and the gnomAD
   * constraint looked up by it, change transcript (TTN ENST00000589042 vs ENST00000591111) depending
   * on whether VEP happened to answer. The RefSeq match is not in the store, so `maneRefSeqId` stays
   * absent rather than guessed.
   */
  const maneTranscript = reading?.basis === "mane" && row.transcript ? row.transcript : null;
  return {
    available: true,
    amPathogenicity,
    // Same published cut-offs as the protein-row branch in `fetchPredictorsFallback`.
    amClass: amPathogenicity === null ? null : amPathogenicity >= 0.564 ? "likely_pathogenic" : amPathogenicity <= 0.34 ? "likely_benign" : "ambiguous",
    amProvenance: amPathogenicity !== null ? version : undefined,
    caddPhred,
    gnomadVariantId: `${normChrom}-${lifted.pos}-${lifted.ref}-${lifted.alt}`,
    gnomadVariantAssembly: "GRCh38",
    transcriptId: maneTranscript ?? canonicalEnsemblId ?? undefined,
    canonicalEnsemblId,
    isManeSelect: Boolean(maneTranscript),
    isManePlusClinical: false,
    isCanonical: Boolean(canonicalEnsemblId),
    source: `${version} (coordinate)`,
  };
}

function mergePartialLocalScores(primary: PredictorData, local: PredictorData | null): PredictorData {
  if (!local) return primary;
  const useLocalAm = primary.amPathogenicity === null && local.amPathogenicity !== null;
  return {
    ...primary,
    amPathogenicity: useLocalAm ? local.amPathogenicity : primary.amPathogenicity,
    amClass: useLocalAm ? local.amClass : primary.amClass,
    amProvenance: useLocalAm ? local.amProvenance : primary.amProvenance,
    caddPhred: primary.caddPhred ?? local.caddPhred,
  };
}

/**
 * The source label of the reference-base confirmation rung, named once.
 *
 * This rung confirms the reference base and nothing else — it never carries a predictor score. So this
 * exact label is also how `withTrail` recognises a run where every SCORING source failed, and refuses to
 * store the empty score set for 14 days. Both places read this constant rather than the text, so the
 * caching decision cannot be changed by editing a sentence that looks like display wording.
 */
export const UCSC_COORDINATE_SOURCE = "UCSC Reference Sequence (coordinate fallback)";

/**
 * Coordinate fallback via UCSC Reference Genome.
 *
 * Confirms that the reference base at the requested GRCh38 position matches the input coordinate.
 * Used when prediction APIs are unavailable, preserving the verified genomic locus so cohort
 * and population evidence queries (gnomAD) are not erroneously suppressed.
 */
async function fetchPredictorsViaCoordinateUcsc(
  lifted: { chrom: string; pos: number; ref: string; alt: string },
  canonicalEnsemblId: string | null
): Promise<PredictorData | null> {
  try {
    const ucsc = await ucscGrch38Base(lifted.chrom, lifted.pos);
    if ("base" in ucsc && ucsc.base.toUpperCase() === lifted.ref.toUpperCase()) {
      const normChrom = lifted.chrom.replace(/^chr/i, "");
      return {
        available: true,
        amPathogenicity: null,
        amClass: null,
        caddPhred: null,
        gnomadVariantId: `${normChrom}-${lifted.pos}-${lifted.ref}-${lifted.alt}`,
        gnomadVariantAssembly: "GRCh38",
        transcriptId: canonicalEnsemblId ?? undefined,
        canonicalEnsemblId,
        isManeSelect: false,
        isManePlusClinical: false,
        isCanonical: Boolean(canonicalEnsemblId),
        source: UCSC_COORDINATE_SOURCE,
      };
    }
  } catch (err: any) {
    console.warn(`[UCSC Coordinate Fallback Query] Failed for ${lifted.chrom}:${lifted.pos}: ${err?.message ?? err}`);
  }
  return null;
}

/**
 * Coordinate-first predictor query (unmapping defect F-1).
 *
 * The protein-HGVS ladder below is a lossy re-derivation: Ensembl's REST hgvs endpoint rejects
 * any substitution whose codon back-map is not unique (Lys→Asn has two single-nucleotide
 * solutions — verified live: "Could not uniquely determine nucleotide change"), and it checks the
 * residue against the queried transcript's OWN numbering, which fails for every gene whose MANE
 * isoform is not the canonical one this platform models. Both walls collapse the query into the
 * MyVariant GRCh37 fallback, and the fallback forfeits every GRCh38-only evidence source.
 *
 * When the caller already HAS a verified genomic coordinate — which it does whenever the user
 * entered one, because the translate step resolved it — querying the region endpoint by that
 * coordinate answers in one request with no numbering ambiguity at all.
 *
 * Binding is enforced at three levels (external review H-2: the route is public and the client
 * asserts the coordinate's build; a lying or stale `genomicCoordinates` must not be able to
 * produce a mixed-locus payload):
 *   1. echo: the response's contig, position and REF must match what was asked;
 *   2. gene: at least one consequence must belong to the requested gene (the region response
 *      also carries neighbor-gene rows, so this filter runs BEFORE consequence selection);
 *   3. substitution: some consequence must state the requested WT→MUT change, and — when the
 *      protein position parsed — at that position on some transcript (the platform's numbering
 *      is canonical-isoform, so the match is sought across transcripts, not only the selected one).
 * Any failure returns null. The caller retains submitted identity, without claiming a successful
 * VEP binding or replacing the allele via the protein-HGVS ladder.
 */
/**
 * Request options for every Ensembl VEP lookup made here.
 *
 * The predictor waits 8 s, but Ensembl VEP often needs 10-30 s for a variant it has not answered
 * before (measured from the production VM, 2026-11-23). Running out of that time is our choice, not
 * a sign that Ensembl is down, so `cappedByCaller` keeps it out of the circuit breaker (the switch
 * that stops all calls to a host after repeated failures). Without it, one or two analyses opened
 * the breaker that every rest.ensembl.org caller shares, and coordinate translation then skipped
 * Ensembl VEP and fell back to VariantValidator, whose answers cannot be checked against UniProt.
 */
const ENSEMBL_VEP_LOOKUP = {
  headers: { Accept: "application/json" },
  timeout: 8000,
  cappedByCaller: true,
} as const;

/**
 * Wall-clock allowance for the WHOLE Ensembl VEP protein-notation ladder, not one target of it.
 *
 * The ladder asks up to four targets in sequence (the MANE RefSeq transcript, the MANE Ensembl
 * transcript, the canonical Ensembl transcript, then the bare gene symbol), and a request also waits
 * for the shared rate-limit pause and a per-host slot before its own 8s clock starts — which is why
 * the loop records 15-30s per target in production. Nothing bounded the SUM, so a slow Ensembl kept
 * the ladder running past the 45s core analysis budget (`CONFIG.timeouts.coreAnalysisMs`). The core
 * fetch only RACES the predictor promise: once the race is lost the work carries on, holding an
 * Ensembl slot that every other caller is queueing for, while the run is filed as timed out anyway.
 *
 * The clock starts once per run, BEFORE the protein-allele fast path (its own coordinate query of up
 * to 15s plus `PROTVAR_WAIT_MS`), not at the loop. That is deliberate: the allowance exists to keep
 * the whole predictor fetch inside the core budget, so it has to cover the work that runs before the
 * loop as well. The consequence is that 30s is a CEILING for the loop, not a guarantee — a
 * protein-only input that falls through the fast path can reach the loop with around half of it left,
 * and asks fewer targets. What 30s does guarantee is that the ladder cannot be what overruns the 45s,
 * leaving the rest for the MyVariant/UniProt fallback that follows a ladder which answered nothing.
 *
 * A ladder cut short reports a timeout, which `isTransientLookupFailure` reads, so the result is
 * retryable: running out of time has not shown that the variant has no scores. Binding the locus is
 * not enough to make it final either — see the `retryable` decision in `fetchPredictorsFallback`,
 * which a cut-short ladder reaches with no scores to show for itself.
 */
export const VEP_LADDER_BUDGET_MS = 30_000;

async function fetchPredictorsViaCoordinate(
  lifted: { chrom: string; pos: number; ref: string; alt: string },
  canonicalEnsemblId: string | null,
  expect: { gene: string; wt: string | null; mut: string | null; pos: number | null },
  deadlineAt?: number
): Promise<PredictorData | null> {
  // ── Step 1: Local-first dbnsfp_v5.sqlite by exact verified GRCh38 allele ──
  const localData = await fetchPredictorsViaCoordinateLocal(lifted, canonicalEnsemblId, expect);
  if (localData && localData.amPathogenicity !== null && localData.caddPhred !== null) {
    return localData;
  }

  // ── Step 2: Ensembl VEP /region fallback (or partial local-row enrichment) ──
  const url = `https://rest.ensembl.org/vep/human/region/${encodeURIComponent(lifted.chrom)}:${lifted.pos}-${lifted.pos}/${encodeURIComponent(lifted.alt)}?content-type=application/json&AlphaMissense=1&CADD=1&mane=1`;
  try {
    const res = await fetchWithRetry(url, { ...ENSEMBL_VEP_LOOKUP, deadlineAt }, 1);
    if (res.ok) {
      const data = await res.json();
      const parsed = vepResponseSchema.parse(data) as VepParsed;
      const first = parsed[0];
      const echoChrom = String(first.seq_region_name ?? "").replace(/^chr/i, "").toUpperCase();
      const alleles = typeof first.allele_string === "string" ? first.allele_string.split("/") : [];
      const rawRef = (alleles[0] ?? "").toUpperCase();
      const strand = first.strand;
      const isNegative = strand === -1 || strand === "-1" || strand === "-";
      const echoRef = (isNegative ? reverseComplementDna(rawRef) : rawRef).toUpperCase();
      const rawAlt = (alleles[1] ?? "").toUpperCase();
      const echoAlt = (isNegative ? reverseComplementDna(rawAlt) : rawAlt).toUpperCase();
      if (alleles.length === 2 && echoAlt === lifted.alt.toUpperCase() && echoChrom === lifted.chrom.toUpperCase() && first.start === lifted.pos && echoRef === lifted.ref.toUpperCase()) {
        const consequences = (first.transcript_consequences ?? []) as any[];
        const geneRows = consequences.filter(c => typeof c.gene_symbol === "string" && sameGene(c.gene_symbol, expect.gene));
        if (geneRows.length > 0) {
          let changeMatches = true;
          if (expect.wt && expect.mut) {
            const wantChange = `${expect.wt}/${expect.mut}`.toUpperCase();
            changeMatches = geneRows.some(c => typeof c.amino_acids === "string" && c.amino_acids.toUpperCase() === wantChange
              && (expect.pos === null || c.protein_start === expect.pos));
          }
          if (changeMatches) {
            const vepData = buildPredictorFromVep(parsed, "GRCh38", "Ensembl VEP API (coordinate)", canonicalEnsemblId, expect.gene);
            if (vepData) {
              return mergePartialLocalScores(vepData, localData);
            }
          }
        }
      }
    }
  } catch (err: any) {
    console.warn(`[VEP Coordinate Query] Ensembl query failed for ${lifted.chrom}:${lifted.pos}: ${err?.message ?? err}`);
  }

  // ── Step 3: MyVariant.info by exact GRCh38 genomic coordinate (enriching partial local or fallback) ──
  const myvariantData = await fetchPredictorsViaCoordinateMyVariant(lifted, canonicalEnsemblId, expect, deadlineAt);
  if (localData) {
    if (myvariantData) {
      const enrichesAm = localData.amPathogenicity === null && myvariantData.amPathogenicity !== null;
      const enrichesCadd = localData.caddPhred === null && myvariantData.caddPhred !== null;
      if (enrichesAm || enrichesCadd) {
        return {
          ...localData,
          ...(enrichesAm
            ? {
                amPathogenicity: myvariantData.amPathogenicity,
                amClass: myvariantData.amClass,
                amProvenance: myvariantData.amProvenance,
              }
            : {}),
          ...(enrichesCadd ? { caddPhred: myvariantData.caddPhred } : {}),
        };
      }
    }
    return localData;
  }
  if (myvariantData) {
    return myvariantData;
  }

  // ── Step 4: UCSC REST API reference sequence validation ──
  const ucscData = await fetchPredictorsViaCoordinateUcsc(lifted, canonicalEnsemblId);
  if (ucscData) {
    return ucscData;
  }

  return null;
}

/**
 * A failure another attempt could change: an outage, a timeout, a dropped connection or an open
 * circuit breaker — as opposed to Ensembl stating something about the notation itself (a 400 such as
 * "Could not uniquely determine nucleotide change"), which a retry will only repeat.
 */
export function isTransientLookupFailure(message: string): boolean {
  return /\b(5\d\d|429)\b|timed? ?out|timeout|abort|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|network|circuit|unavailable/i.test(message);
}

/**
 * The fallback branch: MyVariant.info / dbNSFP scores and locus, then recovery of the GRCh38 locus.
 *
 * @param prior  what the ladder already attempted, carried into the payload's `locusResolution` so the
 *               trail names every rung, and whether any of those failures was transient.
 */
export async function fetchPredictorsFallback(
  gene: string,
  variant: string,
  uniprotId?: string,
  prior: { steps: LocusResolutionStep[]; transient: boolean; failureKind?: FailureKind; coordinate?: AssemblyTaggedCoordinate } = { steps: [], transient: false }
): Promise<PredictorData> {
  const steps: LocusResolutionStep[] = [...prior.steps];
  let transient = prior.transient;
  const intrinsicAmbiguity = !prior.coordinate && isIntrinsicallyAmbiguousProteinChange(variant, gene);
  let failureKind = intrinsicAmbiguity ? "ambiguous-allele" as const : prior.failureKind;
  const knownAmbiguity = failureKind === "ambiguous-allele";
  if (intrinsicAmbiguity) steps.push({ step: "vep-hgvs", outcome: "failed", detail: "standard nuclear genetic code permits multiple single-base alleles for every possible reference codon" });
  // Explicit input already identifies the allele. Protein fallback may supply protein scores,
  // but cannot override that identity or provide another allele's CADD.
  const coordinateOnly = Boolean(prior.coordinate);
  const normGene = normalizeGeneSymbol(gene);
  const cleanVar = normalizeVariantTo3Letter(variant);

  const posMatch = variant.match(/\d+/);
  const pos = posMatch ? parseInt(posMatch[0], 10) : null;
  const cleanVarLower = cleanVar.toLowerCase();
  const mutMatch = variant.match(/([a-zA-Z]{1,3})[=:/]?(\d+)[=:/]?([a-zA-Z]{1,3})/i);
  const term1 = mutMatch ? `p.${toSingleAa(mutMatch[1])}${mutMatch[2]}${toSingleAa(mutMatch[3])}`.toLowerCase() : "";
  const queryStr = pos !== null
    ? `${dbnsfpGeneTerm(normGene)} AND (dbnsfp.hgvsp:"p.${cleanVar}" OR dbnsfp.aa.pos:${pos})`
    : `${dbnsfpGeneTerm(normGene)} AND dbnsfp.hgvsp:"p.${cleanVar}"`;
  const myvariantUrl = `https://myvariant.info/v1/query?q=${encodeURIComponent(queryStr)}&fields=dbnsfp.alphamissense,dbnsfp.cadd,cadd.phred,cadd_phred,dbnsfp.hgvsp,dbnsfp.aa.pos,dbnsfp.hg38,dbnsfp.chrom,dbnsfp.ref,dbnsfp.alt&limit=50`;
  const proteinChange = proteinChangeOf(variant, toSingleAa);

  const transcriptsTask = uniprotId
    ? (async () => {
        try {
          return await getTranscriptsForProtein(uniprotId);
        } catch {
          return null;
        }
      })()
    : Promise.resolve(null);
  const localDbnsfpTask = pos !== null
    ? (async () => {
        try {
          return await queryLocalDbnsfpVariant(normGene, pos, null, null, cleanVar);
        } catch {
          return null;
        }
      })()
    : Promise.resolve(null);
  const myvariantTask = (async (): Promise<
    | { kind: "ok"; data: any }
    | { kind: "http-error"; status: number }
    | { kind: "network-error"; err: any }
  > => {
    try {
      const res = await fetchWithRetry(myvariantUrl, { headers: { "Accept": "application/json" }, timeout: 8000 }, 1);
      if (!res.ok) return { kind: "http-error", status: res.status };
      return { kind: "ok", data: await res.json() };
    } catch (err: any) {
      return { kind: "network-error", err };
    }
  })();
  // Start ProtVar synchronously AFTER MyVariant so outbound fetch ordering stays [myvariant, protvar].
  const protvarPrefetch = uniprotId && proteinChange && !coordinateOnly
    ? (async () => {
        try {
          return await fetchProtVarProteinAlleles(uniprotId, proteinChange.position, proteinChange.wt, proteinChange.mut);
        } catch (err: unknown) {
          return { status: "failed" as const, reason: String((err as Error)?.message ?? err).slice(0, 80) };
        }
      })()
    : undefined;

  const [transcripts, localData, myvariantOutcome] = await Promise.all([
    transcriptsTask,
    localDbnsfpTask,
    myvariantTask,
  ]);

  let transcriptId: string | undefined = undefined;
  let maneRefSeqId: string | undefined = undefined;
  let canonicalEnsemblId: string | null = null;
  let isManeSelect = false;
  if (transcripts) {
    if (transcripts.ensemblId) transcriptId = transcripts.ensemblId;
    if (transcripts.refseqId) maneRefSeqId = transcripts.refseqId;
    canonicalEnsemblId = transcripts.canonicalEnsemblId ?? null;
    if (transcripts.isManeSelect) isManeSelect = true;
  }

  let amPathogenicity: number | null = null;
  let amClass: string | null = null;
  let amProvenance: string | undefined = undefined;
  let caddPhred: number | null = null;
  let gnomadVariantId: string | null = null;
  /** dbNSFP's own GRCh38 position for the matched record — the independent recovery route. */
  let dbnsfpGrch38: DbnsfpGrch38 | null = null;
  /** Every allele of a complete list that can produce this change at one codon; none is selected. */
  let candidateLoci: Array<[string, MyVariantCandidate]> = [];
  /** Every allele a COMPLETE MyVariant answer matched; null when the answer was partial or missing. */
  let myvariantComplete: Map<string, MyVariantCandidate> | null = null;

  // 1. Apply local dbNSFP first if available (ahead of MyVariant hit reconciliation).
  if (localData) {
    if (localData.alphamissense !== undefined && localData.alphamissense !== null) {
      amPathogenicity = safeParseFloat(localData.alphamissense);
      amClass = amPathogenicity !== null ? (amPathogenicity >= 0.564 ? "likely_pathogenic" : amPathogenicity <= 0.34 ? "likely_benign" : "ambiguous") : null;
      amProvenance = amPathogenicity !== null ? readLocalDbnsfpVersion() ?? "local dbNSFP (version not recorded)" : undefined;
    }
    // Local protein-row CADD is allele-specific and has not been bound to a verified
    // genomic identity. Only the matched, fully queried MyVariant allele may supply it.
  }

  // 2. Reconcile MyVariant.info for AlphaMissense & CADD — and ALWAYS for the locus.
  //    The local ingest can supply both scores, and this branch used to be skipped then, leaving the
  //    run with no genomic locus at all: every coordinate-keyed source (gnomAD r4 first) then refused
  //    a coordinate that was never looked up, and the refusal read as a build problem.
  {
    if (myvariantOutcome.kind === "ok") {
      try {
        const data = myvariantOutcome.data;
        if (!data || typeof data !== "object" || Array.isArray(data) || (data.hits !== undefined && !Array.isArray(data.hits))) {
          throw new Error("malformed MyVariant.info payload");
        }
        if (data && typeof data === "object" && Array.isArray(data.hits)) {
          /**
           * Locus-ambiguity refusal (external review M-3): the hgvsp test is a substring match,
           * and dbNSFP lists per-transcript notations — so a DIFFERENT genomic locus whose some
           * isoform happens to number the same substitution identically also matches (ACOT9 has
           * 4 positions where canonical and isoform-4 both carry K; 16/400 letters coincide).
           * Previously the first match's `_id` was adopted and the build gate merely refused it;
           * now that the fallback lifts, a coincidental locus would be promoted to TRUSTED
           * GRCh38 evidence. So: scan every hit, and if more than one distinct locus matches,
           * refuse the coordinate entirely — protein-level AlphaMissense stays, allele-level
           * CADD and locus-keyed evidence (geometry, gnomAD, AlphaGenome) decline, mirroring the
           * AMBIGUOUS_PROTEIN_NUMBERING policy of the translate route.
           */
          /** GRCh37 id → that record's own GRCh38 position, for every matching allele. */
          const matchedLoci = new Map<string, MyVariantCandidate>();
          for (const hit of data.hits) {
            if (!hit || typeof hit !== "object") continue;
            const hgvsp = Array.isArray(hit.dbnsfp?.hgvsp) ? hit.dbnsfp.hgvsp : [hit.dbnsfp?.hgvsp];
            const matchesVar = hgvsp.some((h: any) => {
              if (typeof h !== "string") return false;
              const hl = h.toLowerCase();
              return hl.includes(cleanVarLower) || (term1 && hl.includes(term1));
            });

            // Strict No-Heuristics: ONLY accept data if this hit explicitly matches the requested variant substitution!
            if (matchesVar) {
              const amData = hit.dbnsfp?.alphamissense;
              const caddData = hit.dbnsfp?.cadd || hit.cadd;

              if (amData && amPathogenicity === null) {
                const rawAm = Array.isArray(amData) ? amData[0] : amData;
                if (rawAm && typeof rawAm === "object") {
                  amPathogenicity = safeParseFloat(rawAm.am_pathogenicity ?? rawAm.score ?? rawAm.pathogenicity);
                  amClass = rawAm.am_class ? String(rawAm.am_class) : (rawAm.pred ? String(rawAm.pred) : null);
                  amProvenance = amPathogenicity !== null ? "myvariant.info dbNSFP (release not stated)" : undefined;
                }
              }
              if (caddData && caddPhred === null) {
                const rawCadd = Array.isArray(caddData) ? caddData[0] : caddData;
                if (rawCadd && typeof rawCadd === "object") {
                  caddPhred = safeParseFloat(rawCadd.phred ?? rawCadd.cadd_phred ?? hit.cadd_phred ?? hit.cadd?.phred);
                }
              }
              if (hit._id && typeof hit._id === "string" && hit._id.startsWith("chr")) {
                const m = hit._id.match(/chr([0-9XYM]+):g\.(\d+)([A-Z]+)>([A-Z]+)/i);
                if (m) {
                  const locusId = `${m[1]}-${m[2]}-${m[3]}-${m[4]}`;
                  if (!matchedLoci.has(locusId)) {
                    const rawCadd = Array.isArray(caddData) ? caddData[0] : caddData;
                    const cadd = rawCadd && typeof rawCadd === "object"
                      ? safeParseFloat(rawCadd.phred ?? rawCadd.cadd_phred ?? hit.cadd_phred)
                      : null;
                    matchedLoci.set(locusId, { own: readDbnsfpGrch38(hit), cadd });
                  }
                  if (gnomadVariantId === null) {
                    gnomadVariantId = locusId;
                    dbnsfpGrch38 = readDbnsfpGrch38(hit);
                  }
                }
              }
            }
          }
          // MyVariant returns a bounded page. A single hit is not proof of uniqueness if
          // more records exist (or the response explicitly reports truncation).
          const incomplete = data.truncated === true || data.has_more === true ||
            data.next != null || data.next_page != null ||
            (data.total != null && (typeof data.total !== "number" || !Number.isInteger(data.total) || data.total < 0 || data.total !== data.hits.length)) ||
            (data.total == null && data.hits.length >= 50);
          if (!incomplete) myvariantComplete = matchedLoci;
          if (coordinateOnly) {
            gnomadVariantId = null;
            dbnsfpGrch38 = null;
            caddPhred = null;
            steps.push({ step: "myvariant", outcome: "skipped", detail: "protein scores only; database alleles cannot replace the submitted coordinate" });
          } else if (matchedLoci.size > 1 && incomplete) {
            failureKind = "incomplete-evidence";
            gnomadVariantId = null;
            dbnsfpGrch38 = null;
            caddPhred = null;
            steps.push({ step: "myvariant", outcome: "failed", detail: `${matchedLoci.size} alleles match, but truncated MyVariant results cannot establish the complete candidate list` });
          } else if (matchedLoci.size > 1 && withinOneCodon([...matchedLoci.keys()])) {
            // Several alleles at one codon give this change (FGFR3 p.Gly380Arg: GGG, G>A or G>C).
            // None is selected: each candidate is lifted and queried on its own below.
            failureKind = "multiple-candidates";
            candidateLoci = [...matchedLoci];
            gnomadVariantId = null;
            dbnsfpGrch38 = null;
            caddPhred = null;
            steps.push({ step: "myvariant", outcome: "ok", detail: `${matchedLoci.size} candidate alleles at one codon (GRCh37 ${[...matchedLoci.keys()].join(", ")}); none selected` });
          } else if (matchedLoci.size > 1 || knownAmbiguity) {
            failureKind = "ambiguous-allele";
            console.warn(`[VEP Fallback] ${matchedLoci.size} distinct MyVariant loci match ${normGene} ${cleanVar} by notation; refusing the coordinate as ambiguous.`);
            gnomadVariantId = null;
            dbnsfpGrch38 = null;
            caddPhred = null;
            steps.push({ step: "myvariant", outcome: "failed", detail: knownAmbiguity ? "canonical/MANE HGVS already proved allele ambiguity; database hits cannot establish uniqueness" : `${matchedLoci.size} distinct alleles match this notation; refused as ambiguous` });
          } else if (incomplete) {
            failureKind = "incomplete-evidence";
            gnomadVariantId = null;
            dbnsfpGrch38 = null;
            caddPhred = null;
            steps.push({ step: "myvariant", outcome: "failed", detail: "truncated MyVariant results cannot establish a unique allele" });
          } else if (gnomadVariantId) {
            steps.push({ step: "myvariant", outcome: "ok", detail: `dbNSFP record at GRCh37 ${gnomadVariantId}` });
          } else {
            steps.push({ step: "myvariant", outcome: "failed", detail: "no dbNSFP record matched this gene and substitution" });
          }
        } else {
          steps.push({ step: "myvariant", outcome: "failed", detail: "MyVariant.info answered with no hits" });
        }
      } catch (err: any) {
        transient = true;
        gnomadVariantId = null;
        dbnsfpGrch38 = null;
        caddPhred = null;
        myvariantComplete = null;
        candidateLoci = [];
        steps.push({ step: "myvariant", outcome: "failed", detail: `MyVariant.info malformed response (${String(err?.message ?? err).slice(0, 80)})` });
      }
    } else if (myvariantOutcome.kind === "http-error") {
      transient ||= isTransientLookupFailure(`HTTP ${myvariantOutcome.status}`);
      steps.push({ step: "myvariant", outcome: "failed", detail: `MyVariant.info answered HTTP ${myvariantOutcome.status}` });
    } else {
      transient = true;
      steps.push({ step: "myvariant", outcome: "failed", detail: `MyVariant.info unreachable (${String(myvariantOutcome.err?.message ?? myvariantOutcome.err).slice(0, 80)})` });
    }
  }

  /**
   * Recover the GRCh38 locus for the hg19 `_id` (unmapping defect F-3, at its producer).
   *
   * The MyVariant `_id` is GRCh37 and its query service has no assembly parameter. A GRCh37 locus is
   * honest but terminal: every GRCh38-only source refuses it. `recoverCanonicalLocus` tries the
   * verified Ensembl lift and then dbNSFP's own GRCh38 position checked against the UCSC reference —
   * two routes on two different hosts, because the Ensembl one shares the breaker with the very VEP
   * queries whose failure brought the run here. A locus neither route can verify stays GRCh37, tagged.
   */
  let gnomadVariantAssembly: GenomeAssembly | null = null;
  let canonicalBy: LocusResolution["canonicalBy"] = null;
  let candidates: AlleleCandidate[] = [];
  // ProtVar reads the GRCh38 codon itself. It is asked on every protein-only run, so that a single
  // MyVariant allele cannot hide a second one: it confirms, completes or contradicts that list.
  if (uniprotId && proteinChange && !coordinateOnly) {
    const check = await candidatesFromProtVar({ accession: uniprotId, ...proteinChange }, myvariantComplete, steps, protvarPrefetch);
    if (check.kind !== "unchanged") candidateLoci = [];
    if (check.kind === "candidates") { failureKind = "multiple-candidates"; candidates = check.candidates; }
    if (check.kind === "disagree") {
      failureKind = "incomplete-evidence";
      gnomadVariantId = null; dbnsfpGrch38 = null; caddPhred = null;
    }
  }
  if (knownAmbiguity || failureKind === "ambiguous-allele" || failureKind === "multiple-candidates" || coordinateOnly) {
    gnomadVariantId = null;
    dbnsfpGrch38 = null;
    caddPhred = null;
  }
  if (prior.coordinate) {
    const c = prior.coordinate;
    // The input identity remains in the request/trail, not in queryable evidence IDs:
    // a failed gene/substitution binding must not authorize unrelated cohort evidence.
    steps.push({ step: "vep-coordinate", outcome: "failed", detail: `retained submitted ${c.assembly} ${c.chrom}:${c.pos}${c.ref}>${c.alt}; no verified gene/substitution binding` });
  } else if (gnomadVariantId) {
    const recovered = await recoverCanonicalLocus(gnomadVariantId, dbnsfpGrch38);
    gnomadVariantId = recovered.id;
    gnomadVariantAssembly = recovered.assembly;
    canonicalBy = recovered.canonicalBy;
    steps.push(...recovered.steps);
    transient ||= recovered.retryable;
  } else if (candidateLoci.length > 0) {
    candidates = await liftAlleleCandidates(candidateLoci, steps);
  }
  if (candidates.length > 0) candidates = await withLocalCadd(candidates, normGene);
  if (!gnomadVariantId) caddPhred = null;
  const multiple = failureKind === "multiple-candidates";
  const definitive = failureKind === "ambiguous-allele" || failureKind === "incomplete-evidence";
  // A candidate run is complete once every candidate is lifted; earlier VEP timeouts cannot change it.
  /**
   * A transient failure leaves the run unfinished when EITHER the locus was never bound or no source
   * carried a score. Binding the locus alone is not enough: the fallback can place the allele from
   * MyVariant's GRCh37 `_id` while carrying no AlphaMissense and no CADD, because the scores are what
   * the failed step was being asked for. Until 2026-12-27 `canonicalBy === null` was the whole test,
   * so a VEP ladder cut short by `VEP_LADDER_BUDGET_MS` was stored for 14 days as a scoreless answer
   * whenever the fallback recovered the locus — and PP3 and BP4 are drawn from those scores.
   * `isUsablePredictorResult` refuses a retryable result on both write and read, so this is the whole
   * gate.
   */
  const scorelessRun = amPathogenicity === null && caddPhred === null;
  const retryable = multiple
    ? candidates.some(c => c.retryable)
    : !definitive && transient && (canonicalBy === null || scorelessRun);
  const locusResolution: LocusResolution = {
    route: "fallback",
    canonicalBy,
    retryable,
    ...(canonicalBy === null ? { failureKind: definitive || multiple ? failureKind : retryable ? "transient-provider" as const : failureKind ?? "not-found" as const } : {}),
    policyVersion: LOCUS_POLICY_VERSION,
    steps: steps.slice(-12),
    ...(multiple ? { candidates } : {}),
  };

  const hasAnyData = amPathogenicity !== null || caddPhred !== null || Boolean(transcriptId);
  return {
    available: hasAnyData,
    amPathogenicity,
    amClass,
    amProvenance,
    caddPhred,
    gnomadVariantId,
    gnomadVariantAssembly,
    locusResolution,
    transcriptId,
    maneRefSeqId,
    canonicalEnsemblId,
    isManeSelect: Boolean(isManeSelect),
    isCanonical: Boolean(transcriptId),
    source: (amPathogenicity !== null || caddPhred !== null) ? "MyVariant.info & dbNSFP (VEP Fallback)" : "UniProt Transcript Fallback"
  };
}

const versionless = (id: string | null | undefined) => id?.split(".")[0] ?? null;

/**
 * Predictors for a protein-only missense input whose alleles ProtVar and the local store agree on
 * (`protein-locus-fast-path.ts`). Null sends the run to the VEP protein-notation lookups.
 */
async function fetchPredictorsViaProteinAlleles(
  gene: string,
  uniprotId: string,
  change: ProteinChange,
  transcripts: TranscriptMapping,
  options: { intrinsicAmbiguity: boolean; priorSteps: LocusResolutionStep[] },
): Promise<PredictorData | null> {
  const found = await readProteinAlleles(gene, uniprotId, change);
  if (!found) return null;
  if (found.alleles.length > 1) return multipleAllelePayload(found, gene, transcripts, options.priorSteps);
  // The genetic code proves a second allele exists, so a list of one is not complete.
  if (options.intrinsicAmbiguity) return null;

  const [chrom, pos, ref, alt] = found.alleles[0].id.split("-");
  const data = await fetchPredictorsViaCoordinate(
    { chrom, pos: Number(pos), ref, alt }, transcripts.canonicalEnsemblId ?? null, { gene, ...change }, Date.now() + 15_000,
  );
  if (!data) return null;
  // The store holds no RefSeq id; UniProt's MANE Select entry supplies it for that same transcript only.
  const sameMane = transcripts.isManeSelect && data.isManeSelect && versionless(transcripts.ensemblId) === versionless(data.transcriptId);
  return {
    ...data,
    ...(sameMane && !data.maneRefSeqId && transcripts.refseqId ? { maneRefSeqId: transcripts.refseqId } : {}),
    locusResolution: {
      route: "vep-coordinate",
      canonicalBy: "vep",
      retryable: false,
      policyVersion: LOCUS_POLICY_VERSION,
      steps: [alleleAgreementStep(found), { step: "vep-coordinate", outcome: "ok", detail: `region ${chrom}:${pos} via ${data.source}` }],
    },
  };
}

export async function fetchPredictorData(
  gene: string,
  variant: string,
  uniprotId?: string,
  /**
   * The genomic coordinate the protein notation was TRANSLATED FROM, build-tagged, when the
   * caller has one (a genomic/cDNA input). Used for the coordinate-first query above. A
   * protein-only input has none: its alleles are read from ProtVar and the local store, and
   * the VEP protein-notation lookups run only when those do not settle them.
   */
  coord?: AssemblyTaggedCoordinate | null
): Promise<PredictorData> {
  const normGene = normalizeGeneSymbol(gene);
  const cleanVar = normalizeVariantTo3Letter(variant);
  // The coordinate participates in the cache key (review H2): a coordinate-first result is
  // computed at a specific locus, and the same protein substitution can sit at two loci
  // (p.Lys272Asn from C>A and from C>G — same codon, different nucleotide, different
  // CADD/SpliceAI/gnomAD answer). Keying without it lets one request's locus serve another's.
  const cacheKey = buildPredictorsKey(gene, variant, uniprotId, coord ?? null);
  const intrinsicAmbiguity = !coord && isIntrinsicallyAmbiguousProteinChange(variant, gene);

  return getCachedOrFetch({
    key: cacheKey,
    source: "Ensembl VEP API",
    l1Cache: predictorCache,
    ttlSeconds: 14 * 24 * 60 * 60,
    /**
     * Do not pin a GRCh37-coordinate result for 14 days (unmapping defect F-4).
     *
     * The fallback coordinate is what the build gate refuses; caching it behind a key that has
     * no build dimension turned a TRANSIENT VEP/liftover outage into a two-week blind panel for
     * every user of the same variant. A healthy canonical result or a definitive refusal keeps
     * the long TTL. Retryable failures (including null IDs) and GRCh37 entries are rejected on
     * BOTH writes and reads. Legacy fallback policy entries cannot prove allele uniqueness.
     */
    shouldCache: res => isUsablePredictorResult(res, variant, coord, gene),
    isUsable: res => isUsablePredictorResult(res, variant, coord, gene),
    fetcher: async () => {
      const emptyTranscripts: TranscriptMapping = { refseqId: null, ensemblId: null };
      const transcriptsPromise: Promise<TranscriptMapping> = uniprotId
        ? (async () => {
            try {
              return await getTranscriptsForProtein(uniprotId);
            } catch {
              return emptyTranscripts;
            }
          })()
        : Promise.resolve(emptyTranscripts);

      /** The locus trail for this run, carried onto whichever branch answers. */
      const steps: LocusResolutionStep[] = [];
      if (intrinsicAmbiguity) steps.push({ step: "vep-hgvs", outcome: "failed", detail: "standard nuclear genetic code permits multiple single-base alleles for every possible reference codon" });
      let transient = false;
      const withTrail = (data: PredictorData, route: LocusResolution["route"]): PredictorData => ({
        ...data,
        ...(intrinsicAmbiguity ? { caddPhred: null, gnomadVariantId: null, gnomadVariantAssembly: null } : {}),
        locusResolution: {
          route,
          canonicalBy: !intrinsicAmbiguity && data.gnomadVariantAssembly === "GRCh38" ? "vep" : null,
          // A run that ended at the reference-base confirmation is a run where the local dbNSFP file,
          // Ensembl VEP and MyVariant all failed to answer. The empty score set describes those
          // providers, not the variant, so another attempt can still change it and it must not be
          // stored: `isUsablePredictorResult` refuses a retryable result on both write and read. The
          // locus is still returned to this caller, so gnomAD is not suppressed.
          retryable: data.source === UCSC_COORDINATE_SOURCE,
          policyVersion: LOCUS_POLICY_VERSION,
          ...(intrinsicAmbiguity ? { failureKind: "ambiguous-allele" as const } : {}),
          steps: steps.slice(-12),
        },
      });

      // ── Coordinate-first: one unambiguous query beats a ladder of lossy ones ──
      if (coord) {
        // What the coordinate must PROVE it is (review H-2): the requested substitution,
        // parsed from the same notation the structural arm models. Position and letters are
        // canonical-isoform values, so the binding check looks for them on ANY consequence of
        // the requested gene, not on the selected one.
        const aaMatch = variant.match(/([a-zA-Z]{1,3})[=:/]?(\d+)[=:/]?([a-zA-Z]{1,3})/i);
        const expect = {
          gene: normGene,
          wt: aaMatch ? toSingleAa(aaMatch[1]) : null,
          mut: aaMatch ? toSingleAa(aaMatch[3]) : null,
          pos: aaMatch ? parseInt(aaMatch[2], 10) : null
        };
        // The lift + region query is an auxiliary prelude to the ladder, and the analysis
        // stream has a 30 s client-side idle watchdog — bound the prelude so a slow Ensembl
        // degrades to the ladder instead of stalling chunk 1 (review M4).
        const liftStartedAt = Date.now();
        const coordDeadline = liftStartedAt + 15_000;
        let liftElapsedMs = 0;
        const [transcripts, lifted] = await Promise.all([
          transcriptsPromise,
          (async () => {
            try {
              return await liftCoordinateToCanonical(coord, { deadlineAt: coordDeadline });
            } catch {
              return null;
            } finally {
              liftElapsedMs = Math.max(0, Date.now() - liftStartedAt);
            }
          })(),
        ]);
        const canonicalEnsemblId = transcripts.canonicalEnsemblId ?? null;
        if (lifted) {
          const coordQueryDeadline = Date.now() + Math.max(2_500, 15_000 - liftElapsedMs);
          const viaCoordinate = await fetchPredictorsViaCoordinate(lifted, canonicalEnsemblId, expect, coordQueryDeadline);
          if (viaCoordinate) {
            steps.push({ step: "vep-coordinate", outcome: "ok", detail: `region ${lifted.chrom}:${lifted.pos} via ${viaCoordinate.source}` });
            return withTrail(viaCoordinate, "vep-coordinate");
          }
          steps.push({ step: "vep-coordinate", outcome: "failed", detail: "the region query did not answer or did not bind to this gene and substitution" });
          // A coordinate that cannot prove it is this variant's locus falls through to the
          // ladder; it is never coerced, and the ladder's own fallback keeps the honest build tag.
        } else {
          steps.push({ step: "vep-coordinate", outcome: "skipped", detail: "the submitted coordinate could not be placed on GRCh38" });
        }
        // The submitted allele must not be replaced by a protein-HGVS or database guess
        // when its region lookup is unavailable. Keep its identity and only protein scores.
        return fetchPredictorsFallback(gene, variant, uniprotId, {
          steps, transient: true, coordinate: lifted ? { ...lifted, assembly: "GRCh38" } : coord,
        });
      }

      const transcripts = await transcriptsPromise;
      const { refseqId: transcriptRefseqId, ensemblId: transcriptEnsemblId } = transcripts;
      const canonicalEnsemblId = transcripts.canonicalEnsemblId ?? null;
      /** When the protein-notation ladder below must stop asking. See {@link VEP_LADDER_BUDGET_MS}. */
      const ladderDeadlineAt = Date.now() + VEP_LADDER_BUDGET_MS;

      const change = missenseChange(cleanVar);
      if (uniprotId && change && canonicalEnsemblId) {
        const resolved = await fetchPredictorsViaProteinAlleles(normGene, uniprotId, change, transcripts, { intrinsicAmbiguity, priorSteps: steps });
        if (resolved) return resolved;
      }

      let queryTargets: string[] = [];
      if (transcriptRefseqId && transcriptRefseqId.startsWith("NM_")) {
        queryTargets.push(`${transcriptRefseqId}:p.${cleanVar}`);
        const cleanRefseq = transcriptRefseqId.split(".")[0];
        if (cleanRefseq !== transcriptRefseqId) {
          queryTargets.push(`${cleanRefseq}:p.${cleanVar}`);
        }
      }
      if (transcriptEnsemblId) {
        queryTargets.push(`${transcriptEnsemblId}:p.${cleanVar}`);
        const cleanEnsembl = transcriptEnsemblId.split(".")[0];
        if (cleanEnsembl !== transcriptEnsemblId) {
          queryTargets.push(`${cleanEnsembl}:p.${cleanVar}`);
        }
      }
      // The CANONICAL transcript's own numbering is what the platform feeds in (the isoform remap
      // guarantees it), so for MANE≠canonical genes this target succeeds exactly where every
      // MANE target fails a residue check (unmapping defect F-2).
      if (canonicalEnsemblId && canonicalEnsemblId !== transcriptEnsemblId) {
        queryTargets.push(`${canonicalEnsemblId}:p.${cleanVar}`);
        const cleanCanonical = canonicalEnsemblId.split(".")[0];
        if (cleanCanonical !== canonicalEnsemblId) {
          queryTargets.push(`${cleanCanonical}:p.${cleanVar}`);
        }
      }
      queryTargets.push(`${normGene}:p.${cleanVar}`);

      let parsedData: VepParsed | null = null;
      const errors: string[] = [];
      let ambiguousAllele = false;
      const cleanId = (id: string | null) => id?.split(".")[0] ?? null;
      const canonicalTarget = cleanId(canonicalEnsemblId);
      const maneMatchesCanonical = canonicalTarget && canonicalTarget === cleanId(transcriptEnsemblId);
      // The input protein numbering belongs to canonical. An unrelated MANE isoform's
      // ambiguity cannot veto a successfully bound canonical target.
      const authoritativeIds = new Set((canonicalTarget
        ? [canonicalEnsemblId, ...(maneMatchesCanonical ? [transcriptRefseqId] : [])]
        : [transcriptRefseqId, transcriptEnsemblId])
        .filter((id): id is string => Boolean(id)).map(id => id.split(".")[0]));
      const recordFailure = (target: string, message: string) => {
        errors.push(`${target}: ${message}`);
        transient ||= isTransientLookupFailure(message);
        // Gene-symbol HGVS has no guaranteed isoform numbering. Only explicit MANE /
        // canonical transcript targets can make a definitive statement about this allele.
        if (authoritativeIds.has(target.split(":")[0].split(".")[0]) && isAlleleAmbiguity(message)) ambiguousAllele = true;
        steps.push({ step: "vep-hgvs", outcome: "failed", detail: `${target}: ${message}`.slice(0, 300) });
      };

      const skipUnversionedRoots = new Set<string>();
      for (const target of [...new Set(queryTargets)]) {
        // Once an authoritative target says the allele is ambiguous, no later target can be accepted
        // (the success check above needs `!ambiguousAllele`). Asking on cost 15-30 s per target on
        // production and used up the time the per-allele gnomAD queries needed.
        if (ambiguousAllele) break;
        // Not STARTED once the allowance is gone: a target asked now could only answer after the
        // core budget has already filed this run, and it would hold an Ensembl slot while doing it.
        if (Date.now() >= ladderDeadlineAt) {
          recordFailure(target, "the Ensembl VEP lookup allowance for this analysis timed out before this target was asked");
          break;
        }
        const targetId = target.split(":")[0];
        const targetRoot = targetId.split(".")[0];
        const isUnversionedTwin = targetId === targetRoot && !target.startsWith(`${normGene}:`);
        if (isUnversionedTwin && skipUnversionedRoots.has(targetRoot)) continue;
        const url = `https://rest.ensembl.org/vep/human/hgvs/${encodeURIComponent(target)}?content-type=application/json&AlphaMissense=1&CADD=1&mane=1`;
        try {
          console.log(`[VEP Fetch] Querying target: ${target}`);
          // The deadline also shortens THIS attempt: a target started with 2s left is given 2s,
          // not 8s, and the shared rate-limit pause gives up instead of waiting the request out.
          const res = await fetchWithRetry(url, { ...ENSEMBL_VEP_LOOKUP, deadlineAt: ladderDeadlineAt }, 1);
          if (res.ok) {
            if (targetId !== targetRoot) skipUnversionedRoots.add(targetRoot);
            const data = await res.json() as any;
            parsedData = vepResponseSchema.parse(data);
            const targetIsAligned = !canonicalTarget || authoritativeIds.has(targetRoot);
            if (parsedData.length > 0 && parsedData[0].transcript_consequences && !ambiguousAllele && targetIsAligned &&
                buildPredictorFromVep(parsedData, "GRCh38", "Ensembl VEP API", canonicalEnsemblId, normGene)) {
              console.log(`[VEP Fetch] Successfully resolved predictors via target: ${target}`);
              break;
            }
            parsedData = null;
            recordFailure(target, "no bound transcript consequence for this notation");
          } else {
            const errText = await res.text().catch(() => "");
            const message = `Status ${res.status}: ${errText}`;
            if (targetId !== targetRoot && (isTransientLookupFailure(message) || isAlleleAmbiguity(message))) {
              skipUnversionedRoots.add(targetRoot);
            }
            recordFailure(target, message);
          }
        } catch (err: any) {
          const message = err.message || String(err);
          if (targetId !== targetRoot && (isTransientLookupFailure(message) || isAlleleAmbiguity(message))) {
            skipUnversionedRoots.add(targetRoot);
          }
          recordFailure(target, message);
        }
      }

      try {
        if (parsedData && parsedData.length > 0 && parsedData[0].transcript_consequences) {
          const resVal = buildPredictorFromVep(parsedData, "GRCh38", "Ensembl VEP API", canonicalEnsemblId, normGene);
          if (resVal) {
            steps.push({ step: "vep-hgvs", outcome: "ok" });
            return withTrail(resVal, "vep-hgvs");
          }
        }
      } catch (err: any) {
        console.warn(`[Predictors Fetch Error] Failed to parse VEP predictors response: ${err.message}`);
      }

      const ladderFailure = errors.join("; ") || "no transcript consequence for this notation";
      if (!errors.length) steps.push({ step: "vep-hgvs", outcome: "failed", detail: ladderFailure });
      console.log(`[VEP Fallback] Ensembl VEP unavailable or incomplete for ${normGene} ${cleanVar} (${ladderFailure.slice(0, 120)}); falling back to MyVariant & UniProt`);
      return await fetchPredictorsFallback(gene, variant, uniprotId, {
        steps, transient, ...(ambiguousAllele ? { failureKind: "ambiguous-allele" as const } : {}),
      });
    }
  });
}
