import { z } from "zod";
import { acmgCriteriaItemSchema } from "./acmg.ts";
import { literatureSummaryReceiptSchema } from "./literature.ts";
import { clinVarDataSchema } from "./clinvar.ts";
import { nullableFiniteNumber, finiteNumber } from "./numeric.ts";
import { runtimeTimingFields } from "./runtimeTiming.ts";
import { predictorDataSchema, aouLookupSchema } from "./predictor.ts";
import { conservationDataSchema } from "./conservation.ts";
import { landscapeResidueSchema, landscapeMetaSchema } from "./landscape.ts";
import { REGIONAL_STATUSES } from "../constraintSource.ts";
import { numberingRemapSchema, coordinateLiftSchema } from "./coordinateLift.ts";
import { gnomadFrequencyRecordSchema, gnomadCandidateReadingSchema } from "./gnomadRecords.ts";
import { esmcEvalResultSchema } from "./languageModels.ts";

export const analyzeVariantResponseSchema = z.object({
  analysis: z.string().nullable().optional(),
  isFallback: z.boolean().optional(),
  fallbackReason: z.string().optional(),
  fallbackMessage: z.string().optional(),
  fallbackRetryable: z.boolean().optional(),
  providerDetail: z.string().optional(),
  attemptedModels: z.array(z.string()).optional(),
  insights: z.object({
    biochemicalShift: z.string(),
    structuralImpact: z.string(),
    pathogenicity: z.string().optional(),
    plausibility: z.string().optional(),
    acmgCriteria: z.preprocess(
      (val) => val ?? [],
      z.array(acmgCriteriaItemSchema)
    ),
    acmgVerdict: z.string().optional(),
    /**
     * Inference provenance carried beside the prose.
     *
     * Declared so the schema matches what the route returns and `AnalyzeVariantResponse` — which is
     * inferred from this schema — does not disagree with the server about the payload's shape. That
     * drift is the reason the `metadata` block below carries its own note; here it is the smaller
     * half of the story.
     *
     * It is NOT the half that was losing the values. This route's response is validated at runtime by
     * `src/api/clinicalApi.ts` with `insights: z.any()`, so zod was never stripping these fields on
     * this path — the client reducer in `src/services/pipeline/narrativeService.ts` was, by naming
     * every field it kept. Recorded here because the first version of this comment blamed zod, and a
     * comment that names the wrong cause is worse than none: the next reader would have hardened the
     * schema and left the reducer alone.
     */
    model: z.string().optional(),
    source: z.enum(["ai_inference", "rule_based"]).optional(),
    literature: literatureSummaryReceiptSchema.optional(),
    partialEvidence: z.object({
      available: z.array(z.string()),
      unavailable: z.array(z.string())
    }).optional()
  }).nullable().optional(),
  ruleBasedInsights: z.object({
    plausibility: z.string(),
    acmgVerdict: z.string(),
    acmgCriteria: z.array(acmgCriteriaItemSchema),
    insilicoHasPvs1: z.boolean().optional(),
    partialEvidence: z.object({
      available: z.array(z.string()),
      unavailable: z.array(z.string())
    }).optional()
  }).nullable().optional(),
  clinvar: clinVarDataSchema.nullable().optional(),
  metadata: z.object({
    gene: z.string(),
    variant: z.string(),
    uniprotId: z.string(),
    residueIndex: nullableFiniteNumber,
    wildType: z.string(),
    mutant: z.string(),
    pdbId: z.string().nullable().optional(),
    pdbSource: z.string().nullable().optional(),
    sequence: z.string().nullable().optional(),
    ...runtimeTimingFields,
    serviceStatus: z.record(z.string(), z.string()).optional(),
    /** Version of exact-allele population binding; legacy local observations are refreshed once. */
    populationPolicyVersion: z.number().int().positive().optional()
  }).passthrough(),
  predictorData: predictorDataSchema.nullable().optional(),
  conservationData: conservationDataSchema.nullable().optional(),
  landscapeData: z.array(landscapeResidueSchema).nullable().optional(),
  landscapeMeta: landscapeMetaSchema.nullable().optional(),
  stringInteractions: z.array(z.object({
    partner: z.string(),
    score: finiteNumber
  })).nullable().optional(),
  disruptionPredictor: z.object({
    /** Why the site could not be read at all; absent when it was. */
    unavailableReason: z.string().optional(),
    plddt: z.number().nullable(),
    bFactor: z.number().nullable().optional(),
    bFactorKind: z.enum(["plddt", "temperature-factor", "unknown"]).optional(),
    burialStatus: z.enum(["core", "surface", "boundary"]).optional(),
    neighborCount: z.number().optional(),
    rsa: z.number().nullable().optional(),
    sasa: z.number().nullable().optional(),
    /** The structure the reading came from, e.g. "AlphaFold model" or "PDB 1ABC". */
    structureLabel: z.string().optional(),
    /** Why accessibility was not measured, when the SASA step failed. */
    sasaUnavailableReason: z.string().optional()
  }).optional(),
  uniprotFeatures: z.object({
    features: z.array(z.object({
      type: z.string(),
      description: z.string(),
      start: z.number(),
      end: z.number(),
      interproId: z.string().optional(),
      evidence: z.array(z.object({ code: z.string(), source: z.string().optional(), id: z.string().optional() })).optional(),
      change: z.object({ from: z.string(), to: z.array(z.string()) }).optional()
    })),
    geneName: z.string().optional(),
    subunitComment: z.string().nullable().optional(),
    isMultimer: z.boolean().optional(),
    sequenceLength: z.number().optional(),
    interactionPartners: z.array(z.object({
      accession: z.string(),
      gene: z.string().nullable(),
      experiments: z.number().nullable()
    })).optional(),
    reviewed: z.boolean().optional(),
    entryVersion: z.number().nullable().optional(),
    lastAnnotationUpdate: z.string().nullable().optional(),
    secondaryStructure: z.array(z.object({
      kind: z.enum(["helix", "strand", "turn"]),
      start: z.number(),
      end: z.number(),
      pdb: z.string().optional()
    })).optional(),
    domainMatches: z.array(z.object({
      database: z.string(),
      accession: z.string(),
      interpro: z.object({ id: z.string(), name: z.string() }).nullable(),
      locations: z.array(z.object({ start: z.number(), end: z.number() }))
    })).optional(),
    domainMatchesStatus: z.enum(["ok", "error", "unsupported"]).optional(),
    uniparcId: z.string().nullable().optional()
  }).nullable().optional(),
  gnomadConstraint: z.object({
    provenance: z.object({ release: z.string(), assembly: z.literal("GRCh38"), geneId: z.string(), transcriptId: z.string(), transcriptVersion: z.string(), selection: z.enum(["matched", "mane-select", "canonical", "sole-transcript"]), sourceUrl: z.string(), sourceSha256: z.string() }).optional(),
    qualityFlags: z.array(z.string()).optional(),
    rawMetrics: z.object({ missense_z: z.number().nullable(), oe_mis: z.number().nullable(), pli: z.number().nullable(), loeuf: z.number().nullable() }).optional(),
    expectedCounts: z.object({ syn: z.number().nullable(), mis: z.number().nullable(), lof: z.number().nullable() }).optional(),
    loeufPercentile: z.number().nullable().optional(),
    regionalRelease: z.string().optional(), regionalSourceUrl: z.string().optional(), regionalSourceSha256: z.string().optional(),
    regionalStatus: z.enum(REGIONAL_STATUSES).optional(),
    missense_z: z.number().nullable(),
    oe_mis: z.number().nullable(),
    pli: z.number().nullable(),
    loeuf: z.number().nullable().optional(),
    /** PP2 met under the calibrated regional rule (`pp2Code` not null). Older payloads: the retired Z/o-e proxy. */
    isPP2Constrained: z.boolean(),
    /** The calibrated PP2 strength from the variant's regional O/E (calibration.ts); absent on payloads before it. */
    pp2Code: z.enum(["PP2", "PP2_Moderate"]).nullable().optional(),
    hasRegionalData: z.boolean().optional(),
    regionalConstraint: z.object({
      isConstrained: z.boolean(),
      oeRatio: z.number().nullable(),
      pValue: z.number().nullable(),
      regionText: z.string().nullable()
    }).nullable().optional()
  }).nullable().optional(),
  transcriptId: z.string().nullable().optional(),
  isManeSelect: z.boolean().optional(),
  isManePlusClinical: z.boolean().optional(),
  isCanonical: z.boolean().optional(),
  maneRefSeqId: z.string().nullable().optional(),
  transcriptWarning: z.string().nullable().optional(),
  /**
   * Numbering basis of `metadata.variant`, carried into the analysis result so a report can
   * state which isoform's residue numbers a prediction refers to (and that a remap happened).
   */
  uniprotIsoform: z.string().nullable().optional(),
  numberingBasis: z.enum(["canonical", "remapped", "unverified"]).nullable().optional(),
  /**
   * False when the residue matched the canonical sequence but another isoform numbering could not be
   * ruled out (the isoform model was unreachable). Disclosed rather than silent, and cited by the
   * exported report — the prose twin of `numberingUnverifiedReason` lives in `transcriptWarning`.
   */
  numberingVerified: z.boolean().nullable().optional(),
  numberingUnverifiedReason: z.string().nullable().optional(),
  numberingRemap: numberingRemapSchema.nullable().optional(),
  /**
   * Genome-build trail for the analysed variant, carried into the result so no surface has to
   * guess or hardcode a build: `assembly` is what the caller's coordinate was expressed in,
   * `resolvedAssembly` is the build the annotation came from, and `coordinateLift` states whether
   * the two are the same variant (verified lift) or why no lift was possible.
   */
  assembly: z.enum(["GRCh37", "GRCh38"]).nullable().optional(),
  resolvedAssembly: z.enum(["GRCh37", "GRCh38"]).nullable().optional(),
  /** Hyphen form of the locus in `resolvedAssembly`, when a lift was verified. */
  liftedGenomicCoordinates: z.string().nullable().optional(),
  coordinateLift: coordinateLiftSchema.nullable().optional(),
  gnomadFrequency: gnomadFrequencyRecordSchema.extend({
    // One reading per candidate allele of a protein-only input (`GnomadCandidateReading`).
    candidates: z.array(gnomadCandidateReadingSchema).max(12).nullable().optional(),
  }).nullable().optional(),
  aouFrequency: z.object({
    aouAC: z.number().nullable().optional(),
    aouAN: z.number().nullable().optional(),
    aouHet: z.number().nullable().optional(),
    aouHom: z.number().nullable().optional()
  }).nullable().optional(),
  aouLookup: aouLookupSchema.nullable().optional(),
  /** The gene's curated GenCC inheritance as the frequency rules read it (`shared/inheritanceBasis.ts`). */
  curatedInheritance: z.object({
    source: z.literal('GenCC'), modes: z.array(z.string()), recessiveOnly: z.boolean(), sexOrMitoOnly: z.boolean(), records: z.number(),
  }).nullable().optional(),
  /** The gene's curated G2P/ClinGen LOF mechanism summary as PVS1 reads it (`shared/lofMechanismBasis.ts`). */
  curatedLofMechanism: z.object({
    source: z.enum(['Gene2Phenotype', 'ClinGen', 'ClinGen/Gene2Phenotype']),
    lofEstablished: z.boolean(),
    nonLofOnly: z.boolean(),
    mechanisms: z.array(z.string()),
    records: z.number(),
  }).nullable().optional(),
  esm2: z.object({
    llr: z.number().nullable(),
    verdict: z.string().nullable().optional()
  }).nullable().optional(),
  esm3Eval: z.union([
    z.object({
      uniprotId: z.string().optional(),
      position: z.number().optional(),
      wtResidue: z.string().optional(),
      mutResidue: z.string().optional(),
      pdbText: z.string().nullable().optional(),
      perturbationScores: z.array(z.number()).optional(),
      maxDriftResidue: z.number().optional(),
      structuralChangeLevel: z.enum(["none", "minor", "moderate", "major"]).optional(),
      microenvironments: z.array(z.string()).optional(),
      putativeStructuralChanges: z.array(z.string()).optional(),
      confidence: z.object({
        level: z.enum(["high", "moderate", "low"]).nullable().optional(),
        plddt: z.number().nullable().optional(),
        sequenceCoverage: z.number().nullable().optional()
      }).optional(),
      provenance: z.string().optional(),
      remoteEngineNote: z.string().nullable().optional(),
      remoteFailure: z.object({ provider: z.string(), code: z.string() }).nullable().optional(),
      status: z.string().optional()
    }).passthrough(),
    z.object({
      error: z.string(),
      status: z.string().optional(),
      remoteEngineNote: z.string().nullable().optional(),
      remoteFailure: z.object({ provider: z.string(), code: z.string() }).nullable().optional()
    }).passthrough()
  ]).nullable().optional(),
  esmcEval: esmcEvalResultSchema.nullable().optional(),
  esm2Eval: esmcEvalResultSchema.nullable().optional(),
  saprotEval: esmcEvalResultSchema.nullable().optional(),
  ...runtimeTimingFields,
  serviceStatus: z.record(z.string(), z.string()).optional()
}).passthrough();

export type AnalyzeVariantResponse = z.infer<typeof analyzeVariantResponseSchema>;
