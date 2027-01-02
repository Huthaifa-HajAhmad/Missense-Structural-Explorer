import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

const mocks = vi.hoisted(() => ({
  generateMutantPdb: vi.fn(),
  runRaspLocal: vi.fn(),
  runStabilityOracleAnalysisDetailed: vi.fn(),
  fetchProtVarFoldx: vi.fn(),
}));

vi.mock("./biophysics.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./biophysics.ts")>();
  return {
    ...actual,
    generateMutantPdb: (...args: unknown[]) => mocks.generateMutantPdb(...args),
    runRaspLocal: (...args: unknown[]) => mocks.runRaspLocal(...args),
    runStabilityOracleAnalysisDetailed: (...args: unknown[]) => mocks.runStabilityOracleAnalysisDetailed(...args),
  };
});

vi.mock("../external-api/protvar.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../external-api/protvar.ts")>();
  return {
    ...actual,
    fetchProtVarFoldx: (...args: unknown[]) => mocks.fetchProtVarFoldx(...args),
  };
});

import { BiophysicalJobQueue, AdmissionError } from "../infra/biophysical-queue.ts";
import { recordTelemetry } from "../infra/compute-telemetry.ts";
import { _resetHostProbe, _setToolRunner, serverHostFacts, serverTools, serverToolsCached } from "../infra/host-probe.ts";
import {
  buildFoldxCacheKey,
  createDeferredThermoGate,
  registerJobThermoSettlement,
  resetActiveFoldxJobs,
} from "../infra/foldx-job-registry.ts";
import { runFoldxQueueJobOnServer } from "./foldx-queue-job.ts";
import { resolveFoldxReadiness } from "./foldx/readiness.ts";
import { clearMutantCacheForTests, getMutantFromCache, writeMutantToCache, settleCacheWritesForTests } from "./foldx/cache.ts";
import { decidePrewarm, PREWARM_OPT_IN_ENV } from "../infra/prewarm-manager.ts";
import { requestBackgroundRepair, resetBackgroundRepairForTests, backgroundRepairStatus } from "./foldx/background-repair.ts";
import { hasOnlineFoldxAgent } from "../infra/agent-registry.ts";
import { closeAccountsDb, createUser, insertAgentToken, updateAgentReport } from "../../auth/store.ts";
import { AGENT_PROTOCOL_VERSION, type AgentHostReport } from "../../../src/shared/agentProtocol.ts";
import { hostClassOf } from "../../../src/shared/computeRouting.ts";
import { buildEngineOutcomes } from "../../../src/shared/engineStatus.ts";
import { energeticsDataSchema } from "../../../src/shared/contracts.ts";

const FOLDX_FLOOR = 1024 * 1024;
const LINUX_BEFORE_MIDNIGHT = Date.parse("2026-12-31T23:59:59Z");
const LINUX_AFTER_MIDNIGHT = Date.parse("2027-01-01T00:00:01Z");
const WIN_BEFORE_MIDNIGHT = Date.parse("2027-01-31T23:59:59Z");
const WIN_AFTER_MIDNIGHT = Date.parse("2027-02-01T00:00:01Z");

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
const originalArch = Object.getOwnPropertyDescriptor(process, "arch")!;

function setHost(platform: "linux" | "win32", arch: "x64" | "arm64") {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  Object.defineProperty(process, "arch", { value: arch, configurable: true });
}

const WT_PDB = [
  "ATOM      1  N   VAL A 600      1.000   1.000   1.000  1.00 90.00           N",
  "ATOM      2  CA  VAL A 600      2.000   1.000   1.000  1.00 90.00           C",
  "ATOM      3  N   ALA A 601      4.000   1.000   1.000  1.00 90.00           N",
  "ATOM      4  CA  ALA A 601      5.000   1.000   1.000  1.00 90.00           C",
  "END",
].join("\n");

const MUTATION = "VA600E";
const UNIPROT = "P15056";

function agentReport(over: Partial<AgentHostReport> = {}): AgentHostReport {
  return {
    agentVersion: "1.0.0",
    protocol: AGENT_PROTOCOL_VERSION,
    os: "win32",
    arch: "x64",
    cores: 8,
    totalRamBytes: 16 * 1024 ** 3,
    freeRamBytes: 10 * 1024 ** 3,
    paused: false,
    tools: {
      foldx: { state: "ready", version: "5.1", detail: null },
      p2rank: { state: "ready", version: "2.6-alpha", detail: null },
    },
    foldxSource: "guided",
    foldxBundleVersion: "2027-12-31",
    ...over,
  };
}

async function waitFor<T>(fn: () => Promise<T | null | false | undefined>, timeoutMs = 5000): Promise<T> {
  const start = Date.now();
  while (true) {
    const val = await fn();
    if (val) return val;
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out after ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe("BC-01: FoldX expiry readiness & companion-only energetics fallback (services)", () => {
  let root: string;
  let cacheDir: string;
  let fakeNow: number | null = null;
  const realDateNow = Date.now.bind(Date);
  const savedEnv: Record<string, string | undefined> = {};

  function installBinary(name: string, withRotabase = true): string {
    const binDir = path.join(root, name.replace(/[^a-z0-9._-]/gi, "_"));
    fs.mkdirSync(binDir, { recursive: true });
    const binPath = path.join(binDir, name);
    fs.writeFileSync(binPath, Buffer.alloc(FOLDX_FLOOR + 16));
    if (withRotabase) {
      fs.writeFileSync(path.join(binDir, "rotabase.txt"), "rotabase");
    }
    process.env.FOLDX_BINARY = binPath;
    process.env.FOLDX_DIR = binDir;
    return binPath;
  }

  function stubCompanions() {
    mocks.runStabilityOracleAnalysisDetailed.mockResolvedValue({
      kind: "value",
      result: { ddG: 2.1, isStabilizing: false, contactsAnalyzed: 12, provenance: "StabilityOracle" },
    });
    mocks.runRaspLocal.mockResolvedValue({
      score: 1.4,
      reason: null,
      source: "alphafold",
    });
    mocks.fetchProtVarFoldx.mockResolvedValue({
      status: "found",
      ddg: 2.4,
      plddt: 92.5,
      model: "AF-P15056-F1",
    });
  }

  beforeEach(() => {
    for (const k of ["FOLDX_BINARY", "FOLDX_DIR", "FOLDX_CACHE_DIR", "COMPUTE_ROUTING", "BOX64_PATH", PREWARM_OPT_IN_ENV]) {
      savedEnv[k] = process.env[k];
    }
    root = fs.mkdtempSync(path.join(os.tmpdir(), "foldx-expiry-svc-"));
    cacheDir = path.join(root, "cache");
    fs.mkdirSync(cacheDir, { recursive: true });
    process.env.FOLDX_CACHE_DIR = cacheDir;
    process.env.BOX64_PATH = path.join(root, "no-box64");
    delete process.env.COMPUTE_ROUTING;

    fakeNow = null;
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow ?? realDateNow());

    mocks.generateMutantPdb.mockReset();
    mocks.runRaspLocal.mockReset();
    mocks.runStabilityOracleAnalysisDetailed.mockReset();
    mocks.fetchProtVarFoldx.mockReset();

    clearMutantCacheForTests();
    resetActiveFoldxJobs();
    resetBackgroundRepairForTests();
    closeAccountsDb();
    _resetHostProbe();
    BiophysicalJobQueue.resetForTesting();
  });

  afterEach(async () => {
    await settleCacheWritesForTests();
    BiophysicalJobQueue.setAgentHostsProvider(null);
    BiophysicalJobQueue.resetForTesting();
    resetActiveFoldxJobs();
    resetBackgroundRepairForTests();
    closeAccountsDb();
    _setToolRunner(null);
    _resetHostProbe();
    vi.restoreAllMocks();
    Object.defineProperty(process, "platform", originalPlatform);
    Object.defineProperty(process, "arch", originalArch);
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("folds the cached self-test verdict into readiness: a failure is not ready, a timeout or a later pass is", async () => {
    setHost("linux", "x64");
    installBinary("foldx");
    const banner = "***  FoldX 5.1 (c)  ***\n";
    let run = { code: 139, output: `${banner}Unhandled signal caught\n`, timedOut: false, spawnError: null as string | null };
    _setToolRunner(async () => run);

    expect(resolveFoldxReadiness(), "no self-test yet, so nothing counts against it").toMatchObject({ ready: true, state: "installed" });

    await serverTools(0);
    expect(resolveFoldxReadiness()).toMatchObject({ ready: false, state: "unavailable", binaryFound: true, buildExpired: false });
    expect(resolveFoldxReadiness({ agentAvailable: true })).toMatchObject({ ready: false, state: "available-via-agent" });

    run = { ...run, output: "", spawnError: "EACCES: permission denied" };
    await serverTools(11 * 60_000);
    expect(resolveFoldxReadiness().ready, "installed but cannot be started").toBe(false);

    run = { ...run, spawnError: null, timedOut: true };
    await serverTools(22 * 60_000);
    expect(resolveFoldxReadiness().ready, "a busy host proves nothing").toBe(true);

    run = { ...run, output: `${banner}Foldx will end\n`, timedOut: false };
    await serverTools(33 * 60_000);
    expect(resolveFoldxReadiness()).toMatchObject({ ready: true, state: "installed" });
  });

  it("transitions Linux foldx_20261231 and Windows foldx_1_20270131.exe cleanly across midnight rollovers", () => {
    setHost("linux", "x64");
    installBinary("foldx_20261231");

    expect(resolveFoldxReadiness({ now: Date.parse("2026-06-01T12:00:00Z") })).toMatchObject({
      ready: true,
      state: "installed",
      buildExpiry: "2026-12-31",
      buildExpired: false,
      expiring: false,
    });
    expect(resolveFoldxReadiness({ now: LINUX_BEFORE_MIDNIGHT })).toMatchObject({
      ready: true,
      state: "expiring",
      buildExpiry: "2026-12-31",
      buildExpired: false,
      expiring: true,
      daysUntilExpiry: 0,
    });
    expect(resolveFoldxReadiness({ now: LINUX_AFTER_MIDNIGHT })).toMatchObject({
      ready: false,
      state: "expired",
      buildExpiry: "2026-12-31",
      buildExpired: true,
      expiring: false,
      availableViaAgent: false,
    });
    expect(resolveFoldxReadiness({ now: LINUX_AFTER_MIDNIGHT, agentAvailable: true })).toMatchObject({
      ready: false,
      state: "available-via-agent",
      buildExpiry: "2026-12-31",
      buildExpired: true,
      availableViaAgent: true,
    });

    setHost("win32", "x64");
    installBinary("foldx_1_20270131.exe");

    expect(resolveFoldxReadiness({ now: WIN_BEFORE_MIDNIGHT })).toMatchObject({
      ready: true,
      state: "expiring",
      buildExpiry: "2027-01-31",
      buildExpired: false,
      expiring: true,
      daysUntilExpiry: 0,
    });
    expect(resolveFoldxReadiness({ now: WIN_AFTER_MIDNIGHT })).toMatchObject({
      ready: false,
      state: "expired",
      buildExpiry: "2027-01-31",
      buildExpired: true,
      expiring: false,
    });
  });

  it("checks online agent availability and ignores paused or expired agent FoldX bundles", () => {
    const user = createUser({ email: "lab@example.org", displayName: "Lab", passwordHash: "hash", role: "member", now: LINUX_AFTER_MIDNIGHT });
    insertAgentToken({ id: "agent-1", userId: user.id, tokenHash: "tok-hash-1", name: "Workstation", now: LINUX_AFTER_MIDNIGHT });
    updateAgentReport("agent-1", {
      now: LINUX_AFTER_MIDNIGHT,
      hostJson: JSON.stringify(agentReport({ foldxBundleVersion: "2027-12-31" })),
      paused: false,
    });

    // A reader without an account owns no computer, so another person's never counts for them.
    expect(hasOnlineFoldxAgent(null, LINUX_AFTER_MIDNIGHT)).toBe(false);
    expect(hasOnlineFoldxAgent(user.id, LINUX_AFTER_MIDNIGHT)).toBe(true);

    updateAgentReport("agent-1", {
      now: LINUX_AFTER_MIDNIGHT,
      hostJson: JSON.stringify(agentReport({ paused: true, foldxBundleVersion: "2027-12-31" })),
      paused: true,
    });
    expect(hasOnlineFoldxAgent(user.id, LINUX_AFTER_MIDNIGHT)).toBe(false);

    updateAgentReport("agent-1", {
      now: LINUX_AFTER_MIDNIGHT,
      hostJson: JSON.stringify(agentReport({
        paused: false,
        tools: {
          foldx: { state: "ready", version: "5.1", detail: null, expiry: "2026-12-31" },
          p2rank: { state: "ready", version: "2.6-alpha", detail: null },
        },
      })),
      paused: false,
    });
    expect(hasOnlineFoldxAgent(user.id, LINUX_AFTER_MIDNIGHT)).toBe(false);
  });

  it("blocks speculative prewarm and background repair once FoldX has expired", async () => {
    setHost("linux", "x64");
    installBinary("foldx_20261231");

    const prewarmParams = {
      gene: "BRAF",
      variant: "V600E",
      uniprotId: UNIPROT,
      pos: 600,
      wt1Letter: "V",
      mutant: "E",
      pdbMapping: { pdbId: "4MNE", chainId: "A" },
    };
    const prodEnv = { NODE_ENV: "production", [PREWARM_OPT_IN_ENV]: "true" };

    expect(decidePrewarm(prewarmParams, prodEnv, LINUX_BEFORE_MIDNIGHT)).toEqual({ dispatch: true });
    expect(decidePrewarm(prewarmParams, prodEnv, LINUX_AFTER_MIDNIGHT)).toEqual({
      dispatch: false,
      reason: "foldx-expired",
    });

    const expiredRepair = await requestBackgroundRepair(
      { wtPdb: WT_PDB, label: "BRAF V600E" },
      {
        enabled: () => true,
        emulated: () => false,
        slot: () => "shared",
        isIdle: () => true,
        repair: vi.fn(),
        isCached: async () => false,
        sleep: async () => {},
        now: () => LINUX_AFTER_MIDNIGHT,
        tempRoot: () => root,
        pollMs: 1,
        quietPolls: 1,
        maxWaitMs: 1000,
        foldxExpired: () => resolveFoldxReadiness({ now: LINUX_AFTER_MIDNIGHT }).buildExpired,
      },
    );
    expect(expiredRepair).toEqual({ status: "ineligible", reason: "FoldX build expired" });

    let clock = LINUX_BEFORE_MIDNIGHT;
    const repairSpy = vi.fn();
    const scheduled = await requestBackgroundRepair(
      { wtPdb: WT_PDB, label: "BRAF midnight" },
      {
        enabled: () => true,
        emulated: () => false,
        slot: () => "shared",
        isIdle: () => true,
        repair: repairSpy,
        isCached: async () => false,
        sleep: async () => {
          clock = LINUX_AFTER_MIDNIGHT;
        },
        now: () => clock,
        tempRoot: () => root,
        pollMs: 1,
        quietPolls: 1,
        maxWaitMs: 60_000,
        foldxExpired: () => resolveFoldxReadiness({ now: clock }).buildExpired,
      },
    );
    expect(scheduled.status).toBe("scheduled");
    if (scheduled.status === "scheduled") await scheduled.finished;
    expect(repairSpy).not.toHaveBeenCalled();
    expect(backgroundRepairStatus()[0]).toMatchObject({ state: "gave-up", detail: "FoldX build expired" });
  });

  it("COMPUTE_ROUTING=on: falls back to companion-only job, awaits delayed ThermoMPNN gate, never spawns FoldX or pollutes cache, and recovers after renewal", async () => {
    setHost("linux", "x64");
    installBinary("foldx_20261231");
    fakeNow = LINUX_AFTER_MIDNIGHT;
    process.env.COMPUTE_ROUTING = "on";
    _resetHostProbe([
      { name: "foldx", version: "5.1", verified: false, selfTest: "failed" },
      { name: "p2rank", version: "2.6-alpha", verified: true, selfTest: "passed" },
    ]);

    stubCompanions();
    const queue = BiophysicalJobQueue.initialize(2, async (_type, data, signal, jobId) =>
      runFoldxQueueJobOnServer(data, signal, jobId),
    );

    const directReject = await queue
      .pushJob("foldx", { wtPdb: WT_PDB, mutation: MUTATION }, { ownerId: "u1", residues: 150 })
      .catch((e) => e);
    expect(directReject).toBeInstanceOf(AdmissionError);
    expect(directReject.toolUnavailable).toBe(true);

    const gate = createDeferredThermoGate();
    const jobId = await queue.pushJob(
      "foldx",
      {
        wtPdb: WT_PDB,
        mutation: MUTATION,
        uniprotId: UNIPROT,
        options: {},
        structureProvenance: { source: "alphafold", chainId: "A" },
        remoteJobs: { thermompnnStatus: "pending", thermompnnError: null, thermompnnVal: null },
      },
      { ownerId: "u1", residues: 150, allowCompanionFallback: true },
    );
    registerJobThermoSettlement(jobId, gate.promise);

    // Delayed ThermoMPNN sidecar write settles after FoldX is skipped in 0ms
    setTimeout(async () => {
      await queue.mutateJobData(jobId, (cur: any) => ({
        ...cur,
        remoteJobs: {
          ...(cur?.remoteJobs || {}),
          thermompnnStatus: "done",
          thermompnnError: null,
          thermompnnVal: 1.75,
        },
      }));
      gate.resolve();
    }, 60);

    const settled = await waitFor(async () => {
      const s = await queue.getJobStatus(jobId);
      return s?.status === "completed" ? s : null;
    });

    expect(mocks.generateMutantPdb).not.toHaveBeenCalled();
    expect(settled.result.status).toBe("unavailable");
    expect(settled.result.foldxUnavailableReason).toBe("build_expired");
    expect(settled.result.pdb).toBeNull();
    expect(settled.result.ddG).toBeNull();
    expect(settled.result.thermompnnStatus).toBe("done");
    expect(settled.result.energetics).toMatchObject({
      foldxMean: null,
      foldxStatus: "unavailable",
      foldxUnavailableReason: "build_expired",
      foldxBuildExpired: true,
      foldxBinaryMissing: false,
      foldxRepairFailed: false,
      thermompnn: 1.75,
      stabilityoracle: 2.1,
      stabilityoracleStatus: "done",
      rasp: 1.4,
      raspStatus: "done",
      protvar: 2.4,
      protvarStatus: "done",
      evidenceComplete: true,
      pendingTools: [],
    });

    expect(energeticsDataSchema.safeParse(settled.result.energetics).success).toBe(true);

    const outcomes = buildEngineOutcomes({
      isFolding: false,
      foldingStatus: settled.result.status,
      foldingError: settled.result.error,
      foldxMean: settled.result.energetics.foldxMean,
      foldxBinaryMissing: settled.result.energetics.foldxBinaryMissing,
      foldxRepairFailed: settled.result.energetics.foldxRepairFailed,
      thermompnn: settled.result.energetics.thermompnn,
      thermompnnStatus: settled.result.thermompnnStatus,
      stabilityoracle: settled.result.energetics.stabilityoracle,
      stabilityoracleStatus: settled.result.energetics.stabilityoracleStatus,
      rasp: settled.result.energetics.rasp,
      raspStatus: settled.result.energetics.raspStatus,
      protvar: settled.result.energetics.protvar,
      protvarStatus: settled.result.energetics.protvarStatus,
    });
    const foldxOutcome = outcomes.find((o) => o.id === "foldx");
    expect(foldxOutcome?.state).toBe("not-installed");
    expect(foldxOutcome?.contributesToConsensus).toBe(false);

    const cacheKey = buildFoldxCacheKey(WT_PDB, MUTATION, {});
    expect(await getMutantFromCache(cacheKey)).toBeNull();

    // Renew binary -> fresh job runs FoldX and caches result
    installBinary("foldx_20271231");
    _resetHostProbe([
      { name: "foldx", version: "5.1", verified: true, selfTest: "passed" },
      { name: "p2rank", version: "2.6-alpha", verified: true, selfTest: "passed" },
    ]);
    mocks.generateMutantPdb.mockImplementation(async () => {
      const fresh = {
        pdb: WT_PDB,
        ddG: 3.25,
        status: "success",
        energetics: { foldxMean: 3.25, repairMode: "full", foldxRepairFailed: false },
      };
      writeMutantToCache(cacheKey, fresh);
      return fresh;
    });

    const renewedId = await queue.pushJob(
      "foldx",
      { wtPdb: WT_PDB, mutation: MUTATION, uniprotId: UNIPROT, options: {} },
      { ownerId: "u1", residues: 150, allowCompanionFallback: true },
    );
    const renewed = await waitFor(async () => {
      const s = await queue.getJobStatus(renewedId);
      return s?.status === "completed" ? s : null;
    });
    expect(mocks.generateMutantPdb).toHaveBeenCalledTimes(1);
    expect(renewed.result.status).toBe("success");
    expect(renewed.result.energetics.foldxMean).toBe(3.25);
    expect(await getMutantFromCache(cacheKey)).not.toBeNull();
  });

  it("COMPUTE_ROUTING=on: never bypasses an OOM ceiling refusal via companion fallback", async () => {
    setHost("linux", "x64");
    installBinary("foldx_20271231");
    fakeNow = LINUX_AFTER_MIDNIGHT;
    process.env.COMPUTE_ROUTING = "on";
    _resetHostProbe([
      { name: "foldx", version: "5.1", verified: true, selfTest: "passed" },
      { name: "p2rank", version: "2.6-alpha", verified: true, selfTest: "passed" },
    ]);

    const queue = BiophysicalJobQueue.initialize(1, async () => "ok");
    const db = (queue as any).sqliteQueue.db;
    const serverClass = hostClassOf(serverHostFacts());
    recordTelemetry(db, {
      jobId: "oom-1",
      type: "foldx",
      hostId: "server",
      hostClass: serverClass,
      residues: 500,
      repaired: false,
      runs: 5,
      wallMs: 1000,
      peakRssBytes: null,
      outcome: "oom",
      errorClass: "oom",
      toolVersion: "5.1",
      createdAt: LINUX_AFTER_MIDNIGHT,
    });
    recordTelemetry(db, {
      jobId: "oom-2",
      type: "foldx",
      hostId: "server",
      hostClass: serverClass,
      residues: 520,
      repaired: false,
      runs: 5,
      wallMs: 1000,
      peakRssBytes: null,
      outcome: "oom",
      errorClass: "oom",
      toolVersion: "5.1",
      createdAt: LINUX_AFTER_MIDNIGHT,
    });

    const err = await queue
      .pushJob("foldx", { wtPdb: WT_PDB, mutation: MUTATION }, { ownerId: "u1", residues: 600, allowCompanionFallback: true })
      .catch((e) => e);
    expect(err).toBeInstanceOf(AdmissionError);
    expect(err.toolUnavailable).toBe(false);
  });

  it("COMPUTE_ROUTING=shadow and midnight-rollover-while-queued: execution-time guard blocks FoldX spawn and settles all companions", async () => {
    setHost("win32", "x64");
    installBinary("foldx_1_20270131.exe");
    fakeNow = WIN_BEFORE_MIDNIGHT;
    process.env.COMPUTE_ROUTING = "shadow";
    _setToolRunner(async () => ({
      code: 4294967295,
      output: "FoldX 5.1 (c)\nNo pdbs for the run found\nFoldx will end\n",
      timedOut: false,
      spawnError: null,
    }));
    expect((await serverTools(WIN_BEFORE_MIDNIGHT)).find((t) => t.name === "foldx")?.verified).toBe(true);

    stubCompanions();
    const queue = BiophysicalJobQueue.initialize(2, async (_type, data, signal, jobId) =>
      runFoldxQueueJobOnServer(data, signal, jobId),
    );
    queue.pauseProcessing();

    const jobId = await queue.pushJob(
      "foldx",
      { wtPdb: WT_PDB, mutation: MUTATION, uniprotId: UNIPROT, options: {} },
      { ownerId: "u1", residues: 150, allowCompanionFallback: true },
    );

    fakeNow = WIN_AFTER_MIDNIGHT;
    expect((await serverToolsCached(WIN_AFTER_MIDNIGHT)).find((t) => t.name === "foldx")?.verified).toBe(false);
    queue.resumeProcessing();

    const settled = await waitFor(async () => {
      const s = await queue.getJobStatus(jobId);
      return s?.status === "completed" ? s : null;
    });

    expect(mocks.generateMutantPdb).not.toHaveBeenCalled();
    expect(settled.result.status).toBe("unavailable");
    expect(settled.result.foldxUnavailableReason).toBe("build_expired");
    expect(settled.result.energetics).toMatchObject({
      foldxMean: null,
      foldxStatus: "unavailable",
      foldxUnavailableReason: "build_expired",
      foldxBuildExpired: true,
      stabilityoracle: 2.1,
      rasp: 1.4,
      protvar: 2.4,
    });
    const cacheKey = buildFoldxCacheKey(WT_PDB, MUTATION, {});
    expect(await getMutantFromCache(cacheKey)).toBeNull();
  });

  it("COMPUTE_ROUTING=on: falls back to server companionOnly when an online agent is rejected by RAM/OOM ceiling and server FoldX is expired", async () => {
    setHost("linux", "x64");
    installBinary("foldx_20261231");
    fakeNow = LINUX_AFTER_MIDNIGHT;
    process.env.COMPUTE_ROUTING = "on";
    _resetHostProbe([
      { name: "foldx", version: "5.1", verified: false, selfTest: "failed" },
      { name: "p2rank", version: "2.6-alpha", verified: true, selfTest: "passed" },
    ]);

    stubCompanions();
    const queue = BiophysicalJobQueue.initialize(2, async (_type, data, signal, jobId) =>
      runFoldxQueueJobOnServer(data, signal, jobId),
    );

    const agentHost = {
      id: "agent:small-laptop",
      kind: "agent" as const,
      ownerId: "u1",
      label: "Small Laptop",
      online: true,
      arch: "x64" as const,
      emulated: false,
      os: "linux" as const,
      cores: 4,
      totalRamBytes: 4 * 1024 ** 3,
      freeRamBytes: 128 * 1024 ** 2,
      tools: [{ name: "foldx", version: "5.1", verified: true, selfTest: "passed" as const }],
      runningJobs: 0,
      runningCostMs: 0,
      queuedCostMs: 0,
      linkRttMs: 12,
      leaseLossRate: 0,
      minFreeBytes: 512 * 1024 ** 2,
    };
    const agentClass = hostClassOf(agentHost);
    expect(agentClass).not.toBe(hostClassOf(serverHostFacts()));
    BiophysicalJobQueue.setAgentHostsProvider((ownerId) => (ownerId === "u1" ? [agentHost] : []));

    const db = (queue as any).sqliteQueue.db;
    // Seed 8 measured peak-RAM samples so the fitted RAM headroom check rejects `agent:small-laptop`
    // (free 128 MiB - minFree 512 MiB = 0 B available vs ~2.5 GiB needed), plus 2 OOM rows at 500/520.
    for (let i = 0; i < 8; i++) {
      recordTelemetry(db, {
        jobId: `agent-ram-${i}`,
        type: "foldx",
        hostId: agentHost.id,
        hostClass: agentClass,
        residues: i % 2 === 0 ? 200 : 300,
        repaired: true,
        runs: 5,
        wallMs: 5_000,
        peakRssBytes: 2 * 1024 ** 3,
        outcome: "completed",
        errorClass: null,
        toolVersion: "5.1",
        createdAt: LINUX_AFTER_MIDNIGHT - (i + 1) * 1000,
      });
    }
    recordTelemetry(db, {
      jobId: "agent-oom-500",
      type: "foldx",
      hostId: agentHost.id,
      hostClass: agentClass,
      residues: 500,
      repaired: true,
      runs: 5,
      wallMs: 1_000,
      peakRssBytes: null,
      outcome: "oom",
      errorClass: "oom",
      toolVersion: "5.1",
      createdAt: LINUX_AFTER_MIDNIGHT,
    });
    recordTelemetry(db, {
      jobId: "agent-oom-520",
      type: "foldx",
      hostId: agentHost.id,
      hostClass: agentClass,
      residues: 520,
      repaired: true,
      runs: 5,
      wallMs: 1_000,
      peakRssBytes: null,
      outcome: "oom",
      errorClass: "oom",
      toolVersion: "5.1",
      createdAt: LINUX_AFTER_MIDNIGHT,
    });

    // When the owner explicitly requires their own computer, companion fallback must not override it.
    const myMachineErr = await queue
      .pushJob(
        "foldx",
        { wtPdb: WT_PDB, mutation: MUTATION, uniprotId: UNIPROT, options: {} },
        { ownerId: "u1", residues: 300, placementPref: "my_machine", allowCompanionFallback: true },
      )
      .catch((e) => e);
    expect(myMachineErr).toBeInstanceOf(AdmissionError);
    expect(myMachineErr.status).toBe(422);

    // Pure RAM-headroom rejection (300 residues) and learned OOM-ceiling rejection (600 residues)
    // both fall back cleanly onto server companionOnly execution when server FoldX is expired.
    for (const [label, residues] of [
      ["ram-headroom", 300],
      ["oom-ceiling", 600],
    ] as const) {
      const jobId = await queue.pushJob(
        "foldx",
        { wtPdb: WT_PDB, mutation: MUTATION, uniprotId: UNIPROT, options: {} },
        { ownerId: "u1", residues, allowCompanionFallback: true },
      );
      const jobRow = await queue.agentQueue().getJob(jobId);
      expect(jobRow?.placement, label).toBe("server");
      expect(jobRow?.data, label).toMatchObject({ companionOnly: true, foldxUnavailableReason: "build_expired" });

      const settled = await waitFor(async () => {
        const s = await queue.getJobStatus(jobId);
        return s?.status === "completed" ? s : null;
      });

      expect(mocks.generateMutantPdb).not.toHaveBeenCalled();
      expect(settled.result.status).toBe("unavailable");
      expect(settled.result.foldxUnavailableReason).toBe("build_expired");
      expect(settled.result.energetics).toMatchObject({
        foldxMean: null,
        foldxStatus: "unavailable",
        foldxUnavailableReason: "build_expired",
        foldxBuildExpired: true,
        stabilityoracle: 2.1,
        rasp: 1.4,
        protvar: 2.4,
        evidenceComplete: true,
      });
    }
  });
});
