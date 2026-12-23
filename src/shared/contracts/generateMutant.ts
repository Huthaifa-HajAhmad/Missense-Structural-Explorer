import { z } from "zod";
import { FOLDX_PHASES, type FoldxPhase } from "../foldxPhase";
import { nullableFiniteNumber } from "./numeric.ts";
import { energeticsDataSchema, companionStatusSchema } from "./energetics.ts";

/**
 * The FoldX phase vocabulary, as a schema.
 *
 * Derived from the constant so the wire contract and the renderer cannot drift: a phase the server
 * learns to report is accepted here the moment it is added to `FOLDX_PHASES`, instead of failing
 * validation and silently downgrading the client to the unvalidated raw payload.
 */
export const foldxPhaseSchema = z.enum(FOLDX_PHASES as unknown as [FoldxPhase, ...FoldxPhase[]]);

// ============================================================================
// 11. Generate Mutant & Full Pipeline Analysis Response Schemas
// ============================================================================
/** `JobRunsOn` (`jobPlacement.ts`) on the wire. */
export const jobRunsOnSchema = z.object({
  where: z.enum(["server", "your_computer", "teammate_computer"]),
  computerName: z.string().nullable(),
  started: z.boolean(),
  expectedMs: z.object({ p50: z.number().finite(), p90: z.number().finite() }).nullable(),
  basis: z.enum(["measured", "prior"]).nullable(),
  samples: z.number().finite().nullable(),
  reasons: z.array(z.string()),
});

export const generateMutantResponseSchema = z.object({
  pdb: z.string().nullable().optional(),
  /**
   * FoldX BuildModel's paired wild type (`WT_wt_1_0.pdb`): the repaired template with its side
   * chains repacked in the same run. The variant's own reference; absent on older cached results.
   */
  wtReferencePdb: z.string().nullable().optional(),
  ddG: nullableFiniteNumber.optional(),
  status: z.string(),
  error: z.string().nullable().optional(),
  foldedResidueIndex: nullableFiniteNumber.optional(),
  foldxJobId: z.string().nullable().optional(),
  /**
   * Progress for a queued/running job, so the client can render the stage the WORKER is in rather
   * than inferring one from elapsed time. Absent on an immediate (cached) result.
   *
   * Unknown future server phases degrade cleanly to `null` without invalidating the whole response.
   */
  phase: foldxPhaseSchema.nullable().optional().catch(null),
  startedAt: nullableFiniteNumber.optional(),
  /**
   * Execution time the SERVER measured, in ms, or null while the job is queued.
   *
   * A duration rather than a start timestamp so the client never subtracts its own clock from the
   * compute host's (production computes on a remote instance, where the skew between them would be
   * added to every displayed age).
   */
  elapsedMs: nullableFiniteNumber.optional(),
  queuedAhead: nullableFiniteNumber.optional(),
  /** Estimated wait before the job starts, in ms; null when the server has no estimate for what is ahead. */
  queuedEtaMs: nullableFiniteNumber.optional(),
  /** Why the server cannot start any job right now ("memory"), while this one is queued; null when it can. */
  queueHold: z.enum(["memory"]).nullable().optional(),
  /** Where the job runs and why (live routing); null when it is simply the server's. `jobPlacement.ts`. */
  runsOn: jobRunsOnSchema.nullable().optional(),
  energetics: energeticsDataSchema.optional(),
  thermompnnStatus: companionStatusSchema.nullable().optional().catch(null),
  thermompnnError: z.string().nullable().optional(),
  /** Values from independent engines that finish while the FoldX job is still running. */
  engineUpdates: energeticsDataSchema.partial().extend({
    foldxStatus: z.enum(["success", "failed", "unavailable"]).optional(),
  }).optional(),
  /** Raw or legacy wire provenance object normalized by `foldxService.ts` into canonical `StructureProvenance`. */
  provenance: z.record(z.string(), z.unknown()).nullable().optional()
}).passthrough();

export type GenerateMutantResponse = z.infer<typeof generateMutantResponseSchema>;
