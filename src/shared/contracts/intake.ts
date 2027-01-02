import { z } from "zod";
import { statedAssemblyOf } from "../assembly";
import type { VerifiedLiteratureAlias } from "./literature.ts";
import type { NumberingRemapRecord, CoordinateLiftRecord } from "./coordinateLift.ts";
import type { TranslateVariantResponse } from "./translation.ts";
import type { GenomeAssembly } from "../variantNotation";

/**
 * One way a genuinely ambiguous protein notation can be read, as returned in the
 * `AMBIGUOUS_PROTEIN_NUMBERING` error's `details.candidates`.
 *
 * This is what turns a refusal into a decision: each candidate is already expressed in CANONICAL
 * numbering, which is the notation the whole pipeline downstream expects, so choosing one is just a
 * re-submit — no client-side translation and no second source of truth.
 */
export const numberingChoiceSchema = z.object({
  /** Canonical-numbered substitution to submit if the user means this reading. */
  variant: z.string(),
  /** Protein whose numbering this reading follows (`Q9Y305` canonical, `Q9Y305-4` an isoform). */
  basisId: z.string(),
  basisKind: z.enum(["canonical", "isoform"]),
  canonicalPosition: z.number(),
  /** Human label for a chooser, e.g. "Canonical numbering (Q9Y305)". */
  label: z.string().optional(),
});

export type NumberingChoice = z.infer<typeof numberingChoiceSchema>;

/**
 * The alternative-build spelling offered when a provider reports a reference-allele mismatch
 * (`COORDINATE_REFERENCE_MISMATCH`).
 *
 * WHY IT IS A NOTATION, NOT JUST A BUILD. `notation` is the SAME coordinate written with an explicit
 * `(GRCh37)`/`(GRCh38)` annotation — the server composes it, so the client never splices a build into
 * a coordinate grammar of its own. Submitting it is therefore a complete request that states its
 * build, which is the whole point: the refusal's usual cause is a coordinate read against the wrong
 * reference, and the remedy is to state the right one rather than to assume it.
 *
 * `assembly` is carried beside it so a caller can label the choice without parsing the notation.
 *
 * VALIDATED, NOT TRUSTED. The notation must actually STATE `assembly` — otherwise the button would
 * promise "this states the build" over a string that states nothing (or, worse, states the other
 * build), and clicking it would re-send a request the server has already refused. The length is capped
 * for the same reason every other server-supplied string is: a body is not allowed to make the UI
 * render an unbounded label.
 */
export const buildHintSchema = z
  .object({
    assembly: z.enum(["GRCh37", "GRCh38"]),
    /** The submitted coordinate, annotated with `assembly`, ready to submit. */
    notation: z.string().min(1).max(200),
    /**
     * The build the coordinate was actually READ against when the alleles failed to match.
     *
     * Carried so the refusal can say what happened ("no reference base matched on GRCh38") rather than
     * only what to try — the two halves are what make the prompt a statement instead of a guess.
     */
    triedAssembly: z.enum(["GRCh37", "GRCh38"]).optional(),
    /** Why this alternative is offered, in one line. */
    reason: z.string().optional(),
  })
  .refine((hint) => statedAssemblyOf(hint.notation)?.build === hint.assembly, {
    message: "buildHint.notation must state the build it offers",
    path: ["notation"],
  });

export type BuildHint = z.infer<typeof buildHintSchema>;

/**
 * Refusal codes that cross the client/server boundary, written ONCE.
 *
 * A code is a string on both sides of an HTTP response, and the client branches on it to decide
 * whether a refusal becomes a question the reader can answer. A typo on either side does not fail to
 * compile — it silently disables the prompt, and the reader is left with a message and nothing to
 * click. Both ends import these.
 */
export const REFUSAL_CODES = {
  /** The notation's residue numbers are equally consistent with two numberings. */
  ambiguousProteinNumbering: "AMBIGUOUS_PROTEIN_NUMBERING",
  /** The residue's numbering could not be verified, so the analysis was not run. */
  unverifiedResidueNumbering: "UNVERIFIED_RESIDUE_NUMBERING",
  /** An outside source gave no answer to a check the analysis needs; `details.sourceFailure` says why. */
  sourceNoAnswer: "SOURCE_NO_ANSWER",
  /** The coordinate's REF allele matches no reference base on the build it was read against. */
  coordinateReferenceMismatch: "COORDINATE_REFERENCE_MISMATCH",
  /** The coordinate translated to a non-missense consequence (intronic, synonymous, nonsense, frameshift, etc.) */
  nonMissenseVariant: "NON_MISSENSE_VARIANT",
} as const;

export const nonMissenseRefusalSchema = z.object({
  gene: z.string().optional(),
  hgvsc: z.string().optional(),
  hgvsp: z.string().optional(),
  consequence: z.array(z.string()).optional(),
  isCoding: z.boolean().optional(),
  hasCodon: z.boolean().optional(),
  reason: z.string().optional(),
});

export type NonMissenseRefusal = z.infer<typeof nonMissenseRefusalSchema>;

export interface TranscriptMetadata {
  literatureAliases?: VerifiedLiteratureAlias[];
  transcriptId?: string | null;
  isManeSelect?: boolean;
  isManePlusClinical?: boolean;
  isCanonical?: boolean;
  maneRefSeqId?: string | null;
  transcriptWarning?: string | null;
  /**
   * Numbering provenance of the variant these predictions refer to.
   *
   * Declared on the INTERFACE, not only on the Zod schema: `pipelineStateFactory` spread these
   * fields into every analysis result, but a type that did not name them meant no consumer could
   * read them without a cast — which is how a structured remap record came to be "carried" into
   * reports that never actually cited it.
   */
  uniprotIsoform?: string | null;
  numberingBasis?: "canonical" | "remapped" | "unverified" | null;
  numberingVerified?: boolean | null;
  /** Machine-readable reason the numbering is unverified; the prose twin is `transcriptWarning`. */
  numberingUnverifiedReason?: string | null;
  /**
   * True when the reader answered the ambiguity prompt, so the numbering was CHOSEN rather than
   * derived. A report must be able to tell the two apart: the residue numbers rest on a human
   * decision, not on a provider's metadata.
   */
  numberingDisambiguated?: boolean | null;
  numberingRemap?: NumberingRemapRecord | null;
  /**
   * How the submitted identifier (rsID, ClinVar VCV, or `GENE:c.…`) was rewritten before it was
   * resolved — so a report can state "rs… was read as 7-140753336-A-T" instead of leaving the
   * reader to infer which allele or transcript the analysis is about.
   */
  inputResolution?: TranslateVariantResponse["inputResolution"] | null;
  /**
   * Genome-build trail of the analysed variant.
   *
   * Declared on the INTERFACE for the same reason as the numbering fields above: the payload
   * carries them (both builders spread them) and a type that does not name them forces every
   * consumer to widen with a cast — which is how a field that "travels with every payload" ends up
   * reaching nobody. `assembly` is the build the caller's coordinate was expressed in,
   * `resolvedAssembly` is the build the annotation came from (they differ exactly when a lift was
   * verified), and `coordinateLift` states the decision plus, when no lift was possible, why.
   */
  assembly?: GenomeAssembly | null;
  resolvedAssembly?: GenomeAssembly | null;
  /** Hyphen form of the verified canonical locus, present only when a lift was verified. */
  liftedGenomicCoordinates?: string | null;
  coordinateLift?: CoordinateLiftRecord | null;
  /**
   * Set when the provider named the resolved gene with a RETIRED symbol that UniProt lists as a
   * synonym of this entry, so `gene` is the current HGNC symbol instead.
   *
   * Declared here, beside the build trail, because it is the same kind of provenance: the substance
   * (`gene`) is already correct, but a report that must state WHICH symbol the provider used would
   * otherwise have to re-derive it — and the translate response is the only place that knows.
   */
  geneSymbolUpdated?: { from: string; to: string } | null;
}

/**
 * The genome-build trail as a nameable unit — ONE definition for the server payload, the client
 * pipeline and every surface that renders it.
 *
 * Extracted rather than re-declared per layer: a second interface with the same shape ("client
 * provenance") drifts the moment a field is added, and the drift is silent because every field is
 * optional — a surface then renders the build it was written against instead of the one the payload
 * states, which is exactly the hardcoded-`GRCh38` defect this trail exists to remove.
 */
export type AssemblyProvenance = Pick<
  TranscriptMetadata,
  "assembly" | "resolvedAssembly" | "liftedGenomicCoordinates" | "coordinateLift"
>;
