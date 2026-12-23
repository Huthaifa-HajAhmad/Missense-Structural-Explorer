/** Joining the live FoldX job for a cache key, or submitting one when there is none. */
import { type Request } from "express";

import {
  createDeferredThermoGate,
  registerJobThermoSettlement,
  submitOrJoinFoldxJob,
} from "../../../services/infra/foldx-job-registry.ts";
import { BiophysicalJobQueue } from "../../../services/infra/biophysical-queue.ts";
import { agentJoinGuard } from "../../../services/infra/agent-jobs.ts";
import { submitterId } from "../../../auth/principal.ts";
import type { JobStatus } from "../../../../src/shared/jobStatus.ts";
import { type GenerateMutantLog } from "./audit.ts";
import { enqueueMutantJob, type MutantJobInput } from "./enqueue.ts";
import { type RunState } from "./run-state.ts";
import { type MutantStructureProvenance } from "./structure.ts";

export interface MutantJob {
  queueJobId: string | null;
  /**
   * The joined job's real state, when this request joined one instead of creating it.
   *
   * Without this the response described a RUNNING job as "queued" with a queue position
   * computed from other waiting jobs — a constant presented as an observation, corrected only
   * by the first poll.
   */
  joinedJobStatus: JobStatus | null;
  joinedJobPhase: string | null;
  joinedJobStartedAt: number | null;
  /**
   * True when the job joined here was submitted by the PRE-WARM, not by a reader's request.
   *
   * The two are not interchangeable. A joined reader request relies on the original submitter
   * having already dispatched ThermoMPNN / StabilityOracle and writing the job's companion
   * fields — the pre-warm does neither (it has no reader tokens and its results are only a
   * cache warm). Treating a joined pre-warm job as a joined request would answer the reader
   * with those engines missing and nothing on the way to fill them in, which is the
   * "pending with no route to a result" defect this file has already been fixed for once. So
   * a pre-warm join takes over BOTH jobs: the companion submissions and the writes.
   */
  joinedJobIsPrewarm: boolean;
}

/** The reply's starting point when the mutant was already cached and no job is needed. */
export function noMutantJob(): MutantJob {
  return { queueJobId: null, joinedJobStatus: null, joinedJobPhase: null, joinedJobStartedAt: null, joinedJobIsPrewarm: false };
}

/**
 * The pre-warm was submitted with no reader context, so its record carries no
 * structure provenance. Atomically flip `prewarm: false` inside `mutateJobData` so at
 * most one concurrent reader claims ownership of companion-engine submissions and writes
 * provenance/remoteJobs; any competing reader picks up recorded remoteJobs instead.
 */
async function claimPrewarmJob(
  queue: ReturnType<typeof BiophysicalJobQueue.getInstance>,
  jobId: string,
  structureProvenance: MutantStructureProvenance,
  run: RunState
): Promise<boolean> {
  let claimedPrewarm = false;
  await queue.mutateJobData(jobId, (data: any) => {
    if (!data) return data;
    if (data.prewarm === true) {
      claimedPrewarm = true;
      run.thermoGate.current = createDeferredThermoGate();
      registerJobThermoSettlement(jobId, run.thermoGate.current.promise);
      return { ...data, prewarm: false, structureProvenance };
    }
    if (data.remoteJobs) {
      run.thermo.status = data.remoteJobs.thermompnnStatus ?? run.thermo.status;
      run.thermo.error = data.remoteJobs.thermompnnError ?? run.thermo.error;
    }
    return data;
  });
  return claimedPrewarm;
}

export async function submitOrJoinMutantJob(
  req: Request,
  foldxCacheKey: string,
  input: MutantJobInput,
  run: RunState,
  log: GenerateMutantLog
): Promise<MutantJob> {
  const queue = BiophysicalJobQueue.getInstance();
  const submission = await submitOrJoinFoldxJob({
    cacheKey: foldxCacheKey,
    queue,
    // A job running on someone's own computer is joined only if its result may be given to this caller.
    mayJoin: agentJoinGuard(queue, submitterId(req) ?? null),
    enqueue: () => enqueueMutantJob(req, queue, input, run, log)
  });

  const queueJobId = submission.queueJobId;
  run.isExistingActiveJob = submission.joined;
  let joinedJobIsPrewarm = false;

  const watcherId = submitterId(req);
  if (watcherId) queue.addWatcher(queueJobId, watcherId);

  if (submission.joined) {
    void log("joined");
    const existingJobData = submission.jobData;
    joinedJobIsPrewarm = existingJobData?.prewarm === true;
    if (existingJobData && existingJobData.remoteJobs) {
      run.thermo.status = existingJobData.remoteJobs.thermompnnStatus;
      run.thermo.error = existingJobData.remoteJobs.thermompnnError;
    }
    console.log(
      `[Biophysical Deduplication] Joined existing active queued/running FoldX job: ${queueJobId}` +
        (joinedJobIsPrewarm ? " (speculative pre-warm; this request owns the companion engines)" : "")
    );

    if (joinedJobIsPrewarm) {
      joinedJobIsPrewarm = await claimPrewarmJob(queue, submission.queueJobId, input.structureProvenance, run);
    }
  }
  return {
    queueJobId,
    joinedJobStatus: submission.status,
    joinedJobPhase: submission.phase,
    joinedJobStartedAt: submission.startedAt,
    joinedJobIsPrewarm,
  };
}
