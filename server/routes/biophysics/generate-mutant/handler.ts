/** `POST /generate-mutant`: its error replies and the clean-up that follows every run. */
import { type Request, type Response } from "express";
import crypto from "crypto";
import path from "path";
import fs from "fs";

import { sendError, formatZodError } from "../../../utils.ts";
import { resolveTempJobsDir } from "../../../utils/runtime-paths.ts";
import { QueueLimitError } from "../../../services/infra/queue-owners.ts";
import { AdmissionError } from "../../../services/infra/admission.ts";
import { generateMutantSchema, readMutationCode } from "./request.ts";
import { newRunState, type RunState } from "./run-state.ts";
import { runGenerateMutant } from "./run.ts";

async function cleanupFiles(jobDir: string): Promise<void> {
  try {
    if (fs.existsSync(jobDir)) {
      await fs.promises.rm(jobDir, { recursive: true, force: true });
      console.log(`[Cleanup] Deleted temporary job directory: ${jobDir}`);
    }
  } catch (cleanupErr: any) {
    console.error(`[Cleanup Error] Job directory cleanup failed:`, cleanupErr.message);
  }
}

/** Answers a refused or busy queue; anything else is thrown on to the 500 reply. */
function sendQueueRefusal(res: Response, err: any): void {
  if (err instanceof QueueLimitError) {
    sendError(res, err.status, err.code, err.message);
  } else if (err instanceof AdmissionError) {
    sendError(res, err.status, err.code, err.message);
  } else if (err.message.includes("BUSY")) {
    sendError(res, 503, "SERVICE_UNAVAILABLE", "Biophysical queue is busy. Please try again later.");
  } else {
    throw err;
  }
}

async function releaseRun(run: RunState, jobDir: string): Promise<void> {
  if (run.thermoGate.current) {
    run.thermoGate.current.resolve();
    run.thermoGate.current = null;
  }
  if (run.isCacheHit || run.isExistingActiveJob) {
    try {
      await cleanupFiles(jobDir);
    } catch (cleanupErr: any) {
      console.warn(`[Cleanup Warning] Failed to cleanup temp files: ${cleanupErr.message}`);
    }
  }
}

export async function handleGenerateMutant(req: Request, res: Response): Promise<void> {
  const parseResult = generateMutantSchema.safeParse(req.body);
  if (!parseResult.success) {
    sendError(res, 400, "BAD_REQUEST", formatZodError(parseResult.error));
    return;
  }
  try {
    const code = readMutationCode(res, parseResult.data.mutation);
    if (!code) return;

    const jobId = crypto.randomUUID();
    const jobDir = path.join(resolveTempJobsDir(), jobId);
    const run = newRunState();

    try {
      await runGenerateMutant(req, res, parseResult.data, code, jobDir, run);
    } catch (err: any) {
      sendQueueRefusal(res, err);
    } finally {
      await releaseRun(run, jobDir);
    }
  } catch (outerErr: any) {
    if (!res.headersSent) {
      console.error("[Generation Error]", outerErr);
      sendError(res, 500, "INTERNAL_SERVER_ERROR", "An unexpected error occurred.");
    } else {
      console.error(`[Generation Error after headers sent]`, outerErr);
    }
  }
}
