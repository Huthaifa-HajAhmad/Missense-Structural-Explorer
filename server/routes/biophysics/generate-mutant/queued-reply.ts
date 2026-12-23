/** The "queued" answer `/generate-mutant` gives while the FoldX job is waiting or running. */
import { type Request, type Response } from "express";

import { BiophysicalJobQueue } from "../../../services/infra/biophysical-queue.ts";
import { submitterId } from "../../../auth/principal.ts";
import { type ThermoState } from "./run-state.ts";
import { type MutantJob } from "./shared-job.ts";

/**
 * A reader joining a pre-warm job dispatches ThermoMPNN for it; give fast local/mocked
 * responses a brief window to settle onto the job record before replying queued.
 */
export async function awaitFastThermoAnswer(tmPromise: Promise<void>): Promise<void> {
  let joinTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled([tmPromise]),
      new Promise(resolve => {
        joinTimer = setTimeout(resolve, 250);
        joinTimer.unref?.();
      })
    ]);
  } finally {
    if (joinTimer) clearTimeout(joinTimer);
  }
}

export async function replyQueued(
  req: Request,
  res: Response,
  { queueJobId, joinedJobStatus, joinedJobPhase, joinedJobStartedAt }: MutantJob,
  thermo: ThermoState
): Promise<void> {
  const joinedActiveOrSettled =
    joinedJobStatus === "running" || joinedJobStatus === "completed" || joinedJobStatus === "failed";
  res.json({
    status: "queued",
    foldxJobId: queueJobId,
    phase: joinedJobStatus === "running" ? joinedJobPhase : "queued",
    startedAt: joinedJobStartedAt,
    // Measured here, in this host's clock, for the same reason the poll route does it.
    elapsedMs: joinedJobStatus === "running" && joinedJobStartedAt
      ? Math.max(0, Date.now() - joinedJobStartedAt)
      : null,
    queuedAhead: joinedActiveOrSettled
      ? 0
      : (queueJobId ? await BiophysicalJobQueue.getInstance().getQueuePosition(queueJobId) : null),
    queuedEtaMs: joinedActiveOrSettled || !queueJobId
      ? null
      : ((await BiophysicalJobQueue.getInstance().getEta(queueJobId))?.waitMs ?? null),
    // Where it runs and why (live routing, WP-G2); null when it is simply the server's, as always.
    runsOn: queueJobId ? BiophysicalJobQueue.getInstance().runsOn(queueJobId, submitterId(req) ?? null) : null,
    thermompnnStatus: thermo.status,
    thermompnnError: thermo.error
  });
}
