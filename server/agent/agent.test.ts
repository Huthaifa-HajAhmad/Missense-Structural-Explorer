import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import express from "express";
import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import http from "http";
import type { Server } from "http";
import type { AddressInfo } from "net";
import JSZip from "jszip";

// The tools themselves are not under test here (they have their own suites); the protocol and the loop are.
const runJobMock = vi.fn();
vi.mock("./runner.ts", async (importOriginal) => ({ ...(await importOriginal<typeof import("./runner.ts")>()), runJob: (...a: unknown[]) => runJobMock(...a) }));

import { apiRouter } from "../routes.ts";
import { requestLogger, validateContentType } from "../middleware.ts";
import { closeAccountsDb, createUser } from "../auth/store.ts";
import { hashPassword } from "../auth/password.ts";
import { BiophysicalJobQueue } from "../services/infra/biophysical-queue.ts";
import { AgentWorker, redact } from "./worker.ts";
import { gate, startSetupPage } from "./setup-page.ts";
import { safeJoin, toReport } from "./tools.ts";
import { checkFoldxArchive, executableKind, installFoldxArchive } from "../services/infra/foldx-archive.ts";

let server: Server;
let base: string;
let home: string;
const PASSWORD = "correct horse battery";

beforeAll(async () => {
  process.env.APP_API_TOKEN = "test-token-fixed-length-32-chars-ok!";
  process.env.APP_SESSION_SECRET = "test-session-secret-fixed-32-chars!";
  const app = express();
  app.set("trust proxy", 1);
  app.use(requestLogger);
  app.use(validateContentType);
  app.use("/api/v1", apiRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "mse-agent-home-"));
  process.env.AGENT_HOME = home;
  delete process.env.AGENT_TOKEN;
  delete process.env.AGENT_SERVER_URL;
  closeAccountsDb();
  BiophysicalJobQueue.resetForTesting();
  runJobMock.mockReset();
});

afterEach(() => {
  BiophysicalJobQueue.resetForTesting();
  delete process.env.AGENT_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

async function signedIn(email: string) {
  const user = createUser({ email, displayName: "Owner", passwordHash: await hashPassword(PASSWORD), role: "member", now: Date.now() });
  const res = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: PASSWORD }) });
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith("mse_session="))!.split(";")[0];
  return { id: user.id, cookie };
}

async function pairingCode(cookie: string): Promise<string> {
  const res = await fetch(`${base}/api/v1/agent/pair`, { method: "POST", headers: { "content-type": "application/json", cookie }, body: "{}" });
  return (await res.json()).code;
}

const POCKET = {
  pocketResidues: [],
  pocketScore: 0,
  pocketVolume: 0,
  likelyCofactor: "None recorded in curated annotations",
  status: "none_detected",
  pocketDistance: null,
};

async function until(cond: () => Promise<boolean> | boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("timed out waiting");
}

function readyWorker(): AgentWorker {
  const w = new AgentWorker();
  w.tools.status = { foldx: { state: "missing", version: null, detail: null }, p2rank: { state: "ready", version: "2.6-alpha", detail: null } };
  return w;
}

describe("the agent, end to end against the real server", () => {
  it("pairs with a code, takes its owner's job, and delivers the result", async () => {
    const queue = BiophysicalJobQueue.initialize(1, () => new Promise(() => {}));
    await queue.pushJob("foldx", { name: "blocker" });
    const owner = await signedIn("owner@lab.org");
    const id = await queue.pushJob("p2rank", { pdbText: "X".repeat(100), mutIndex: 5, targetChain: "A" }, { ownerId: owner.id });
    runJobMock.mockResolvedValue({ kind: "result", result: POCKET, wallMs: 900, peakRssBytes: 1e8 });

    const worker = readyWorker();
    expect(await worker.pair(base, "WRONG1", "Desk")).toMatch(/not valid/);
    expect(await worker.pair(base, await pairingCode(owner.cookie), "Desk")).toBeNull();
    const saved = JSON.parse(fs.readFileSync(path.join(home, "agent.json"), "utf8"));
    expect(saved.token.length).toBeGreaterThan(30);
    if (process.platform !== "win32") expect(fs.statSync(path.join(home, "agent.json")).mode & 0o077).toBe(0);

    void worker.run();
    await until(async () => (await queue.getJobStatus(id))?.status === "completed");
    expect(runJobMock.mock.calls[0][0]).toMatchObject({ id, type: "p2rank", payload: { mutIndex: 5 } });
    expect((await queue.getJobStatus(id))?.result.computeProvenance.computedOn).toBe("agent");
    expect(worker.connection).toBe("connected");
    worker.stop();
  });

  it("a computer that dies mid-job leaves nothing stuck: the job goes back to the server", async () => {
    const queue = BiophysicalJobQueue.initialize(1, () => new Promise(() => {}));
    await queue.pushJob("foldx", { name: "blocker" });
    const owner = await signedIn("owner@lab.org");
    const id = await queue.pushJob("p2rank", { pdbText: "X".repeat(100), mutIndex: 5 }, { ownerId: owner.id });
    runJobMock.mockImplementation(() => new Promise(() => {})); // hangs: the computer "dies" here

    const worker = readyWorker();
    expect(await worker.pair(base, await pairingCode(owner.cookie), "Desk")).toBeNull();
    void worker.run();
    await until(async () => (await queue.getJobStatus(id))?.status === "running");
    worker.stop();

    // The lease runs out (simulated clock): the job is queued again, on the server's side of the queue.
    expect(queue.agentQueue()!.reapAgentLeases(Date.now() + 120_000)).toBe(1);
    expect((await queue.getJobStatus(id))?.status).toBe("queued");
  });

  it("a revoked token stops the loop and says so", async () => {
    const queue = BiophysicalJobQueue.initialize(1, () => new Promise(() => {}));
    const owner = await signedIn("owner@lab.org");
    const worker = readyWorker();
    await worker.pair(base, await pairingCode(owner.cookie), "Desk");
    const list = await (await fetch(`${base}/api/v1/me/agents`, { headers: { cookie: owner.cookie } })).json();
    await fetch(`${base}/api/v1/me/agents/${list.agents[0].id}`, { method: "DELETE", headers: { cookie: owner.cookie } });
    void worker.run();
    await until(() => worker.connection === "revoked");
    expect(worker.lastError).toMatch(/disconnected/);
    worker.stop();
    void queue;
  });

  it("401 revocation wipes team FoldX and team staging dirs, clears credentials, and refreshes tools", async () => {
    const queue = BiophysicalJobQueue.initialize(1, () => new Promise(() => {}));
    const owner = await signedIn("owner@lab.org");
    const worker = readyWorker();
    await worker.pair(base, await pairingCode(owner.cookie), "Desk");
    worker.update({ foldxSource: "team", foldxBundleVersion: "2" });
    worker.teamFoldxVersion = "2";
    worker.teamFoldxExpiry = "2027-12-31";
    const foldxDir = path.join(home, "tools", "foldx");
    const stagedDir = path.join(home, "tools", "foldx.staged-deadbeef");
    const jreStagingDir = path.join(home, "tools", "jre.staging-12345678");
    fs.mkdirSync(foldxDir, { recursive: true });
    fs.writeFileSync(path.join(foldxDir, "foldx_bin"), "team");
    fs.mkdirSync(stagedDir, { recursive: true });
    fs.writeFileSync(path.join(stagedDir, "partial"), "x");
    fs.mkdirSync(jreStagingDir, { recursive: true });
    fs.writeFileSync(path.join(jreStagingDir, "keep"), "ok");

    const refreshSpy = vi.spyOn(worker.tools, "refresh").mockImplementation(async () => {
      worker.tools.status.foldx = { state: "missing", version: null, detail: null, expiry: null };
    });
    try {
      const list = await (await fetch(`${base}/api/v1/me/agents`, { headers: { cookie: owner.cookie } })).json();
      await fetch(`${base}/api/v1/me/agents/${list.agents[0].id}`, { method: "DELETE", headers: { cookie: owner.cookie } });
      void worker.run();
      await until(() => worker.connection === "revoked");
      expect(fs.existsSync(foldxDir)).toBe(false);
      expect(fs.existsSync(stagedDir)).toBe(false);
      expect(fs.existsSync(jreStagingDir)).toBe(true);
      expect(worker.state.token).toBeNull();
      expect(worker.state.agentId).toBeNull();
      expect(worker.state.foldxSource).toBe("none");
      expect(worker.state.foldxBundleVersion).toBeNull();
      expect(worker.teamFoldxVersion).toBeNull();
      expect(worker.teamFoldxExpiry).toBeNull();
      expect(refreshSpy).toHaveBeenCalled();
      expect(worker.tools.status.foldx.state).toBe("missing");
    } finally {
      worker.stop();
      refreshSpy.mockRestore();
      void queue;
    }
  });

  it("401 revocation preserves a guided FoldX copy while clearing workspace credentials", async () => {
    const queue = BiophysicalJobQueue.initialize(1, () => new Promise(() => {}));
    const owner = await signedIn("owner@lab.org");
    const worker = readyWorker();
    await worker.pair(base, await pairingCode(owner.cookie), "Desk");
    worker.update({ foldxSource: "guided", foldxBundleVersion: null });
    worker.teamFoldxVersion = "2";
    worker.teamFoldxExpiry = "2027-12-31";
    const guidedFile = path.join(home, "tools", "foldx", "guided-copy");
    fs.mkdirSync(path.dirname(guidedFile), { recursive: true });
    fs.writeFileSync(guidedFile, "keep");

    const refreshSpy = vi.spyOn(worker.tools, "refresh").mockResolvedValue();
    try {
      const list = await (await fetch(`${base}/api/v1/me/agents`, { headers: { cookie: owner.cookie } })).json();
      await fetch(`${base}/api/v1/me/agents/${list.agents[0].id}`, { method: "DELETE", headers: { cookie: owner.cookie } });
      void worker.run();
      await until(() => worker.connection === "revoked");
      expect(fs.existsSync(guidedFile)).toBe(true);
      expect(worker.state.foldxSource).toBe("guided");
      expect(worker.state.token).toBeNull();
      expect(worker.state.agentId).toBeNull();
      expect(worker.teamFoldxVersion).toBeNull();
      expect(worker.teamFoldxExpiry).toBeNull();
      expect(refreshSpy).toHaveBeenCalled();
    } finally {
      worker.stop();
      refreshSpy.mockRestore();
      void queue;
    }
  });

  it("invalid saved serverUrl reset wipes team FoldX and clears credentials", async () => {
    const worker = readyWorker();
    worker.update({
      serverUrl: "http://evil.example.com",
      token: "stale-token-1234567890",
      agentId: "agent-1",
      foldxSource: "team",
      foldxBundleVersion: "2",
    });
    worker.teamFoldxVersion = "2";
    worker.teamFoldxExpiry = "2027-12-31";
    const foldxDir = path.join(home, "tools", "foldx");
    const oldDir = path.join(home, "tools", "foldx.old-aaaa1111");
    fs.mkdirSync(foldxDir, { recursive: true });
    fs.writeFileSync(path.join(foldxDir, "foldx_bin"), "team");
    fs.mkdirSync(oldDir, { recursive: true });

    const refreshSpy = vi.spyOn(worker.tools, "refresh").mockResolvedValue();
    try {
      void worker.run();
      await until(() => worker.connection === "revoked");
      expect(fs.existsSync(foldxDir)).toBe(false);
      expect(fs.existsSync(oldDir)).toBe(false);
      expect(worker.state.serverUrl).toBeNull();
      expect(worker.state.token).toBeNull();
      expect(worker.state.agentId).toBeNull();
      expect(worker.state.foldxSource).toBe("none");
      expect(worker.state.foldxBundleVersion).toBeNull();
      expect(worker.teamFoldxVersion).toBeNull();
      expect(worker.teamFoldxExpiry).toBeNull();
      expect(refreshSpy).toHaveBeenCalled();
    } finally {
      worker.stop();
      refreshSpy.mockRestore();
    }
  });

  /** A paired, connected computer whose workspace has just paused for a deploy handover. */
  async function connectedDuringHandover() {
    const queue = BiophysicalJobQueue.initialize(1, () => new Promise(() => {}));
    const owner = await signedIn("owner@lab.org");
    const worker = readyWorker();
    expect(await worker.pair(base, await pairingCode(owner.cookie), "Desk")).toBeNull();
    void worker.run();
    await until(() => worker.connection === "connected");
    queue.pauseProcessing();
    const listed = async () => (await (await fetch(`${base}/api/v1/me/agents`, { headers: { cookie: owner.cookie } })).json()).agents.length;
    return { queue, worker, listed };
  }

  it("disconnecting during a handover tries again until the workspace accepts it", async () => {
    const { queue, worker, listed } = await connectedDuringHandover();
    try {
      const done = worker.disconnect([500, 500]);
      setTimeout(() => queue.resumeProcessing(), 100);
      expect(await done).toBeNull();
      expect(await listed()).toBe(0);
      expect(worker.state.token).toBeNull();
      expect(worker.connection).toBe("unpaired");
    } finally {
      worker.stop();
    }
  });

  it("a handover that outlasts the retries keeps the token, so the computer is not forgotten on one side only", async () => {
    const { queue, worker, listed } = await connectedDuringHandover();
    try {
      const token = worker.state.token;
      expect(await worker.disconnect([1])).toMatch(/still connected.*Disconnect again/);
      expect(worker.state.token).toBe(token);
      expect(JSON.parse(fs.readFileSync(path.join(home, "agent.json"), "utf8")).token).toBe(token);
      expect(await listed()).toBe(1);

      queue.resumeProcessing();
      expect(await worker.disconnect([1])).toBeNull();
      expect(await listed()).toBe(0);
      expect(worker.state.token).toBeNull();
    } finally {
      worker.stop();
    }
  });

  it("concurrent disconnect during in-flight register does not throw TypeError or clobber unpaired state", async () => {
    let releaseRegister!: () => void;
    const registerArrived = new Promise<void>((resolve) => {
      releaseRegister = resolve;
    });
    let sendRegisterReply!: () => void;
    const registerGate = new Promise<void>((resolve) => {
      sendRegisterReply = resolve;
    });

    const slowServer = http.createServer((req, res) => {
      if (req.url === "/api/v1/agent/register") {
        releaseRegister();
        void registerGate.then(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              agentId: "a1",
              heartbeatSec: 10,
              claimWaitMaxSec: 1,
              foldxBundleVersion: "2",
              foldxBundleExpiry: "2027-12-31",
            }),
          );
        });
        return;
      }
      if (req.url === "/api/v1/agent/disconnect") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ job: null, foldxBundleVersion: null, foldxBundleExpiry: null }));
    });
    await new Promise<void>((resolve) => slowServer.listen(0, "127.0.0.1", resolve));
    const slowBase = `http://127.0.0.1:${(slowServer.address() as AddressInfo).port}`;

    const worker = readyWorker();
    worker.update({ serverUrl: slowBase, token: "tok-1", agentId: "a1" });
    const refreshSpy = vi.spyOn(worker.tools, "refresh").mockResolvedValue();
    try {
      void worker.run();
      await registerArrived;
      await worker.disconnect();
      sendRegisterReply();
      await new Promise((r) => setTimeout(r, 150));
      expect(worker.connection).toBe("unpaired");
      expect(worker.teamFoldxVersion).toBeNull();
      expect(worker.view().log.join("\n")).not.toMatch(/TypeError|Cannot read properties of null/);
    } finally {
      worker.stop();
      refreshSpy.mockRestore();
      await new Promise<void>((resolve) => slowServer.close(() => resolve()));
    }
  });

  it("concurrent pair during in-flight claim does not throw TypeError and switches to the new token", async () => {
    let claimArrivedResolve!: () => void;
    const claimArrived = new Promise<void>((resolve) => {
      claimArrivedResolve = resolve;
    });
    let releaseFirstClaim!: () => void;
    const firstClaimGate = new Promise<void>((resolve) => {
      releaseFirstClaim = resolve;
    });
    let claimCount = 0;
    const seenRegisterTokens: string[] = [];

    const slowServer = http.createServer((req, res) => {
      const auth = String(req.headers.authorization ?? "");
      if (req.url === "/api/v1/agent/pair/redeem") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ token: "new-token-after-repair-1234567890", agentId: "a2", ownerName: "Owner" }));
        return;
      }
      if (req.url === "/api/v1/agent/register") {
        seenRegisterTokens.push(auth);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ agentId: "a1", heartbeatSec: 10, claimWaitMaxSec: 1, foldxBundleVersion: null, foldxBundleExpiry: null }));
        return;
      }
      if (req.url === "/api/v1/agent/claim") {
        claimCount += 1;
        if (claimCount === 1) {
          claimArrivedResolve();
          void firstClaimGate.then(() => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ job: null, foldxBundleVersion: null, foldxBundleExpiry: null }));
          });
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ job: null, foldxBundleVersion: null, foldxBundleExpiry: null }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => slowServer.listen(0, "127.0.0.1", resolve));
    const slowBase = `http://127.0.0.1:${(slowServer.address() as AddressInfo).port}`;

    const worker = readyWorker();
    worker.update({ serverUrl: slowBase, token: "old-token-1234567890", agentId: "a1" });
    try {
      void worker.run();
      await claimArrived;
      expect(await worker.pair(slowBase, "ABC-DEF", "Desk")).toBeNull();
      releaseFirstClaim();
      await until(() => seenRegisterTokens.includes("Bearer new-token-after-repair-1234567890"));
      expect(worker.view().log.join("\n")).not.toMatch(/TypeError|Cannot read properties of null/);
    } finally {
      worker.stop();
      await new Promise<void>((resolve) => slowServer.close(() => resolve()));
    }
  });
});

describe("the setup page", () => {
  it("refuses requests without its token, from another Host name, and serves with both", async () => {
    const worker = readyWorker();
    const page = await startSetupPage(worker, 0);
    try {
      const token = new URL(page.url).searchParams.get("t")!;
      const get = (p: string, headers: Record<string, string> = {}) =>
        new Promise<number>((resolve) => {
          http.get({ host: "127.0.0.1", port: page.port, path: p, headers }, (res) => { res.resume(); resolve(res.statusCode!); });
        });
      expect(await get("/")).toBe(403);
      expect(await get(`/?t=${token}`)).toBe(200);
      expect(await get("/api/state")).toBe(403);
      expect(await get("/api/state", { "x-setup-token": token })).toBe(200);
      // DNS rebinding: a hostile name resolved to 127.0.0.1 still carries its own Host header.
      expect(await get(`/?t=${token}`, { host: `evil.example:${page.port}` })).toBe(403);
    } finally {
      await page.close();
    }
  });

  it("the gate refuses a connection that is not from this machine", () => {
    const req = { socket: { remoteAddress: "192.168.1.20" }, headers: { host: "127.0.0.1:5000" }, url: "/?t=abc" } as any;
    expect(gate(req, 5000, "abc")).toBe("forbidden");
    expect(gate({ ...req, socket: { remoteAddress: "127.0.0.1" } }, 5000, "abc")).toBe("ok");
  });

  it("exposes guided-vs-team renewal switch via POST /api/foldx/use-team and auto-refreshes expired FoldX at midnight", async () => {
    const worker = readyWorker();
    worker.update({ foldxSource: "guided", foldxBundleVersion: null });
    worker.tools.status.foldx = { state: "ready", version: "5.1", detail: null, expiry: "2027-01-31" };
    worker.teamFoldxVersion = "2";
    worker.teamFoldxExpiry = "2027-12-31";

    expect(worker.tools.needsExpiryRefresh(Date.parse("2027-01-31T23:59:59Z"))).toBe(false);
    expect(worker.tools.needsExpiryRefresh(Date.parse("2027-02-01T00:00:01Z"))).toBe(true);

    const refreshSpy = vi.spyOn(worker.tools, "refresh").mockImplementation(async () => {
      worker.tools.status.foldx = { state: "failed", version: "5.1", detail: "This FoldX build has expired.", expiry: "2027-01-31" };
    });
    const switchSpy = vi.spyOn(worker, "switchToTeamFoldx").mockResolvedValue(null);

    const page = await startSetupPage(worker, 0);
    try {
      const token = new URL(page.url).searchParams.get("t")!;
      const html = await (await fetch(page.url)).text();
      expect(html).toContain("Use workspace FoldX");
      expect(html).toContain("/api/foldx/use-team");

      // Protected by gate
      const forbidden = await fetch(`http://127.0.0.1:${page.port}/api/foldx/use-team`, { method: "POST", body: "{}" });
      expect(forbidden.status).toBe(403);

      // Authorized switch succeeds
      const ok = await fetch(`http://127.0.0.1:${page.port}/api/foldx/use-team`, {
        method: "POST",
        headers: { "x-setup-token": token, "content-type": "application/json" },
        body: "{}",
      });
      expect(ok.status).toBe(200);
      expect(switchSpy).toHaveBeenCalledTimes(1);

      // Simulate UTC midnight rollover -> GET /api/state triggers tools.refresh() automatically
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2027-02-01T00:00:01Z"));
      try {
        const stateRes = await fetch(`http://127.0.0.1:${page.port}/api/state`, { headers: { "x-setup-token": token } });
        const body = await stateRes.json();
        expect(refreshSpy).toHaveBeenCalledTimes(1);
        expect(body.tools.foldx.state).toBe("failed");
        expect(body.teamFoldxVersion).toBe("2");
        expect(body.teamFoldxExpiry).toBe("2027-12-31");
      } finally {
        nowSpy.mockRestore();
      }
    } finally {
      refreshSpy.mockRestore();
      switchSpy.mockRestore();
      await page.close();
    }
  });

  it("tells the reader when the workspace could not disconnect the computer yet", async () => {
    const worker = readyWorker();
    const disconnect = vi.spyOn(worker, "disconnect").mockResolvedValueOnce("Still connected.").mockResolvedValueOnce(null);
    const page = await startSetupPage(worker, 0);
    try {
      const headers = { "x-setup-token": new URL(page.url).searchParams.get("t")!, "content-type": "application/json" };
      const press = () => fetch(`http://127.0.0.1:${page.port}/api/disconnect`, { method: "POST", headers, body: "{}" });
      const refused = await press();
      expect(refused.status).toBe(503);
      expect(await refused.json()).toEqual({ error: "Still connected." });
      expect((await press()).status).toBe(200);
      const html = await (await fetch(page.url)).text();
      expect(html).toContain('<p id="disconnectError" class="err" role="alert">');
      expect(html).toContain('$("disconnectError").textContent = err.message');
    } finally {
      disconnect.mockRestore();
      await page.close();
    }
  });

  it("populates expiry on FoldX reports and omits it on P2Rank reports", () => {
    expect(
      toReport({ tool: { name: "foldx", version: "5.1", verified: true, selfTest: "passed" }, detail: "ok", clean: true, foldxExpiry: "2027-01-31" }, "FoldX", "guided"),
    ).toEqual({ state: "ready", version: "5.1", detail: null, expiry: "2027-01-31" });
    expect(
      toReport({ tool: { name: "p2rank", version: "2.6-alpha", verified: true, selfTest: "passed" }, detail: "ok", clean: true }, "P2Rank", "team"),
    ).toEqual({ state: "ready", version: "2.6-alpha", detail: null });
  });

  it("ToolsManager.switchToTeamFoldx clears guided state, installs the verified workspace archive, and refreshes", async () => {
    const worker = readyWorker();
    worker.update({ foldxSource: "guided", foldxBundleVersion: null });
    const z = new JSZip();
    const head = process.platform === "win32" ? [0x4d, 0x5a, 0x90, 0x00] : process.platform === "darwin" ? [0xcf, 0xfa, 0xed, 0xfe] : [0x7f, 0x45, 0x4c, 0x46];
    const binName = process.platform === "win32" ? "foldx_20991231.exe" : "foldx_20991231";
    z.file(`foldx5/${binName}`, new Uint8Array([...head, 1, 2, 3, 4]));
    z.file("foldx5/molecules/ALA.json", "{}");
    z.file("foldx5/rotabase.txt", "rotabase");
    const archive = await z.generateAsync({ type: "uint8array" });

    const refreshSpy = vi.spyOn(worker.tools, "refresh").mockImplementation(async () => {
      worker.tools.status.foldx = { state: "ready", version: "5.1", detail: null, expiry: "2099-12-31" };
    });
    vi.spyOn(worker.tools, "selfTestFoldx").mockResolvedValue({ tool: { name: "foldx", version: "5.1", verified: true, selfTest: "passed" }, detail: "ok", clean: true });
    try {
      const fakeClient = { downloadFoldxBundle: vi.fn(async () => archive) } as any;
      const problem = await worker.tools.switchToTeamFoldx("3", fakeClient, (l) => worker.log(l));
      expect(problem).toBeNull();
      expect(fakeClient.downloadFoldxBundle).toHaveBeenCalledWith(process.platform);
      expect(worker.state.foldxSource).toBe("team");
      expect(worker.state.foldxBundleVersion).toBe("3");
      expect(fs.existsSync(path.join(home, "tools", "foldx", binName))).toBe(true);
      expect(worker.tools.status.foldx).toEqual({ state: "ready", version: "5.1", detail: null, expiry: "2099-12-31" });
    } finally {
      refreshSpy.mockRestore();
    }
  });
});

describe("a FoldX bundle that does not work, and a computer set to its owner's own copy", () => {
  /** A zip that passes every check on its layout; its program cannot actually run. */
  async function brokenBundle() {
    const head = process.platform === "win32" ? [0x4d, 0x5a, 0x90, 0x00] : process.platform === "darwin" ? [0xcf, 0xfa, 0xed, 0xfe] : [0x7f, 0x45, 0x4c, 0x46];
    const z = new JSZip();
    z.file(process.platform === "win32" ? "foldx_20991231.exe" : "foldx_20991231", new Uint8Array([...head, 1, 2, 3, 4]));
    z.file("molecules/ALA.json", "{}");
    z.file("rotabase.txt", "rotabase");
    return z.generateAsync({ type: "uint8array" });
  }

  /** A computer with a copy that works, installed from `source`. */
  function withWorkingCopy(source: "team" | "guided") {
    const worker = new AgentWorker();
    worker.update({ foldxSource: source, foldxBundleVersion: source === "team" ? "2" : null });
    const folder = path.join(home, "tools", "foldx");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "working-copy"), "keep me");
    vi.spyOn(worker.tools, "refresh").mockResolvedValue();
    const client = { downloadFoldxBundle: vi.fn(async () => brokenBundle()) } as any;
    const lines: string[] = [];
    const log = (line: string) => void lines.push(line);
    const intact = () => {
      expect(fs.readdirSync(path.join(home, "tools"))).toEqual(["foldx"]);
      expect(fs.readdirSync(folder)).toEqual(["working-copy"]);
    };
    return { worker, client, lines, log, intact, folder };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("keeps the working copy when a team bundle or a dropped zip fails its self-test", async () => {
    const t = withWorkingCopy("guided");
    expect(await t.worker.tools.switchToTeamFoldx("3", t.client, t.log)).toContain("could not be set up");
    t.intact();
    const dropped = await t.worker.tools.installGuidedFoldx(await brokenBundle(), t.log);
    expect(dropped).toContain("self-test");
    expect(dropped).not.toContain("missing");
    t.intact();
    expect(t.worker.state.foldxSource).toBe("guided");
  });

  it("erases a superseded team copy before attempting a replacement install and does not re-download a failed bundle", async () => {
    const t = withWorkingCopy("team");
    await t.worker.tools.syncTeamFoldx("3", t.client, t.log);
    await t.worker.tools.syncTeamFoldx("3", t.client, t.log);
    expect(fs.existsSync(t.folder)).toBe(false);
    expect(t.client.downloadFoldxBundle).toHaveBeenCalledTimes(1);
    expect(t.worker.state.foldxSource).toBe("none");
    expect(t.worker.state.foldxBundleVersion).toBeNull();
    expect(t.worker.tools.status.foldx.state).toBe("failed");
  });

  it("erases a superseded team copy even when downloading the replacement fails, so refresh never reports ready", async () => {
    const t = withWorkingCopy("team");
    t.client.downloadFoldxBundle.mockRejectedValueOnce(new Error("network down"));
    await t.worker.tools.syncTeamFoldx("3", t.client, t.log);
    expect(fs.existsSync(t.folder)).toBe(false);
    expect(t.worker.state.foldxSource).toBe("none");
    expect(t.worker.state.foldxBundleVersion).toBeNull();
    expect(t.worker.tools.status.foldx.state).toBe("failed");
  });

  it("refuses the workspace's FoldX under AGENT_FOLDX_SOURCE=guided", async () => {
    vi.stubEnv("AGENT_FOLDX_SOURCE", "guided");
    const t = withWorkingCopy("guided");
    expect(await t.worker.tools.switchToTeamFoldx("3", t.client, t.log)).toContain("AGENT_FOLDX_SOURCE=guided");
    expect(t.client.downloadFoldxBundle).not.toHaveBeenCalled();
    t.worker.teamFoldxVersion = "3";
    expect(t.worker.view().teamFoldxVersion).toBeNull();

    const page = await startSetupPage(t.worker, 0);
    try {
      const res = await fetch(`http://127.0.0.1:${page.port}/api/foldx/use-team`, {
        method: "POST",
        headers: { "x-setup-token": new URL(page.url).searchParams.get("t")!, "content-type": "application/json" },
        body: "{}",
      });
      expect(res.status).toBe(409);
    } finally {
      await page.close();
    }
    t.intact();
  });

  it("still erases a revoked team copy under AGENT_FOLDX_SOURCE=guided, and installs no other", async () => {
    vi.stubEnv("AGENT_FOLDX_SOURCE", "guided");
    const t = withWorkingCopy("team");
    await t.worker.tools.syncTeamFoldx("2", t.client, t.log);
    t.intact();
    await t.worker.tools.syncTeamFoldx("3", t.client, t.log);
    expect(fs.existsSync(t.folder)).toBe(false);
    expect(t.worker.state.foldxSource).toBe("none");
    expect(t.client.downloadFoldxBundle).not.toHaveBeenCalled();
  });

  it("says when the team bundle expired, with or without a copy to erase", async () => {
    const t = withWorkingCopy("team");
    await t.worker.tools.syncTeamFoldx(null, t.client, t.log, "2027-01-31");
    expect(t.lines).toContain("Team FoldX bundle expired on 2027-01-31; the copy on this computer was erased.");

    const fresh = new AgentWorker();
    fresh.update({ foldxSource: "none", foldxBundleVersion: null });
    await fresh.tools.syncTeamFoldx(null, t.client, t.log, "2027-01-31");
    await fresh.tools.syncTeamFoldx(null, t.client, t.log, "2027-01-31");
    expect(t.lines.filter((l) => l === "Team FoldX bundle expired on 2027-01-31.")).toHaveLength(1);
    expect(fresh.tools.status.foldx.detail).toContain("expired on 2027-01-31");
  });
});

describe("FoldX archives (team upload and the guided drop)", () => {
  async function zipOf(files: Record<string, Uint8Array | string>) {
    const z = new JSZip();
    for (const [n, c] of Object.entries(files)) z.file(n, c);
    return z.generateAsync({ type: "uint8array" });
  }
  const PE = new Uint8Array([0x4d, 0x5a, 0, 0, 9, 9]);
  const ELF = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 9, 9]);

  it("recognises programs by their header, not their name", () => {
    expect(executableKind(PE)).toBe("win32");
    expect(executableKind(ELF)).toBe("linux");
    expect(executableKind(new Uint8Array([0xcf, 0xfa, 0xed, 0xfe]))).toBe("darwin");
    expect(executableKind(new Uint8Array([1, 2, 3, 4]))).toBe("unknown");
  });

  it("gives the specific reason for each wrong archive, and accepts a correct one", async () => {
    const full = { "foldx5/molecules/ALA.json": "{}", "foldx5/rotabase.txt": "r" };
    expect((await checkFoldxArchive(new Uint8Array([1, 2, 3, 4, 5]), "win32")).ok).toBe(false);
    expect(await checkFoldxArchive(await zipOf({ "readme.txt": "hi", "photo.jpg": "x" }), "win32")).toMatchObject({ problem: expect.stringMatching(/does not contain the FoldX program/) });
    expect(await checkFoldxArchive(await zipOf({ "foldx5/foldx_20991231": ELF, ...full }), "win32")).toMatchObject({ problem: expect.stringMatching(/Linux build of FoldX; this computer needs the Windows one/) });
    expect(await checkFoldxArchive(await zipOf({ "foldx_20991231.exe": PE, "rotabase.txt": "r" }), "win32")).toMatchObject({ problem: expect.stringMatching(/molecules folder/) });
    expect(await checkFoldxArchive(await zipOf({ "foldx_20991231.exe": PE, "molecules/A.json": "{}" }), "win32")).toMatchObject({ problem: expect.stringMatching(/rotabase\.txt/) });
    expect(await checkFoldxArchive(await zipOf({ "foldx_20200101.exe": PE, ...full }), "win32")).toMatchObject({ problem: expect.stringMatching(/stopped working on 2020-01-01/) });

    const good = await checkFoldxArchive(await zipOf({ "foldx5/foldx_20991231.exe": PE, ...full, "foldx5/molecules/../../../evil.json": "x" }), "win32");
    expect(good.ok).toBe(true);
    if (!good.ok) return;
    const dest = path.join(home, "tools", "foldx");
    const bin = await installFoldxArchive(good, dest);
    expect(path.basename(bin)).toBe("foldx_20991231.exe");
    expect(fs.readdirSync(path.join(dest, "molecules"))).toEqual(["ALA.json"]);
    expect(fs.existsSync(path.join(dest, "rotabase.txt"))).toBe(true);
    expect(fs.existsSync(path.join(home, "evil.json"))).toBe(false);
  });

  function xorshiftPayload(size: number, header: readonly number[]): Uint8Array {
    const out = new Uint8Array(size);
    let state = 0x12345678;
    for (let i = 0; i < size; i++) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      out[i] = ((state >>> 0) % 255) + 1;
    }
    out.set(header, 0);
    return out;
  }

  async function zipWithCompression(files: Record<string, Uint8Array | string>, compression: "STORE" | "DEFLATE", level = 1) {
    const z = new JSZip();
    const opts = compression === "DEFLATE" ? { compression, compressionOptions: { level } } : { compression };
    for (const [n, c] of Object.entries(files)) z.file(n, c, opts);
    return z.generateAsync({ type: "uint8array", ...opts });
  }

  function deflateDataRange(archive: Uint8Array, entryName: string): { dataOffset: number; compSize: number } {
    const buf = Buffer.from(archive);
    const lfh = buf.indexOf(entryName) - 30;
    const dataOffset = lfh + 30 + buf.readUInt16LE(lfh + 26) + buf.readUInt16LE(lfh + 28);
    const compSize = buf.readUInt32LE(lfh + 18);
    return { dataOffset, compSize };
  }

  it("never calls binaryEntry.async during check or install and extracts a 2 MiB DEFLATE binary byte-for-byte", async () => {
    const payload = xorshiftPayload(2 * 1024 * 1024, [0x4d, 0x5a, 0x90, 0x00]);
    const expectedSha256 = crypto.createHash("sha256").update(payload).digest("hex");
    const archive = await zipWithCompression(
      { "foldx5/foldx_20991231.exe": payload, "foldx5/molecules/ALA.json": "{}", "foldx5/rotabase.txt": "r" },
      "DEFLATE",
      1,
    );

    const loader = new JSZip();
    let binaryAsyncSpy: ReturnType<typeof vi.spyOn> | null = null;
    const loadSpy = vi.spyOn(JSZip, "loadAsync").mockImplementation(async (data, opts) => {
      const loaded = await loader.loadAsync(data, opts);
      const binEntry = loaded.file("foldx5/foldx_20991231.exe");
      if (binEntry) binaryAsyncSpy = vi.spyOn(binEntry, "async");
      return loaded;
    });
    try {
      const checked = await checkFoldxArchive(archive, "win32");
      expect(checked.ok).toBe(true);
      expect(binaryAsyncSpy).not.toBeNull();
      expect(binaryAsyncSpy).not.toHaveBeenCalled();
      if (!checked.ok) return;

      const binPath = await installFoldxArchive(checked, path.join(home, "tools", "foldx-streamed"));
      expect(binaryAsyncSpy).not.toHaveBeenCalled();

      const extracted = fs.readFileSync(binPath);
      expect(extracted.byteLength).toBe(payload.byteLength);
      expect(extracted.subarray(-64).every((b) => b !== 0)).toBe(true);
      expect(crypto.createHash("sha256").update(extracted).digest("hex")).toBe(expectedSha256);
    } finally {
      binaryAsyncSpy?.mockRestore();
      loadSpy.mockRestore();
    }
  });

  it("handles <4-byte and multi-candidate foldx* entries for both STORE and DEFLATE", async () => {
    const support = { "foldx5/molecules/ALA.json": "{}", "foldx5/rotabase.txt": "r" };
    for (const compression of ["STORE", "DEFLATE"] as const) {
      const elfZip = await zipWithCompression(
        {
          "foldx5/foldx_empty": new Uint8Array(0),
          "foldx5/foldx_bad": new Uint8Array([0x7f, 0x45, 0x4c]),
          "foldx5/foldx_20991231": ELF,
          ...support,
        },
        compression,
      );
      const elfChecked = await checkFoldxArchive(elfZip, "linux");
      expect(elfChecked.ok).toBe(true);
      if (elfChecked.ok) expect(elfChecked.plan.binaryName).toBe("foldx_20991231");

      const peZip = await zipWithCompression(
        {
          "foldx5/foldx_empty": new Uint8Array(0),
          "foldx5/foldx_bad": new Uint8Array([0x4d, 0x00, 0x00]),
          "foldx5/foldx_20991231.exe": PE,
          ...support,
        },
        compression,
      );
      const peChecked = await checkFoldxArchive(peZip, "win32");
      expect(peChecked.ok).toBe(true);
      if (peChecked.ok) expect(peChecked.plan.binaryName).toBe("foldx_20991231.exe");

      const mzZip = await zipWithCompression(
        { "foldx_20991231.exe": new Uint8Array([0x4d, 0x5a]), "molecules/ALA.json": "{}", "rotabase.txt": "r" },
        compression,
      );
      expect((await checkFoldxArchive(mzZip, "win32")).ok).toBe(true);
      expect(await checkFoldxArchive(mzZip, "linux")).toMatchObject({
        ok: false,
        problem: expect.stringMatching(/Windows build of FoldX; this computer needs the Linux one/),
      });
    }
  });

  it("rejects 2nd-half DEFLATE corruption in the FoldX binary or rotabase.txt during checkFoldxArchive", async () => {
    const binaryPayload = xorshiftPayload(256 * 1024, [0x4d, 0x5a, 0x90, 0x00]);
    const rotabasePayload = xorshiftPayload(64 * 1024, [0x72, 0x6f, 0x74, 0x61]);
    const archive = await zipWithCompression(
      { "foldx_20991231.exe": binaryPayload, "molecules/ALA.json": "{}", "rotabase.txt": rotabasePayload },
      "DEFLATE",
      1,
    );

    const binRange = deflateDataRange(archive, "foldx_20991231.exe");
    const binSecondHalf = binRange.dataOffset + Math.floor(binRange.compSize / 2);
    expect(binRange.compSize).toBeGreaterThan(128 * 1024);
    const corruptBinary = Uint8Array.from(archive);
    corruptBinary.fill(0x06, binSecondHalf, binRange.dataOffset + binRange.compSize);
    await expect(checkFoldxArchive(corruptBinary, "win32")).resolves.toMatchObject({
      ok: false,
      problem: expect.stringMatching(/damaged/),
    });

    const rotaRange = deflateDataRange(archive, "rotabase.txt");
    const rotaSecondHalf = rotaRange.dataOffset + Math.floor(rotaRange.compSize / 2);
    expect(rotaRange.compSize).toBeGreaterThan(32 * 1024);
    const corruptRotabase = Uint8Array.from(archive);
    corruptRotabase.fill(0x06, rotaSecondHalf, rotaRange.dataOffset + rotaRange.compSize);
    await expect(checkFoldxArchive(corruptRotabase, "win32")).resolves.toMatchObject({
      ok: false,
      problem: expect.stringMatching(/damaged/),
    });
  });

  it("cleans up .installing-* staging directories when binary stream extraction fails during installFoldxArchive", async () => {
    const payload = xorshiftPayload(256 * 1024, [0x4d, 0x5a, 0x90, 0x00]);
    const archive = await zipWithCompression(
      { "foldx_20991231.exe": payload, "molecules/ALA.json": "{}", "rotabase.txt": "r" },
      "DEFLATE",
      1,
    );
    const checked = await checkFoldxArchive(archive, "win32");
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;

    const { dataOffset, compSize } = deflateDataRange(archive, "foldx_20991231.exe");
    const corruptSecondHalf = Uint8Array.from(archive);
    corruptSecondHalf.fill(0x06, dataOffset + Math.floor(compSize / 2), dataOffset + compSize);
    const corruptZip = await JSZip.loadAsync(corruptSecondHalf, { checkCRC32: false });

    const destDir = path.join(home, "tools", "foldx-corrupt");
    await expect(installFoldxArchive({ ...checked, zip: corruptZip }, destDir)).rejects.toThrow();
    expect(fs.readdirSync(path.dirname(destDir)).filter((n) => n.includes(".installing-"))).toEqual([]);
  });

  it("returns a damaged-archive problem instead of throwing when the first DEFLATE byte of a foldx* entry is corrupt", async () => {
    const payload = xorshiftPayload(64 * 1024, [0x4d, 0x5a, 0x90, 0x00]);
    const archive = await zipWithCompression(
      { "foldx_20991231.exe": payload, "molecules/ALA.json": "{}", "rotabase.txt": "r" },
      "DEFLATE",
      1,
    );
    const { dataOffset } = deflateDataRange(archive, "foldx_20991231.exe");
    const corruptFirst = Uint8Array.from(archive);
    corruptFirst[dataOffset] = 0x06;

    await expect(checkFoldxArchive(corruptFirst, "win32")).resolves.toMatchObject({
      ok: false,
      problem: expect.stringMatching(/damaged/),
    });
  });

  it("refuses to unpack outside the target folder", () => {
    const dir = path.join(home, "x");
    expect(safeJoin(dir, "a/b.txt")).toBe(path.join(dir, "a", "b.txt"));
    expect(safeJoin(dir, "../b.txt")).toBeNull();
    expect(safeJoin(dir, "/etc/passwd")).toBeNull();
    expect(safeJoin(dir, "C:/Windows/x")).toBeNull();
  });

  it("unpack stages archives atomically and removes staging without touching destDir on failure", async () => {
    const toolsModPath = "./tools.ts";
    const { unpack } = (await import(toolsModPath)) as {
      unpack: (archive: string, destDir: string, kind: "zip" | "tar.gz", opts?: { executablePaths?: string[] }) => Promise<void>;
    };
    const toolsDir = path.join(home, "tools");
    fs.mkdirSync(toolsDir, { recursive: true });
    const destDir = path.join(toolsDir, "jre");
    fs.mkdirSync(destDir, { recursive: true });
    fs.writeFileSync(path.join(destDir, "existing"), "keep-me");

    const badZipPath = path.join(home, "bad.zip");
    fs.writeFileSync(badZipPath, await zipOf({ "bin/java": "ok", "../escape.txt": "bad" }));
    await expect(unpack(badZipPath, destDir, "zip")).rejects.toThrow(/unsafe path/);
    expect(fs.existsSync(path.join(destDir, "existing"))).toBe(true);
    expect(fs.readdirSync(toolsDir).filter((n) => n.includes(".staging-"))).toEqual([]);

    const badTarPath = path.join(home, "bad.tar.gz");
    fs.writeFileSync(badTarPath, Buffer.from("not a valid gzip tarball"));
    await expect(unpack(badTarPath, destDir, "tar.gz")).rejects.toThrow();
    expect(fs.existsSync(path.join(destDir, "existing"))).toBe(true);
    expect(fs.readdirSync(toolsDir).filter((n) => n.includes(".staging-"))).toEqual([]);

    const goodZipPath = path.join(home, "good.zip");
    fs.writeFileSync(goodZipPath, await zipOf({ "jdk/bin/java": "binary" }));
    await unpack(goodZipPath, destDir, "zip");
    expect(fs.existsSync(path.join(destDir, "existing"))).toBe(false);
    expect(fs.readFileSync(path.join(destDir, "jdk", "bin", "java"), "utf8")).toBe("binary");
    expect(fs.readdirSync(toolsDir).filter((n) => n.includes(".staging-"))).toEqual([]);
  });
});

describe("logs", () => {
  it("never carry a token", () => {
    const token = "Q2xhdWRlIGRvZXMgbm90IGxvZyB0b2tlbnMgZXZlcg_abcdef";
    expect(redact(`Authorization: Bearer ${token}`)).not.toContain(token);
    expect(redact(`saved ${token}`)).not.toContain(token);
  });
});
