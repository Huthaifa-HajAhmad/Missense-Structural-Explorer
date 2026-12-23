import { z } from "zod";
import type { GenomeAssembly } from "../variantNotation";
import {
  type LocusResolution,
  LOCUS_POLICY_VERSION,
  isFallbackLocus,
  isRetryableFallbackLocus,
} from "../locusResolution";
import { isIntrinsicallyAmbiguousProteinChange } from "../proteinAlleleIdentity";
import { CANONICAL_ASSEMBLY } from "../assembly";
import { parseGenomicCoordinateString } from "./genomicCoordinate.ts";

/**
 * The numbering-remap record, declared ONCE.
 *
 * It was written out four times (two Zod schemas and two pipeline copies) and they disagreed: the
 * pipeline copies omitted `from.accession`, which is how that field came to be silently stripped from
 * the audit record. Every consumer now derives from this declaration.
 */
export const numberingRemapSchema = z.object({
  reason: z.string(),
  from: z.object({
    hgvsp: z.string().optional(),
    transcriptId: z.string().optional(),
    isoform: z.string().optional(),
    maneRefSeqId: z.string().optional(),
    /** Protein accession the ORIGINAL notation was numbered on, when it named one. */
    accession: z.string().optional(),
  }),
  to: z.object({
    hgvsp: z.string().optional(),
    transcriptId: z.string().optional(),
    isoform: z.string().optional(),
  }),
});

export type NumberingRemapRecord = z.infer<typeof numberingRemapSchema>;

/**
 * The genome-build decision taken for a coordinate, declared ONCE.
 *
 * WHY IT IS ON THE WIRE
 * ---------------------
 * A user may enter an hg19/GRCh37 coordinate, and every single-build source in this application is
 * pinned to GRCh38 (`src/shared/assembly.ts`). The resolution therefore LIFTS the coordinate onto
 * the canonical build first — reverse-verified — and that decision is evidence a report, a UI and an
 * agent all have to be able to state: which build was submitted, which build answered, whether the
 * two are the same variant, and, when no lift was possible, WHY.
 *
 * The statuses are deliberately distinct, because they call for different words:
 *   - `lifted`         — a verified lift exists; `toCoordinates` is the canonical locus used.
 *   - `unavailable`    — a lift was attempted and could NOT be verified (ambiguous mapping,
 *                        reference discontinuity, upstream outage). The coordinate is resolved on
 *                        the build it was submitted in, and its annotation is therefore older.
 *   - `not-needed`     — the submitted build IS canonical; no lift is involved.
 *   - `not-applicable` — nothing liftable was submitted (cDNA, indels, protein notation).
 */
/**
 * The two builds this platform speaks, declared once.
 *
 * Shared so that every reader of a build — the lift record, a refusal's trail, a hint — validates
 * against the same enum instead of re-typing it, which is how a reader comes to accept a value no
 * writer can produce.
 */
export const genomeAssemblySchema = z.enum(["GRCh37", "GRCh38"]);

export const coordinateLiftSchema = z.object({
  status: z.enum(["lifted", "unavailable", "not-needed", "not-applicable"]),
  /** Build of the coordinate as submitted. */
  fromAssembly: z.enum(["GRCh37", "GRCh38"]),
  /** Build the annotation actually ran against. */
  toAssembly: z.enum(["GRCh37", "GRCh38"]),
  /** Hyphen form (`chrom-pos-ref-alt`) in `fromAssembly`, when the notation carried one. */
  fromCoordinates: z.string().optional(),
  /** Hyphen form in `toAssembly`; present only when `status === "lifted"`. */
  toCoordinates: z.string().optional(),
  /** Always true on a recorded lift — a failed round-trip produces no coordinates at all. */
  reverseVerified: z.boolean().optional(),
  /**
   * Whether the SUBMITTED build was actually stated (inline annotation, or a RefSeq accession that
   * names its own reference sequence) rather than defaulted to GRCh38.
   *
   * Present because the record is read as EVIDENCE: without it, a bare `chr1:g.…` reports
   * `fromAssembly: "GRCh38"` — a build nobody stated, presented as established. Absent on records
   * the analysis route derives from a caller-supplied pair, where "declared" cannot be known; a
   * consumer must then treat the build as caller-stated rather than established.
   */
  buildDeclared: z.boolean().optional(),
  /**
   * WHY no lift was used, as a code a caller can branch on — the prose `reason` beside it is for
   * human eyes.
   *
   * The distinction that matters is retryable versus definitive. `map-unavailable` and
   * `budget-exceeded` are worth another attempt (the assembly map was not reachable, or our own
   * deadline stopped it); `no-mapping`, `ambiguous-mapping` and `contig-changed` describe the
   * coordinate's position in the reference — `ambiguous-mapping` covers every non-unique answer the map
   * can give (several mappings, a strand flip, a range expansion), so it does NOT mean "mapped more
   * than once"; `reference-discontinuity` says the two assemblies disagree at that base, which no
   * number of retries will change; and `no-genomic-locus` / `unsupported-contig` say nothing was
   * liftable in the first place (`no-genomic-locus` is cDNA or protein notation — in scope for this
   * platform, and simply carrying no genomic position to lift).
   */
  reasonCode: z
    .enum([
      "no-mapping",
      "ambiguous-mapping",
      "contig-changed",
      "round-trip-failed",
      "reference-discontinuity",
      "map-unavailable",
      "budget-exceeded",
      "invalid-coordinate",
      "no-genomic-locus",
      "unsupported-contig",
    ])
    .optional(),
  /** Why no lift was used, in one line, when `status` is not `"lifted"`. */
  reason: z.string().optional(),
});

export type CoordinateLiftRecord = z.infer<typeof coordinateLiftSchema>;

/** The lift-failure codes that are worth another attempt, for callers that advise one. */
export const RETRYABLE_LIFT_REASONS: readonly CoordinateLiftRecord["reasonCode"][] = [
  "map-unavailable",
  "budget-exceeded",
];

/** True when a refused lift may succeed later (an outage or our own deadline, not a reference fact). */
export function isRetryableLiftRefusal(record: CoordinateLiftRecord | null | undefined): boolean {
  if (!record || record.status !== "unavailable") return false;
  return record.reasonCode !== undefined && RETRYABLE_LIFT_REASONS.includes(record.reasonCode);
}

/**
 * True when a stored analysis result was built against a NON-CANONICAL reference and is therefore
 * worth re-running rather than serving.
 *
 * WHY A CACHE GUARD NEEDS THIS. The client bundle cache is keyed on protein notation
 * (`NAE1_p.asp116gly`), deliberately build-free — the substitution is the same whichever build the
 * coordinates came from. Its embedded analysis result is NOT build-free, because the server assembles
 * it from coordinate-consuming sources. So a bundle written when a GRCh37 coordinate could not be
 * lifted is restored for every later spelling of the variant, showing a coordinate chip, a target
 * build and a population verdict from the older reference: observed in production as "PM2 withheld —
 * this coordinate's build is not one gnomAD r4 serves" for a variant that scores PM2 on a fresh run.
 *
 * The server already refuses to PERSIST this state (`vep-orchestrator`: `shouldCache` is false when
 * `gnomadVariantAssembly === "GRCh37"`); this is the matching rule for the client cache, which had
 * none — the asymmetry was the defect.
 *
 * RETRYABLE VERSUS DEFINITIVE, again: a lift refused for a reason another attempt could change (an
 * unanswered map, our own deadline, or a record written before `reasonCode` existed, where the cause
 * is unknown) is worth re-attempting. A reference discontinuity is a fact about the coordinate, so
 * serving its bundle is right and re-running would spend a ladder to hear the same answer.
 */
export function isBuildDegradedResult(
  result:
    | {
        coordinateLift?: CoordinateLiftRecord | null;
        metadata?: { gene?: string; variant?: string; populationPolicyVersion?: number } | null;
        aouFrequency?: unknown;
        conservationData?: { aouFrequency?: unknown } | null;
        gnomadFrequency?: { dataset?: string | null } | null;
        predictorData?: {
          gnomadVariantAssembly?: GenomeAssembly | null;
          gnomadVariantId?: string | null;
          caddPhred?: number | null;
          source?: string;
          locusResolution?: LocusResolution | null;
        } | null;
      }
    | null
    | undefined
): boolean {
  if (!result) return false;

  // PR #23 could accept a single database-listed allele after an ambiguous protein lookup.
  // Migrate every old fallback bundle once, including a seemingly canonical one. Healthy VEP
  // results keep their existing caches; current definitive input requirements remain cacheable.
  const trail = result.predictorData?.locusResolution;
  if (trail?.route === "fallback" && trail.policyVersion !== LOCUS_POLICY_VERSION) return true;
  if (!trail && /fallback/i.test(result.predictorData?.source ?? "")) return true;

  // Protein-only VEP successes written before this policy could themselves select an arbitrary
  // allele. Coordinate-route results retain the user's exact verified allele instead.
  if (trail?.route !== "vep-coordinate" &&
      isIntrinsicallyAmbiguousProteinChange(result.metadata?.variant ?? "", result.metadata?.gene) &&
      (result.predictorData?.gnomadVariantId || result.predictorData?.caddPhred != null)) return true;

  // Old local population rows were selected by protein notation even on otherwise healthy VEP
  // runs. Refresh those outer bundles once; retain healthy remote gnomAD/predictor caches.
  const hadUnboundPopulationProducer = result.aouFrequency != null ||
    result.conservationData?.aouFrequency != null || result.gnomadFrequency?.dataset === "gnomad_r4_local";
  if (hadUnboundPopulationProducer && result.metadata?.populationPolicyVersion !== LOCUS_POLICY_VERSION) return true;

  /**
   * A FALLBACK locus is degraded whatever the intake lift record says, and is checked first.
   *
   * A protein-notation run carries a `not-needed` lift record (the analysis route defaults the build
   * to GRCh38), and that record used to short-circuit to "settled" below — so a run whose GRCh38
   * lookup failed and fell back to an hg19 locus was cached as a finished analysis and restored on
   * every later Recents click, withholding population evidence the variant does have (NAE1
   * p.Asp116Gly). The intake record describes what the user SUBMITTED; this describes what the
   * predictor FOUND, and only the second decides whether the evidence is complete.
   */
  if (isFallbackLocus(result)) return isRetryableFallbackLocus(result);

  const lift = result.coordinateLift;
  if (lift?.status === "unavailable") {
    return lift.reasonCode === undefined || isRetryableLiftRefusal(lift);
  }
  // A lift record of any other status settles the build question: lifted (canonical), not-needed
  // (already canonical) or not-applicable (cDNA/protein — no genomic build involved).
  if (lift) return false;

  /**
   * No trail at all: a payload written before the lift record existed. The only build signal left is
   * the assembly the frequency source was queried with, and a non-canonical value is exactly the state
   * the predictor cache itself refuses to persist.
   */
  const queriedAssembly = result.predictorData?.gnomadVariantAssembly;
  return Boolean(queriedAssembly) && queriedAssembly !== CANONICAL_ASSEMBLY;
}

/**
 * The build decision as the ANALYSIS route can establish it — derived, never accepted from the
 * caller.
 *
 * WHY IT EXISTS
 * -------------
 * The translate route knows things the analysis route cannot: whether a lift was ATTEMPTED, whether
 * its round-trip passed, and why it failed. So the translate response carries the authoritative
 * record. The analysis route is a different request, fed by a client, and accepting a
 * `coordinateLift` object from it would turn a disclosure back into client-assertable decoration —
 * anyone could post `{status:"lifted", reverseVerified:true}` and a rail would print "verified".
 *
 * What the caller CAN supply are facts: the submitted coordinate with its build, and the canonical
 * locus the translation step handed it. This function writes the interpretation of those facts, and
 * the pair is bound downstream by the coordinate-first predictor query (contig/position/REF echo,
 * gene, and substitution — `vep-orchestrator`), so a fabricated canonical locus cannot survive it.
 * Statuses the analysis route cannot observe are therefore not invented: it reports `lifted` for a
 * complete pair, `not-needed` for a canonical submitted build, and `unavailable` for a non-canonical
 * one that arrived without a canonical pair.
 */
export function deriveCoordinateLift(params: {
  submittedAssembly?: GenomeAssembly | null;
  submittedCoordinates?: string | null;
  resolvedAssembly?: GenomeAssembly | null;
  liftedGenomicCoordinates?: string | null;
}): CoordinateLiftRecord | undefined {
  const submitted = params.submittedAssembly ?? null;
  if (!submitted) return undefined;

  const parsedLifted = params.liftedGenomicCoordinates
    ? parseGenomicCoordinateString(params.liftedGenomicCoordinates)
    : null;
  const toCoordinates = parsedLifted
    ? `${parsedLifted.chrom}-${parsedLifted.pos}-${parsedLifted.ref}-${parsedLifted.alt}`
    : undefined;
  const fromCoordinates = params.submittedCoordinates ?? undefined;

  if (parsedLifted && params.resolvedAssembly) {
    return {
      status: "lifted",
      fromAssembly: submitted,
      toAssembly: params.resolvedAssembly,
      ...(fromCoordinates ? { fromCoordinates } : {}),
      toCoordinates,
      reverseVerified: true,
    };
  }

  if (submitted !== CANONICAL_ASSEMBLY) {
    return {
      status: "unavailable",
      fromAssembly: submitted,
      toAssembly: submitted,
      ...(fromCoordinates ? { fromCoordinates } : {}),
      /**
       * NO `reasonCode`, deliberately. This route never attempted a lift, so it cannot know whether
       * one would have been refused for a retryable reason or for a fact about the reference — and a
       * code invented here would be the one field a caller branches on. Absent reads as "not
       * established", which is true and is the conservative answer for `isRetryableLiftRefusal`.
       */
      reason:
        `the coordinate was not verified on the ${CANONICAL_ASSEMBLY} reference, so it was ` +
        `annotated on the ${submitted} reference, whose annotation release predates MANE Select`,
    };
  }

  return {
    status: "not-needed",
    fromAssembly: submitted,
    toAssembly: submitted,
    ...(fromCoordinates ? { fromCoordinates } : {}),
  };
}
