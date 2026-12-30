/** Putting one new FoldX mutant job in the queue. */
import { type Request } from "express";

import {
  createDeferredThermoGate,
  registerJobThermoSettlement,
} from "../../../services/infra/foldx-job-registry.ts";
import { type BiophysicalJobQueue } from "../../../services/infra/biophysical-queue.ts";
import { submitterId, submitterLimits, submitterPlacementPref } from "../../../auth/principal.ts";
import { countResidues, foldxQueueCostEstimateMs } from "../../../services/stability/foldx/estimate.ts";
import { type GenerateMutantLog } from "./audit.ts";
import { type FoldxOptions } from "./request.ts";
import { type RunState } from "./run-state.ts";
import { type MutantStructureProvenance } from "./structure.ts";

/** What a new job is made from. */
export interface MutantJobInput {
  wtPdb: string;
  mutation: string;
  uniprotId: string | undefined;
  clientPdbValid: boolean;
  jobDir: string;
  options: FoldxOptions;
  structureProvenance: MutantStructureProvenance;
  preparedTemplate?: { normalizedPdb: string; residueCount: number };
}

export async function enqueueMutantJob(
  req: Request,
  queue: ReturnType<typeof BiophysicalJobQueue.getInstance>,
  { wtPdb, mutation, uniprotId, clientPdbValid, jobDir, options, structureProvenance, preparedTemplate }: MutantJobInput,
  run: RunState,
  log: GenerateMutantLog
): Promise<string> {
  // Logged once the job is in the queue: a refused submission (429, 503) queued nothing.
  const queuedJobId = await queue.pushJob("foldx", {
    wtPdb,
    mutation,
    uniprotId,
    // The caller's own file: its positions are not UniProt positions (CALLER_NUMBERING_REASON).
    ...(clientPdbValid ? { structureNumbering: "caller" } : {}),
    jobDir,
    options,
    structureProvenance,
    remoteJobs: {
      thermompnnStatus: "pending",
      thermompnnError: null,
      thermompnnVal: null,
      stabilityoracleVal: null,
      stabilityoracleStatus: "pending",
      stabilityoracleError: null,
      raspVal: null,
      raspStatus: "pending",
      raspReason: null,
      raspSource: null,
      raspError: null,
      protvarStatus: "pending",
      protvarVal: null
    }
  }, {
    ownerId: submitterId(req),
    limits: submitterLimits(req),
    costEstimateMs: foldxQueueCostEstimateMs(wtPdb, 5, preparedTemplate),
    residues: preparedTemplate?.residueCount ?? countResidues(wtPdb),
    placementPref: submitterPlacementPref(req),
    allowCompanionFallback: true,
  });
  run.thermoGate.current = createDeferredThermoGate();
  registerJobThermoSettlement(queuedJobId, run.thermoGate.current.promise);
  await log("queued");
  return queuedJobId;
}
