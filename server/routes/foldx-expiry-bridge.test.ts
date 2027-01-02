import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import fs from "fs";
import os from "os";
import path from "path";
import type { Server } from "http";
import type { AddressInfo } from "net";

const mocks = vi.hoisted(() => ({
  generateMutantPdb: vi.fn(),
  submitThermoMpnnJob: vi.fn(),
  runRaspLocal: vi.fn(),
  runStabilityOracleAnalysisDetailed: vi.fn(),
  fetchProtVarFoldx: vi.fn(),
  resolveStructure: vi.fn(),
  p2rankCapability: vi.fn(),
}));

vi.mock("../services/structure/pocket/java-detector.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/structure/pocket/java-detector.ts")>();
  return { ...actual, checkP2RankCapability: () => mocks.p2rankCapability() ?? actual.checkP2RankCapability() };
});

vi.mock("../services/stability/biophysics.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/stability/biophysics.ts")>();
  return {
    ...actual,
    generateMutantPdb: (...args: unknown[]) => mocks.generateMutantPdb(...args),
    submitThermoMpnnJob: (...args: unknown[]) => mocks.submitThermoMpnnJob(...args),
    runRaspLocal: (...args: unknown[]) => mocks.runRaspLocal(...args),
    runStabilityOracleAnalysisDetailed: (...args: unknown[]) => mocks.runStabilityOracleAnalysisDetailed(...args),
  };
});

vi.mock("../services/external-api/protvar.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/external-api/protvar.ts")>();
  return {
    ...actual,
    fetchProtVarFoldx: (...args: unknown[]) => mocks.fetchProtVarFoldx(...args),
  };
});

vi.mock("../services/structure/structure-resolver.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/structure/structure-resolver.ts")>();
  return {
    ...actual,
    resolveStructure: (...args: unknown[]) => mocks.resolveStructure(...args),
  };
});

import { apiRouter } from "../routes.ts";
import { adapterRegistry } from "../services/external-api/adapters/service-adapters.ts";
import { BiophysicalJobQueue } from "../services/infra/biophysical-queue.ts";
import { _resetHostProbe, _setToolRunner } from "../services/infra/host-probe.ts";
import { buildFoldxCacheKey, resetActiveFoldxJobs } from "../services/infra/foldx-job-registry.ts";
import { clearInFlightRemoteSubmissions } from "./biophysics/generation.ts";
import { runFoldxQueueJobOnServer } from "../services/stability/foldx-queue-job.ts";
import {
  clearMutantCacheForTests,
  getMutantFromCache,
  settleCacheWritesForTests,
  writeMutantToCache,
} from "../services/stability/foldx/cache.ts";
import { closeAccountsDb, createUser, insertAgentToken, updateAgentReport } from "../auth/store.ts";
import { hashPassword } from "../auth/password.ts";
import { AGENT_PROTOCOL_VERSION, type AgentHostReport } from "../../src/shared/agentProtocol.ts";

const FOLDX_FLOOR = 1024 * 1024;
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

describe("BC-01: HTTP routes FoldX expiry & companion-only fallback", () => {
  let root: string;
  let cacheDir: string;
  let server: Server | null = null;
  let baseUrl = "";
  let fakeNow: number | null = null;
  const realDateNow = Date.now.bind(Date);
  const savedEnv: Record<string, string | undefined> = {};

  function installBinary(name: string): string {
    const binDir = path.join(root, name.replace(/[^a-z0-9._-]/gi, "_"));
    fs.mkdirSync(binDir, { recursive: true });
    const binPath = path.join(binDir, name);
    fs.writeFileSync(binPath, Buffer.alloc(FOLDX_FLOOR + 16));
    fs.writeFileSync(path.join(binDir, "rotabase.txt"), "rotabase");
    process.env.FOLDX_BINARY = binPath;
    process.env.FOLDX_DIR = binDir;
    return binPath;
  }

  function stubCompanions(thermoDelayMs = 70) {
    mocks.submitThermoMpnnJob.mockImplementation(async () => {
      if (thermoDelayMs) await new Promise((r) => setTimeout(r, thermoDelayMs));
      return { status: "done", jobId: null, prediction: 1.75 };
    });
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
    mocks.resolveStructure.mockResolvedValue({
      pdbText: WT_PDB,
      provenance: { source: "alphafold", chainId: "A", afdbVersion: "v4" },
    });
  }

  async function startHttpServer() {
    const app = express();
    app.use("/api/v1", apiRouter);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/v1`;
        resolve();
      });
    });
  }

  beforeEach(() => {
    for (const k of ["FOLDX_BINARY", "FOLDX_DIR", "FOLDX_CACHE_DIR", "COMPUTE_ROUTING", "BOX64_PATH", "APP_API_TOKEN", "APP_SESSION_SECRET"]) {
      savedEnv[k] = process.env[k];
    }
    root = fs.mkdtempSync(path.join(os.tmpdir(), "foldx-expiry-routes-"));
    cacheDir = path.join(root, "cache");
    fs.mkdirSync(cacheDir, { recursive: true });
    process.env.FOLDX_CACHE_DIR = cacheDir;
    process.env.BOX64_PATH = path.join(root, "no-box64");
    delete process.env.COMPUTE_ROUTING;

    fakeNow = null;
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow ?? realDateNow());

    mocks.generateMutantPdb.mockReset();
    mocks.submitThermoMpnnJob.mockReset();
    mocks.runRaspLocal.mockReset();
    mocks.runStabilityOracleAnalysisDetailed.mockReset();
    mocks.fetchProtVarFoldx.mockReset();
    mocks.resolveStructure.mockReset();
    mocks.p2rankCapability.mockReset();

    clearMutantCacheForTests();
    clearInFlightRemoteSubmissions();
    resetActiveFoldxJobs();
    closeAccountsDb();
    _resetHostProbe();
    BiophysicalJobQueue.resetForTesting();
  });

  afterEach(async () => {
    await settleCacheWritesForTests();
    BiophysicalJobQueue.resetForTesting();
    resetActiveFoldxJobs();
    clearInFlightRemoteSubmissions();
    closeAccountsDb();
    _setToolRunner(null);
    _resetHostProbe();
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    vi.restoreAllMocks();
    Object.defineProperty(process, "platform", originalPlatform);
    Object.defineProperty(process, "arch", originalArch);
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("reports expired vs available-via-agent across /diagnostics and /capabilities", async () => {
    setHost("linux", "x64");
    installBinary("foldx_20261231");
    fakeNow = LINUX_AFTER_MIDNIGHT;

    vi.spyOn(adapterRegistry, "checkAllHealth").mockResolvedValue({});
    await startHttpServer();

    const diagExpired = await (await fetch(`${baseUrl}/diagnostics`)).json();
    expect(diagExpired.foldxReady).toBe(false);
    expect(diagExpired.foldxDetail).toMatchObject({
      state: "expired",
      binaryFound: true,
      buildExpiry: "2026-12-31",
      buildExpired: true,
      availableViaAgent: false,
    });

    const capExpired = await (await fetch(`${baseUrl}/capabilities`)).json();
    const linuxExpired = capExpired.engines.find((e: any) => e.id === "foldx_linux_elf");
    expect(linuxExpired.status).toBe("unavailable");
    expect(linuxExpired.details).toMatchObject({
      buildExpiry: "2026-12-31",
      buildExpired: true,
      readinessState: "expired",
      availableViaAgent: false,
    });
    expect(linuxExpired.details.missing).toContain("expired_build");

    process.env.APP_API_TOKEN = "test-token-fixed-length-32-chars-ok!";
    process.env.APP_SESSION_SECRET = "test-session-secret-fixed-32-chars!";
    const password = "correct horse battery";
    const user = createUser({ email: "lab@example.org", displayName: "Lab", passwordHash: await hashPassword(password), role: "member", now: LINUX_AFTER_MIDNIGHT });
    insertAgentToken({ id: "agent-1", userId: user.id, tokenHash: "tok-hash-1", name: "Workstation", now: LINUX_AFTER_MIDNIGHT });
    updateAgentReport("agent-1", {
      now: LINUX_AFTER_MIDNIGHT,
      hostJson: JSON.stringify(agentReport({ foldxBundleVersion: "2027-12-31" })),
      paused: false,
    });

    // A computer serves only its owner: a reader without an account is told nothing about it.
    const diagAnonymous = await (await fetch(`${baseUrl}/diagnostics`)).json();
    expect(diagAnonymous.foldxDetail).toMatchObject({ state: "expired", availableViaAgent: false });

    const login = await fetch(`${baseUrl}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "lab@example.org", password }),
    });
    expect(login.status).toBe(200);
    const asOwner = { headers: { cookie: login.headers.getSetCookie().find((c) => c.startsWith("mse_session="))!.split(";")[0] } };

    const diagAgent = await (await fetch(`${baseUrl}/diagnostics`, asOwner)).json();
    expect(diagAgent.foldxReady).toBe(false);
    expect(diagAgent.foldxDetail).toMatchObject({
      state: "available-via-agent",
      buildExpiry: "2026-12-31",
      buildExpired: true,
      availableViaAgent: true,
    });

    const capAgent = await (await fetch(`${baseUrl}/capabilities`, asOwner)).json();
    const linuxAgent = capAgent.engines.find((e: any) => e.id === "foldx_linux_elf");
    expect(linuxAgent.status).toBe("unavailable");
    expect(linuxAgent.details).toMatchObject({
      buildExpiry: "2026-12-31",
      buildExpired: true,
      readinessState: "available-via-agent",
      availableViaAgent: true,
    });
  });

  it("reports an installed tool that failed its self-test as not ready on /diagnostics and /capabilities", async () => {
    setHost("linux", "x64");
    installBinary("foldx");
    mocks.p2rankCapability.mockResolvedValue({
      installed: true, path: "/opt/p2rank/prank", javaHome: "", javaVersionCompatible: true, javaVersion: "17.0", ready: true, status: "ready",
    });
    vi.spyOn(adapterRegistry, "checkAllHealth").mockResolvedValue({});
    await startHttpServer();
    const read = async () => ({
      diagnostics: await (await fetch(`${baseUrl}/diagnostics`)).json(),
      p2rank: (await (await fetch(`${baseUrl}/capabilities`)).json()).engines.find((e: any) => e.id === "p2rank"),
    });

    const before = await read();
    expect(before.diagnostics).toMatchObject({ foldxReady: true, p2rankReady: true, p2rankStatus: "ready" });
    expect(before.p2rank.status).toBe("ready");

    _resetHostProbe([
      { name: "foldx", version: "5.1", verified: false, selfTest: "failed" },
      { name: "p2rank", version: "unknown", verified: false, selfTest: "failed" },
    ]);

    const after = await read();
    expect(after.diagnostics).toMatchObject({
      foldxReady: false, foldxDetail: { state: "unavailable", binaryFound: true }, p2rankReady: false, p2rankStatus: "unavailable",
    });
    expect(after.p2rank).toMatchObject({ status: "unavailable", details: { ready: false } });
  });

  it("POST /generate-mutant under COMPUTE_ROUTING=on settles delayed ThermoMPNN + all 4 companions with zero FoldX spawn and recovers after renewal", async () => {
    setHost("linux", "x64");
    installBinary("foldx_20261231");
    fakeNow = LINUX_AFTER_MIDNIGHT;
    process.env.COMPUTE_ROUTING = "on";
    _resetHostProbe([
      { name: "foldx", version: "5.1", verified: false, selfTest: "failed" },
      { name: "p2rank", version: "2.6-alpha", verified: true, selfTest: "passed" },
    ]);

    stubCompanions(80);
    BiophysicalJobQueue.initialize(2, async (_type, data, signal, jobId) =>
      runFoldxQueueJobOnServer(data, signal, jobId),
    );
    await startHttpServer();

    const submitRes = await fetch(`${baseUrl}/generate-mutant`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mutation: MUTATION, uniprotId: UNIPROT }),
    });
    expect(submitRes.status).toBe(200);
    const { foldxJobId } = await submitRes.json();

    const poll = await waitFor(async () => {
      const r = await (await fetch(`${baseUrl}/foldx-job/${foldxJobId}`)).json();
      return r.status === "completed" ? r : null;
    });

    expect(mocks.generateMutantPdb).not.toHaveBeenCalled();
    expect(poll.thermompnnStatus).toBe("done");
    expect(poll.result.status).toBe("unavailable");
    expect(poll.result.foldxUnavailableReason).toBe("build_expired");
    expect(poll.result.energetics).toMatchObject({
      foldxMean: null,
      foldxStatus: "unavailable",
      foldxUnavailableReason: "build_expired",
      foldxBuildExpired: true,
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

    const cacheKey = buildFoldxCacheKey(WT_PDB, MUTATION, {});
    expect(await getMutantFromCache(cacheKey)).toBeNull();

    // Renew binary and confirm FoldX executes fresh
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

    const renewedSubmit = await (
      await fetch(`${baseUrl}/generate-mutant`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mutation: MUTATION, uniprotId: UNIPROT }),
      })
    ).json();
    const renewedPoll = await waitFor(async () => {
      const r = await (await fetch(`${baseUrl}/foldx-job/${renewedSubmit.foldxJobId}`)).json();
      return r.status === "completed" ? r : null;
    });
    expect(mocks.generateMutantPdb).toHaveBeenCalledTimes(1);
    expect(renewedPoll.result.status).toBe("success");
    expect(renewedPoll.result.energetics.foldxMean).toBe(3.25);
  });

  it("POST /generate-mutant under COMPUTE_ROUTING=shadow across Windows midnight rollover awaits delayed ThermoMPNN and skips FoldX", async () => {
    setHost("win32", "x64");
    installBinary("foldx_1_20270131.exe");
    fakeNow = WIN_BEFORE_MIDNIGHT;
    process.env.COMPUTE_ROUTING = "shadow";
    _resetHostProbe([
      { name: "foldx", version: "5.1", verified: true, selfTest: "passed" },
      { name: "p2rank", version: "2.6-alpha", verified: true, selfTest: "passed" },
    ]);

    stubCompanions(60);
    const queue = BiophysicalJobQueue.initialize(2, async (_type, data, signal, jobId) =>
      runFoldxQueueJobOnServer(data, signal, jobId),
    );
    queue.pauseProcessing();
    await startHttpServer();

    const submitRes = await fetch(`${baseUrl}/generate-mutant`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mutation: MUTATION, uniprotId: UNIPROT }),
    });
    expect(submitRes.status).toBe(200);
    const { foldxJobId } = await submitRes.json();

    fakeNow = WIN_AFTER_MIDNIGHT;
    queue.resumeProcessing();

    const poll = await waitFor(async () => {
      const r = await (await fetch(`${baseUrl}/foldx-job/${foldxJobId}`)).json();
      return r.status === "completed" ? r : null;
    });

    expect(mocks.generateMutantPdb).not.toHaveBeenCalled();
    expect(poll.thermompnnStatus).toBe("done");
    expect(poll.result.status).toBe("unavailable");
    expect(poll.result.foldxUnavailableReason).toBe("build_expired");
    expect(poll.result.energetics).toMatchObject({
      foldxMean: null,
      foldxStatus: "unavailable",
      foldxUnavailableReason: "build_expired",
      foldxBuildExpired: true,
      thermompnn: 1.75,
      stabilityoracle: 2.1,
      rasp: 1.4,
      protvar: 2.4,
      evidenceComplete: true,
      pendingTools: [],
    });
  });
});
