/**
 * variant-context.ts — Shared orchestration contract and comparison-variant generator.
 *
 * Extracted out of `server/routes/variant/variant-parser.ts` and `server/routes/shared.ts`
 * so `server/services/**` never imports upward from `server/routes/**`.
 */
import { AMINO_ACID_1_TO_3_TITLE } from "../../../src/shared/aminoAcids.ts";
import type { CoordinateLiftRecord } from "../../../src/shared/contracts.ts";
import type { GenomeAssembly } from "../../../src/shared/variantNotation.ts";
import type { ResidueProof } from "../../../src/shared/verifiedResidue.ts";
import type { ProteinNumberingOutcome } from "../translation/protein-numbering.ts";

export interface ParsedVariantContext {
  gene: string;
  variant: string;
  uniprotId: string;
  originalNotation?: string;
  userDirections?: string;
  acmgWeighting: "standard" | "conservative" | "strict-structural";
  /**
   * Build the supplied coordinate notation was expressed in. Threaded to every
   * coordinate-consuming consumer so a single-build source can never be handed the
   * wrong build's coordinates. Absent when the caller stated none (for example a protein-only
   * entry); consumers that need a build default it to GRCh38 themselves.
   */
  assembly?: GenomeAssembly;
  /**
   * The genomic coordinate the notation was translated from, kept as submitted (hyphen form).
   * Populated only when the caller ALSO declared the build it belongs to — the schema's
   * `assembly` DEFAULTS to GRCh38, and a defaulted build beside a GRCh37 coordinate is exactly
   * the wrong-locus hazard `src/shared/assembly.ts` exists to prevent. Consumers parse it and
   * tag it with the declared build.
   */
  genomicCoordinates?: string;
  /**
   * The canonical-build locus the annotation came from, and its build — present when the
   * translation step verified a lift of the caller's coordinate. Consumers must prefer this pair
   * for coordinate-first queries (see `predictorCoordinateFromContext`): it is already on the build
   * every coordinate-consuming source is pinned to, so it needs no second lift and cannot disagree
   * with the annotation that produced the protein substitution.
   */
  liftedGenomicCoordinates?: string;
  resolvedAssembly?: GenomeAssembly;
  /** How the build was decided, and — when no lift was possible — why. */
  coordinateLift?: CoordinateLiftRecord;
  residueIndex: string;
  wildType: string;
  mutant: string;
  sequence: string;
  pos: number;
  wt1Letter: string;
  mut1Letter: string;
  /**
   * False when the numbering could not be verified across the gene's isoforms (UniProt
   * unreachable). The analysis still runs — a provider outage must not fail a valid query — but the
   * result is disclosed as unverified rather than presented as a clean canonical match.
   */
  numberingVerified?: boolean;
  /** True when the reader answered the ambiguity prompt, so the numbering was chosen, not derived. */
  numberingDisambiguated?: boolean;
  /** Human-readable disclosure for the unverified case; surfaced with the analysis result. */
  numberingWarning?: string;
  /**
   * The numbering check as the audit log records it, so the unverified rate can be measured for every
   * input kind. `unavailable`: the isoform check gave no answer (unreachable or over its time budget);
   * `user-confirmed`: the reader chose the canonical reading at the ambiguity prompt. `inputKind`
   * is "coordinate" when the request carries the genomic coordinate it was translated from.
   */
  numberingAudit?: {
    inputKind: "coordinate" | "protein";
    numberingBasis: ProteinNumberingOutcome["status"] | "unavailable" | "user-confirmed" | "proof-verified";
    numberingVerified: boolean;
    numberingReason?: string;
    /** How the residue's numbering was proven (doc/VERIFIED_RESIDUE_DESIGN.md §3). */
    numberingProof: ResidueProof;
    /** Why a proof the request sent was not used (expired, another residue, bad signature). */
    numberingProofCheck?: string;
  };
  alphagenomeApiKey?: string | null;
  alphagenomeApiUrl?: string | null;
  /** SpliceAI reporting window the caller asked for; null leaves the client's default. */
  spliceaiDistance?: number | null;
  /** The reader asked for a re-run this many ms ago: a saved analysis older than that is not served. */
  maxEvidenceAgeMs?: number | null;
}

/**
 * Generates 4 evenly spaced comparative baseline variants (15%, 35%, 55%, 75% of sequence length)
 * for comparative visualization in the UI.
 */
export function generateAltVariants(sequence: string): string[] {
  const fractions = [0.15, 0.35, 0.55, 0.75];
  const alts: string[] = [];

  for (const frac of fractions) {
    const pos = Math.max(1, Math.min(sequence.length, Math.round(sequence.length * frac)));
    const wtLetter = sequence[pos - 1];
    const wt3 = AMINO_ACID_1_TO_3_TITLE[wtLetter];

    if (wt3) {
      const possibleMutants = [
        "V", "L", "I", "S", "T", "P", "G", "R", "K", "D",
        "E", "N", "Q", "F", "Y", "W", "H", "C", "M", "A",
      ];
      const filteredMutants = possibleMutants.filter((m) => m !== wtLetter);
      const selIndex = Math.floor(pos) % filteredMutants.length;
      const mutLetter = filteredMutants[selIndex] || "A";
      const mut3 = AMINO_ACID_1_TO_3_TITLE[mutLetter] || "Ala";
      alts.push(`p.${wt3}${pos}${mut3}`);
    }
  }

  return alts;
}
