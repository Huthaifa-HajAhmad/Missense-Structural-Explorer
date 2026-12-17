import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import express from "express";
import fs from "fs";
import os from "os";
import path from "path";
import type { Server } from "http";
import type { AddressInfo } from "net";
import JSZip from "jszip";

const mocks = vi.hoisted(() => ({
  generateMutantPdb: vi.fn(),
  runRaspLocal: vi.fn(),
  runStabilityOracleAnalysisDetailed: vi.fn(),
  fetchProtVarFoldx: vi.fn(),
}));

vi.mock("../services/stability/biophysics.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/stability/biophysics.ts")>();
  return {
    ...actual,
    generateMutantPdb: (...args: unknown[]) => mocks.generateMutantPdb(...args),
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

import { apiRouter } from "../routes.ts";
import { releaseStrandedPlacements } from "./agent.ts";
import { requestLogger, validateContentType } from "../middleware.ts";
import { closeAccountsDb, createUser, updateAgentReport } from "../auth/store.ts";
import { hashPassword } from "../auth/password.ts";
import { BiophysicalJobQueue, SQLiteQueue } from "../services/infra/biophysical-queue.ts";
import { _resetHostProbe } from "../services/infra/host-probe.ts";
import { clearMutantCacheForTests, getMutantFromCache, settleCacheWritesForTests } from "../services/stability/foldx/cache.ts";
import { runFoldxQueueJobOnServer } from "../services/stability/foldx-queue-job.ts";
import { buildFoldxCacheKey } from "../services/infra/foldx-job-registry.ts";
import { AGENT_PROTOCOL_VERSION, type AgentHostReport } from "../../src/shared/agentProtocol.ts";
import type { PlacementPref } from "../../src/shared/computeRouting.ts";

const PASSWORD = "correct horse battery";
const FOLDX_FLOOR = 1024 * 1024;
const DEC31_AFTER_MIDNIGHT = Date.parse("2027-01-01T00:00:01Z");
const JAN31_BEFORE_MIDNIGHT = Date.parse("2027-01-31T23:59:59Z");
const JAN31_AFTER_MIDNIGHT = Date.parse("2027-02-01T00:00:01Z");

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
const originalArch = Object.getOwnPropertyDescriptor(process, "arch")!;

function atom(serial: number, name: string, res: string, seq: number, x: number) {
  return `ATOM  ${String(serial).padStart(5)} ${name.padEnd(4)} ${res} A${String(seq).padStart(4)}    ${x.toFixed(3).padStart(8)}${"0.000".padStart(8)}${"0.000".padStart(8)}  1.00 90.00           ${name[0]}`;
}
const pdbOf = (residues: string[]) =>
  residues.flatMap((r, i) => [atom(i * 2 + 1, "N", r, i + 1, i * 3.8), atom(i * 2 + 2, "CA", r, i + 1, i * 3.8 + 1.4)]).join("\n") + "\nEND\n";

const WT_PDB = pdbOf(["ALA", "VAL", "GLY", "LEU"]);
const MUTATION = "VA2E";
const UNIPROT = "P15056";
/** How long an interrupted FoldX job waits for its computer (the default grace period). */
const GRACE_MS = 120_000;

let server: Server;
let base: string;
let defaultPasswordHash = "";

beforeAll(async () => {
  defaultPasswordHash = await hashPassword(PASSWORD);
  process.env.APP_API_TOKEN = "test-token-fixed-length-32-chars-ok!";
  process.env.APP_SESSION_SECRET = "test-session-secret-fixed-32-chars!";
  const app = express();
  app.set("trust proxy", 1);
  app.use(requestLogger);
  app.use(validateContentType);
  app.use("/api/v1", apiRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function call(
  method: string,
  p: string,
  opts: { cookie?: string; agent?: string; body?: unknown; raw?: Uint8Array; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  let body: BodyInit | undefined;
  if (opts.raw) {
    body = Buffer.from(opts.raw);
    headers["content-type"] ??= "application/zip";
  } else {
    const payload = opts.body === undefined && method === "POST" ? {} : opts.body;
    if (payload !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(payload);
    }
  }
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.agent) headers.authorization = `Bearer ${opts.agent}`;
  const res = await fetch(`${base}${p}`, { method, headers, body });
  const buf = Buffer.from(await res.arrayBuffer());
  let json: any = null;
  try {
    json = buf.length ? JSON.parse(buf.toString("utf8")) : null;
  } catch {
    json = null;
  }
  return {
    status: res.status,
    body: json,
    cookie: res.headers.getSetCookie().find((c) => c.startsWith("mse_session="))?.split(";")[0] ?? null,
  };
}

async function winFoldxZip(binaryName = "foldx_1_20270131.exe") {
  const zip = new JSZip();
  zip.file(`foldx5/${binaryName}`, new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 1, 2, 3, 4]));
  zip.file("foldx5/molecules/ALA.json", "{}");
  zip.file("foldx5/rotabase.txt", "rotabase");
  return zip.generateAsync({ type: "uint8array" });
}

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
      foldx: { state: "ready", version: "5.1", detail: null, expiry: "2027-01-31" },
      p2rank: { state: "ready", version: "2.6-alpha", detail: null },
    },
    foldxSource: "guided",
    foldxBundleVersion: null,
    ...over,
  };
}

const realDateNow = Date.now.bind(Date);

async function waitFor<T>(fn: () => Promise<T | null | false | undefined>, timeoutMs = 5000): Promise<T> {
  const start = realDateNow();
  while (true) {
    const val = await fn();
    if (val) return val;
    if (realDateNow() - start > timeoutMs) throw new Error(`Timed out after ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("BC-03: agent disconnect/rollover handback and COMPUTE_ROUTING=on matrix", () => {
  let root: string;
  let fakeNow: number | null = null;
  const saved: Record<string, string | undefined> = {};

  function installServerBinary(name: string) {
    const binDir = path.join(root, name.replace(/[^a-z0-9._-]/gi, "_"));
    fs.mkdirSync(binDir, { recursive: true });
    const binPath = path.join(binDir, name);
    fs.writeFileSync(binPath, Buffer.alloc(FOLDX_FLOOR + 16));
    fs.writeFileSync(path.join(binDir, "rotabase.txt"), "rotabase");
    process.env.FOLDX_BINARY = binPath;
    process.env.FOLDX_DIR = binDir;
  }

  function stubCompanions() {
    mocks.runStabilityOracleAnalysisDetailed.mockResolvedValue({
      kind: "value",
      result: { ddG: 1.9, isStabilizing: false, contactsAnalyzed: 8, provenance: "StabilityOracle" },
    });
    mocks.runRaspLocal.mockResolvedValue({
      score: 1.3,
      reason: null,
      source: "alphafold",
    });
    mocks.fetchProtVarFoldx.mockResolvedValue({
      status: "found",
      ddg: 2.2,
      plddt: 91.0,
      model: "AF-P15056-F1",
    });
  }

  async function person(email: string, role: "admin" | "member" = "member") {
    const user = createUser({ email, displayName: email.split("@")[0], passwordHash: defaultPasswordHash, role, now: Date.now() });
    const login = await call("POST", "/auth/login", { body: { email, password: PASSWORD } });
    expect(login.status).toBe(200);
    return { id: user.id, cookie: login.cookie as string };
  }

  async function onlineAgent(who: { cookie: string }, name = "Lab Win64", over: Partial<AgentHostReport> = {}) {
    const code = await call("POST", "/agent/pair", { cookie: who.cookie });
    const redeemed = await call("POST", "/agent/pair/redeem", { body: { code: code.body.code, name } });
    expect(redeemed.status).toBe(201);
    const { agentId, token } = redeemed.body as { agentId: string; token: string };
    const reg = await call("POST", "/agent/register", { agent: token, body: { report: agentReport(over) } });
    expect(reg.status).toBe(200);
    return { agentId, token, reg: reg.body };
  }

  function initExpiredServerQueue() {
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    Object.defineProperty(process, "arch", { value: "x64", configurable: true });
    installServerBinary("foldx_20261231");
    process.env.COMPUTE_ROUTING = "on";
    _resetHostProbe([
      { name: "foldx", version: "5.1", verified: false, selfTest: "failed" },
      { name: "p2rank", version: "2.6-alpha", verified: true, selfTest: "passed" },
    ]);
    stubCompanions();
    return BiophysicalJobQueue.initialize(2, async (_type, data, signal, jobId) => runFoldxQueueJobOnServer(data, signal, jobId));
  }

  function foldxJobPayload() {
    return { wtPdb: WT_PDB, mutation: MUTATION, uniprotId: UNIPROT, options: {}, remoteJobs: {} };
  }

  function expectCompanionOnlySettled(settled: any) {
    expect(mocks.generateMutantPdb).not.toHaveBeenCalled();
    expect(settled.status).toBe("completed");
    expect(settled.result.status).toBe("unavailable");
    expect(settled.result.foldxUnavailableReason).toBe("build_expired");
    expect(settled.result.energetics).toMatchObject({
      foldxMean: null,
      foldxStatus: "unavailable",
      foldxBuildExpired: true,
      stabilityoracle: 1.9,
      stabilityoracleStatus: "done",
      rasp: 1.3,
      raspStatus: "done",
      protvar: 2.2,
      protvarStatus: "done",
    });
  }

  beforeEach(() => {
    for (const k of ["AUTH_MODE", "COMPUTE_ROUTING", "TOOL_BUNDLES_DIR", "FOLDX_CACHE_DIR", "FOLDX_BINARY", "FOLDX_DIR", "BOX64_PATH", "AGENT_FOLDX_RECOVERY_GRACE_MS"]) {
      saved[k] = process.env[k];
    }
    root = fs.mkdtempSync(path.join(os.tmpdir(), "mse-bc03-"));
    process.env.TOOL_BUNDLES_DIR = path.join(root, "bundles");
    process.env.FOLDX_CACHE_DIR = path.join(root, "cache");
    process.env.BOX64_PATH = path.join(root, "no-box64");
    delete process.env.AUTH_MODE;
    delete process.env.AGENT_FOLDX_RECOVERY_GRACE_MS;
    fakeNow = DEC31_AFTER_MIDNIGHT;
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow ?? realDateNow());

    mocks.generateMutantPdb.mockReset();
    mocks.runRaspLocal.mockReset();
    mocks.runStabilityOracleAnalysisDetailed.mockReset();
    mocks.fetchProtVarFoldx.mockReset();

    clearMutantCacheForTests();
    closeAccountsDb();
    _resetHostProbe();
    BiophysicalJobQueue.resetForTesting();
  });

  afterEach(async () => {
    await settleCacheWritesForTests();
    BiophysicalJobQueue.resetForTesting();
    closeAccountsDb();
    _resetHostProbe();
    vi.restoreAllMocks();
    Object.defineProperty(process, "platform", originalPlatform);
    Object.defineProperty(process, "arch", originalArch);
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("before claim: offline, pause, explicit disconnect, and midnight rollover release stranded placements to companion-only fallback", async () => {
    const queue = initExpiredServerQueue();
    const sqlite = queue.agentQueue() as SQLiteQueue;
    const owner = await person("before@lab.org");

    // 1. Agent goes offline before claiming
    const a1 = await onlineAgent(owner, "Desk 1");
    const jOffline = await queue.pushJob("foldx", foldxJobPayload(), { ownerId: owner.id, residues: 4, allowCompanionFallback: true });
    expect((await sqlite.getJob(jOffline))?.placement).toBe(`agent:${a1.agentId}`);
    updateAgentReport(a1.agentId, { now: DEC31_AFTER_MIDNIGHT - 5 * 60_000 });
    expect(releaseStrandedPlacements(DEC31_AFTER_MIDNIGHT)).toBe(1);
    expect((await queue.getJobStatus(jOffline))?.status).toBe("queued");
    fakeNow = DEC31_AFTER_MIDNIGHT + GRACE_MS + 1_000;
    const sOffline = await waitFor(async () => {
      const s = await queue.getJobStatus(jOffline);
      return s?.status === "completed" ? s : null;
    });
    expectCompanionOnlySettled(sOffline);
    expect(queue.runsOn(jOffline, owner.id)).toMatchObject({
      where: "server",
      reasons: [expect.stringContaining("did not pick it up"), expect.stringContaining("companion energetics engines")],
    });

    // 2. Agent pauses before claiming -> released immediately on /agent/claim
    const a2 = await onlineAgent(owner, "Desk 2");
    const jPaused = await queue.pushJob("foldx", foldxJobPayload(), { ownerId: owner.id, residues: 4, allowCompanionFallback: true });
    expect((await sqlite.getJob(jPaused))?.placement).toBe(`agent:${a2.agentId}`);
    const pausedClaim = await call("POST", "/agent/claim", { agent: a2.token, body: { report: agentReport({ paused: true }), waitSec: 0 } });
    expect(pausedClaim.body.job).toBeNull();
    expect((await queue.getJobStatus(jPaused))?.status).toBe("queued");
    fakeNow = DEC31_AFTER_MIDNIGHT + 3 * GRACE_MS;
    const sPaused = await waitFor(async () => {
      const s = await queue.getJobStatus(jPaused);
      return s?.status === "completed" ? s : null;
    });
    expectCompanionOnlySettled(sPaused);
    expect(queue.runsOn(jPaused, owner.id)?.reasons[0]).toContain("did not pick it up");

    // 3. Agent disconnects itself via DELETE /agent/self before claiming -> released immediately
    const a3 = await onlineAgent(owner, "Desk 3");
    const jDisc = await queue.pushJob("foldx", foldxJobPayload(), { ownerId: owner.id, residues: 4, allowCompanionFallback: true });
    expect((await sqlite.getJob(jDisc))?.placement).toBe(`agent:${a3.agentId}`);
    expect((await call("DELETE", "/agent/self", { agent: a3.token })).status).toBe(204);
    const sDisc = await waitFor(async () => {
      const s = await queue.getJobStatus(jDisc);
      return s?.status === "completed" ? s : null;
    });
    expectCompanionOnlySettled(sDisc);

    // 4. Midnight rollover (Jan 31 -> Feb 1) while job is placed on agent -> released immediately on /agent/claim
    fakeNow = JAN31_BEFORE_MIDNIGHT;
    const rolloverOwner = await person("rollover@lab.org");
    const a4 = await onlineAgent(rolloverOwner, "Desk 4");
    const jRollover = await queue.pushJob("foldx", foldxJobPayload(), { ownerId: rolloverOwner.id, residues: 4, allowCompanionFallback: true });
    expect((await sqlite.getJob(jRollover))?.placement).toBe(`agent:${a4.agentId}`);
    fakeNow = JAN31_AFTER_MIDNIGHT;
    const expiredClaim = await call("POST", "/agent/claim", { agent: a4.token, body: { report: agentReport(), waitSec: 0 } });
    expect(expiredClaim.body.job).toBeNull();
    const sRollover = await waitFor(async () => {
      const s = await queue.getJobStatus(jRollover);
      return s?.status === "completed" ? s : null;
    });
    expectCompanionOnlySettled(sRollover);
    expect(await getMutantFromCache(buildFoldxCacheKey(WT_PDB, MUTATION, {}))).toBeNull();
  });

  it("mid-run: lease expiry and explicit DELETE /agent/self hand back to server with placement='server' and companion-only settlement", async () => {
    const queue = initExpiredServerQueue();
    const sqlite = queue.agentQueue() as SQLiteQueue;
    const owner = await person("midrun@lab.org");

    // 1. Lease expiry mid-run
    const a1 = await onlineAgent(owner, "Desk Lease");
    const jLease = await queue.pushJob("foldx", foldxJobPayload(), { ownerId: owner.id, residues: 4, allowCompanionFallback: true });
    const c1 = await call("POST", "/agent/claim", { agent: a1.token, body: { report: agentReport(), waitSec: 0 } });
    expect(c1.body.job?.id).toBe(jLease);
    expect((await queue.getJobStatus(jLease))?.status).toBe("running");

    expect(sqlite.reapAgentLeases(DEC31_AFTER_MIDNIGHT + 120_000)).toBe(1);
    expect((await sqlite.getJob(jLease))?.placement).toBeNull();
    fakeNow = DEC31_AFTER_MIDNIGHT + 120_000 + GRACE_MS;
    const sLease = await waitFor(async () => {
      const s = await queue.getJobStatus(jLease);
      return s?.status === "completed" ? s : null;
    });
    expectCompanionOnlySettled(sLease);
    expect(queue.runsOn(jLease, owner.id)).toMatchObject({
      where: "server",
      reasons: [expect.stringContaining("could not finish"), expect.stringContaining("companion energetics engines")],
    });

    // 2. Explicit DELETE /agent/self mid-run
    const a2 = await onlineAgent(owner, "Desk SelfDisconnect");
    const jSelf = await queue.pushJob("foldx", foldxJobPayload(), { ownerId: owner.id, residues: 4, allowCompanionFallback: true });
    const c2 = await call("POST", "/agent/claim", { agent: a2.token, body: { report: agentReport(), waitSec: 0 } });
    expect(c2.body.job?.id).toBe(jSelf);
    expect((await call("DELETE", "/agent/self", { agent: a2.token })).status).toBe(204);
    expect((await sqlite.getJob(jSelf))?.placement).toBe("server");
    const sSelf = await waitFor(async () => {
      const s = await queue.getJobStatus(jSelf);
      return s?.status === "completed" ? s : null;
    });
    expectCompanionOnlySettled(sSelf);
    expect(queue.runsOn(jSelf, owner.id)).toMatchObject({
      where: "server",
      reasons: [expect.stringContaining("could not finish"), expect.stringContaining("companion energetics engines")],
    });
  });

  /** A paired computer running one FoldX job on a server whose own FoldX has expired. */
  async function runningOnAComputer(email: string, pref: PlacementPref = "auto") {
    const queue = initExpiredServerQueue();
    const sqlite = queue.agentQueue() as SQLiteQueue;
    const owner = await person(email);
    const agent = await onlineAgent(owner);
    const jobId = await queue.pushJob("foldx", foldxJobPayload(), { ownerId: owner.id, residues: 4, placementPref: pref, allowCompanionFallback: true });
    const claim = () => call("POST", "/agent/claim", { agent: agent.token, body: { report: agentReport(), waitSec: 0 } });
    expect((await claim()).body.job?.id).toBe(jobId);
    const loseLease = () => expect(sqlite.reapAgentLeases(DEC31_AFTER_MIDNIGHT + 90_000)).toBe(1);
    const settled = () => waitFor(async () => {
      const s = await queue.getJobStatus(jobId);
      return s?.status === "completed" ? s : null;
    });
    return { queue, sqlite, owner, agent, jobId, claim, loseLease, settled };
  }

  /** Longer than the scheduler's idle poll, so a job the server may start has been started. */
  const oneSchedulerPoll = () => new Promise((r) => setTimeout(r, 1_300));

  it("expired server, lease lost: the job waits and the computer that returns in time runs FoldX", async () => {
    const t = await runningOnAComputer("returns@lab.org");
    t.loseLease();
    fakeNow = DEC31_AFTER_MIDNIGHT + 100_000;
    await oneSchedulerPoll();
    expect((await t.queue.getJobStatus(t.jobId))?.status).toBe("queued");
    expect(await t.queue.getQueuePosition(t.jobId)).toBeNull();
    expect((await t.queue.getEta(t.jobId))?.waitMs).toBeNull();
    expect(t.queue.runsOn(t.jobId, t.owner.id)).toMatchObject({
      where: "your_computer",
      reasons: [expect.stringContaining("come back")],
    });

    const again = await t.claim();
    expect(again.body.job?.id).toBe(t.jobId);
    expect((await t.sqlite.getJob(t.jobId))?.data.companionOnly).toBeUndefined();
    expect(t.queue.runsOn(t.jobId, t.owner.id)).toMatchObject({ where: "your_computer", started: true, reasons: [] });
  });

  it("expired server, lease lost: once the grace period passes the server runs the companion engines only", async () => {
    const t = await runningOnAComputer("gone@lab.org");
    t.loseLease();
    fakeNow = DEC31_AFTER_MIDNIGHT + 90_000 + GRACE_MS;
    expect((await t.claim()).body.job).toBeNull();
    expectCompanionOnlySettled(await t.settled());
    expect(await t.sqlite.getJob(t.jobId)).toMatchObject({ placement: "server", data: { companionOnly: true } });
  });

  it("expired server: disconnecting the computer ends the wait at once", async () => {
    const t = await runningOnAComputer("quits@lab.org");
    t.loseLease();
    expect((await call("DELETE", "/agent/self", { agent: t.agent.token })).status).toBe(204);
    expectCompanionOnlySettled(await t.settled());
  });

  it("expired server: an aborted job waits for the computer; a tool failure does not", async () => {
    const t = await runningOnAComputer("aborts@lab.org");
    const fail = (errorClass: string) => call("POST", `/agent/jobs/${t.jobId}/fail`, { agent: t.agent.token, body: { errorClass } });
    expect((await fail("aborted")).status).toBe(200);
    expect((await t.sqlite.getJob(t.jobId))?.placement).toBeNull();
    expect((await t.claim()).body.job?.id).toBe(t.jobId);
    expect((await fail("tool_failed")).status).toBe(200);
    expect((await t.sqlite.getJob(t.jobId))?.placement).toBe("server");
  });

  it("expired server: no wait with AGENT_FOLDX_RECOVERY_GRACE_MS=0 or for a server-only preference", async () => {
    process.env.AGENT_FOLDX_RECOVERY_GRACE_MS = "0";
    const off = await runningOnAComputer("nograce@lab.org");
    off.loseLease();
    expect((await off.sqlite.getJob(off.jobId))?.placement).toBe("server");
    expectCompanionOnlySettled(await off.settled());

    delete process.env.AGENT_FOLDX_RECOVERY_GRACE_MS;
    await off.sqlite.addJob("server-only", "foldx", foldxJobPayload(), { ownerId: off.owner.id, placementPref: "server_only" });
    expect(off.sqlite.claimForAgent({ agentId: off.agent.agentId, userId: off.owner.id }, ["foldx"], () => true, 1_000)?.id).toBe("server-only");
    off.sqlite.reapAgentLeases(DEC31_AFTER_MIDNIGHT + 90_000);
    expect((await off.sqlite.getJob("server-only"))?.placement).toBe("server");
  });

  it("a restart with an expired lease also waits for the computer", async () => {
    initExpiredServerQueue();
    const file = path.join(root, "queue.sqlite");
    const idle = async () => "done";
    const before = new SQLiteQueue(file, 1, idle);
    await before.addJob("j1", "foldx", foldxJobPayload(), { ownerId: "u1" });
    expect(before.claimForAgent({ agentId: "a1", userId: "u1" }, ["foldx"], () => true, 1_000)?.id).toBe("j1");
    before.shutdown();
    fakeNow = DEC31_AFTER_MIDNIGHT + 5_000;
    const after = new SQLiteQueue(file, 1, idle);
    try {
      await oneSchedulerPoll();
      expect(await after.getJob("j1")).toMatchObject({ status: "queued", placement: null });
    } finally {
      after.shutdown();
    }
  });

  it("at delivery / failure: POST /fail and invalid result hand back to server and settle companion-only cleanly", async () => {
    const queue = initExpiredServerQueue();
    const sqlite = queue.agentQueue() as SQLiteQueue;
    const owner = await person("delivery@lab.org");
    const agent = await onlineAgent(owner, "Desk Delivery");

    // 1. Explicit agent failure
    const jFail = await queue.pushJob("foldx", foldxJobPayload(), { ownerId: owner.id, residues: 4, allowCompanionFallback: true });
    expect((await call("POST", "/agent/claim", { agent: agent.token, body: { report: agentReport(), waitSec: 0 } })).body.job?.id).toBe(jFail);
    const failRes = await call("POST", `/agent/jobs/${jFail}/fail`, {
      agent: agent.token,
      body: { errorClass: "tool_failed", message: "FoldX exited unexpectedly" },
    });
    expect(failRes.status).toBe(200);
    expect((await sqlite.getJob(jFail))?.placement).toBe("server");
    const sFail = await waitFor(async () => {
      const s = await queue.getJobStatus(jFail);
      return s?.status === "completed" ? s : null;
    });
    expectCompanionOnlySettled(sFail);
    expect(queue.runsOn(jFail, owner.id)).toMatchObject({
      where: "server",
      reasons: [expect.stringContaining("could not finish"), expect.stringContaining("companion energetics engines")],
    });

    // 2. Invalid result rejected by server validator
    const jInvalid = await queue.pushJob("foldx", foldxJobPayload(), { ownerId: owner.id, residues: 4, allowCompanionFallback: true });
    expect((await call("POST", "/agent/claim", { agent: agent.token, body: { report: agentReport(), waitSec: 0 } })).body.job?.id).toBe(jInvalid);
    const badRes = await call("POST", `/agent/jobs/${jInvalid}/result`, {
      agent: agent.token,
      body: {
        result: {
          status: "success",
          pdb: WT_PDB, // still VAL at residue 2, not GLU -> rejected
          ddG: 1.8,
          foldedResidueIndex: 2,
          resolvedChain: "A",
          energetics: { foldxMean: 1.8 },
        },
        toolVersion: "5.1",
      },
    });
    expect(badRes.status).toBe(200);
    expect(badRes.body.accepted).toBe(false);
    expect((await sqlite.getJob(jInvalid))?.placement).toBe("server");
    const sInvalid = await waitFor(async () => {
      const s = await queue.getJobStatus(jInvalid);
      return s?.status === "completed" ? s : null;
    });
    expectCompanionOnlySettled(sInvalid);
    expect(queue.runsOn(jInvalid, owner.id)).toMatchObject({
      where: "server",
      reasons: [expect.stringContaining("could not finish"), expect.stringContaining("companion energetics engines")],
    });
  });

  it("verifies placementPref (auto, my_machine, server_only) for paired & unpaired accounts across Dec 31 and Jan 31 rollovers", async () => {
    const queue = initExpiredServerQueue();
    const sqlite = queue.agentQueue() as SQLiteQueue;
    const admin = await person("admin@lab.org", "admin");
    const paired = await person("paired@lab.org");
    const unpaired = await person("unpaired@lab.org");

    // Upload team Win64 FoldX bundle expiring 2027-01-31
    const up = await call("PUT", "/admin/tools/foldx/win32", {
      cookie: admin.cookie,
      raw: await winFoldxZip("foldx_1_20270131.exe"),
      headers: { "x-foldx-licence-confirmed": "yes" },
    });
    expect(up.status).toBe(201);
    const bundleVersion = up.body.bundle.version as string;

    const agent = await onlineAgent(paired, "Win64 Team", {
      foldxSource: "team",
      foldxBundleVersion: bundleVersion,
      tools: {
        foldx: { state: "ready", version: "5.1", detail: null, expiry: "2027-01-31" },
        p2rank: { state: "ready", version: "2.6-alpha", detail: null },
      },
    });
    expect(agent.reg.foldxBundleVersion).toBe(bundleVersion);
    expect(agent.reg.foldxBundleExpiry).toBe("2027-01-31");

    // GET /me/agents exposes non-expired teamFoldxBundleExpiry
    const meBefore = await call("GET", "/me/agents", { cookie: paired.cookie });
    expect(meBefore.body.agents[0].teamFoldxBundleExpiry).toBe("2027-01-31");

    const prefs: PlacementPref[] = ["auto", "my_machine", "server_only"];

    // ── Dec 31 rollover (2027-01-01): server Linux expired, Win64 agent still valid ───────────────
    fakeNow = DEC31_AFTER_MIDNIGHT;
    for (const pref of prefs) {
      const pJob = await queue.pushJob("foldx", foldxJobPayload(), {
        ownerId: paired.id,
        residues: 4,
        placementPref: pref,
        allowCompanionFallback: true,
      });
      const pRow = await sqlite.getJob(pJob);
      if (pref === "server_only") {
        expect(pRow?.placement).toBe("server");
        const settled = await waitFor(async () => {
          const s = await queue.getJobStatus(pJob);
          return s?.status === "completed" ? s : null;
        });
        expectCompanionOnlySettled(settled);
      } else {
        expect(pRow?.placement).toBe(`agent:${agent.agentId}`);
        // Cancel so it does not stay queued for the next phase
        expect((await call("POST", `/jobs/${pJob}/cancel`, { cookie: paired.cookie })).body).toMatchObject({ cancelled: true });
      }

      const uJob = await queue.pushJob("foldx", foldxJobPayload(), {
        ownerId: unpaired.id,
        residues: 4,
        placementPref: pref,
        allowCompanionFallback: true,
      });
      const uSettled = await waitFor(async () => {
        const s = await queue.getJobStatus(uJob);
        return s?.status === "completed" ? s : null;
      });
      expectCompanionOnlySettled(uSettled);
    }

    // ── Jan 31 rollover (2027-02-01): BOTH server Linux AND Win64 agent (team bundle) expired ────
    fakeNow = JAN31_AFTER_MIDNIGHT;
    // Refresh user session cookie after 31-day simulated clock jump (sessions expire after 14 days).
    const relogin = await call("POST", "/auth/login", { body: { email: "paired@lab.org", password: PASSWORD } });
    expect(relogin.status).toBe(200);
    const pairedFreshCookie = relogin.cookie as string;
    updateAgentReport(agent.agentId, { now: JAN31_AFTER_MIDNIGHT }); // keep online, report still claims ready

    // Register & /me/agents no longer advertise the expired team bundle
    const regAfter = await call("POST", "/agent/register", {
      agent: agent.token,
      body: {
        report: agentReport({
          foldxSource: "team",
          foldxBundleVersion: bundleVersion,
          tools: {
            foldx: { state: "ready", version: "5.1", detail: null, expiry: "2027-01-31" },
            p2rank: { state: "ready", version: "2.6-alpha", detail: null },
          },
        }),
      },
    });
    expect(regAfter.body.foldxBundleVersion).toBeNull();
    expect(regAfter.body.foldxBundleExpiry).toBeNull();
    expect(regAfter.body.foldxBundleExpiredOn).toBe("2027-01-31");

    const meAfter = await call("GET", "/me/agents", { cookie: pairedFreshCookie });
    expect(meAfter.body.agents[0].teamFoldxBundleExpiry).toBeNull();

    for (const pref of prefs) {
      const pJob = await queue.pushJob("foldx", foldxJobPayload(), {
        ownerId: paired.id,
        residues: 4,
        placementPref: pref,
        allowCompanionFallback: true,
      });
      expect((await sqlite.getJob(pJob))?.placement).toBe("server");
      const pSettled = await waitFor(async () => {
        const s = await queue.getJobStatus(pJob);
        return s?.status === "completed" ? s : null;
      });
      expectCompanionOnlySettled(pSettled);

      const uJob = await queue.pushJob("foldx", foldxJobPayload(), {
        ownerId: unpaired.id,
        residues: 4,
        placementPref: pref,
        allowCompanionFallback: true,
      });
      const uSettled = await waitFor(async () => {
        const s = await queue.getJobStatus(uJob);
        return s?.status === "completed" ? s : null;
      });
      expectCompanionOnlySettled(uSettled);
    }
  });
});
