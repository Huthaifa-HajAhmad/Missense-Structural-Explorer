import fs from "fs";
import Piscina from "piscina";
import path from "path";
import type { SaveVariantAnalysisParams, StoredVariantAnalysis, StoredVariantAnalysisSummary } from "./analysis-db-core.ts";
import { resolveWorkerExecArgv } from "./worker-exec-argv.ts";

let dbPiscinaInstance: Piscina | null = null;

export function getAnalysisDbPool(): Piscina {
  if (!dbPiscinaInstance) {
    const prodCandidates = [
      path.resolve(process.cwd(), "dist/analysis-db-worker.cjs"),
      typeof __dirname !== "undefined" ? path.resolve(__dirname, "analysis-db-worker.cjs") : null,
      typeof __dirname !== "undefined" ? path.resolve(__dirname, "../dist/analysis-db-worker.cjs") : null,
    ].filter((p): p is string => Boolean(p && fs.existsSync(p)));

    const devCandidates = [
      path.resolve(process.cwd(), "server/workers/analysis-db-worker.ts"),
      typeof __dirname !== "undefined" ? path.resolve(__dirname, "../../workers/analysis-db-worker.ts") : null,
    ].filter((p): p is string => Boolean(p && fs.existsSync(p)));

    const isProd = (process.env.NODE_ENV === "production" && prodCandidates.length > 0) ||
      (typeof __dirname !== "undefined" && __dirname.includes("dist"));

    const workerPath = isProd
      ? (prodCandidates[0] || path.resolve(process.cwd(), "dist/analysis-db-worker.cjs"))
      : (devCandidates[0] || path.resolve(process.cwd(), "server/workers/analysis-db-worker.ts"));

    const maxWorkersEnv = process.env.ANALYSIS_DB_WORKERS ? parseInt(process.env.ANALYSIS_DB_WORKERS, 10) : NaN;
    // Point reads run on the main-thread WAL handle and SQLite WAL serializes writes anyway, so 1 worker avoids lock contention and halves DB worker RAM.
    const maxWorkers = !isNaN(maxWorkersEnv) && maxWorkersEnv > 0 ? maxWorkersEnv : 1;

    dbPiscinaInstance = new Piscina({
      filename: workerPath,
      maxThreads: maxWorkers,
      minThreads: Math.min(1, maxWorkers),
      idleTimeout: 30000,
      execArgv: resolveWorkerExecArgv(workerPath)
    });
  }
  return dbPiscinaInstance;
}

/** All a worker sends back after a save: the values only the database write decides. */
export type SaveVariantAnalysisAck = Pick<StoredVariantAnalysis, "id" | "createdAt" | "updatedAt">;

/**
 * The saved row, rebuilt from what was sent and what the write decided. It must match the object
 * `executeSaveVariantAnalysis` returns, field for field.
 */
export function toStoredVariantAnalysis(
  params: SaveVariantAnalysisParams,
  ack: SaveVariantAnalysisAck
): StoredVariantAnalysis {
  return {
    id: ack.id,
    gene: params.gene.trim().toUpperCase(),
    variant: params.variant.trim(),
    uniprotId: params.uniprotId,
    pos: params.pos,
    wildType: params.wildType,
    mutant: params.mutant,
    acmgWeighting: params.acmgWeighting || "standard",
    alleleKey: (params.alleleKey ?? "").trim(),
    acmgVerdict: params.acmgVerdict || null,
    payload: params.payload,
    modelVersions: params.modelVersions || null,
    createdAt: ack.createdAt,
    updatedAt: ack.updatedAt,
  };
}

export async function runSaveVariantAnalysisInWorker(params: {
  dbPath?: string;
  params: SaveVariantAnalysisParams;
}): Promise<StoredVariantAnalysis> {
  const ack: SaveVariantAnalysisAck = await getAnalysisDbPool().run(params, { name: "workerSaveVariantAnalysis" });
  return toStoredVariantAnalysis(params.params, ack);
}

export async function runListRecentAnalysesInWorker(params: {
  dbPath?: string;
  limit?: number;
  offset?: number;
  includePayload?: boolean;
}): Promise<(StoredVariantAnalysis | StoredVariantAnalysisSummary)[]> {
  return getAnalysisDbPool().run(params, { name: "workerListRecentAnalyses" });
}

export async function runSaveExternalCacheInWorker(params: {
  dbPath?: string;
  cacheKey: string;
  data: any;
  source: string;
  ttlSeconds?: number;
  etag?: string;
  schemaVersion?: string;
}): Promise<void> {
  return getAnalysisDbPool().run(params, { name: "workerSaveExternalCache" });
}

export async function runPurgeStaleVariantAnalysesInWorker(params: {
  dbPath?: string;
}): Promise<number> {
  return getAnalysisDbPool().run(params, { name: "workerPurgeStaleVariantAnalyses" });
}

export async function shutdownDbPool() {
  if (dbPiscinaInstance) {
    await dbPiscinaInstance.destroy();
    dbPiscinaInstance = null;
  }
}
