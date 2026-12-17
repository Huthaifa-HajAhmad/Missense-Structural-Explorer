/**
 * translation/types.ts — Shared contracts for genomic/cDNA coordinate resolution.
 *
 * WHY THIS SHAPE
 * --------------
 * The `/translate-variant` route historically consumed the Ensembl VEP response shape
 * (`transcript_consequences[]`). When a second provider was added to survive VEP outages,
 * the safest possible design was to map that provider INTO the same shape rather than
 * teach the route two formats. The route's transcript-selection, missense gating and
 * response assembly therefore remain byte-for-byte unchanged regardless of which
 * provider answered.
 *
 * NOTE: `ResolvedConsequence` is deliberately provider-neutral. It carries `provider`
 * for auditability but is otherwise identical in structure to a VEP consequence payload.
 */

import type { MissingAnnotation } from "../../../src/shared/contracts.ts";
import type { GenomeAssembly } from "../../../src/shared/variantNotation.ts";
import type { NumberingVerdict } from "./isoform-numbering.ts";

/** Identifier of a coordinate-resolution provider. */
export type TranslationProvider = "local-dbnsfp" | "protvar" | "ensembl-vep" | "variant-validator";

/** Human-facing provider labels used in responses and telemetry. */
export const TRANSLATION_PROVIDER_LABELS: Record<TranslationProvider, string> = {
  "local-dbnsfp": "Local dbNSFP (MANE Select)",
  protvar: "EMBL-EBI ProtVar (ebi.ac.uk)",
  "ensembl-vep": "Ensembl VEP (rest.ensembl.org)",
  "variant-validator": "VariantValidator (rest.variantvalidator.org)",
};

/**
 * A single transcript consequence. Mirrors the subset of Ensembl VEP's
 * `transcript_consequences` entries that this pipeline actually consumes.
 */
export interface ResolvedTranscriptConsequence {
  transcript_id?: string;
  /** VEP sends this as 1/0, true/false, or occasionally the string form. */
  canonical?: number | boolean | string;
  mane_select?: unknown;
  mane_plus_clinical?: unknown;
  hgvsp?: string;
  /**
   * Protein accession whose residue numbering `hgvsp` follows, when the provider states one
   * (VariantValidator reports `NP_…` inside the predicted consequence). Providers that report no
   * UniProt accession still give us this, so an unverifiable numbering can at least name itself.
   */
  numbering_protein_id?: string;
  /**
   * Transcript-level HGVS (VEP returns it with `hgvs=1`). It exists for many
   * non-protein-changing consequences (intronic, UTR) where `hgvsp` cannot, and is
   * the single most useful identifier to show a clinician when no HGVSp is possible.
   */
  hgvsc?: string;
  /**
   * Wild-type/mutant single-letter amino acids for this consequence (VEP `amino_acids`,
   * e.g. `"K/N"`). Used to prove that two consequences describe the SAME substitution when
   * reconciling protein numbering across isoforms.
   */
  amino_acids?: string;
  /**
   * UniProt isoform identifiers this consequence's protein numbering belongs to
   * (VEP `uniprot_isoform`, e.g. `["Q9Y305-4"]`).
   *
   * Typed as either shape because VEP has been observed sending a bare string, and rejecting it
   * discarded the whole payload — silently degrading a resolution to the metadata-free fallback
   * provider. Consumers must normalise with `normalizeIsoformIds`.
   *
   * CRITICAL: `hgvsp` is numbered on the SELECTED TRANSCRIPT's protein product, while
   * `swissprot` names the CANONICAL accession. When a MANE Select transcript maps to a
   * non-canonical isoform these disagree — see `isoform-numbering.ts`. Never pair an
   * un-reconciled `hgvsp` with a canonical accession downstream.
   */
  uniprot_isoform?: string[] | string;
  gene_symbol?: string;
  consequence_terms?: string[];
  swissprot?: string[];
}

/**
 * A transcript consequence that DOES describe a protein change.
 *
 * The missense pipeline can only proceed from a consequence carrying an `hgvsp`; encoding that
 * as a type (rather than re-checking `hgvsp` at every read site) keeps the guarantee intact
 * across reassignment — which is exactly where a plain optional field silently widened back to
 * `string | undefined` and defeated the route's earlier nil-check.
 */
export type ProteinAlteringConsequence = ResolvedTranscriptConsequence & { hgvsp: string };

/** Provider-neutral resolution result for one coordinate query. */
export interface ResolvedConsequence {
  provider: TranslationProvider;
  seq_region_name?: string;
  start?: number;
  allele_string?: string;
  strand?: number;
  transcript_consequences: ResolvedTranscriptConsequence[];
  /**
   * Set when the provider's gene symbol for the resolved gene was a RETIRED one that UniProt lists
   * as a synonym, and the payload's symbols were therefore refreshed to the current HGNC symbol.
   *
   * Ensembl's GRCh37 archive answers with a pre-rename symbol (`CPSF3L` for `INTS11`), and that
   * symbol is what every gene-keyed lookup downstream (gnomAD, ClinVar, STRING, literature) would
   * receive. The rename is recorded rather than silent, and it lives ON THE PAYLOAD because the
   * payload is what the cache stores — a note held beside it would vanish on a cache hit.
   */
  geneSymbolUpdated?: { from: string; to: string };
  /**
   * The provider resolved the notation on the transcript VERSION it names, and a newer version of
   * that transcript exists (VariantValidator: "A more recent version of the selected reference
   * sequence NM_004333.4 is available … (NM_004333.6)").
   *
   * The resolution is correct — it used the stated version's own sequence — but the reader should
   * know the version is not current. Kept on the payload, like `geneSymbolUpdated`, so it survives
   * a cache hit.
   */
  transcriptVersionNote?: string;
}

/** Why a resolution attempt failed, so the route can pick an honest HTTP status. */
export type ResolutionFailureKind =
  /** Every provider was unreachable / rate-limited / circuit-broken. */
  | "upstream_unavailable"
  /** Providers answered, but none mapped the coordinate to a transcript consequence. */
  | "not_found"
  /** Provider answered with a structurally unusable payload. */
  | "invalid_response"
  /**
   * The provider answered HTTP 429 (or a rate-limit-shaped refusal).
   *
   * Distinct from `upstream_unavailable` on purpose: an outage is not something we cause or can fix by
   * retrying, whereas a rate limit is a statement about OUR request rate — and the message must not
   * send the reader looking for a provider outage that does not exist.
   */
  | "rate_limited"
  /**
   * The provider answered that the submitted REF allele does not match its own reference sequence
   * at that position.
   *
   * This is NOT `invalid_response`: the provider is healthy and its answer is usable — it is the
   * COORDINATE that disagrees with the reference it was read against. The overwhelmingly common
   * cause is a build mismatch (an hg19 locus read against GRCh38, or the reverse), which is why the
   * route can attach the alternative-build spelling as `details.buildHint` and the UI can offer it
   * as one click. Reporting it as an unusable response told the reader to wait a minute and retry —
   * advice that could never work, because nothing about the coordinate would change.
   */
  | "reference_mismatch";

/** One provider's attempt, retained for diagnostics and response metadata. */
export interface ProviderAttempt {
  provider: TranslationProvider;
  ok: boolean;
  durationMs: number;
  /** Populated when `ok === false`. */
  reason?: string;
  failureKind?: ResolutionFailureKind;
}

/** Successful resolution outcome, including which provider answered and what else was tried. */
export interface ResolutionOutcome {
  consequence: ResolvedConsequence;
  assembly: GenomeAssembly;
  /** Providers attempted before one succeeded (the successful provider is last). */
  attempts: ProviderAttempt[];
  /** True when the primary provider failed and a fallback answered. */
  usedFallback: boolean;
  /** True when the mapping was served from cache, so no provider was contacted. */
  cacheHit: boolean;
  /**
   * True when at least one transcript consequence reports a protein change.
   *
   * The ladder requires this of EVERY rung: a provider that maps a coordinate only to
   * intronic/UTR consequences has not answered the question this platform asks, and another
   * provider's annotation release may well number it. When no rung reports a protein change
   * the payload is still returned (`consequence` carries the most informative consequences)
   * so the caller can explain WHY — instead of a bare "not found".
   */
  proteinChangeFound: boolean;
  /** What the answering provider does not report; absent when it reports everything. */
  missingAnnotations?: MissingAnnotation[];
  /**
   * Protein-numbering verdict for the returned consequence (see `isoform-numbering.ts`).
   * Present only when `proteinChangeFound` is true. Callers MUST refuse
   * `status === "unsupported"` and must disclose `status === "unverified"`.
   */
  numbering?: NumberingVerdict;
}

/**
 * Per-provider transport overrides supplied by the ladder.
 *
 * `timeoutMs` is the window the ladder has actually granted this provider, so the provider's
 * own attempt timeout fires BEFORE the window does. Previously the window (a share of the
 * ladder budget) could be shorter than the provider's configured tolerance, which killed
 * answers the provider considered valid and mislabelled them as unreachable.
 */
export interface ResolutionProviderOptions {
  timeoutMs?: number;
  /**
   * True when `timeoutMs` is OUR cap (the ladder's share of the budget) rather than the provider's
   * configured tolerance.
   *
   * A timeout we imposed says nothing about the provider's health, so transport layers must not
   * count it against the shared circuit breaker — otherwise a slow-but-healthy provider is ejected
   * for the cooldown by our own scheduling.
   */
  cappedByCaller?: boolean;
  /**
   * Absolute instant (epoch ms) by which the caller needs an answer.
   *
   * The transport uses it to stop starting attempts and retries that cannot finish in time, and to
   * size each attempt to the time actually left. Without it a retry that had no chance consumed the
   * caller's window, and the provider was then reported as "unreachable" even though it had answered.
   */
  deadlineAt?: number;
}

/**
 * Refusal texts that mean "your REF allele is not the reference base at that position".
 *
 * WHY A TEXT MATCH IS UNAVOIDABLE HERE
 * -----------------------------------
 * Neither provider gives this its own status: Ensembl VEP answers a coordinate whose REF disagrees
 * with its reference with a 4xx carrying the sentence (observed as "Reference allele … does not
 * match …"), and VariantValidator raises `ReferenceMismatchError` in the same channel as its other
 * validation refusals. Without reading the body, that refusal is indistinguishable from a provider
 * returning junk — which is how a build mismatch came to be reported as "providers are degraded,
 * retry in a minute", advice that can never work.
 *
 * Deliberately narrow: every pattern requires the word "reference" AND a mismatch sense in the same
 * short span, so a generic validation error ("invalid region", "unknown chromosome") is NOT
 * reclassified as a mismatch.
 *
 * THE DOT-BOUNDED SPANS ARE LOAD-BEARING — do not "simplify" them to `[\s\S]{0,N}`. VariantValidator
 * attaches a warning to perfectly good answers whose text is "The given reference sequence
 * (NC_012920.1) does not match the DNA type (g)…", and the accession's full stop is the only thing
 * keeping the first pattern from reading "reference sequence … does not match" across it. Widening the
 * span reclassifies a resolvable mitochondrial variant as a build mismatch. (Pinned by a test.)
 */
const REFERENCE_MISMATCH_PATTERNS: readonly RegExp[] = [
  // Ensembl VEP, verbatim (HTTP 400): "Reference allele extracted from chrX:23723975-23723975 (A)
  // does not match reference allele given by HGVS notation chrX:g.23723975C>A (C)".
  // `do`/`did` travel with `does`: a reworded refusal ("Submitted ref/alt do not match the reference
  // genome") is the same finding, and missing it returns the reader to the pre-fix advice.
  /reference\s+(allele|base|sequence)[^.]{0,120}?\b(does|do|did)\s?n[o']?t\b[^.]{0,40}?\b(match|agree|correspond)/i,
  // VariantValidator, verbatim: "ReferenceMismatchError: NC_000023.11:g.23723975C>A: Variant reference
  // (C) does not agree with reference sequence (A)" — the substance without the class name, so a
  // reworded or renamed refusal is still recognised.
  /\b(does|do|did)\s?n[o']?t\s+(match|agree|correspond)\b[^.]{0,60}?\breference\b/i,
  /\breference\b[^.]{0,40}?\b(does|do|did)\s?n[o']?t\s+(match|agree|correspond)\b/i,
  /\b(differs?|differed)\s+from\b[^.]{0,40}?\breference\b/i,
  /\b(not|is\s?n[o']?t|are\s?n[o']?t)\s+(present|found)\s+in\b[^.]{0,40}?\breference\b/i,
  /\bwrong\s+(reference|ref)\s+(base|allele)\b/i,
  /reference[_\s-]*mismatch/i,
  // `mismatch(es)?`, NOT `mismatches?`: the singular verb form carries no "e", so the latter matched
  // only "mismatches"/"mismatche" and silently missed "ref allele mismatch against reference".
  /\bmismatch(es)?\b[^.]{0,40}\breference\b/i,
  /\breference\b[^.]{0,40}\bmismatch(es)?\b/i,
  /not\s+the\s+reference\s+(allele|base)/i,
  /(reference|ref)\s+(allele|base)[^.]{0,40}?\b(incorrect|invalid|wrong)\b/i,
];

/** True when a provider's refusal text says the submitted allele disagrees with the reference. */
export function isReferenceMismatchMessage(text: unknown): boolean {
  if (typeof text !== "string" || text.length === 0) return false;
  return REFERENCE_MISMATCH_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Error raised when no provider could resolve a coordinate. Carries a machine-readable
 * `kind` so the HTTP layer can return 503 / 404 / 502 honestly instead of a blanket 500.
 */
export class CoordinateResolutionError extends Error {
  public readonly kind: ResolutionFailureKind;
  public readonly attempts: ProviderAttempt[];

  constructor(kind: ResolutionFailureKind, message: string, attempts: ProviderAttempt[] = []) {
    super(message);
    this.name = "CoordinateResolutionError";
    this.kind = kind;
    this.attempts = attempts;
  }
}

/**
 * Maps a resolution failure onto its HTTP status and error code.
 *
 * An upstream outage (503) is deliberately distinct from an internal error: the client can
 * retry a 503, whereas a 500 implies a bug. Kept as a pure function so the mapping is
 * unit-testable without touching the network.
 */
export function resolutionFailureToHttp(kind: ResolutionFailureKind): { status: number; code: string } {
  if (kind === "not_found") return { status: 404, code: "NOT_FOUND" };
  /**
   * 422, not 502: the request is well-formed and the providers answered — the coordinate's alleles
   * cannot be confirmed against the reference sequence it was read on, which is a statement about
   * the REQUEST. A 502 would invite a retry that cannot succeed and would hide the remedy (state
   * the other build) behind "the providers are degraded".
   */
  if (kind === "reference_mismatch") {
    return { status: 422, code: "COORDINATE_REFERENCE_MISMATCH" };
  }
  if (kind === "invalid_response") return { status: 502, code: "TRANSLATION_FAILED" };
  // A rate limit is temporary and the caller should back off, exactly like an outage — 503 with a
  // cooldown, so the client stops retrying the whole ladder.
  return { status: 503, code: "TRANSLATION_UNAVAILABLE" };
}

/**
 * User-facing explanation for a total resolution failure. Names the cause and tells the
 * clinician exactly what to do next, because the rest of the pipeline works from
 * protein-level notation alone.
 *
 * DELIBERATELY FREE OF INTERNAL DETAIL: raw provider reasons are NOT embedded here. Two
 * reasons: (a) `sendError` sanitizes every status >= 500 message, and a reason such as
 * "fetch failed" would trip that rewriter and silently replace this guidance with a generic
 * string; (b) provider jargon is noise for a clinician. The machine-readable trail is
 * returned in the response `details.attempts` instead.
 */
export function buildResolutionUnavailableMessage(
  kind: ResolutionFailureKind,
  attempts: ProviderAttempt[] = []
): string {
  if (kind === "not_found") {
    return (
      "No transcript consequence was found for this coordinate in any reference provider. " +
      "Verify the chromosome, position, alleles and genome build — or the coordinate may lie " +
      "outside the coding sequence of any transcript, in which case no protein variant (HGVSp) " +
      "exists and a missense analysis is not possible."
    );
  }
  if (kind === "reference_mismatch") {
    /**
     * The one failure whose remedy is a DIFFERENT COORDINATE, not another attempt.
     *
     * Written to be actionable without the `buildHint` field (an agent reading only the message still
     * learns what to change), and worded so that both causes are named: the coordinate may be stated
     * in another build, or its alleles may be mistyped. No provider name appears — which provider
     * refused is `details.attempts`.
     */
    return (
      "The reference allele does not match the reference sequence at that position on the genome " +
      "build the coordinate was read against, so no transcript consequence can be derived. The usual " +
      "cause is a genome-build mismatch: the same locus has a different reference base in GRCh37 and " +
      "GRCh38, so a coordinate from the other build looks exactly like this. State the build — for " +
      'example "Chr1(GRCh37):g.1256452C>A" — and it will be verified on the canonical build first, ' +
      "then annotated on whichever build it could be verified against. Check the REF/ALT alleles and " +
      "the position too: a mistyped allele reads the same way."
    );
  }
  if (kind === "invalid_response") {
    /**
     * Names the wrong-build case, because it is the common cause of an unusable answer and the
     * remedies are opposite: a degraded provider is fixed by retrying, whereas a coordinate whose
     * alleles do not match the reference sequence is fixed by stating its build. Ensembl answers a
     * build mismatch with a 4xx "reference allele … does not match", which this taxonomy reports
     * here — so without this sentence a user who pasted an hg19 coordinate was told to wait a
     * minute and try again, forever.
     */
    return (
      "Coordinate translation providers returned unusable responses (they are degraded right now). " +
      "A coordinate whose alleles do not match the reference sequence for the stated genome build " +
      "also reads this way: if the coordinate came from another build, annotate it — for example " +
      '"Chr1(GRCh37):g.1256452C>A" — and it will be verified on the canonical build first, then ' +
      "annotated on whichever build it could be verified against. " +
      "Otherwise retry in a minute, or enter the protein-level substitution directly (for example " +
      "p.Glu433Lys) to run the analysis without coordinate translation."
    );
  }
  if (kind === "rate_limited") {
    return (
      "The reference services are rate-limiting this deployment right now, or the server is pacing " +
      "the team's calls to them, so coordinate translation is paused rather than retried immediately. " +
      "Wait a minute and try again, or enter " +
      "the protein-level substitution directly (for example p.Glu433Lys) to run the analysis without " +
      "coordinate translation."
    );
  }
  /**
   * Distinguish "too slow to answer" from "unreachable".
   *
   * Measured in production: Ensembl VEP was REACHABLE and serving, but taking 20-34s per query, so
   * every rung exhausted its window. The old wording told the user (and the operator reading the
   * developer console) that all providers were unreachable, which points at the wrong problem and at
   * the wrong remedy — a slow service recovers by retrying, an unreachable one does not.
   *
   * Classified by INVERSION: only a reason that looks like a transport failure counts as
   * unreachability, and everything else (windows, budgets, deadlines, timeouts, unusable answers) is
   * reported as slowness. The first version looked for slowness keywords, so a new reason string that
   * merely mentioned the caller's deadline silently fell back to accusing the provider of being down —
   * the failure mode this message exists to prevent.
   */
  const transportFailure =
    /fetch failed|enotfound|econnrefused|econnreset|ehostunreach|enetunreach|network|dns|getaddrinfo|socket|tls|ssl|certificate/i;
  const unreachableOnly =
    attempts.length > 0 && attempts.every((attempt) => transportFailure.test(String(attempt.reason ?? "")));

  /**
   * Every rung skipped by our own circuit breaker.
   *
   * This is the state a user reaches after a provider has refused us repeatedly, and it is neither an
   * outage nor mere slowness: we are deliberately not asking. Saying so is what stops an operator from
   * hunting for a provider problem while the actual remedy is to wait out the cooldown.
   */
  const breakerOnly =
    attempts.length > 0 &&
    attempts.every((attempt) => /circuit breaker/i.test(String(attempt.reason ?? "")));
  if (breakerOnly) {
    return (
      "Coordinate translation is paused: the reference providers refused recent requests, so this " +
      "deployment is backing off for their cooldown. Wait a minute and try again, or enter the " +
      "protein-level substitution directly (for example p.Glu433Lys) to run the analysis without " +
      "coordinate translation."
    );
  }
  if (!unreachableOnly) {
    return (
      "Coordinate translation is temporarily unavailable: the reference providers did not answer " +
      "within the time allowed (they are responding too slowly right now, not necessarily down). " +
      "Retry in a minute, or enter the protein-level substitution directly (for example " +
      "p.Glu433Lys) to run the analysis without coordinate translation."
    );
  }
  return (
    "Coordinate translation is temporarily unavailable because the reference providers could not be " +
    "reached. Retry in a minute, or enter the protein-level substitution directly (for example " +
    "p.Glu433Lys) to run the analysis without coordinate translation."
  );
}
