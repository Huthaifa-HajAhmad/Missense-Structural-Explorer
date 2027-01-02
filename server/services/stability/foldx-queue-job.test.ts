import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FoldxReadiness } from "./foldx/readiness.ts";

const generateMutantPdb = vi.fn();
const requestBackgroundRepair = vi.fn();
const resolveFoldxReadiness = vi.fn<(...args: unknown[]) => FoldxReadiness>(() => ({
  ready: true,
  state: "installed",
  binaryFound: true,
  rotabasePresent: true,
  box64Required: false,
  box64Present: false,
  buildExpiry: null,
  buildExpired: false,
  expiring: false,
  daysUntilExpiry: null,
  availableViaAgent: false,
}));
const runStabilityOracleAnalysisDetailed = vi.fn<(...args: any[]) => Promise<any>>(async () => ({ kind: "unavailable", reason: "not running" }));
const runRaspLocal = vi.fn<(...args: any[]) => Promise<any>>(async () => null);
const RASP_STORE_UNAVAILABLE_REASON = "Pre-computed RaSP database unavailable";
const enrichBiophysicalResult = vi.fn<(foldx: unknown, ...rest: unknown[]) => unknown>((foldx) => foldx);
const getJobData = vi.fn<(jobId: string) => Promise<any>>(async () => null);
const getJobPollSnapshot = vi.fn<(jobId: string) => Promise<any>>(async () => null);
const fetchProtVarFoldx = vi.fn<(...args: any[]) => Promise<any>>(async () => null);
const protvarErrorFields = vi.fn<(err: any) => Record<string, unknown>>(() => ({}));
const protvarJobFields = vi.fn<(res: any) => Record<string, unknown>>(() => ({}));
let includePollSnapshotOnQueue = true;
const mutateJobData = vi.fn<(_jobId: string, fn: (cur: any) => any) => Promise<any>>(async (_jobId: string, fn: (cur: any) => any) => {
  fn({ remoteJobs: {} });
});

vi.mock("./biophysics.ts", () => ({
  generateMutantPdb: (...args: unknown[]) => generateMutantPdb(...args),
  enrichBiophysicalResult: (foldx: unknown, ...rest: unknown[]) => enrichBiophysicalResult(foldx, ...rest),
  getRaspCoverage: () => null,
  runRaspLocal: (...args: any[]) => runRaspLocal(...args),
  RASP_STORE_UNAVAILABLE_REASON,
  runStabilityOracleAnalysisDetailed: (...args: any[]) => runStabilityOracleAnalysisDetailed(...args)
}));
// Set by the tests that give the queue the one-value FoldX write; the others keep the partial queue older callers had.
let includeFoldxUpdateOnQueue = false;
const updateJobFoldxUpdate = vi.fn<(jobId: string, update: Record<string, unknown>) => Promise<void>>(async () => undefined);
const foldxUpdateWriter = () => (includeFoldxUpdateOnQueue ? { updateJobFoldxUpdate: (jobId: string, update: Record<string, unknown>) => updateJobFoldxUpdate(jobId, update) } : {});

vi.mock("../infra/biophysical-queue.ts", () => ({
  BiophysicalJobQueue: {
    getInstance: () =>
      includePollSnapshotOnQueue
        ? {
            getJobData: (jobId: string) => getJobData(jobId),
            getJobPollSnapshot: (jobId: string) => getJobPollSnapshot(jobId),
            mutateJobData: (jobId: string, fn: (cur: any) => any) => mutateJobData(jobId, fn),
            updateJobPhase: async () => undefined,
            ...foldxUpdateWriter()
          }
        : {
            getJobData: (jobId: string) => getJobData(jobId),
            mutateJobData: (jobId: string, fn: (cur: any) => any) => mutateJobData(jobId, fn),
            updateJobPhase: async () => undefined,
            ...foldxUpdateWriter()
          }
  }
}));
vi.mock("../external-api/uniprot.ts", () => ({ fetchUniprotSequence: async () => "" }));
vi.mock("../external-api/protvar.ts", () => ({
  fetchProtVarFoldx: (...args: any[]) => fetchProtVarFoldx(...args),
  protvarErrorFields: (err: any) => protvarErrorFields(err),
  protvarJobFields: (res: any) => protvarJobFields(res)
}));
vi.mock("./foldx/background-repair.ts", () => ({
  requestBackgroundRepair: (...args: unknown[]) => requestBackgroundRepair(...args)
}));
vi.mock("./foldx/readiness.ts", () => ({
  resolveFoldxReadiness: (...args: unknown[]) => resolveFoldxReadiness(...args)
}));

const { runFoldxQueueJobOnServer, foldxFailureResult, finishFoldxQueueJob, startFoldxCompanions } = await import("./foldx-queue-job.ts");
const cache = await import("./foldx/cache.ts");
const { STABILITY_ORACLE_BACKGROUND_BUDGET_MS } = await import("./stabilityoracle.ts");

const data = { wtPdb: "PDB TEXT", mutation: "SA489C", uniprotId: "Q9H8M5", options: { pH: 7.4, temperature: 298.15, ionicStrength: 0.15 } };
const result = (energetics: Record<string, unknown>) => ({ pdb: "x", ddG: 0, status: "success", energetics: { foldxMean: 0, ...energetics } });

beforeEach(() => {
  generateMutantPdb.mockReset();
  requestBackgroundRepair.mockReset();
  resolveFoldxReadiness.mockReset().mockReturnValue({
    ready: true,
    state: "installed",
    binaryFound: true,
    rotabasePresent: true,
    box64Required: false,
    box64Present: false,
    buildExpiry: null,
    buildExpired: false,
    expiring: false,
    daysUntilExpiry: null,
    availableViaAgent: false,
  });
  runStabilityOracleAnalysisDetailed.mockReset().mockResolvedValue({ kind: "unavailable", reason: "not running" });
  runRaspLocal.mockReset().mockResolvedValue(null);
  enrichBiophysicalResult.mockReset().mockImplementation((foldx) => foldx);
  getJobData.mockReset().mockResolvedValue(null);
  getJobPollSnapshot.mockReset().mockResolvedValue(null);
  fetchProtVarFoldx.mockReset().mockResolvedValue(null);
  protvarErrorFields.mockReset().mockReturnValue({});
  protvarJobFields.mockReset().mockReturnValue({});
  includePollSnapshotOnQueue = true;
  includeFoldxUpdateOnQueue = false;
  updateJobFoldxUpdate.mockReset().mockResolvedValue(undefined);
  mutateJobData.mockReset().mockImplementation(async (_jobId: string, fn: (cur: any) => any) => {
    fn({ remoteJobs: {} });
  });
  requestBackgroundRepair.mockResolvedValue({ status: "scheduled", finished: Promise.resolve() });
});

describe("runFoldxQueueJobOnServer and the background repair", () => {
  it("asks for the template to be repaired in idle time when repair was skipped for its cost, with the job's own conditions", async () => {
    generateMutantPdb.mockResolvedValue(result({ foldxRepairSkipped: true, foldxRepairSkippedReason: "repair-exceeds-budget" }));
    await runFoldxQueueJobOnServer(data, undefined, undefined);
    expect(requestBackgroundRepair).toHaveBeenCalledTimes(1);
    expect(requestBackgroundRepair).toHaveBeenCalledWith({ wtPdb: "PDB TEXT", options: data.options, label: "Q9H8M5 SA489C" });
  });


  it.each(["disabled", "ineligible", "already-known"])("does not arm client refresh for %s background work", async status => {
    generateMutantPdb.mockResolvedValue(result({ foldxRepairSkipped: true }));
    requestBackgroundRepair.mockResolvedValue({ status, reason: "gave up recently" });
    const out = await runFoldxQueueJobOnServer(data, undefined, undefined);
    expect(out.energetics.foldxRepairRefresh).toBeUndefined();
  });

  it("arms a bounded solver refresh only after repair admission", async () => {
    const now = Date.now();
    generateMutantPdb.mockResolvedValue(result({ foldxRepairSkipped: true }));
    const out = await runFoldxQueueJobOnServer(data, undefined, undefined);
    expect(out.energetics.foldxRepairRefresh.after).toBeGreaterThanOrEqual(now + 60_000);
    expect(out.energetics.foldxRepairRefresh.until).toBeGreaterThan(out.energetics.foldxRepairRefresh.after);
  });

  it("does not reschedule a repair whose cached coordinates were rejected", async () => {
    generateMutantPdb.mockResolvedValue(result({ foldxRepairSkipped: true, foldxRepairSkippedReason: "cached-repair-rejected" }));
    await runFoldxQueueJobOnServer(data, undefined, undefined);
    expect(requestBackgroundRepair).not.toHaveBeenCalled();
  });

  it("does not ask when the template was repaired or the repair was reused", async () => {
    generateMutantPdb.mockResolvedValue(result({ foldxRepairCached: true }));
    await runFoldxQueueJobOnServer(data, undefined, undefined);
    generateMutantPdb.mockResolvedValue(result({}));
    await runFoldxQueueJobOnServer(data, undefined, undefined);
    expect(requestBackgroundRepair).not.toHaveBeenCalled();
  });

  it("does not ask after a failure that says nothing about the repair, and the failure still reaches the reader", async () => {
    generateMutantPdb.mockRejectedValue(new Error("FoldX BuildModel exceeded its execution budget"));
    const out = await runFoldxQueueJobOnServer(data, undefined, undefined);
    expect(requestBackgroundRepair).not.toHaveBeenCalled();
    expect(out.status).toBe("failed");
  });

  it("asks after a BuildModel failure that followed a repair skipped for its cost", async () => {
    const err = Object.assign(new Error("FoldX BuildModel exceeded its execution budget (...; RepairPDB skipped (repair-exceeds-budget))"), {
      foldxRepair: { failed: false, skipped: true, skippedReason: "repair-exceeds-budget" },
    });
    generateMutantPdb.mockRejectedValue(err);
    const out = await runFoldxQueueJobOnServer(data, undefined, undefined);
    expect(requestBackgroundRepair).toHaveBeenCalledTimes(1);
    expect(out.status).toBe("failed");
  });

  it("does not report a skipped or completed repair as failed just because the message names RepairPDB", () => {
    const skipped = foldxFailureResult(Object.assign(new Error("... RepairPDB skipped (repair-exceeds-budget)): x"), {
      foldxRepair: { failed: false, skipped: true, skippedReason: "repair-exceeds-budget" },
    }));
    const completed = foldxFailureResult(Object.assign(new Error("... RepairPDB completed in 205 s): x"), {
      foldxRepair: { failed: false, skipped: false },
    }));
    const failed = foldxFailureResult(Object.assign(new Error("FoldX BuildModel failed (RepairPDB previously failed): x"), {
      foldxRepair: { failed: true, skipped: false },
    }));
    expect(skipped.energetics.foldxRepairFailed).toBe(false);
    expect(skipped.energetics.foldxRepairSkippedReason).toBe("repair-exceeds-budget");
    expect(completed.energetics.foldxRepairFailed).toBe(false);
    expect(failed.energetics.foldxRepairFailed).toBe(true);
  });

  it("returns the job's result unchanged, however the request goes", async () => {
    const foldx = result({ foldxRepairSkipped: true, foldxRepairSkippedReason: "repair-exceeds-budget" });
    generateMutantPdb.mockResolvedValue(foldx);
    requestBackgroundRepair.mockRejectedValue(new Error("disk gone"));
    const unhandled = vi.fn();
    process.once("unhandledRejection", unhandled);
    const out = await runFoldxQueueJobOnServer(data, undefined, undefined);
    await new Promise(resolve => setImmediate(resolve));
    expect(out).toBe(foldx);
    expect(unhandled, "a failed request must not become an unhandled rejection").not.toHaveBeenCalled();
    process.off("unhandledRejection", unhandled);
  });

  it("publishes the three StabilityOracle outcomes apart: unavailable, a sidecar rejection, and a score", async () => {
    const publishedRemote: Record<string, unknown>[] = [];
    mutateJobData.mockImplementation(async (_jobId: string, fn: (cur: any) => any) => {
      const next = fn({ remoteJobs: {} });
      if (next?.remoteJobs) publishedRemote.push(next.remoteJobs);
    });
    generateMutantPdb.mockResolvedValue(result({}));

    runStabilityOracleAnalysisDetailed.mockResolvedValueOnce({ kind: "unavailable", reason: "sidecar not reachable" });
    await runFoldxQueueJobOnServer(data, undefined, "job-unavailable");
    expect(publishedRemote.some(r => r.stabilityoracleStatus === "unavailable" && r.stabilityoracleVal === null)).toBe(true);
    // The connection error is the only clue to why the model service could not be reached; keep it.
    expect(publishedRemote.some(r => r.stabilityoracleStatus === "unavailable" && r.stabilityoracleError === "sidecar not reachable")).toBe(true);

    publishedRemote.length = 0;
    runStabilityOracleAnalysisDetailed.mockResolvedValueOnce({ kind: "error", message: "Wild-type residue mismatch at position 489" });
    await runFoldxQueueJobOnServer(data, undefined, "job-error");
    expect(publishedRemote.some(r => r.stabilityoracleStatus === "error" && (r.stabilityoracleError as string).includes("Wild-type residue mismatch"))).toBe(true);

    publishedRemote.length = 0;
    runStabilityOracleAnalysisDetailed.mockResolvedValueOnce({
      kind: "value",
      result: { ddG: 1.85, isStabilizing: false, contactsAnalyzed: 40, provenance: "StabilityOracle" },
    });
    await runFoldxQueueJobOnServer(data, undefined, "job-done");
    expect(publishedRemote.some(r => r.stabilityoracleStatus === "done" && r.stabilityoracleVal === 1.85)).toBe(true);
  });

  it("lets StabilityOracle wait the long, background-job time: the model service runs ESM-2 passes ahead of it", async () => {
    generateMutantPdb.mockResolvedValue(result({}));
    await runFoldxQueueJobOnServer(data, undefined, "job-budget");
    expect(runStabilityOracleAnalysisDetailed).toHaveBeenCalledTimes(1);
    expect(runStabilityOracleAnalysisDetailed.mock.calls[0][6]).toBe(STABILITY_ORACLE_BACKGROUND_BUDGET_MS);
  });

  it("never submits StabilityOracle without the template it scores; it reports unavailability instead", async () => {
    const publishedRemote: Record<string, unknown>[] = [];
    mutateJobData.mockImplementation(async (_jobId: string, fn: (cur: any) => any) => {
      const next = fn({ remoteJobs: {} });
      if (next?.remoteJobs) publishedRemote.push(next.remoteJobs);
    });
    generateMutantPdb.mockResolvedValue(result({}));
    await runFoldxQueueJobOnServer({ ...data, wtPdb: undefined, uniprotId: "Q9H8M5" }, undefined, "job-no-template");
    expect(runStabilityOracleAnalysisDetailed).not.toHaveBeenCalled();
    expect(publishedRemote.some(r => r.stabilityoracleStatus === "unavailable")).toBe(true);
  });

  it("keeps the RaSP status contract honest: a usable index is done, a store fault is unavailable, and nothing consulted is unavailable too", async () => {
    const publishedRemote: Record<string, unknown>[] = [];
    mutateJobData.mockImplementation(async (_jobId: string, fn: (cur: any) => any) => {
      const next = fn({ remoteJobs: {} });
      if (next?.remoteJobs) publishedRemote.push(next.remoteJobs);
    });
    generateMutantPdb.mockResolvedValue(result({}));

    runRaspLocal.mockResolvedValueOnce({ score: 0.42, reason: null, source: "alphafold" } as any);
    await runFoldxQueueJobOnServer(data, undefined, "job-rasp-done");
    expect(publishedRemote.some(r => r.raspStatus === "done" && r.raspVal === 0.42)).toBe(true);

    publishedRemote.length = 0;
    runRaspLocal.mockResolvedValueOnce({ score: null, reason: RASP_STORE_UNAVAILABLE_REASON } as any);
    await runFoldxQueueJobOnServer(data, undefined, "job-rasp-store");
    expect(publishedRemote.some(r => r.raspStatus === "unavailable" && r.raspReason === RASP_STORE_UNAVAILABLE_REASON)).toBe(true);

    publishedRemote.length = 0;
    runRaspLocal.mockResolvedValueOnce({ score: null, reason: "Residue position is not present in the pre-computed database", source: "alphafold" } as any);
    await runFoldxQueueJobOnServer(data, undefined, "job-rasp-miss");
    // A genuine coverage miss stays a completed lookup with the miss sentence attached.
    expect(publishedRemote.some(r => r.raspStatus === "done" && r.raspVal === null && (r.raspReason as string).includes("not present"))).toBe(true);

    publishedRemote.length = 0;
    await runFoldxQueueJobOnServer({ ...data, uniprotId: undefined }, undefined, "job-no-uniprot");
    expect(publishedRemote.some(r => r.raspStatus === "unavailable")).toBe(true);
    expect(publishedRemote.some(r => r.protvarStatus === "unavailable")).toBe(true);
  });

  it("does not look RaSP or ProtVar up for a structure the caller numbered: its position may be another UniProt residue", async () => {
    const publishedRemote: Record<string, unknown>[] = [];
    mutateJobData.mockImplementation(async (_jobId: string, fn: (cur: any) => any) => {
      const next = fn({ remoteJobs: {} });
      if (next?.remoteJobs) publishedRemote.push(next.remoteJobs);
    });
    generateMutantPdb.mockResolvedValue(result({}));
    runRaspLocal.mockClear();

    await runFoldxQueueJobOnServer({ ...data, structureNumbering: "caller" }, undefined, "job-caller-file");

    expect(runRaspLocal).not.toHaveBeenCalled();
    expect(publishedRemote.some(r => r.raspStatus === "unavailable" && String(r.raspError).includes("numbered by the file"))).toBe(true);
    expect(publishedRemote.some(r => r.protvarStatus === "unavailable" && String(r.protvarError).includes("numbered by the file"))).toBe(true);
  });

  it("classifies expired license errors as unavailable build_expired rather than failed", () => {
    const expired = foldxFailureResult(new Error("Your FoldX license has expired"));
    expect(expired.status).toBe("unavailable");
    expect(expired.foldxUnavailableReason).toBe("build_expired");
    expect(expired.energetics).toMatchObject({
      foldxMean: null,
      foldxStatus: "unavailable",
      foldxUnavailableReason: "build_expired",
      foldxBuildExpired: true,
      foldxBinaryMissing: false,
      foldxRepairFailed: false,
    });
  });

  it("skips FoldX execution and background repair when readiness reports an expired build", async () => {
    resolveFoldxReadiness.mockReturnValue({
      ready: false,
      state: "expired",
      binaryFound: true,
      rotabasePresent: true,
      box64Required: false,
      box64Present: false,
      buildExpiry: "2026-12-31",
      buildExpired: true,
      expiring: false,
      daysUntilExpiry: -1,
      availableViaAgent: false,
    });
    const out = await runFoldxQueueJobOnServer(data, undefined, "job-expired");
    expect(generateMutantPdb).not.toHaveBeenCalled();
    expect(requestBackgroundRepair).not.toHaveBeenCalled();
    expect(out.status).toBe("unavailable");
    expect(out.foldxUnavailableReason).toBe("build_expired");
    expect(out.energetics).toMatchObject({
      foldxMean: null,
      foldxStatus: "unavailable",
      foldxUnavailableReason: "build_expired",
      foldxBuildExpired: true,
    });
  });
});

describe("finishFoldxQueueJob and the cached FoldX entry", () => {
  const key = cache.getFoldxCacheKey("queue-job-companions", "SA489C", { repairMode: "full" });
  const foldx = (energetics: Record<string, unknown>) => ({
    pdb: "x", ddG: 0.13, status: "success",
    energetics: { foldxMean: 0.13, repairMode: "full", rasp: null, stabilityoracle: null, thermompnn: null, ...energetics }
  });

  beforeEach(async () => {
    process.env.FOLDX_CACHE_DIR = (await import("fs")).mkdtempSync((await import("path")).join((await import("os")).tmpdir(), "queue-job-cache-"));
    cache.clearMutantCacheForTests();
  });

  it("keeps the companion engines' values with the entry FoldX wrote before them", async () => {
    // FoldX writes its entry first, with nothing from the companions...
    cache.writeMutantToCache(key, foldx({}));
    // ...and the job finishes with their values merged in (the enrich step is a pass-through in this file).
    await finishFoldxQueueJob(undefined, data, foldx({ stabilityoracle: 0.58, rasp: 0.8 }), Promise.resolve(), key);
    expect((await cache.getMutantFromCache(key)).energetics).toMatchObject({ stabilityoracle: 0.58, stabilityoracleStatus: "done", rasp: 0.8 });
  });

  it("still finishes the job when the cache cannot be written to", async () => {
    const spy = vi.spyOn(cache, "backfillMutantCacheCompanions").mockRejectedValue(new Error("disk full"));
    const done = foldx({ stabilityoracle: 0.58 });
    await expect(finishFoldxQueueJob(undefined, data, done, Promise.resolve(), key)).resolves.toBe(done);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it("writes nothing when no entry was stored (a failed or unrepaired run)", async () => {
    await finishFoldxQueueJob(undefined, data, foldx({ stabilityoracle: 0.58 }), Promise.resolve());
    expect(await cache.getMutantFromCache(key)).toBeNull();
  });

  it("publishes the FoldX value with the queue's one-value write when the queue has it", async () => {
    includeFoldxUpdateOnQueue = true;
    const seenByMutators: any[] = [];
    mutateJobData.mockImplementation(async (_jobId: string, fn: (cur: any) => any) => {
      seenByMutators.push(fn({ remoteJobs: {} }));
    });
    await finishFoldxQueueJob("job-one-value", data, foldx({}), Promise.resolve());
    expect(updateJobFoldxUpdate).toHaveBeenCalledTimes(1);
    expect(updateJobFoldxUpdate).toHaveBeenCalledWith("job-one-value", expect.objectContaining({ foldx: 0.13, foldxMean: 0.13, foldxStatus: "success" }));
    expect(seenByMutators.filter((next) => next && "foldxUpdate" in next)).toEqual([]);
  });

  it("falls back to rewriting the job's data when the queue has no one-value write", async () => {
    const seenByMutators: any[] = [];
    mutateJobData.mockImplementation(async (_jobId: string, fn: (cur: any) => any) => {
      seenByMutators.push(fn({ remoteJobs: {} }));
    });
    await finishFoldxQueueJob("job-fallback-write", data, foldx({}), Promise.resolve());
    expect(updateJobFoldxUpdate).not.toHaveBeenCalled();
    expect(seenByMutators.find((next) => next && "foldxUpdate" in next)?.foldxUpdate).toMatchObject({ foldx: 0.13, foldxStatus: "success" });
  });

  it("parseQueueMutation rejects malformed, position-0, and non-canonical amino-acid codes with null instead of sentinel 0", async () => {
    const { parseQueueMutation } = await import("./foldx-queue-job.ts");
    expect(parseQueueMutation("VA600E")).toEqual({ wtAa: "V", chain: "A", position: 600, mutAa: "E" });
    expect(parseQueueMutation("V600E")).toEqual({ wtAa: "V", chain: "A", position: 600, mutAa: "E" });
    expect(parseQueueMutation("VA0E")).toBeNull();
    expect(parseQueueMutation("XA600Z")).toBeNull();
    expect(parseQueueMutation("bad")).toBeNull();
    expect(parseQueueMutation(null)).toBeNull();
  });
});

describe("poll_meta reads and microtask-coalesced companion updates", () => {
  function deferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  const flushTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

  it("coalesces same-turn companion status updates into one mutateJobData call and delays engines until it resolves", async () => {
    let stored: any = { remoteJobs: {} };
    let releaseBatch1 = deferred<void>();
    const committed: Record<string, unknown>[] = [];
    mutateJobData.mockImplementation(async (_jobId: string, fn: (cur: any) => any) => {
      const next = fn(stored);
      stored = next;
      if (committed.length === 0) {
        await releaseBatch1.promise;
      }
      committed.push({ ...(next?.remoteJobs ?? {}) });
      return next;
    });

    const pendingRun = startFoldxCompanions("job-coalesce-pending", data);
    await flushTurn();

    expect(mutateJobData).toHaveBeenCalledTimes(1);
    expect(stored.remoteJobs).toMatchObject({
      raspStatus: "pending",
      raspError: null,
      protvarStatus: "pending",
      stabilityoracleStatus: "pending",
      stabilityoracleError: null,
    });
    expect(runRaspLocal).not.toHaveBeenCalled();
    expect(fetchProtVarFoldx).not.toHaveBeenCalled();
    expect(runStabilityOracleAnalysisDetailed).not.toHaveBeenCalled();

    releaseBatch1.resolve();
    await pendingRun;

    expect(runRaspLocal).toHaveBeenCalledTimes(1);
    expect(fetchProtVarFoldx).toHaveBeenCalledTimes(1);
    expect(runStabilityOracleAnalysisDetailed).toHaveBeenCalledTimes(1);

    // Also verify mixed unavailable + pending updates coalesce into 1 initial write before StabilityOracle starts.
    stored = { remoteJobs: {} };
    committed.length = 0;
    releaseBatch1 = deferred<void>();
    mutateJobData.mockClear();
    runRaspLocal.mockClear();
    fetchProtVarFoldx.mockClear();
    runStabilityOracleAnalysisDetailed.mockClear();

    const mixedRun = startFoldxCompanions("job-coalesce-mixed", { ...data, structureNumbering: "caller" });
    await flushTurn();

    expect(mutateJobData).toHaveBeenCalledTimes(1);
    expect(stored.remoteJobs).toMatchObject({
      raspStatus: "unavailable",
      protvarStatus: "unavailable",
      stabilityoracleStatus: "pending",
      stabilityoracleError: null,
    });
    expect(runStabilityOracleAnalysisDetailed).not.toHaveBeenCalled();

    releaseBatch1.resolve();
    await mixedRun;

    expect(runRaspLocal).not.toHaveBeenCalled();
    expect(fetchProtVarFoldx).not.toHaveBeenCalled();
    expect(runStabilityOracleAnalysisDetailed).toHaveBeenCalledTimes(1);
  });

  it("serializes a second microtask batch behind an in-flight mutateJobData in FIFO order without dropping keys or undefined overwrites", async () => {
    let stored: any = { remoteJobs: { raspReason: "stale-miss-reason" } };
    const raspGate = deferred<any>();
    const protvarGate = deferred<any>();
    const oracleGate = deferred<any>();
    const releaseWave1 = deferred<void>();
    const wave1Entered = deferred<void>();

    let initDone = false;
    let postInitCalls = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const committedSnapshots: Record<string, unknown>[] = [];

    runRaspLocal.mockReturnValue(raspGate.promise);
    fetchProtVarFoldx.mockReturnValue(protvarGate.promise);
    protvarJobFields.mockReturnValue({ protvarStatus: "done", protvarVal: 1.25 });
    runStabilityOracleAnalysisDetailed.mockReturnValue(oracleGate.promise);

    mutateJobData.mockImplementation(async (_jobId: string, fn: (cur: any) => any) => {
      if (!initDone) {
        initDone = true;
        stored = fn(stored);
        return stored;
      }
      postInitCalls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const callIndex = postInitCalls;
      if (callIndex === 1) {
        wave1Entered.resolve();
        await releaseWave1.promise;
      }
      stored = fn(stored);
      committedSnapshots.push({ ...(stored?.remoteJobs ?? {}) });
      inFlight -= 1;
      return stored;
    });

    const companions = startFoldxCompanions("job-fifo-coalesce", data);
    await flushTurn();
    expect(initDone).toBe(true);

    // Trigger Wave 1 completion update and wait until its mutateJobData call is in flight.
    oracleGate.resolve({ kind: "value", result: { ddG: 0.91 } });
    await wave1Entered.promise;

    // While Wave 1 is still in flight, resolve ProtVar and RaSP (explicit raspReason: undefined) in the same turn.
    protvarGate.resolve({ ddG: 1.25 });
    raspGate.resolve({ score: 0.42, reason: null, source: "alphafold" });
    await flushTurn();

    expect(postInitCalls).toBe(1);
    expect(maxInFlight).toBe(1);

    releaseWave1.resolve();
    await companions;

    expect(postInitCalls).toBe(2);
    expect(maxInFlight).toBe(1);
    expect(committedSnapshots[0]).toMatchObject({ stabilityoracleStatus: "done", stabilityoracleVal: 0.91 });
    expect(committedSnapshots[0]).not.toHaveProperty("protvarVal");
    expect(committedSnapshots[0]).not.toHaveProperty("raspVal");
    expect(committedSnapshots[1]).toMatchObject({
      stabilityoracleStatus: "done",
      stabilityoracleVal: 0.91,
      protvarStatus: "done",
      protvarVal: 1.25,
      raspStatus: "done",
      raspVal: 0.42,
    });
    expect("raspReason" in stored.remoteJobs).toBe(true);
    expect(stored.remoteJobs.raspReason).toBeUndefined();
  });

  it("logs and resolves Batch 1 callers when mutateJobData rejects so the job succeeds and Batch 2 still persists", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let stored: any = { remoteJobs: {} };
      let attemptedPending: Record<string, unknown> | null = null;
      let rejectFirst = true;
      const batch1Attempted = deferred<void>();
      const foldxGate = deferred<any>();

      generateMutantPdb.mockReturnValue(foldxGate.promise);
      runRaspLocal.mockResolvedValue({ score: 0.55, reason: null, source: "alphafold" });
      protvarJobFields.mockReturnValue({ protvarStatus: "done", protvarVal: 0.77 });
      runStabilityOracleAnalysisDetailed.mockResolvedValue({ kind: "value", result: { ddG: 1.23 } });

      mutateJobData.mockImplementation(async (_jobId: string, fn: (cur: any) => any) => {
        if (rejectFirst) {
          rejectFirst = false;
          attemptedPending = fn(stored)?.remoteJobs ?? null;
          batch1Attempted.resolve();
          throw new Error("SQLITE_BUSY");
        }
        stored = fn(stored);
        return stored;
      });
      getJobPollSnapshot.mockImplementation(async () => ({
        status: "running",
        createdAt: 1,
        startedAt: 2,
        data: {
          phase: null,
          mutation: data.mutation,
          remoteJobs: stored.remoteJobs,
          structureProvenance: stored.structureProvenance ?? null,
          foldxUpdate: stored.foldxUpdate ?? null,
        },
      }));

      const jobPromise = runFoldxQueueJobOnServer(data, undefined, "job-batch1-error");
      await batch1Attempted.promise;
      foldxGate.resolve(result({ foldxMean: 1.05 }));

      const out = await jobPromise;
      expect(out.status).toBe("success");
      expect(attemptedPending).toMatchObject({
        raspStatus: "pending",
        protvarStatus: "pending",
        stabilityoracleStatus: "pending",
      });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0][0])).toContain("[Queue Worker] Could not publish an engine update:");
      expect(String(warnSpy.mock.calls[0][1])).toContain("SQLITE_BUSY");
      expect(stored.remoteJobs).toMatchObject({
        raspStatus: "done",
        raspVal: 0.55,
        protvarStatus: "done",
        protvarVal: 0.77,
        stabilityoracleStatus: "done",
        stabilityoracleVal: 1.23,
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("prefers queue.getJobPollSnapshot with zero getJobData calls and falls back to getJobData when absent", async () => {
    enrichBiophysicalResult.mockImplementation((foldx, remoteJobs, structureProvenance) => ({
      ...(foldx as Record<string, unknown>),
      remoteJobs,
      structureProvenance,
    }));

    includePollSnapshotOnQueue = true;
    getJobPollSnapshot.mockResolvedValue({
      status: "running",
      createdAt: 1,
      startedAt: 2,
      data: {
        phase: "modelling",
        mutation: "SA489C",
        remoteJobs: {
          raspStatus: "done",
          raspVal: 0.31,
          protvarStatus: "done",
          stabilityoracleStatus: "done",
          stabilityoracleVal: 0.88,
        },
        structureProvenance: { source: "alphafold" },
        foldxUpdate: null,
      },
    });

    const companionsWithSnap = startFoldxCompanions("job-poll-meta", data);
    const enrichedWithSnap = await finishFoldxQueueJob("job-poll-meta", data, result({}), companionsWithSnap);

    expect(getJobPollSnapshot).toHaveBeenCalledTimes(2);
    expect(getJobData).not.toHaveBeenCalled();
    expect(enrichedWithSnap.structureProvenance).toEqual({ source: "alphafold" });
    expect(enrichedWithSnap.remoteJobs).toMatchObject({ raspStatus: "done", raspVal: 0.31 });

    includePollSnapshotOnQueue = false;
    getJobPollSnapshot.mockClear();
    getJobData.mockClear().mockResolvedValue({
      remoteJobs: {
        raspStatus: "done",
        raspVal: 0.19,
        protvarStatus: "done",
        stabilityoracleStatus: "done",
        stabilityoracleVal: 0.44,
      },
      structureProvenance: { source: "pdb", pdbId: "1ABC" },
    });

    const companionsFallback = startFoldxCompanions("job-fallback-meta", data);
    const enrichedFallback = await finishFoldxQueueJob("job-fallback-meta", data, result({}), companionsFallback);

    expect(getJobPollSnapshot).not.toHaveBeenCalled();
    expect(getJobData).toHaveBeenCalledTimes(2);
    expect(enrichedFallback.structureProvenance).toEqual({ source: "pdb", pdbId: "1ABC" });
    expect(enrichedFallback.remoteJobs).toMatchObject({ raspStatus: "done", raspVal: 0.19 });
  });

  it("reads updated structureProvenance and thermompnnVal after settlement instead of reusing stale L327 prewarm output", async () => {
    const prewarmData = { ...data, prewarm: true, remoteJobs: {}, structureProvenance: undefined };
    let liveRow: any = { ...prewarmData };
    const thermoGate = deferred<void>();

    enrichBiophysicalResult.mockImplementation((foldx, remoteJobs, structureProvenance) => ({
      ...(foldx as Record<string, unknown>),
      remoteJobs,
      structureProvenance,
    }));
    getJobPollSnapshot.mockImplementation(async () => ({
      status: "running",
      createdAt: 1,
      startedAt: 2,
      data: {
        phase: liveRow.phase ?? null,
        mutation: liveRow.mutation ?? null,
        remoteJobs: liveRow.remoteJobs ?? null,
        structureProvenance: liveRow.structureProvenance ?? null,
        foldxUpdate: liveRow.foldxUpdate ?? null,
      },
    }));
    mutateJobData.mockImplementation(async (_jobId: string, fn: (cur: any) => any) => {
      const staleL327Output = fn(liveRow);
      liveRow = staleL327Output;
      // Simulate external claimPrewarmJob adoption flipping prewarm and setting structureProvenance while L327 is in flight.
      liveRow = {
        ...liveRow,
        prewarm: false,
        structureProvenance: { source: "alphafold", modelId: "AF-Q9H8M5-F1" },
      };
      return staleL327Output;
    });

    const finishPromise = finishFoldxQueueJob("job-prewarm-race", prewarmData, result({ foldxMean: 0.25 }), thermoGate.promise);
    await flushTurn();

    expect(getJobPollSnapshot).not.toHaveBeenCalled();

    // Simulate external ThermoMPNN completion before the gate settles.
    liveRow = {
      ...liveRow,
      remoteJobs: { ...(liveRow.remoteJobs || {}), thermompnnStatus: "done", thermompnnVal: -1.42 },
    };
    thermoGate.resolve();

    const out = await finishPromise;
    expect(getJobPollSnapshot).toHaveBeenCalledTimes(1);
    expect(getJobData).not.toHaveBeenCalled();
    expect(out.structureProvenance).toEqual({ source: "alphafold", modelId: "AF-Q9H8M5-F1" });
    expect(out.remoteJobs).toMatchObject({ thermompnnStatus: "done", thermompnnVal: -1.42 });
  });

  it("preserves same-microtask coalesced companion updates when mutateJobData returns null and cleans up fallback state", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const raspGate = deferred<any>();
      const oracleGate = deferred<any>();
      const staleSnapshot = {
        thermompnnStatus: "done",
        thermompnnVal: -1.42,
        protvarStatus: "done",
        protvarVal: 0.95,
        raspStatus: "pending",
        raspReason: "stale-miss-reason",
        stabilityoracleStatus: "pending",
      };

      enrichBiophysicalResult.mockImplementation((foldx, remoteJobs, structureProvenance) => ({
        ...(foldx as Record<string, unknown>),
        remoteJobs,
        structureProvenance,
      }));
      runRaspLocal.mockReturnValue(raspGate.promise);
      runStabilityOracleAnalysisDetailed.mockReturnValue(oracleGate.promise);
      getJobPollSnapshot.mockResolvedValue({
        status: "running",
        createdAt: 1,
        startedAt: 2,
        data: {
          phase: "modelling",
          mutation: data.mutation,
          remoteJobs: { ...staleSnapshot },
          structureProvenance: { source: "alphafold" },
          foldxUpdate: null,
        },
      });
      // Real BiophysicalJobQueue.applyJobDataMutation contract on error/missing row: resolves to null (never rejects).
      mutateJobData.mockResolvedValue(null);

      const jobId = "job-null-mutate-coalesce";
      const companions = startFoldxCompanions(jobId, data);
      await flushTurn();

      // ProtVar was already "done" in staleSnapshot, so RaSP and StabilityOracle coalesced their "pending" updates into Batch 1.
      expect(mutateJobData).toHaveBeenCalledTimes(1);

      // Resolve both companions in the same microtask turn so their completion publishRemoteJobs calls coalesce into Batch 2.
      raspGate.resolve({ score: 0.42, reason: null, source: "alphafold" });
      oracleGate.resolve({ kind: "value", result: { ddG: 1.85 } });

      const out = await finishFoldxQueueJob(jobId, data, result({ foldxMean: 0.7 }), companions);

      expect(out.remoteJobs).toMatchObject({
        thermompnnStatus: "done",
        thermompnnVal: -1.42,
        protvarStatus: "done",
        protvarVal: 0.95,
        raspStatus: "done",
        raspVal: 0.42,
        raspSource: "alphafold",
        raspError: null,
        stabilityoracleStatus: "done",
        stabilityoracleVal: 1.85,
        stabilityoracleError: null,
      });
      expect("raspReason" in out.remoteJobs).toBe(true);
      expect(out.remoteJobs.raspReason).toBeUndefined();
      expect(mutateJobData).toHaveBeenCalledTimes(3);
      expect(warnSpy).toHaveBeenCalled();

      // Verify per-jobId fallback map & authoritative flag cleanup after completion:
      // 1) A subsequent finish for the same jobId with no new companion publishes must not retain prior fallback keys.
      getJobPollSnapshot.mockResolvedValueOnce({
        status: "running",
        createdAt: 1,
        startedAt: 2,
        data: {
          phase: "modelling",
          mutation: data.mutation,
          remoteJobs: { thermompnnStatus: "done", thermompnnVal: -0.5 },
          structureProvenance: { source: "alphafold" },
          foldxUpdate: null,
        },
      });
      const afterCleanup = await finishFoldxQueueJob(jobId, data, result({ foldxMean: 0.7 }), Promise.resolve());
      expect(afterCleanup.remoteJobs).toEqual({ thermompnnStatus: "done", thermompnnVal: -0.5 });

      // 2) Reusing the same jobId when mutateJobData succeeds must not remain fallback-authoritative over newer persisted updates.
      let liveRemoteJobs: Record<string, unknown> = { protvarStatus: "done", stabilityoracleStatus: "done" };
      runRaspLocal.mockResolvedValueOnce({ score: 0.11, reason: null, source: "alphafold" });
      getJobPollSnapshot.mockImplementation(async () => ({
        status: "running",
        createdAt: 1,
        startedAt: 2,
        data: {
          phase: "modelling",
          mutation: data.mutation,
          remoteJobs: { ...liveRemoteJobs },
          structureProvenance: { source: "alphafold" },
          foldxUpdate: null,
        },
      }));
      mutateJobData.mockImplementation(async (_id: string, fn: (cur: any) => any) => {
        const next = fn({ remoteJobs: liveRemoteJobs });
        if (next?.remoteJobs) {
          liveRemoteJobs = { ...next.remoteJobs, raspVal: 0.99, thermompnnStatus: "done", thermompnnVal: -2.25 };
        }
        return next;
      });
      const rerunCompanions = startFoldxCompanions(jobId, data);
      const rerunOut = await finishFoldxQueueJob(jobId, data, result({ foldxMean: 0.7 }), rerunCompanions);
      expect(rerunOut.remoteJobs).toMatchObject({
        raspStatus: "done",
        raspVal: 0.99,
        thermompnnStatus: "done",
        thermompnnVal: -2.25,
      });

      // 3) Verify cleanup in finishFoldxQueueJob's finally block when companions reject.
      const failedJobId = "job-null-companion-reject";
      mutateJobData.mockResolvedValue(null);
      getJobPollSnapshot.mockResolvedValue({
        status: "running",
        createdAt: 1,
        startedAt: 2,
        data: {
          phase: "modelling",
          mutation: data.mutation,
          remoteJobs: { protvarStatus: "done", stabilityoracleStatus: "done" },
          structureProvenance: null,
          foldxUpdate: null,
        },
      });
      runRaspLocal.mockResolvedValueOnce({ score: 0.63, reason: null, source: "alphafold" });
      await startFoldxCompanions(failedJobId, data);
      const boomCompanions = Promise.reject(new Error("companion failure"));
      void boomCompanions.catch(() => {});
      await expect(finishFoldxQueueJob(failedJobId, data, result({}), boomCompanions)).rejects.toThrow("companion failure");

      getJobPollSnapshot.mockResolvedValueOnce({
        status: "running",
        createdAt: 1,
        startedAt: 2,
        data: {
          phase: "modelling",
          mutation: data.mutation,
          remoteJobs: {},
          structureProvenance: null,
          foldxUpdate: null,
        },
      });
      const afterRejectCleanup = await finishFoldxQueueJob(failedJobId, data, result({}), Promise.resolve());
      expect(afterRejectCleanup.remoteJobs).toEqual({});
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("bounds abandoned fallback entries to 500 entries and preserves active jobs inside the limit", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const staleSnapshot = {
        protvarStatus: "done",
        stabilityoracleStatus: "done",
        raspStatus: "pending",
      };
      enrichBiophysicalResult.mockImplementation((foldx, remoteJobs, structureProvenance) => ({
        ...(foldx as Record<string, unknown>),
        remoteJobs,
        structureProvenance,
      }));
      getJobPollSnapshot.mockResolvedValue({
        status: "running",
        createdAt: 1,
        startedAt: 2,
        data: {
          phase: "modelling",
          mutation: data.mutation,
          remoteJobs: { ...staleSnapshot },
          structureProvenance: null,
          foldxUpdate: null,
        },
      });
      mutateJobData.mockResolvedValue(null);

      runRaspLocal.mockResolvedValueOnce({ score: 0.11, reason: null, source: "alphafold" });
      await startFoldxCompanions("job-evict-0", data);

      for (let i = 1; i <= 500; i += 1) {
        runRaspLocal.mockResolvedValueOnce({ score: 0.2 + i * 0.001, reason: null, source: "alphafold" });
        await startFoldxCompanions(`job-evict-${i}`, data);
      }

      const evicted = await finishFoldxQueueJob("job-evict-0", data, result({}), Promise.resolve());
      expect(evicted.remoteJobs).toEqual(staleSnapshot);

      const oldestRetained = await finishFoldxQueueJob("job-evict-1", data, result({}), Promise.resolve());
      expect(oldestRetained.remoteJobs).toMatchObject({ raspStatus: "done", raspVal: 0.201 });

      const newestRetained = await finishFoldxQueueJob("job-evict-500", data, result({}), Promise.resolve());
      expect(newestRetained.remoteJobs).toMatchObject({ raspStatus: "done", raspVal: 0.7 });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("expires abandoned fallback entries after the 2-hour TTL while preserving active jobs before expiry", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    // lru-cache holds a module-level reference to `performance` (`defaultPerf`), so spy on `.now` in place.
    let fakeNow = performance.now();
    const perfNowSpy = vi.spyOn(performance, "now").mockImplementation(() => fakeNow);
    try {
      const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
      const staleSnapshot = {
        protvarStatus: "done",
        stabilityoracleStatus: "done",
        raspStatus: "pending",
      };
      enrichBiophysicalResult.mockImplementation((foldx, remoteJobs, structureProvenance) => ({
        ...(foldx as Record<string, unknown>),
        remoteJobs,
        structureProvenance,
      }));
      getJobPollSnapshot.mockResolvedValue({
        status: "running",
        createdAt: 1,
        startedAt: 2,
        data: {
          phase: "modelling",
          mutation: data.mutation,
          remoteJobs: { ...staleSnapshot },
          structureProvenance: null,
          foldxUpdate: null,
        },
      });
      mutateJobData.mockResolvedValue(null);

      runRaspLocal.mockResolvedValueOnce({ score: 0.73, reason: null, source: "alphafold" });
      await startFoldxCompanions("job-ttl-fresh", data);
      runRaspLocal.mockResolvedValueOnce({ score: 0.84, reason: null, source: "alphafold" });
      await startFoldxCompanions("job-ttl-expired", data);

      fakeNow += TWO_HOURS_MS - 1000;
      const beforeExpiry = await finishFoldxQueueJob("job-ttl-fresh", data, result({}), Promise.resolve());
      expect(beforeExpiry.remoteJobs).toMatchObject({ raspStatus: "done", raspVal: 0.73 });

      fakeNow += 2000;
      // Wait past lru-cache's default 1ms ttlResolution debounce so cachedNow refreshes.
      await new Promise((resolve) => setTimeout(resolve, 5));
      const afterExpiry = await finishFoldxQueueJob("job-ttl-expired", data, result({}), Promise.resolve());
      expect(afterExpiry.remoteJobs).toEqual(staleSnapshot);
    } finally {
      perfNowSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("cleans up fallback entries on runFoldxQueueJobOnServer abort and on pre-finish errors", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const staleSnapshot = {
        protvarStatus: "done",
        stabilityoracleStatus: "done",
        raspStatus: "pending",
      };
      enrichBiophysicalResult.mockImplementation((foldx, remoteJobs, structureProvenance) => ({
        ...(foldx as Record<string, unknown>),
        remoteJobs,
        structureProvenance,
      }));
      getJobPollSnapshot.mockResolvedValue({
        status: "running",
        createdAt: 1,
        startedAt: 2,
        data: {
          phase: "modelling",
          mutation: data.mutation,
          remoteJobs: { ...staleSnapshot },
          structureProvenance: null,
          foldxUpdate: null,
        },
      });
      mutateJobData.mockResolvedValue(null);

      // 1) Abort cleanup path in runFoldxQueueJobOnServer
      const controller = new AbortController();
      runRaspLocal.mockResolvedValueOnce({ score: 0.61, reason: null, source: "alphafold" });
      generateMutantPdb.mockImplementationOnce(async () => {
        await flushTurn();
        controller.abort();
        throw new Error("aborted");
      });
      await expect(runFoldxQueueJobOnServer(data, controller.signal, "job-abort-cleanup")).rejects.toThrow("aborted");
      await flushTurn();
      await flushTurn();
      const afterAbort = await finishFoldxQueueJob("job-abort-cleanup", data, result({}), Promise.resolve());
      expect(afterAbort.remoteJobs).toEqual(staleSnapshot);

      // 2) Pre-finish error path (resolveFoldxReadiness throws before finishFoldxQueueJob is entered)
      runRaspLocal.mockResolvedValueOnce({ score: 0.62, reason: null, source: "alphafold" });
      resolveFoldxReadiness.mockImplementationOnce(() => {
        throw new Error("readiness boom");
      });
      await expect(runFoldxQueueJobOnServer(data, undefined, "job-prefinish-error")).rejects.toThrow("readiness boom");
      await flushTurn();
      await flushTurn();
      const afterPrefinishError = await finishFoldxQueueJob("job-prefinish-error", data, result({}), Promise.resolve());
      expect(afterPrefinishError.remoteJobs).toEqual(staleSnapshot);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
