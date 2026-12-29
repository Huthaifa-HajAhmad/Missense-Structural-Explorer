/**
 * protein-locus-fast-path.ts — the alleles of a protein-only input, read without Ensembl VEP's
 * protein-notation lookups, which take seconds each and run one after another.
 *
 * Two readings are taken at the same time:
 *  - ProtVar reads the GRCh38 codon of the UniProt canonical isoform, which is the numbering this app
 *    uses, so it names the single-base alleles and confirms the residue.
 *  - the local dbNSFP store holds its rows for this gene, residue and substitution.
 * They are used only when they agree: every stored allele is one ProtVar lists, and the store holds at
 * least one. The store numbers residues on MANE Select (the reference transcript NCBI and Ensembl
 * agree on), so where that differs from UniProt the store has no row, or names another allele, and the
 * run goes to the VEP lookups instead.
 */
import { AMINO_ACID_3_TO_1 } from "../../../../src/shared/aminoAcids.ts";
import type { PredictorData } from "../../../../src/shared/contracts.ts";
import { LOCUS_POLICY_VERSION, type AlleleCandidate, type LocusResolutionStep } from "../../../../src/shared/locusResolution.ts";
import { fetchProtVarProteinAlleles, type ProtVarAllele } from "../../external-api/protvar-protein.ts";
import { isLocalDbnsfpAvailable, queryLocalDbnsfpProteinAlleles, readLocalDbnsfpVersion } from "../dbnsfp_local.ts";
import { withinOneCodon, withLocalCadd } from "./allele-candidates.ts";
import { safeParseFloat } from "./normalizer.ts";
import type { TranscriptMapping } from "./transcript-resolver.ts";

/** The same wait the coordinate translation gives ProtVar (`translation/fast-rungs.ts`). */
const PROTVAR_WAIT_MS = 2500;

export interface ProteinChange {
  wt: string;
  pos: number;
  mut: string;
}

export interface ProteinAlleles {
  /** Every single-base GRCh38 allele that gives the change. */
  alleles: ProtVarAllele[];
  /** One value for all of them, because they give the same protein; null when the rows disagree. */
  amPathogenicity: number | null;
  releaseLabel: string;
  /** Local CADD per stored GRCh38 allele id (`cadd: null` when missing or multi-row ambiguous). */
  localCaddByAllele: ReadonlyMap<string, { readonly cadd: number | null }>;
}

/**
 * The missense change in a variant written as `normalizeVariantTo3Letter` returns it ("Gly380Arg").
 * Null for deletions, stops, silent changes and DNA notation.
 */
export function missenseChange(variant: string): ProteinChange | null {
  const match = variant.match(/^([A-Za-z]{3})(\d+)([A-Za-z]{3})$/);
  if (!match) return null;
  const wt = AMINO_ACID_3_TO_1[match[1]];
  const mut = AMINO_ACID_3_TO_1[match[3]];
  return wt && mut && wt !== mut ? { wt, pos: Number(match[2]), mut } : null;
}

const alleleId = (row: { chr: string | null; pos_genomic: number | null; ref: string | null; alt: string | null }) =>
  `${String(row.chr).replace(/^chr/i, "")}-${row.pos_genomic}-${String(row.ref).toUpperCase()}-${String(row.alt).toUpperCase()}`;

const readingKey = (row: { gene: string; pos: number; aa_change?: string | null }) =>
  `${String(row.gene).toUpperCase()}|${row.pos}|${row.aa_change}`;

/** Null when the two readings do not settle which alleles give this change. */
export async function readProteinAlleles(
  gene: string,
  accession: string,
  { wt, pos, mut }: ProteinChange,
): Promise<ProteinAlleles | null> {
  if (!isLocalDbnsfpAvailable()) return null;
  const protvar = fetchProtVarProteinAlleles(accession, pos, wt, mut, {
    deadlineAt: Date.now() + PROTVAR_WAIT_MS,
    cappedByCaller: true,
  }).catch(() => null);
  const rows = await queryLocalDbnsfpProteinAlleles(gene, pos, wt, mut).catch(() => []);
  // Without a stored row there is nothing to agree with, so ProtVar's answer is not waited for.
  if (rows.length === 0) return null;
  const answer = await protvar;
  if (answer?.status !== "found") return null;
  const listed = new Set(answer.alleles.map(a => a.id));
  if (!withinOneCodon([...listed]) || !rows.every(row => listed.has(alleleId(row)))) return null;
  const scores = new Set(rows.map(row => safeParseFloat(row.alphamissense)).filter(score => score !== null));
  const grouped = new Map<string, { key: string; cadd: number | null; ambiguous: boolean }>();
  for (const row of rows) {
    const id = alleleId(row);
    const key = readingKey(row);
    const existing = grouped.get(id);
    if (!existing) {
      const rawCadd = row.cadd;
      grouped.set(id, {
        key,
        cadd: typeof rawCadd === "number" && Number.isFinite(rawCadd) ? rawCadd : null,
        ambiguous: false,
      });
    } else if (!existing.ambiguous && existing.key !== key) {
      existing.cadd = null;
      existing.ambiguous = true;
    }
  }
  const localCaddByAllele = new Map<string, { readonly cadd: number | null }>();
  for (const [id, entry] of grouped) {
    localCaddByAllele.set(id, { cadd: entry.ambiguous ? null : entry.cadd });
  }
  return {
    alleles: answer.alleles,
    amPathogenicity: scores.size === 1 ? [...scores][0] : null,
    releaseLabel: readLocalDbnsfpVersion() ?? "local dbNSFP (version not recorded)",
    localCaddByAllele,
  };
}

/** The step both outcomes record: which alleles were named, and by what. */
export function alleleAgreementStep({ alleles, releaseLabel }: ProteinAlleles): LocusResolutionStep {
  const ids = alleles.map(a => a.id).join(", ");
  const summary = alleles.length > 1 ? `${alleles.length} candidate alleles on GRCh38 (${ids}); none selected` : `one allele on GRCh38 (${ids})`;
  return { step: "protvar", outcome: "ok", detail: `${summary}; agrees with ${releaseLabel}`.slice(0, 300) };
}

/**
 * The result for a change several alleles can make: each candidate is kept for its own lookups, and
 * nothing that belongs to a single allele (id, CADD) is stated for the run.
 */
export async function multipleAllelePayload(
  found: ProteinAlleles,
  gene: string,
  transcripts: TranscriptMapping,
  priorSteps: LocusResolutionStep[],
): Promise<PredictorData> {
  const candidates: AlleleCandidate[] = found.alleles.map(a => ({
    grch37Id: null,
    id: a.id,
    canonicalBy: "protvar",
    retryable: false,
    caddPhred: a.caddPhred,
    caddSource: a.caddPhred !== null ? "ProtVar" : null,
    cdna: a.cdna,
  }));
  const missingLocal = candidates.filter(c => c.id !== null && !found.localCaddByAllele.has(c.id));
  const resolvedMissing = missingLocal.length > 0
    ? new Map((await withLocalCadd(missingLocal, gene)).map(c => [c.id, c]))
    : null;
  const resolvedCandidates = candidates.map(c => {
    if (c.id !== null) {
      const entry = found.localCaddByAllele.get(c.id);
      if (entry !== undefined) {
        return typeof entry.cadd === "number" && Number.isFinite(entry.cadd)
          ? { ...c, caddPhred: entry.cadd, caddSource: found.releaseLabel }
          : c;
      }
      const fallback = resolvedMissing?.get(c.id);
      if (fallback) return fallback;
    }
    return c;
  });
  const am = found.amPathogenicity;
  return {
    available: true,
    amPathogenicity: am,
    // AlphaMissense's published class cut-offs.
    amClass: am === null ? null : am >= 0.564 ? "likely_pathogenic" : am <= 0.34 ? "likely_benign" : "ambiguous",
    amProvenance: am !== null ? found.releaseLabel : undefined,
    caddPhred: null,
    gnomadVariantId: null,
    gnomadVariantAssembly: null,
    transcriptId: transcripts.ensemblId ?? undefined,
    maneRefSeqId: transcripts.isManeSelect ? transcripts.refseqId ?? undefined : undefined,
    canonicalEnsemblId: transcripts.canonicalEnsemblId ?? null,
    isManeSelect: Boolean(transcripts.isManeSelect),
    isCanonical: Boolean(transcripts.ensemblId),
    source: `${found.releaseLabel} & ProtVar (candidate alleles)`,
    locusResolution: {
      route: "fallback",
      canonicalBy: null,
      retryable: false,
      failureKind: "multiple-candidates",
      policyVersion: LOCUS_POLICY_VERSION,
      steps: [...priorSteps, alleleAgreementStep(found)].slice(-12),
      candidates: resolvedCandidates,
    },
  };
}
