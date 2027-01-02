import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import express from "express";
import fs from "fs";
import os from "os";
import path from "path";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { DatabaseSync } from "node:sqlite";
import JSZip from "jszip";

const { stabilityOracle } = vi.hoisted(() => ({
  stabilityOracle: vi.fn(async () => ({ kind: "value", result: { ddG: 0.7 } })),
}));

// StabilityOracle is a sidecar call; the agent path runs it beside the computer's FoldX like the server does.
vi.mock("../services/stability/biophysics.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/stability/biophysics.ts")>();
  return {
    ...actual,
    // The queue job calls this one (it tells "no sidecar" from "sidecar said no").
    runStabilityOracleAnalysisDetailed: stabilityOracle,
  };
});

import { apiRouter } from "../routes.ts";
import { MAX_AGENTS_PER_PERSON, runAgentHousekeeping } from "./agent.ts";
import { requestLogger, validateContentType } from "../middleware.ts";
import { accountsDb, closeAccountsDb, createUser, getAgent, isAgentTokenRevoked, revokeAgent, updateUser } from "../auth/store.ts";
import { hashPassword } from "../auth/password.ts";
import { BiophysicalJobQueue } from "../services/infra/biophysical-queue.ts";
import { buildFoldxCacheKey } from "../services/infra/foldx-job-registry.ts";
import { clearMutantCacheForTests, getMutantFromCacheForBackfill } from "../services/stability/foldx/cache.ts";
import { _resetHostProbe } from "../services/infra/host-probe.ts";
import { AGENT_PROTOCOL_VERSION, MIN_AGENT_PROTOCOL_VERSION, isSupportedAgentProtocol, type AgentHostReport } from "../../src/shared/agentProtocol.ts";

/**
 * WP-F over HTTP, with a fake agent: pairing, the claim/lease/result protocol, the hand-back rules and the
 * team FoldX bundle. Who may be handed which job is a security rule, so it goes through the real router,
 * the real session cookie and the real agent token.
 */

const API_TOKEN = "test-token-fixed-length-32-chars-ok!";
const PASSWORD = "correct horse battery";

let server: Server;
let base: string;
let tmp: string;
let defaultPasswordHash = "";
const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  defaultPasswordHash = await hashPassword(PASSWORD);
  process.env.APP_API_TOKEN = API_TOKEN;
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

beforeEach(() => {
  for (const k of ["AUTH_MODE", "TOOL_BUNDLES_DIR", "FOLDX_CACHE_DIR", "AGENT_SHARE_RESULTS", "ACCOUNTS_DB_PATH"]) saved[k] = process.env[k];
  delete process.env.AUTH_MODE;
  delete process.env.AGENT_SHARE_RESULTS; // sharing from computers is off unless the test turns it on
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mse-agent-"));
  process.env.TOOL_BUNDLES_DIR = path.join(tmp, "bundles");
  process.env.FOLDX_CACHE_DIR = path.join(tmp, "foldx-cache");
  closeAccountsDb();
  BiophysicalJobQueue.resetForTesting();
});

afterEach(() => {
  BiophysicalJobQueue.resetForTesting();
  closeAccountsDb();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

type Opts = { cookie?: string; agent?: string; body?: unknown; raw?: Uint8Array; headers?: Record<string, string> };

async function call(method: string, p: string, opts: Opts = {}) {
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
  try { json = buf.length ? JSON.parse(buf.toString("utf8")) : null; } catch { json = null; }
  return { status: res.status, body: json, bytes: buf, headers: res.headers, cookie: res.headers.getSetCookie().find((c) => c.startsWith("mse_session="))?.split(";")[0] ?? null };
}

async function person(email: string, role: "admin" | "member" = "member") {
  const user = createUser({ email, displayName: email.split("@")[0], passwordHash: defaultPasswordHash, role, now: Date.now() });
  const login = await call("POST", "/auth/login", { body: { email, password: PASSWORD } });
  expect(login.status).toBe(200);
  return { id: user.id, cookie: login.cookie as string };
}

/** A computer paired to `who`, through the real code exchange. Returns its token. */
async function pair(who: { cookie: string }, name = "Desk") {
  const code = await call("POST", "/agent/pair", { cookie: who.cookie });
  expect(code.status).toBe(201);
  const redeemed = await call("POST", "/agent/pair/redeem", { body: { code: code.body.code, name } });
  expect(redeemed.status).toBe(201);
  return redeemed.body as { agentId: string; token: string };
}

function report(over: Partial<AgentHostReport> = {}): AgentHostReport {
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
    foldxSource: "team",
    foldxBundleVersion: null,
    ...over,
  };
}

/**
 * A queue whose single server slot is held by a job that never ends, so everything a person queues after it
 * stays queued: the state in which a paired computer takes its owner's backlog.
 */
async function busyServer() {
  const queue = BiophysicalJobQueue.initialize(1, () => new Promise(() => {}));
  await queue.pushJob("foldx", { name: "blocker" });
  await new Promise((r) => setTimeout(r, 120));
  return queue;
}

const claim = (token: string, over: Partial<AgentHostReport> = {}, waitSec = 0) =>
  call("POST", "/agent/claim", { agent: token, body: { report: report(over), waitSec } });

const POCKET = {
  pocketResidues: [{ index: 4, chain: "A", name: "LEU", distance: 3.2, score: 0.4, role: "hydrophobic", type: "aliphatic" }],
  pocketScore: 61,
  pocketVolume: 0,
  likelyCofactor: "None recorded in curated annotations",
  status: "success",
  pocketDistance: 3.2,
  cavityCentreDistance: 4.1,
  provenance: { engine: "p2rank", scoreSource: "probability", volumeSource: "unavailable", profile: "alphafold" },
};

function atom(serial: number, name: string, res: string, seq: number, x: number) {
  return `ATOM  ${String(serial).padStart(5)} ${name.padEnd(4)} ${res} A${String(seq).padStart(4)}    ${x.toFixed(3).padStart(8)}${"0.000".padStart(8)}${"0.000".padStart(8)}  1.00 50.00           ${name[0]}`;
}
const pdbOf = (residues: string[]) => residues.flatMap((r, i) => [atom(i * 2 + 1, "N", r, i + 1, i * 3.8), atom(i * 2 + 2, "CA", r, i + 1, i * 3.8 + 1.4)]).join("\n") + "\nEND\n";
const WT_PDB = pdbOf(["ALA", "VAL", "GLY", "LEU"]);

describe("pairing", () => {
  it("a code works once, a wrong code is refused, and only the agent token opens /agent", async () => {
    const owner = await person("owner@lab.org");
    expect((await call("POST", "/agent/pair")).status).toBe(401); // signed out

    const code = await call("POST", "/agent/pair", { cookie: owner.cookie });
    expect(code.body.code).toMatch(/^[A-Z2-9]{3}-[A-Z2-9]{3}$/);
    expect((await call("POST", "/agent/pair/redeem", { body: { code: "AAA-AAA", name: "x" } })).status).toBe(401);
    const ok = await call("POST", "/agent/pair/redeem", { body: { code: code.body.code.toLowerCase(), name: "Desk" } });
    expect(ok.status).toBe(201);
    expect(ok.body.token.length).toBeGreaterThan(30);
    expect((await call("POST", "/agent/pair/redeem", { body: { code: code.body.code, name: "Again" } })).status).toBe(401);

    await busyServer();
    expect((await call("POST", "/agent/register", { cookie: owner.cookie, body: { report: report() } })).status).toBe(401);
    expect((await call("POST", "/agent/register", { agent: ok.body.token, body: { report: report() } })).status).toBe(200);
  });

  it("a code refused for too many computers is not used up: it works once a computer is disconnected", async () => {
    const owner = await person("owner@lab.org");
    const paired: { agentId: string }[] = [];
    for (let i = 0; i < MAX_AGENTS_PER_PERSON; i++) paired.push(await pair(owner, `Desk ${i}`));

    const code = await call("POST", "/agent/pair", { cookie: owner.cookie });
    const refused = await call("POST", "/agent/pair/redeem", { body: { code: code.body.code, name: "One too many" } });
    expect(refused.status).toBe(409);

    expect((await call("DELETE", `/me/agents/${paired[0].agentId}`, { cookie: owner.cookie })).status).toBe(204);
    const retried = await call("POST", "/agent/pair/redeem", { body: { code: code.body.code, name: "One too many" } });
    expect(retried.status).toBe(201);
  });

  it("caps parallel wrong pairing codes at 20 per address", async () => {
    const results = await Promise.all(
      Array.from({ length: 30 }, () =>
        call("POST", "/agent/pair/redeem", {
          body: { code: "ZZZ-ZZZ", name: "Brute" },
          headers: { "x-forwarded-for": "203.0.113.99" },
        }),
      ),
    );
    expect(results.filter((r) => r.status === 401).length).toBeLessThanOrEqual(20);
    expect(results.filter((r) => r.status === 429).length).toBeGreaterThanOrEqual(10);
  });

  it("disconnecting a computer from the app gives its running job back to the server at once", async () => {
    const queue = await busyServer();
    const owner = await person("owner@lab.org");
    const id = await queue.pushJob("p2rank", { pdbText: WT_PDB, mutIndex: 2 }, { ownerId: owner.id });
    const { token, agentId } = await pair(owner);
    expect((await claim(token)).body.job.id).toBe(id);
    expect((await queue.getJobStatus(id))?.status).toBe("running");

    expect((await call("DELETE", `/me/agents/${agentId}`, { cookie: owner.cookie })).status).toBe(204);
    expect((await queue.getJobStatus(id))?.status).toBe("queued");
  });

  it("a long poll that is waiting when the computer is disconnected takes no job", async () => {
    const queue = await busyServer();
    const owner = await person("owner@lab.org");
    const { token, agentId } = await pair(owner);
    const waiting = claim(token, {}, 3);
    await new Promise((r) => setTimeout(r, 200));
    expect((await call("DELETE", `/me/agents/${agentId}`, { cookie: owner.cookie })).status).toBe(204);
    const id = await queue.pushJob("p2rank", { pdbText: WT_PDB, mutIndex: 2 }, { ownerId: owner.id });

    expect((await waiting).status).toBe(401);
    expect((await queue.getJobStatus(id))?.status).toBe("queued");
  });

  it("disconnecting from the app, or disabling the account, stops the token at once", async () => {
    const owner = await person("owner@lab.org");
    await busyServer();
    const a = await pair(owner);
    const b = await pair(owner, "Laptop");
    const mine = await call("GET", "/me/agents", { cookie: owner.cookie });
    expect(mine.body.agents.map((x: any) => x.name).sort()).toEqual(["Desk", "Laptop"]);

    expect((await call("DELETE", `/me/agents/${a.agentId}`, { cookie: owner.cookie })).status).toBe(204);
    expect((await claim(a.token)).status).toBe(401);

    updateUser(owner.id, { status: "disabled" });
    expect((await claim(b.token)).status).toBe(401);
  });
});

/** Records, for each SQL statement prepared on the account database, whether it runs inside a transaction. */
function recordPrepares() {
  const db = accountsDb() as DatabaseSync & { isTransaction: boolean };
  const real = db.prepare.bind(db);
  const seen: { sql: string; inTransaction: boolean }[] = [];
  vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
    seen.push({ sql, inTransaction: db.isTransaction });
    return real(sql);
  });
  return seen;
}

describe("redeeming a pairing code is one transaction", () => {
  it("a failure while storing the new computer leaves the code working", async () => {
    const owner = await person("owner@lab.org");
    const code = await call("POST", "/agent/pair", { cookie: owner.cookie });
    const redeem = () => call("POST", "/agent/pair/redeem", { body: { code: code.body.code, name: "Desk" } });

    accountsDb().exec("CREATE TRIGGER no_agents BEFORE INSERT ON agent_tokens BEGIN SELECT RAISE(ABORT, 'disk trouble'); END");
    expect((await redeem()).status).toBe(500);
    accountsDb().exec("DROP TRIGGER no_agents");

    expect((await redeem()).status).toBe(201);
  });

  it("checks the owner and the number of computers under the same write lock that stores the new one", async () => {
    const owner = await person("owner@lab.org");
    const code = await call("POST", "/agent/pair", { cookie: owner.cookie });
    const seen = recordPrepares();
    expect((await call("POST", "/agent/pair/redeem", { body: { code: code.body.code, name: "Desk" } })).status).toBe(201);

    const steps = seen.filter((s) => /agent_pairing_codes|agent_tokens|FROM users|login_attempts/.test(s.sql));
    expect(steps.some((s) => /FROM agent_tokens WHERE user_id/.test(s.sql))).toBe(true);
    expect(steps.some((s) => /FROM users/.test(s.sql))).toBe(true);
    expect(steps.filter((s) => !s.inTransaction)).toEqual([]);
  });
});

describe("during a deploy handover (this server is paused)", () => {
  it("a computer can still register, renew its lease, deliver a result and report a failure; only claiming waits", async () => {
    const queue = await busyServer();
    const owner = await person("owner@lab.org");
    const first = await queue.pushJob("p2rank", { pdbText: WT_PDB, mutIndex: 2 }, { ownerId: owner.id });
    const second = await queue.pushJob("p2rank", { pdbText: WT_PDB, mutIndex: 3 }, { ownerId: owner.id });
    const { token } = await pair(owner);
    expect((await claim(token)).body.job.id).toBe(first);
    expect((await claim(token)).body.job.id).toBe(second);

    queue.pauseProcessing();
    expect((await call("POST", "/agent/register", { agent: token, body: { report: report() } })).status).toBe(200);
    expect((await call("POST", `/agent/jobs/${first}/heartbeat`, { agent: token, body: {} })).status).toBe(200);
    const done = await call("POST", `/agent/jobs/${first}/result`, { agent: token, body: { result: POCKET, toolVersion: "2.6-alpha" } });
    expect(done.body).toEqual({ accepted: true });
    expect((await queue.getJobStatus(first))?.status).toBe("completed");
    expect((await call("POST", `/agent/jobs/${second}/fail`, { agent: token, body: { errorClass: "oom" } })).status).toBe(200);
    expect((await queue.getJobStatus(second))?.status).toBe("queued");

    const refused = await claim(token);
    expect(refused.status).toBe(503);
    expect(refused.body.error.code).toBe("STANDBY");
  });

  it("refuses to disconnect a computer, because its running job could not be handed back", async () => {
    const queue = await busyServer();
    const owner = await person("owner@lab.org");
    const { token, agentId } = await pair(owner);

    queue.pauseProcessing();
    for (const refused of [await call("DELETE", `/me/agents/${agentId}`, { cookie: owner.cookie }), await call("DELETE", "/agent/self", { agent: token })]) {
      expect(refused.status).toBe(503);
      expect(refused.body.error.code).toBe("STANDBY");
      expect(refused.headers.get("retry-after")).toBe("10");
    }
    expect(isAgentTokenRevoked(agentId)).toBe(false);

    queue.resumeProcessing();
    expect((await call("DELETE", "/agent/self", { agent: token })).status).toBe(204);
    expect(isAgentTokenRevoked(agentId)).toBe(true);
  });
});

describe("work held by a computer whose access ended", () => {
  /** A job of `owner` that runs on their computer while `other` also waits for it, so a cancel keeps it alive. */
  async function sharedJobOnComputer() {
    const queue = await busyServer();
    const owner = await person("owner@lab.org");
    const other = await person("other@lab.org");
    const id = await queue.pushJob("p2rank", { pdbText: WT_PDB, mutIndex: 2 }, { ownerId: owner.id });
    const { token, agentId } = await pair(owner);
    expect((await claim(token)).body.job.id).toBe(id);
    queue.addWatcher(id, other.id);
    return { queue, owner, id, agentId };
  }

  it("disabling the owner hands it to the server at once", async () => {
    const { queue, owner, id, agentId } = await sharedJobOnComputer();
    const admin = await person("admin@lab.org", "admin");

    expect((await call("PATCH", `/admin/users/${owner.id}`, { cookie: admin.cookie, body: { status: "disabled" } })).status).toBe(200);
    expect(isAgentTokenRevoked(agentId)).toBe(true);
    expect((await queue.getJobStatus(id))?.status).toBe("queued");
    expect(queue.agentQueue().isClaimedBy(id, agentId)).toBe(false);
  });

  it("housekeeping hands it back when the revocation happened in a process that could not, but never while paused", async () => {
    const { queue, id, agentId } = await sharedJobOnComputer();
    revokeAgent(agentId, Date.now());

    queue.pauseProcessing();
    runAgentHousekeeping();
    expect((await queue.getJobStatus(id))?.status).toBe("running");

    queue.resumeProcessing();
    runAgentHousekeeping();
    expect((await queue.getJobStatus(id))?.status).toBe("queued");
  });

  it("housekeeping does not take back a job whose delivered result the server is still finishing", async () => {
    const { queue, id, agentId } = await sharedJobOnComputer();
    const lease = (minutes: number) =>
      (queue.agentQueue() as any).db.prepare("UPDATE biophysical_jobs SET lease_expires_at = ? WHERE id = ?").run(Date.now() + minutes * 60_000, id);
    lease(15); // the lease the server holds while it finishes a result
    revokeAgent(agentId, Date.now());
    runAgentHousekeeping();
    lease(8); // the same lease, seven minutes later
    runAgentHousekeeping();
    expect((await queue.getJobStatus(id))?.status).toBe("running");
  });

  it("housekeeping removes saved tokens of retired providers that start-up left for after the handover", async () => {
    const queue = await busyServer();
    const { id } = await person("owner@lab.org");
    accountsDb().prepare("INSERT INTO user_secrets (user_id, kind, ciphertext, hint, updated_at) VALUES (?, 'biohub', 'x', 'abcd', 1)").run(id);
    const left = () => (accountsDb().prepare("SELECT COUNT(*) AS n FROM user_secrets").get() as { n: number }).n;

    queue.pauseProcessing();
    runAgentHousekeeping();
    expect(left()).toBe(1);
    queue.resumeProcessing();
    runAgentHousekeeping();
    expect(left()).toBe(0);
  });
});

describe("the claim long poll", () => {
  it("asks only whether the token was revoked each second, not for the whole row", async () => {
    await busyServer();
    const owner = await person("owner@lab.org");
    const { token, agentId } = await pair(owner);
    expect(isAgentTokenRevoked(agentId)).toBe(false);
    const seen = recordPrepares();
    // A paused computer is offered nothing, so the loop does no more than this check.
    expect((await claim(token, { paused: true }, 2)).status).toBe(200);

    // One read of the full row, for the computer's name.
    expect(seen.filter((s) => /SELECT \* FROM agent_tokens WHERE id/.test(s.sql))).toHaveLength(1);
    // The check's statement was prepared before the poll and is reused on every pass.
    expect(seen.filter((s) => /SELECT revoked_at FROM agent_tokens/.test(s.sql))).toHaveLength(0);
  });
});

describe("the agent protocol range", () => {
  it("accepts every version from the oldest supported one to the current one, and nothing else", () => {
    for (let v = MIN_AGENT_PROTOCOL_VERSION; v <= AGENT_PROTOCOL_VERSION; v++) expect(isSupportedAgentProtocol(v)).toBe(true);
    for (const v of [MIN_AGENT_PROTOCOL_VERSION - 1, AGENT_PROTOCOL_VERSION + 1, MIN_AGENT_PROTOCOL_VERSION + 0.5, Number.NaN]) {
      expect(isSupportedAgentProtocol(v)).toBe(false);
    }
  });

  // A version below 1 or with a fraction is not a valid report at all, so the report check answers first (400).
  it.each([
    ["above the newest version", AGENT_PROTOCOL_VERSION + 1, 426, "AGENT_OUTDATED"],
    ["below the oldest version", MIN_AGENT_PROTOCOL_VERSION - 1, 400, "BAD_REPORT"],
    ["not a whole number", MIN_AGENT_PROTOCOL_VERSION + 0.5, 400, "BAD_REPORT"],
  ])("register and claim refuse a version %s, storing no report and handing out no job", async (_name, protocol, status, code) => {
    const queue = await busyServer();
    const owner = await person("owner@lab.org");
    const id = await queue.pushJob("p2rank", { pdbText: WT_PDB, mutIndex: 2 }, { ownerId: owner.id });
    const { token, agentId } = await pair(owner);
    const before = getAgent(agentId);

    for (const refused of [
      await call("POST", "/agent/register", { agent: token, body: { report: report({ protocol }) } }),
      await claim(token, { protocol }),
    ]) {
      expect(refused.status).toBe(status);
      expect(refused.body.error.code).toBe(code);
    }
    expect(getAgent(agentId)).toEqual(before);
    expect((await queue.getJobStatus(id))?.status).toBe("queued");
  });
});

describe("the job protocol", () => {
  it("offers only the owner's own jobs, and completes a valid result with agent provenance", async () => {
    const queue = await busyServer();
    const owner = await person("owner@lab.org");
    const other = await person("other@lab.org");
    await queue.pushJob("p2rank", { pdbText: WT_PDB, mutIndex: 2, targetChain: "A", jobDir: "/server/only/path" }, { ownerId: other.id });
    const mine = await queue.pushJob("p2rank", { pdbText: WT_PDB, mutIndex: 2, targetChain: "A", jobDir: "/server/only/path" }, { ownerId: owner.id });
    const { token } = await pair(owner);
    expect((await call("POST", "/agent/register", { agent: token, body: { report: report() } })).body).toMatchObject({ leaseSec: 60, heartbeatSec: 20 });
    // The owner keeps the default (share their results) and the workspace allows serving them.
    process.env.AGENT_SHARE_RESULTS = "on";

    const got = await claim(token);
    expect(got.status).toBe(200);
    expect(got.body.job.id).toBe(mine);
    expect(got.body.job.payload).toEqual({ pdbText: WT_PDB, mutIndex: 2, targetChain: "A" }); // no server path
    expect((await claim(token)).body.job).toBeNull(); // the other person's job is never offered

    expect((await call("POST", `/agent/jobs/${mine}/heartbeat`, { agent: token, body: {} })).status).toBe(200);
    const done = await call("POST", `/agent/jobs/${mine}/result`, { agent: token, body: { result: POCKET, wallMs: 4200, peakRssBytes: 6e8, toolVersion: "2.6-alpha" } });
    expect(done.body).toEqual({ accepted: true });
    const status = await queue.getJobStatus(mine);
    expect(status?.status).toBe("completed");
    expect(status?.result.computeProvenance).toMatchObject({ computedOn: "agent", validated: true, shared: true, ownerId: owner.id, toolVersion: "2.6-alpha" });

    // The same computer delivering again (its first reply was lost) is told "accepted", and nothing is applied twice.
    const again = await call("POST", `/agent/jobs/${mine}/result`, { agent: token, body: { result: { ...POCKET, pocketScore: 1 }, toolVersion: "2.6-alpha" } });
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ accepted: true });
    expect((await queue.getJobStatus(mine))?.result.pocketScore).toBe(POCKET.pocketScore);
  });

  it("two computers racing for one job: exactly one wins", async () => {
    const queue = await busyServer();
    const owner = await person("owner@lab.org");
    await queue.pushJob("p2rank", { pdbText: WT_PDB, mutIndex: 2 }, { ownerId: owner.id });
    const a = await pair(owner, "A");
    const b = await pair(owner, "B");
    const results = await Promise.all([claim(a.token), claim(b.token), claim(a.token), claim(b.token)]);
    expect(results.filter((r) => r.body.job).length).toBe(1);
  });

  it("a lost lease hands the job to the server, which keeps it; the computer's late result is refused", async () => {
    const queue = await busyServer();
    const owner = await person("owner@lab.org");
    const id = await queue.pushJob("p2rank", { pdbText: WT_PDB, mutIndex: 2 }, { ownerId: owner.id });
    const { token } = await pair(owner);
    expect((await claim(token)).body.job.id).toBe(id);

    expect(queue.agentQueue()!.reapAgentLeases(Date.now() + 61_000)).toBe(1);
    expect((await queue.getJobStatus(id))?.status).toBe("queued");
    expect((await claim(token)).body.job).toBeNull(); // placed on the server now: not offered again
    expect((await call("POST", `/agent/jobs/${id}/heartbeat`, { agent: token, body: {} })).status).toBe(410);
    expect((await call("POST", `/agent/jobs/${id}/result`, { agent: token, body: { result: POCKET, toolVersion: "2.6-alpha" } })).status).toBe(409);
  });

  it("a cancelled job tells the computer to stop at its next heartbeat", async () => {
    const queue = await busyServer();
    const owner = await person("owner@lab.org");
    const id = await queue.pushJob("p2rank", { pdbText: WT_PDB, mutIndex: 2 }, { ownerId: owner.id });
    const { token } = await pair(owner);
    await claim(token);
    expect((await call("POST", `/jobs/${id}/cancel`, { cookie: owner.cookie })).body).toMatchObject({ cancelled: true });
    expect((await call("POST", `/agent/jobs/${id}/heartbeat`, { agent: token, body: {} })).status).toBe(410);
  });

  it("an invalid result, or a failure, gives the job to the server once", async () => {
    const queue = await busyServer();
    const owner = await person("owner@lab.org");
    const a = await queue.pushJob("p2rank", { pdbText: WT_PDB, mutIndex: 2 }, { ownerId: owner.id });
    const b = await queue.pushJob("p2rank", { pdbText: WT_PDB, mutIndex: 3 }, { ownerId: owner.id });
    const { token } = await pair(owner);

    expect((await claim(token)).body.job.id).toBe(a);
    const bad = await call("POST", `/agent/jobs/${a}/result`, { agent: token, body: { result: { ...POCKET, pocketScore: Number.MAX_VALUE }, toolVersion: "2.6-alpha" } });
    expect(bad.body.accepted).toBe(false);
    expect(bad.body.reasons.length).toBeGreaterThan(0);
    expect((await queue.getJobStatus(a))?.status).toBe("queued");

    expect((await claim(token)).body.job.id).toBe(b);
    expect((await call("POST", `/agent/jobs/${b}/fail`, { agent: token, body: { errorClass: "oom", message: "Java ran out of memory" } })).status).toBe(200);
    expect((await queue.getJobStatus(b))?.status).toBe("queued");
    expect((await claim(token)).body.job).toBeNull(); // both now belong to the server
  });

  it("respects the owner's preference, pause, and a computer without the tool", async () => {
    const queue = await busyServer();
    const owner = await person("owner@lab.org");
    await queue.pushJob("p2rank", { pdbText: WT_PDB, mutIndex: 2 }, { ownerId: owner.id });
    const { token } = await pair(owner);
    expect((await claim(token, { paused: true })).body.job).toBeNull();
    expect((await claim(token, { tools: { foldx: { state: "ready", version: "5.1", detail: null }, p2rank: { state: "missing", version: null, detail: null } } })).body.job).toBeNull();
    updateUser(owner.id, { placementPref: "server_only" });
    expect((await claim(token)).body.job).toBeNull();
    updateUser(owner.id, { placementPref: "auto" });
    expect((await claim(token)).body.job).not.toBeNull();
  });

  it("a paused standby refuses claims", async () => {
    const queue = await busyServer();
    const owner = await person("owner@lab.org");
    const { token } = await pair(owner);
    queue.pauseProcessing();
    expect((await claim(token)).status).toBe(503);
  });

  it("a FoldX result is checked against the job, then finished like a server run", async () => {
    const queue = await busyServer();
    const owner = await person("owner@lab.org");
    const id = await queue.pushJob("foldx", { wtPdb: WT_PDB, mutation: "VA2E", uniprotId: null, options: {}, remoteJobs: {} }, { ownerId: owner.id, residues: 4 });
    const { token } = await pair(owner);
    const got = await claim(token);
    expect(got.body.job.payload).toMatchObject({ wtPdb: WT_PDB, mutation: "VA2E" });

    const foldx = (pdb: string) => ({
      status: "success",
      pdb,
      ddG: 1.8,
      sd: 0.1,
      foldedResidueIndex: 2,
      resolvedChain: "A",
      energetics: { foldxMean: 1.8, foldxSd: 0.1, rawDdGs: [1.7, 1.8, 1.9], foldxRepairFailed: false, foldxRepairSkipped: true },
    });
    // The wrong residue at the site: refused, and the job goes to the server.
    const wrong = await call("POST", `/agent/jobs/${id}/result`, { agent: token, body: { result: foldx(pdbOf(["ALA", "VAL", "GLY", "LEU"])), toolVersion: "5.1" } });
    expect(wrong.body.accepted).toBe(false);
    expect(wrong.body.reasons.join(" ")).toMatch(/is VAL, not GLU/);
  });

  it("a correct FoldX result completes the job", async () => {
    const queue = await busyServer();
    const owner = await person("owner@lab.org");
    const id = await queue.pushJob("foldx", { wtPdb: WT_PDB, mutation: "VA2E", uniprotId: null, options: {}, remoteJobs: {} }, { ownerId: owner.id, residues: 4 });
    const { token } = await pair(owner);
    await claim(token);
    await call("POST", `/agent/jobs/${id}/heartbeat`, { agent: token, body: { phase: "modelling" } });
    expect((await queue.getJobData(id)).phase).toBe("modelling");
    const res = await call("POST", `/agent/jobs/${id}/result`, {
      agent: token,
      body: {
        result: { status: "success", pdb: pdbOf(["ALA", "GLU", "GLY", "LEU"]), ddG: 1.8, foldedResidueIndex: 2, resolvedChain: "A", energetics: { foldxMean: 1.8 } },
        wallMs: 3000,
        toolVersion: "5.1",
      },
    });
    expect(res.body).toEqual({ accepted: true });
    const status = await queue.getJobStatus(id);
    expect(status?.status).toBe("completed");
    expect(status?.result.computeProvenance).toMatchObject({ computedOn: "agent", validated: true });
    expect(status?.result.ddG).toBe(1.8);
    // The poll route says where it ran: the owner sees their own id, nobody else does.
    const polled = await call("GET", `/foldx-job/${id}`, { cookie: owner.cookie });
    expect(polled.body.result.computeProvenance).toMatchObject({ computedOn: "agent", ownerId: owner.id });
  });

  it("stores a validated FoldX result with the finish lease, and removes it once the job is done", async () => {
    let releaseCompanion: () => void = () => {};
    stabilityOracle.mockImplementationOnce(() => new Promise((resolve) => {
      releaseCompanion = () => resolve({ kind: "value", result: { ddG: 0.7 } });
    }));
    const queue = await busyServer();
    const owner = await person("owner@lab.org");
    const id = await queue.pushJob("foldx", { wtPdb: WT_PDB, mutation: "VA2E", uniprotId: null, options: {}, remoteJobs: {} }, { ownerId: owner.id, residues: 4 });
    const { token, agentId } = await pair(owner);
    await claim(token);
    const delivery = call("POST", `/agent/jobs/${id}/result`, {
      agent: token,
      body: {
        result: { status: "success", pdb: pdbOf(["ALA", "GLU", "GLY", "LEU"]), ddG: 1.8, foldedResidueIndex: 2, resolvedChain: "A", energetics: { foldxMean: 1.8, repairMode: "full" } },
        toolVersion: "5.1",
      },
    });

    // StabilityOracle has not answered, so the server is still finishing: a crash now must not lose the result.
    await vi.waitFor(async () => expect((await queue.getJobData(id)).validatedAgentFinish).toBeDefined());
    const row = (queue.agentQueue() as any).db.prepare("SELECT status, lease_expires_at AS lease FROM biophysical_jobs WHERE id = ?").get(id);
    expect(row.status).toBe("running");
    expect(row.lease - Date.now()).toBeGreaterThan(14 * 60_000);
    expect((await queue.getJobData(id)).validatedAgentFinish).toMatchObject({
      foldxResult: { ddG: 1.8, computeProvenance: { computedOn: "agent", validated: true, ownerId: owner.id } },
      host: { hostId: `agent:${agentId}`, toolVersion: "5.1" },
      cacheKey: buildFoldxCacheKey(WT_PDB, "VA2E", { toolVersion: "5.1" }),
    });

    releaseCompanion();
    expect((await delivery).body).toEqual({ accepted: true });
    expect((await queue.getJobStatus(id))?.status).toBe("completed");
    expect(await queue.getJobData(id)).not.toHaveProperty("validatedAgentFinish");
  });

  it("keeps the companion engines' values with the cached FoldX entry, as a server run does", async () => {
    const queue = await busyServer();
    const owner = await person("owner@lab.org");
    const id = await queue.pushJob("foldx", { wtPdb: WT_PDB, mutation: "VA2E", uniprotId: null, options: {}, remoteJobs: {} }, { ownerId: owner.id, residues: 4 });
    const { token } = await pair(owner);
    await claim(token);
    // The cache only keeps a result that names the repair its key expects (a 4-residue template: the full one).
    const res = await call("POST", `/agent/jobs/${id}/result`, {
      agent: token,
      body: {
        result: { status: "success", pdb: pdbOf(["ALA", "GLU", "GLY", "LEU"]), ddG: 1.8, foldedResidueIndex: 2, resolvedChain: "A", energetics: { foldxMean: 1.8, repairMode: "full" } },
        toolVersion: "5.1",
      },
    });
    expect(res.body).toEqual({ accepted: true });
    // The reader got StabilityOracle's value (mocked above). The next reader of the same variant is served
    // from the cache, so the value has to be in the cache entry too, or they would wait for it again.
    // This server reports no FoldX of its own, so the entry names the computer's version.
    const stored = await getMutantFromCacheForBackfill(buildFoldxCacheKey(WT_PDB, "VA2E", { toolVersion: "5.1" }));
    expect(stored?.energetics?.foldxMean).toBe(1.8);
    expect(stored?.energetics?.stabilityoracle).toBe(0.7);
    expect(stored?.energetics?.stabilityoracleStatus).toBe("done");
  });

  describe("the FoldX version a computer's result is stored under", () => {
    const entryOf = (toolVersion?: string) => getMutantFromCacheForBackfill(buildFoldxCacheKey(WT_PDB, "VA2E", { toolVersion }));
    afterEach(() => {
      _resetHostProbe();
      clearMutantCacheForTests();
      vi.restoreAllMocks();
    });

    async function deliver(toolVersion: string, ddG: number) {
      const queue = await busyServer();
      const owner = await person(`owner-${toolVersion}@lab.org`);
      const id = await queue.pushJob("foldx", { wtPdb: WT_PDB, mutation: "VA2E", uniprotId: null, options: {}, remoteJobs: {} }, { ownerId: owner.id, residues: 4 });
      const { token } = await pair(owner);
      await claim(token);
      const result = { status: "success", pdb: pdbOf(["ALA", "GLU", "GLY", "LEU"]), ddG, foldedResidueIndex: 2, resolvedChain: "A", energetics: { foldxMean: ddG, repairMode: "full" } };
      expect((await call("POST", `/agent/jobs/${id}/result`, { agent: token, body: { result, toolVersion } })).body).toEqual({ accepted: true });
    }

    it("is the computer's own when the server does not know its version, so 5.0 and 5.1 never share an entry", async () => {
      await deliver("5.0", 1.1);
      await deliver("5.1", 1.8);
      expect((await entryOf("5.0"))?.ddG).toBe(1.1);
      expect((await entryOf("5.1"))?.ddG).toBe(1.8);
      expect(await entryOf()).toBeNull();
    });

    it("is the server's when both run the same version, with no warning", async () => {
      const warn = vi.spyOn(console, "warn");
      _resetHostProbe([{ name: "foldx", version: "5.1", verified: true, selfTest: "passed" }]);
      await deliver("5.1", 1.8);
      expect((await entryOf())?.ddG).toBe(1.8);
      expect(await entryOf("5.1")).toBeNull();
      expect(warn.mock.calls.flat().join(" ")).not.toMatch(/version/i);
    });

    it("warns, naming both versions, when they differ", async () => {
      const warn = vi.spyOn(console, "warn");
      _resetHostProbe([{ name: "foldx", version: "5.1", verified: true, selfTest: "passed" }]);
      await deliver("5.0", 1.1);
      expect((await entryOf("5.0"))?.ddG).toBe(1.1);
      expect(await entryOf()).toBeNull();
      expect(warn.mock.calls.flat().join(" ")).toMatch(/FoldX version skew.*5\.0.*5\.1/);
    });
  });
});

async function foldxZip(kind: "win32" | "linux", opts: { molecules?: boolean; rotabase?: boolean } = {}) {
  const zip = new JSZip();
  const head = kind === "win32" ? [0x4d, 0x5a, 0x90, 0x00] : [0x7f, 0x45, 0x4c, 0x46];
  zip.file(kind === "win32" ? "foldx5/foldx_20991231.exe" : "foldx5/foldx_20991231", new Uint8Array([...head, 1, 2, 3, 4]));
  if (opts.molecules !== false) zip.file("foldx5/molecules/ALA.json", "{}");
  if (opts.rotabase !== false) zip.file("foldx5/rotabase.txt", "rotabase");
  return zip.generateAsync({ type: "uint8array" });
}

describe("the team FoldX bundle", () => {
  it("upload needs the licence tick and a real FoldX for that platform; agents download it; revoke removes it", async () => {
    await busyServer();
    const admin = await person("admin@lab.org", "admin");
    const member = await person("member@lab.org");
    const licence = { "x-foldx-licence-confirmed": "yes" };
    const win = await foldxZip("win32");

    expect((await call("PUT", "/admin/tools/foldx/win32", { cookie: member.cookie, raw: win, headers: licence })).status).toBe(403);
    expect((await call("PUT", "/admin/tools/foldx/win32", { cookie: admin.cookie, raw: win })).status).toBe(400);
    const linuxOnWindows = await call("PUT", "/admin/tools/foldx/win32", { cookie: admin.cookie, raw: await foldxZip("linux"), headers: licence });
    expect(linuxOnWindows.status).toBe(422);
    expect(linuxOnWindows.body.error.message).toMatch(/Linux build/);
    const noMolecules = await call("PUT", "/admin/tools/foldx/win32", { cookie: admin.cookie, raw: await foldxZip("win32", { molecules: false }), headers: licence });
    expect(noMolecules.body.error.message).toMatch(/molecules/);

    const up = await call("PUT", "/admin/tools/foldx/win32", { cookie: admin.cookie, raw: win, headers: licence });
    expect(up.status).toBe(201);
    expect(up.body.bundle).toMatchObject({ platform: "win32", binaryName: "foldx_20991231.exe", expiry: "2099-12-31" });

    const { token } = await pair(member);
    expect((await claim(token)).body.foldxBundleVersion).toBe(up.body.bundle.version);
    expect((await call("GET", "/agent/tools/foldx?platform=win32")).status).toBe(401);
    expect((await call("GET", "/agent/tools/foldx?platform=../../etc", { agent: token })).status).toBe(400);
    const dl = await call("GET", "/agent/tools/foldx?platform=win32", { agent: token });
    expect(dl.status).toBe(200);
    expect(Buffer.compare(dl.bytes, Buffer.from(win))).toBe(0);
    expect(dl.headers.get("x-bundle-sha256")).toBe(up.body.bundle.sha256);
    const again = await call("GET", "/agent/tools/foldx?platform=win32", { agent: token, headers: { "if-none-match": `"${up.body.bundle.sha256}"` } });
    expect(again.status).toBe(304);
    expect((await call("GET", "/agent/tools/foldx?platform=linux", { agent: token })).status).toBe(404);

    expect((await call("DELETE", "/admin/tools/foldx", { cookie: admin.cookie })).status).toBe(204);
    expect((await call("GET", "/agent/tools/foldx?platform=win32", { agent: token })).status).toBe(404);
    expect((await claim(token)).body.foldxBundleVersion).toBeNull();
  });
});

describe("stored FoldX bundle files", () => {
  const MINUTE = 60_000;
  const LICENCE = { "x-foldx-licence-confirmed": "yes" };
  // Loaded by name at run time: the routes are the module's real callers, these tests need its clock.
  const MODULE = "../services/infra/tool-bundles.ts";
  const foldxDir = () => path.join(process.env.TOOL_BUNDLES_DIR as string, "foldx");
  const zips = (sub: string) => (fs.existsSync(path.join(foldxDir(), sub)) ? fs.readdirSync(path.join(foldxDir(), sub)).sort() : []);
  const age = (file: string, minutes: number) => {
    const at = new Date(Date.now() - minutes * MINUTE);
    fs.utimesSync(path.join(foldxDir(), file), at, at);
  };

  async function store(platform: "win32" | "linux" = "win32") {
    const bundles = await import(MODULE);
    const tempFile = bundles.newUploadTempPath();
    fs.writeFileSync(tempFile, "zip");
    return bundles.storeFoldxBundle({ platform, tempFile, sha256: "0", sizeBytes: 3, binaryName: "foldx.exe", expiry: null, uploadedBy: "admin", now: Date.now() });
  }

  afterEach(() => vi.useRealTimers());

  it("keeps a replaced zip for 15 minutes, so a download that already started can finish", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const old = await store();
    age("win32/1.zip", 600); // uploaded long ago: its age counts from when it was replaced
    const current = await store();
    expect([old.version, current.version]).toEqual(["1", "2"]);
    expect(zips("win32")).toEqual(["1.zip", "2.zip"]);

    vi.advanceTimersByTime(15 * MINUTE - 1000);
    expect(zips("win32")).toEqual(["1.zip", "2.zip"]);
    vi.advanceTimersByTime(1000);
    expect(zips("win32")).toEqual(["2.zip"]);
  });

  it("removes what an earlier process left: replaced zips after 15 minutes, unfinished uploads after 30", async () => {
    await busyServer();
    await store();
    await store();
    await store();
    fs.mkdirSync(path.join(foldxDir(), ".uploads"), { recursive: true });
    for (const f of ["old.zip", "new.zip"]) fs.writeFileSync(path.join(foldxDir(), ".uploads", f), "x");
    age("win32/1.zip", 16);
    age("win32/2.zip", 14);
    age("win32/3.zip", 600); // the current bundle, however old
    age(".uploads/old.zip", 31);
    age(".uploads/new.zip", 29);

    runAgentHousekeeping();
    expect(zips("win32")).toEqual(["2.zip", "3.zip"]);
    expect(zips(".uploads")).toEqual(["new.zip"]);

    // The next upload, of any platform, clears leftovers too.
    age("win32/2.zip", 16);
    age(".uploads/new.zip", 31);
    await store("linux");
    expect(zips("win32")).toEqual(["3.zip"]);
    expect(zips(".uploads")).toEqual([]);
  });

  it("keeps every bundle when the manifest cannot be read", async () => {
    await busyServer();
    await store();
    age("win32/1.zip", 600);
    fs.writeFileSync(path.join(foldxDir(), "manifest.json"), "{ half");
    runAgentHousekeeping();
    expect(zips("win32")).toEqual(["1.zip"]);
  });

  it("revoking wipes current and replaced zips, uploads and pending deletions at once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const bundles = await import(MODULE);
    await store();
    await store();
    fs.writeFileSync(bundles.newUploadTempPath(), "x");
    expect(vi.getTimerCount()).toBe(1);

    expect(bundles.revokeFoldxBundles()).toBe(1);
    expect(zips("win32")).toEqual([]);
    expect(zips(".uploads")).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("changes the manifest only while holding the shared write lock, so two processes cannot lose an update", async () => {
    closeAccountsDb();
    process.env.ACCOUNTS_DB_PATH = path.join(tmp, "accounts.sqlite");
    const bundles = await import(MODULE);
    await store();
    accountsDb().exec("PRAGMA busy_timeout = 20");
    const manifest = () => fs.readFileSync(path.join(foldxDir(), "manifest.json"), "utf8");
    const before = manifest();

    const otherProcess = new DatabaseSync(process.env.ACCOUNTS_DB_PATH);
    try {
      otherProcess.exec("BEGIN IMMEDIATE");
      await expect(store()).rejects.toThrow(/locked/);
      expect(() => bundles.revokeFoldxBundles()).toThrow(/locked/);
      expect(manifest()).toBe(before);
      expect(zips("win32")).toEqual(["1.zip"]);
      otherProcess.exec("COMMIT");
    } finally {
      otherProcess.close();
    }
    expect((await store()).version).toBe("2");
  });

  it("an upload that cannot be stored is answered, not left hanging", async () => {
    await busyServer();
    const admin = await person("admin@lab.org", "admin");
    fs.mkdirSync(path.join(foldxDir(), "manifest.json"), { recursive: true }); // a folder there cannot be replaced by the file
    const answer = await fetch(`${base}/admin/tools/foldx/win32`, {
      method: "PUT",
      headers: { ...LICENCE, cookie: admin.cookie, "content-type": "application/zip" },
      body: Buffer.from(await foldxZip("win32")),
      signal: AbortSignal.timeout(3000),
    });
    expect(answer.status).toBe(500);
    expect((await answer.json()).error.code).toBe("UPLOAD_FAILED");
    expect(zips(".uploads")).toEqual([]);
  });

  it("an upload still arriving when FoldX is removed is refused, not stored", async () => {
    await busyServer();
    const admin = await person("admin@lab.org", "admin");
    const zip = Buffer.from(await foldxZip("win32"));
    let sendRest = () => {};
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(zip.subarray(0, 20));
        sendRest = () => {
          controller.enqueue(zip.subarray(20));
          controller.close();
        };
      },
    });
    const upload = fetch(`${base}/admin/tools/foldx/win32`, {
      method: "PUT",
      headers: { ...LICENCE, cookie: admin.cookie, "content-type": "application/zip" },
      body,
      duplex: "half",
    } as RequestInit);
    await vi.waitFor(() => expect(zips(".uploads")).toHaveLength(1));
    expect((await call("DELETE", "/admin/tools/foldx", { cookie: admin.cookie })).status).toBe(204);
    sendRest();

    const answer = await upload;
    expect(answer.status).toBe(409);
    expect((await answer.json()).error.code).toBe("UPLOAD_REMOVED");
    expect((await call("GET", "/admin/tools/foldx", { cookie: admin.cookie })).body.platforms).toEqual([]);
  });
});

describe("agent claim long-poll disconnect", () => {
  it("ends the long-poll immediately on disconnect without claiming a job enqueued afterwards", async () => {
    const queue = await busyServer();
    const owner = await person("disconnect@lab.org");
    const { token } = await pair(owner);

    const controller = new AbortController();
    const pending = fetch(`${base}/agent/claim`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ report: report(), waitSec: 5 }),
      signal: controller.signal,
    }).catch((err) => err);

    await new Promise((r) => setTimeout(r, 80));
    const spy = vi.spyOn(queue.agentQueue()!, "claimForAgent");
    controller.abort();
    await pending;
    await new Promise((r) => setTimeout(r, 50));

    const jobId = await queue.pushJob("p2rank", { pdbText: WT_PDB, mutIndex: 2 }, { ownerId: owner.id });
    await new Promise((r) => setTimeout(r, 1100));
    expect((await queue.getJobStatus(jobId))?.status).toBe("queued");
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("the owner's list of computers", () => {
  afterEach(() => vi.restoreAllMocks());

  it("reads every computer's work in at most 3 queries, with the same numbers as reading one computer at a time", async () => {
    const queue = await busyServer();
    const owner = await person("owner@lab.org");
    const paired: { agentId: string; token: string }[] = [];
    for (let i = 0; i < 5; i++) paired.push(await pair(owner, `PC${i}`));
    for (const p of paired) expect((await call("POST", "/agent/register", { agent: p.token, body: { report: report() } })).status).toBe(200);
    const running = await queue.pushJob("p2rank", { pdbText: WT_PDB, mutIndex: 2 }, { ownerId: owner.id });
    const givenBack = await queue.pushJob("p2rank", { pdbText: WT_PDB, mutIndex: 3 }, { ownerId: owner.id });
    expect((await claim(paired[0].token)).body.job.id).toBe(running);
    expect((await claim(paired[1].token)).body.job.id).toBe(givenBack);
    expect((await call("POST", `/agent/jobs/${givenBack}/fail`, { agent: paired[1].token, body: { errorClass: "oom" } })).status).toBe(200);

    const sqlite = queue.agentQueue();
    const db = (sqlite as any).db;
    const realPrepare = db.prepare.bind(db);
    const seen: string[] = [];
    vi.spyOn(db, "prepare").mockImplementation((sql: any) => {
      seen.push(String(sql));
      return realPrepare(sql);
    });
    const listed = await call("GET", "/me/agents", { cookie: owner.cookie });
    vi.restoreAllMocks();

    expect(listed.status).toBe(200);
    expect(listed.body.agents).toHaveLength(5);
    const workQueries = seen.filter((sql) => /job_telemetry|agent_claims|claimed_by/.test(sql));
    expect(workQueries.length).toBeGreaterThan(0);
    expect(workQueries.length).toBeLessThanOrEqual(3);
    for (const view of listed.body.agents) {
      expect(view.runningJobs).toBe(sqlite.runningOnAgent(view.id));
      expect(view.recent).toEqual(sqlite.agentRecentWork(view.id));
    }
    const byId = (id: string) => listed.body.agents.find((v: any) => v.id === id);
    expect(byId(paired[0].agentId).runningJobs).toBe(1);
    expect(byId(paired[1].agentId).recent).toMatchObject({ handedBack: 1 });
    expect(byId(paired[4].agentId)).toMatchObject({ runningJobs: 0, recent: null });
  });
});

describe("a computer reporting that it could not finish", () => {
  afterEach(() => vi.restoreAllMocks());

  it("hands its own job back without a separate lookup, and still tells an unknown job (404) from one that is not its own (409)", async () => {
    const queue = await busyServer();
    const owner = await person("owner@lab.org");
    const mine = await queue.pushJob("p2rank", { pdbText: WT_PDB, mutIndex: 2 }, { ownerId: owner.id });
    const notMine = await queue.pushJob("p2rank", { pdbText: WT_PDB, mutIndex: 3 }, { ownerId: owner.id });
    const { token } = await pair(owner);
    expect((await claim(token)).body.job.id).toBe(mine);
    const exists = vi.spyOn(queue.agentQueue(), "jobExists");
    const fail = (id: string) => call("POST", `/agent/jobs/${id}/fail`, { agent: token, body: { errorClass: "tool_failed" } });

    const handedBack = await fail(mine);
    expect(handedBack.status).toBe(200);
    expect(handedBack.body).toEqual({ handedToServer: true });
    expect(exists).not.toHaveBeenCalled();
    expect((await queue.getJobStatus(mine))?.status).toBe("queued");

    for (const id of [notMine, mine]) {
      const lost = await fail(id);
      expect(lost.status).toBe(409);
      expect(lost.body.error.code).toBe("LEASE_LOST");
    }
    const missing = await fail("no-such-job");
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("NOT_FOUND");
  });
});
