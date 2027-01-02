/** The steps of one `/generate-mutant` request, once its mutation code has been read. */
import { type Request, type Response } from "express";

import { getMutantFromCache } from "../../../services/stability/biophysics.ts";
import { versionedMutantKeys } from "../../../services/stability/foldx/cache.ts";
import { prepareFoldxTemplate } from "../../../services/infra/foldx-job-registry.ts";
import { submitterId } from "../../../auth/principal.ts";
import { generateMutantLogger } from "./audit.ts";
import { replyWithCachedMutant } from "./cached-reply.ts";
import { awaitFastThermoAnswer, replyQueued } from "./queued-reply.ts";
import { readFoldxOptions, type GenerateMutantBody, type MutationCode } from "./request.ts";
import { type RunState } from "./run-state.ts";
import { noMutantJob, submitOrJoinMutantJob, type MutantJob } from "./shared-job.ts";
import { usableTemplatePdb, wildTypeResidueMatches } from "./structure-checks.ts";
import { buildStructureProvenance, resolveTemplate } from "./structure.ts";
import { dispatchThermoMpnn } from "./thermompnn.ts";

/** The checked structure and mutation every engine runs on, or null after answering with the reason. */
async function prepareMutant(res: Response, body: GenerateMutantBody, code: MutationCode) {
  // ── Structure resolution & validation ────────────────────────
  const template = await resolveTemplate(body.wtPdb, body.uniprotId, code);
  const mutation = `${code.wtLetter}${template.chain}${code.posNum}${code.mutLetter}`;
  const log = generateMutantLogger(mutation, template.clientPdbValid, body, code);

  const pdb = usableTemplatePdb(res, template.pdb, body, code.posNum);
  if (pdb === null) return null;
  if (!(await wildTypeResidueMatches(res, pdb, code, template))) return null;
  return { template, mutation, pdb, log };
}

type PreparedMutant = NonNullable<Awaited<ReturnType<typeof prepareMutant>>>;

/**
 * The stored result this person may have, with the key it is stored under, or null. The server's own
 * FoldX version is looked up first, then results other versions produced on people's computers.
 */
async function findCachedMutant(serverKey: string, requesterId: string | null) {
  const own = await getMutantFromCache(serverKey, requesterId);
  if (own) return { cacheKey: serverKey, cached: own };
  for (const cacheKey of await versionedMutantKeys(serverKey)) {
    const cached = await getMutantFromCache(cacheKey, requesterId);
    if (cached) return { cacheKey, cached };
  }
  return null;
}

/** The cached result for this mutant, or the queue job that will produce it. */
async function findOrSubmitMutant(
  req: Request,
  body: GenerateMutantBody,
  { template, mutation, pdb, log }: PreparedMutant,
  jobDir: string,
  run: RunState
) {
  const foldxOptions = readFoldxOptions(body);

  // 1. Calculate cache key for FoldX mutant (one derivation, shared with the pre-warm registry)
  const preparedTemplate = prepareFoldxTemplate(pdb, mutation, foldxOptions);

  // Served only if this person may have it (a result from someone's own computer may be private).
  const hit = await findCachedMutant(preparedTemplate.cacheKey, submitterId(req) ?? null);
  const cachedFoldx = hit?.cached ?? null;
  // ThermoMPNN's late answer goes to the entry that was served, whichever version's it is.
  const foldxCacheKey = hit?.cacheKey ?? preparedTemplate.cacheKey;

  const structureProvenance = buildStructureProvenance(template.resolved);

  const job: MutantJob = cachedFoldx ? noMutantJob() : await submitOrJoinMutantJob(req, foldxCacheKey, {
    wtPdb: pdb,
    mutation,
    uniprotId: body.uniprotId,
    clientPdbValid: template.clientPdbValid,
    jobDir,
    options: foldxOptions,
    structureProvenance,
    preparedTemplate,
  }, run, log);
  return { foldxCacheKey, cachedFoldx, structureProvenance, job };
}

/** Releases the job's gate on ThermoMPNN: at once, or when this request's submission settles. */
function openThermoGate(run: RunState, needThermompnn: boolean, tmPromise: Promise<void>): void {
  if (run.thermoGate.current) {
    const gate = run.thermoGate.current;
    run.thermoGate.current = null;
    if (needThermompnn) {
      void tmPromise.finally(() => gate.resolve());
    } else {
      gate.resolve();
    }
  }
}

export async function runGenerateMutant(
  req: Request,
  res: Response,
  body: GenerateMutantBody,
  code: MutationCode,
  jobDir: string,
  run: RunState
): Promise<void> {
  const prepared = await prepareMutant(res, body, code);
  if (!prepared) return;
  const { template, mutation, pdb, log } = prepared;
  const { foldxCacheKey, cachedFoldx, structureProvenance, job } =
    await findOrSubmitMutant(req, body, prepared, jobDir, run);

  /**
   * A pre-warm job carries no remote-engine submissions, so the single reader that claims it
   * makes them itself — and is allowed to write them to the job record, which the
   * `isExistingActiveJob` guard otherwise forbids for competing readers.
   */
  const ownsRemoteSubmissions = !run.isExistingActiveJob || job.joinedJobIsPrewarm;

  const { tmPromise, needThermompnn } = dispatchThermoMpnn({
    req,
    pdb,
    mutation,
    foldxCacheKey,
    cachedFoldx,
    queueJobId: job.queueJobId,
    ownsRemoteSubmissions,
    thermo: run.thermo,
  });
  openThermoGate(run, needThermompnn, tmPromise);

  if (cachedFoldx) {
    const target = { uniprotId: body.uniprotId, pdb, chainUpper: template.chainUpper, code };
    const hit = { foldxCacheKey, cachedFoldx, tmPromise, clientPdbValid: template.clientPdbValid, structureProvenance, target };
    await replyWithCachedMutant(res, hit, run, log);
    return;
  }

  if (job.joinedJobIsPrewarm && needThermompnn) {
    await awaitFastThermoAnswer(tmPromise);
  }

  await replyQueued(req, res, job, run.thermo);
}
