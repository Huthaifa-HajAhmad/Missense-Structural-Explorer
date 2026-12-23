import { z } from "zod";
import { verifiedLiteratureAliasSchema } from "./literature.ts";
import { numberingRemapSchema, coordinateLiftSchema } from "./coordinateLift.ts";

// ============================================================================
// 4. Translate Variant & Resolve Gene Contracts
// ============================================================================
export const translateVariantRequestSchema = z.object({
  variant: z.string()
});

/** POST /numbering-proof: the analysis route's numbering check for a typed protein notation, run at intake. */
export const numberingProofResponseSchema = z.object({
  gene: z.string(),
  variant: z.string(),
  uniprotId: z.string(),
  /** How the residue's numbering was proven (`ResidueProof` in `verifiedResidue.ts`). */
  residueProof: z.enum(["genomic", "declared-protein", "canonical-vs-mane", "user-confirmed", "unverified"]),
  /** Signed proof, sent back unchanged with every request of the run; absent when unverified. */
  numberingProof: z.string().max(1024).optional()
});

export type NumberingProofResponse = z.infer<typeof numberingProofResponseSchema>;

/** An annotation the provider that answered a translation does not report. */
const missingAnnotationSchema = z.enum(["hgvsc", "splice_consequence"]);

export type MissingAnnotation = z.infer<typeof missingAnnotationSchema>;

export const translateVariantResponseSchema = z.object({
  literatureAliases: z.array(verifiedLiteratureAliasSchema).optional(),
  gene: z.string(),
  variant: z.string(),
  uniprotId: z.string(),
  /**
   * Present when the provider named the resolved gene with a RETIRED symbol that UniProt lists as a
   * synonym of this entry, so `gene` is the current HGNC symbol instead (Ensembl's GRCh37 archive
   * answers `CPSF3L` for `INTS11`). Records the swap rather than hiding it.
   */
  geneSymbolUpdated: z.object({ from: z.string(), to: z.string() }).optional(),
  transcriptId: z.string().optional(),
  isManeSelect: z.boolean().optional(),
  isManePlusClinical: z.boolean().optional(),
  /**
   * ENSEMBL canonical (VEP's `canonical` flag), NOT "numbered on the canonical UniProt isoform".
   * A MANE Select transcript is routinely the Ensembl canonical one while being numbered on a
   * different UniProt isoform, so this flag must never be read as a statement about numbering —
   * `numberingBasis`/`numberingVerified` are the fields that answer that.
   */
  isCanonical: z.boolean().optional(),
  maneRefSeqId: z.string().optional(),
  transcriptWarning: z.string().optional(),
  /** UniProt isoform the returned `variant` is numbered on (normally the canonical isoform). */
  uniprotIsoform: z.string().optional(),
  /**
   * Protein accession the numbering follows when the provider named no UniProt isoform
   * (VariantValidator reports `NP_…`). Present so an `unverified` basis is still checkable.
   */
  numberingProteinId: z.string().optional(),
  /**
   * How the numbering basis was established: `canonical` (verified against the canonical
   * accession), `remapped` (renumbered onto it), or `unverified` (the provider stated no basis,
   * so residue numbers may not match the canonical sequence). `unsupported` is never returned
   * with 200 — it is a 422 `ISOFORM_NUMBERING_MISMATCH`.
   */
  numberingBasis: z.enum(["canonical", "remapped", "unverified"]).optional(),
  /** False only for `unverified`; mirrored as a boolean so callers can gate on it directly. */
  numberingVerified: z.boolean().optional(),
  numberingUnverifiedReason: z.string().optional(),
  /**
   * Signed proof of how the residue was numbered (server-made, opaque to the browser). Sent back unchanged
   * as `numberingProof` with every analysis request; absent when the numbering is unverified.
   */
  numberingProof: z.string().max(1024).optional(),
  /**
   * Present when the MANE-resolved notation was renumbered onto the canonical UniProt
   * isoform, because the upstream structural pipeline (AlphaFold DB / PDB) models only
   * canonical sequences. Records both notations so a report can state what changed.
   */
  numberingRemap: numberingRemapSchema.optional(),
  genomicCoordinates: z.string().nullable().optional(),
  /**
   * Genome build the SUBMITTED coordinate is expressed in — the caller's own spelling, from an
   * inline `(GRCh38)`/`(hg19)` annotation or a RefSeq chromosome accession.
   *
   * NOT the build the annotation ran against: that is `resolvedAssembly`. The two differ exactly
   * when a GRCh37 coordinate was verified onto the canonical build first.
   *
   * Nullable to match `TranscriptMetadata` and the analysis-result schema: the three layers must
   * permit the same shapes, or a `null` one layer allows is a hard client parse failure in another.
   */
  assembly: z.enum(["GRCh37", "GRCh38"]).nullable().optional(),
  /**
   * Build the returned `variant`/`uniprotId` were ANNOTATED on. Equals `assembly` unless the
   * submitted coordinate was verified onto the canonical build first (see `coordinateLift`), in
   * which case it is `"GRCh38"` while `assembly` still states what the user typed.
   *
   * Read this — not `assembly` — when asking "which reference release numbered this?".
   */
  resolvedAssembly: z.enum(["GRCh37", "GRCh38"]).nullable().optional(),
  /**
   * Canonical-build locus (`chrom-pos-ref-alt`) when a lift was verified. Present only alongside
   * `coordinateLift.status === "lifted"`, and equal in locus to `genomicCoordinates` after the
   * lift — `genomicCoordinates` stays the coordinate the CALLER submitted, with its build.
   */
  liftedGenomicCoordinates: z.string().nullable().optional(),
  /** How the build was decided for this coordinate. Absent for protein-only notation. */
  coordinateLift: coordinateLiftSchema.nullable().optional(),
  /** Canonical form of the submitted notation after normalization (annotation stripped). */
  notationNormalized: z.string().optional(),
  /**
   * Present when the submitted notation NAMED the variant rather than spelling it (an rsID, a
   * ClinVar VCV, or `GENE:c.…`) and was rewritten before resolution. `note` is display-ready.
   */
  /** The stated transcript version is not current (it was still the one resolved on). */
  transcriptVersionNote: z.string().optional(),
  inputResolution: z
    .object({
      method: z.enum(["dbsnp-rsid", "clinvar-vcv", "gene-canonical-transcript"]),
      submitted: z.string(),
      resolvedNotation: z.string(),
      note: z.string(),
    })
    .optional(),
  /**
   * Prose explanation of the build decision: an inline annotation was honoured (or overridden by a
   * RefSeq accession that states a different build), or the coordinate was verified onto the
   * canonical reference, or it could not be and was annotated on the older archive. API prose for
   * reports and clients; the machine-readable twin is `coordinateLift`.
   */
  assemblyNote: z.string().optional(),
  /**
   * Present when the answer came from a fast lookup (local dbNSFP or ProtVar): it has no cDNA name,
   * so no `literatureAliases`, and its consequence cannot say the change is near a splice site. A
   * later request for the same coordinate can be served with both, once Ensembl VEP has filled them in.
   */
  missingAnnotations: z.array(missingAnnotationSchema).optional(),
  /**
   * Which resolution provider answered, whether a fallback was used, and what else was
   * attempted. Offline-verifiable provenance for a clinical audit trail.
   */
  provenance: z
    .object({
      provider: z.string(),
      providerLabel: z.string(),
      usedFallback: z.boolean(),
      cacheHit: z.boolean(),
      attempts: z.array(
        z.object({
          provider: z.string(),
          ok: z.boolean(),
          durationMs: z.number(),
          reason: z.string().optional(),
          failureKind: z.string().optional()
        })
      )
    })
    .optional()
});

export const resolveGeneRequestSchema = z.object({
  gene: z.string()
});

export const resolveGeneResponseSchema = z.object({
  gene: z.string(),
  uniprotId: z.string()
});

export type TranslateVariantRequest = z.infer<typeof translateVariantRequestSchema>;

export type TranslateVariantResponse = z.infer<typeof translateVariantResponseSchema>;

export type ResolveGeneRequest = z.infer<typeof resolveGeneRequestSchema>;

export type ResolveGeneResponse = z.infer<typeof resolveGeneResponseSchema>;
