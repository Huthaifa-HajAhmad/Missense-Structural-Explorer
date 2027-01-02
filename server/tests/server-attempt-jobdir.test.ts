/**
 * The queue worker registered by `server.ts` gives every attempt of a job its own folder.
 *
 * A job recovered after a crash still names the folder of the run that died. FoldX appends to an existing
 * Dif_wt.fxout, so running in that folder again would average rows of two runs into one ΔΔG.
 *
 * `server.ts` starts the server when it is imported, so what it starts is replaced here and only the worker
 * it hands to the queue is run.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

type Worker = (type: string, data: any, signal: AbortSignal | undefined, jobId: string) => Promise<any>;

// An outside address: the real sidecar supervisor then starts no Python model server.
vi.hoisted(() => { process.env.SIDECAR_URL = "http://sidecar.invalid"; });

const captured = vi.hoisted(() => ({
  worker: null as Worker | null,
  engineDirs: [] as string[],
  engineSawOldOutput: [] as boolean[],
}));

const runEngine = vi.hoisted(() => async (dir: string) => {
  const fsp = await import("fs");
  captured.engineDirs.push(dir);
  captured.engineSawOldOutput.push(fsp.existsSync(`${dir}/Dif_wt.fxout`));
  fsp.mkdirSync(dir, { recursive: true });
  return { status: "success" };
});

vi.mock("../services/infra/biophysical-queue.ts", () => ({
  BiophysicalJobQueue: {
    initialize: (_concurrency: number, worker: Worker) => { captured.worker = worker; },
    getInstance: () => ({ shutdown: vi.fn() }),
  },
}));
vi.mock("../services/stability/foldx-queue-job.ts", () => ({
  runFoldxQueueJobOnServer: (data: { jobDir: string }) => runEngine(data.jobDir),
}));
vi.mock("../services/stability/biophysics.ts", () => ({
  initializeRaspDatabase: async () => {},
  findBindingPocket: (_pdb: string, _index: number, jobDir: string) => runEngine(jobDir),
}));
vi.mock("../services/stability/foldx/runner.ts", () => ({ deferFoldxJobDirCleanup: () => false }));
vi.mock("../utils.ts", () => ({
  runTempJobsJanitor: vi.fn(),
  stopTempJobsJanitor: vi.fn(),
  AuditLogger: { purgeExpiredLogs: async () => 0 },
}));
vi.mock("../express-config.ts", () => ({ createExpressApp: async () => ({ listen: () => ({ on: vi.fn() }) }) }));
vi.mock("../graceful-shutdown.ts", () => ({ keepRunningOnUnhandledRejection: vi.fn(), registerGracefulShutdown: vi.fn() }));
vi.mock("../services/infra/host-probe.ts", () => ({ warmServerTools: vi.fn() }));
vi.mock("../services/external-api/alphagenome-client.ts", () => ({ warmAtlasGrpcChannel: async () => false }));
vi.mock("../services/external-api/constraint-snapshot.ts", () => ({ warmConstraintIndex: vi.fn() }));
vi.mock("../services/stability/biophysics-pool.ts", () => ({ shutdownPool: vi.fn() }));
vi.mock("../services/infra/analysis-db-pool.ts", () => ({ shutdownDbPool: vi.fn() }));
vi.mock("../services/infra/analysis-db.ts", () => ({ AnalysisDatabase: { closeInstance: vi.fn() } }));
vi.mock("../routes.ts", () => ({ activeBackgroundTasks: [] }));
vi.mock("../routes/state.ts", () => ({ closeStateStores: vi.fn() }));
vi.mock("../services/prediction/dbnsfp_local.ts", () => ({ closeLocalDbnsfpStore: vi.fn() }));
vi.mock("../services/llm/literature-rag.ts", () => ({ closeLiteratureDb: vi.fn() }));
vi.mock("../services/infra/observability-telemetry.ts", () => ({ closeObservabilityTelemetry: vi.fn() }));
vi.mock("dotenv", () => ({ default: { config: vi.fn() } }));

const jobsRoot = () => process.env.TEMP_JOBS_DIR as string;
const outside = fs.mkdtempSync(path.join(os.tmpdir(), "mse-outside-jobs-"));

/** The folder a run that died left behind, with its half-written FoldX output. */
function crashedJobDir(root: string, name: string): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "Dif_wt.fxout"), "rows of the run that died\n");
  return dir;
}

beforeAll(async () => {
  await import("../../server.ts");
  await vi.waitFor(() => expect(captured.worker).not.toBeNull());
});

afterAll(() => {
  fs.rmSync(outside, { recursive: true, force: true });
});

describe("queue worker job folders", () => {
  it.each(["foldx", "p2rank"])("runs a recovered %s job in a fresh folder and removes both folders", async (type) => {
    const legacy = crashedJobDir(jobsRoot(), `legacy-${type}`);

    await captured.worker!(type, { jobDir: legacy }, undefined, `job-${type}`);

    const used = captured.engineDirs.at(-1)!;
    expect(used).not.toBe(legacy);
    expect(path.dirname(used)).toBe(jobsRoot());
    expect(path.basename(used)).toMatch(new RegExp(`^job-${type}-[0-9a-f]{8}$`));
    expect(captured.engineSawOldOutput.at(-1)).toBe(false);
    expect(fs.existsSync(used)).toBe(false);
    expect(fs.existsSync(legacy)).toBe(false);
  });

  it("gives two attempts of one job two folders", async () => {
    await captured.worker!("foldx", {}, undefined, "job-twice");
    await captured.worker!("foldx", {}, undefined, "job-twice");

    const [first, second] = captured.engineDirs.slice(-2);
    expect(first).not.toBe(second);
  });

  it("never deletes a stored folder path that lies outside temp_jobs", async () => {
    const elsewhere = crashedJobDir(outside, "not-a-job-dir");

    await captured.worker!("foldx", { jobDir: elsewhere }, undefined, "job-outside");
    await captured.worker!("foldx", { jobDir: jobsRoot() }, undefined, "job-root");

    expect(fs.existsSync(elsewhere)).toBe(true);
    expect(fs.existsSync(jobsRoot())).toBe(true);
  });
});
