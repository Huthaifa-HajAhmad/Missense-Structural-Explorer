import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import fs from "fs";
import os from "os";
import path from "path";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { apiRouter } from "../routes.ts";
import { adapterRegistry } from "../services/external-api/adapters/service-adapters.ts";
import type { HealthStatus } from "../services/external-api/adapters/types.ts";
import { CONFIG } from "../config.ts";
import { attachAlphaGenomeKeySource } from "./health.ts";
import { resolveFoldxReadiness } from "../services/stability/foldx/readiness.ts";
import { closeAccountsDb, createUser, insertAgentToken, updateAgentReport } from "../auth/store.ts";
import { startSession } from "../auth/sessions.ts";
import { AGENT_PROTOCOL_VERSION, type AgentHostReport } from "../../src/shared/agentProtocol.ts";
import {
  recordCoreStageTelemetry,
  resetObservabilityTelemetryForTests,
} from "../services/infra/observability-telemetry.ts";
import { encryptSession } from "../utils/crypto-session.ts";

/**
 * FoldX readiness is decided once, by the same rules the runner applies, and the AlphaGenome row
 * says where its key came from. Each case here pins a way the old checks could say "ready" for an
 * engine that could not run, or hide a key the server does not hold.
 */

/** The size floor below which a file is a stub, not a FoldX program. */
const FOLDX_FLOOR = 1024 * 1024;
const TS = "2026-01-01T00:00:00.000Z";

const health = (over: Partial<HealthStatus> = {}): HealthStatus => ({
  healthy: true,
  latencyMs: 12,
  message: "ok",
  timestamp: TS,
  ...over,
});

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
const originalArch = Object.getOwnPropertyDescriptor(process, "arch")!;

/** Pins the host, so these cases do not depend on the machine running them. */
function host(platform: "linux" | "win32", arch: "x64" | "arm64") {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  Object.defineProperty(process, "arch", { value: arch, configurable: true });
}

describe("resolveFoldxReadiness", () => {
  let root: string;
  let binary: string;
  const savedEnv = {
    FOLDX_BINARY: process.env.FOLDX_BINARY,
    BOX64_PATH: process.env.BOX64_PATH,
  };

  /**
   * Whether `rotabase.txt` exists anywhere. The repository's own `tools/foldx/` ships one and the
   * runner searches it, so without this stub the "parameter file missing" case would find the real
   * one and pass for the wrong reason.
   */
  function rotabase(present: boolean) {
    const realExists = fs.existsSync;
    vi.spyOn(fs, "existsSync").mockImplementation((p) => {
      const s = String(p);
      return s.endsWith("rotabase.txt") ? present : realExists(p);
    });
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "foldx-readiness-"));
    binary = path.join(root, "foldx_fake");
    fs.writeFileSync(binary, Buffer.alloc(FOLDX_FLOOR + 1));
    process.env.FOLDX_BINARY = binary;
    process.env.BOX64_PATH = path.join(root, "box64-not-installed");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(process, "platform", originalPlatform);
    Object.defineProperty(process, "arch", originalArch);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("is ready when the program and its parameter file are present, on a host that runs it directly", () => {
    host("linux", "x64");
    rotabase(true);

    expect(resolveFoldxReadiness()).toMatchObject({
      ready: true,
      binaryFound: true,
      rotabasePresent: true,
      box64Required: false,
    });
  });

  it("is not ready without rotabase.txt, even though the program is installed", () => {
    // The old diagnostics scan read this as ready, and every job then failed in the runner.
    host("linux", "x64");
    rotabase(false);

    expect(resolveFoldxReadiness()).toMatchObject({
      ready: false,
      binaryFound: true,
      rotabasePresent: false,
    });
  });

  it("needs Box64 for an x86 program on an arm64 Linux host, and is ready once Box64 is there", () => {
    host("linux", "arm64");
    rotabase(true);

    expect(resolveFoldxReadiness()).toMatchObject({ ready: false, box64Required: true, box64Present: false });

    fs.writeFileSync(process.env.BOX64_PATH!, "");
    expect(resolveFoldxReadiness()).toMatchObject({ ready: true, box64Required: true, box64Present: true });
  });

  it("does not ask for Box64 on an arm64 host when the program is not installed", () => {
    // Nothing to emulate, so the missing emulator is not a reason the engine is unavailable.
    host("linux", "arm64");
    rotabase(true);
    process.env.FOLDX_BINARY = path.join(root, "missing");

    expect(resolveFoldxReadiness()).toMatchObject({ ready: false, binaryFound: false, box64Required: false });
  });

  it("does not treat a stub below the size floor as an installed program", () => {
    fs.writeFileSync(binary, "not a program");
    host("linux", "x64");
    rotabase(true);

    expect(resolveFoldxReadiness()).toMatchObject({ ready: false, state: "unavailable", binaryFound: false });
  });

  it("reports installed, expiring, expired, and available-via-agent states from build date and agent availability", () => {
    const dated = path.join(root, "foldx_20261231");
    fs.writeFileSync(dated, Buffer.alloc(FOLDX_FLOOR + 1));
    process.env.FOLDX_BINARY = dated;
    host("linux", "x64");
    rotabase(true);

    expect(resolveFoldxReadiness({ now: Date.parse("2026-06-01T12:00:00Z") })).toMatchObject({
      ready: true,
      state: "installed",
      buildExpiry: "2026-12-31",
      buildExpired: false,
      expiring: false,
      availableViaAgent: false,
    });

    expect(resolveFoldxReadiness({ now: Date.parse("2026-12-01T12:00:00Z") })).toMatchObject({
      ready: true,
      state: "expiring",
      buildExpiry: "2026-12-31",
      buildExpired: false,
      expiring: true,
      daysUntilExpiry: 30,
    });

    expect(resolveFoldxReadiness({ now: Date.parse("2027-01-01T00:00:01Z") })).toMatchObject({
      ready: false,
      state: "expired",
      buildExpiry: "2026-12-31",
      buildExpired: true,
      expiring: false,
      availableViaAgent: false,
    });

    expect(resolveFoldxReadiness({ now: Date.parse("2027-01-01T00:00:01Z"), agentAvailable: true })).toMatchObject({
      ready: false,
      state: "available-via-agent",
      buildExpiry: "2026-12-31",
      buildExpired: true,
      availableViaAgent: true,
    });
  });
});

describe("attachAlphaGenomeKeySource", () => {
  it("records the key source on the AlphaGenome entry without touching the others", () => {
    const probed = { alphagenome: health({ healthy: false, message: "AlphaGenome is not set up. Add the access key in Settings → Connections, then re-evaluate." }), clinvar: health() };

    const result = attachAlphaGenomeKeySource(probed, "none");

    expect(result.alphagenome).toMatchObject({ healthy: false, message: "AlphaGenome is not set up. Add the access key in Settings → Connections, then re-evaluate.", keySource: "none" });
    expect(result.clinvar).toEqual(probed.clinvar);
  });

  it("leaves the probed record unchanged, because the adapter's cache is shared", () => {
    const probed = { alphagenome: health() };

    attachAlphaGenomeKeySource(probed, "server");

    expect(probed.alphagenome).not.toHaveProperty("keySource");
  });

  it("adds nothing when the payload has no AlphaGenome entry", () => {
    const result = attachAlphaGenomeKeySource({ clinvar: health() }, "none");

    expect(result.alphagenome).toBeUndefined();
  });
});

describe("GET /api/v1/diagnostics — FoldX and AlphaGenome", () => {
  let server: Server;
  let baseUrl: string;
  let healthSpy: any;
  let root: string;
  const savedEnv = {
    FOLDX_BINARY: process.env.FOLDX_BINARY,
    ALPHAGENOME_API_KEY: process.env.ALPHAGENOME_API_KEY,
  };

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "foldx-diag-"));
    const binary = path.join(root, "foldx_fake");
    fs.writeFileSync(binary, Buffer.alloc(FOLDX_FLOOR + 1));
    process.env.FOLDX_BINARY = binary;
    delete process.env.ALPHAGENOME_API_KEY;

    const realExists = fs.existsSync;
    vi.spyOn(fs, "existsSync").mockImplementation((p) => (String(p).endsWith("rotabase.txt") ? true : realExists(p)));
    host("linux", "x64");

    healthSpy = vi.spyOn(adapterRegistry, "checkAllHealth").mockResolvedValue({
      ensembl: health(),
      alphagenome: health({ healthy: false, message: "AlphaGenome is not set up. Add the access key in Settings → Connections, then re-evaluate." }),
    });

    const app = express();
    app.use("/api/v1", apiRouter);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    healthSpy?.mockRestore();
    vi.restoreAllMocks();
    Object.defineProperty(process, "platform", originalPlatform);
    Object.defineProperty(process, "arch", originalArch);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("reports FoldX ready from the shared readiness, and says what it found", async () => {
    const body = await (await fetch(`${baseUrl}/api/v1/diagnostics`)).json();

    expect(body.foldxReady).toBe(resolveFoldxReadiness().ready);
    expect(body.foldxReady).toBe(true);
    expect(body.foldxDetail).toEqual({
      state: "installed",
      binaryFound: true,
      rotabasePresent: true,
      box64Required: false,
      box64Present: expect.any(Boolean),
      buildExpiry: null,
      buildExpired: false,
      expiring: false,
      daysUntilExpiry: null,
      availableViaAgent: false,
    });
  });

  it("reports FoldX not ready with state expired when the installed build date has passed", async () => {
    const expiredBinary = path.join(root, "foldx_20200101");
    fs.writeFileSync(expiredBinary, Buffer.alloc(FOLDX_FLOOR + 1));
    process.env.FOLDX_BINARY = expiredBinary;

    const body = await (await fetch(`${baseUrl}/api/v1/diagnostics`)).json();

    expect(body.foldxReady).toBe(false);
    expect(body.foldxDetail).toMatchObject({
      state: "expired",
      binaryFound: true,
      buildExpiry: "2020-01-01",
      buildExpired: true,
      expiring: false,
      availableViaAgent: false,
    });
  });

  it("keeps the AlphaGenome status and message as they were, and adds keySource", async () => {
    const body = await (await fetch(`${baseUrl}/api/v1/diagnostics`)).json();

    expect(body.serviceHealth.alphagenome).toMatchObject({
      healthy: false,
      message: "AlphaGenome is not set up. Add the access key in Settings → Connections, then re-evaluate.",
      keySource: "none",
    });
  });

  it("reports keySource server when the server holds its own AlphaGenome key", async () => {
    process.env.ALPHAGENOME_API_KEY = "server-held-key";

    const body = await (await fetch(`${baseUrl}/api/v1/diagnostics`)).json();

    expect(body.serviceHealth.alphagenome.keySource).toBe("server");
  });

  it.skipIf(Boolean(CONFIG.services.alphagenomeApiKey))(
    "reports keySource none when the server has no AlphaGenome key in either place it reads from",
    async () => {
      const body = await (await fetch(`${baseUrl}/api/v1/diagnostics`)).json();

      expect(body.serviceHealth.alphagenome.keySource).toBe("none");
    }
  );

  it("counts only a signed-in person's own paired computers, and reports false when anonymous", async () => {
    const expiredBinary = path.join(root, "foldx_20200101");
    fs.writeFileSync(expiredBinary, Buffer.alloc(FOLDX_FLOOR + 1));
    process.env.FOLDX_BINARY = expiredBinary;
    closeAccountsDb();
    const now = Date.now();
    const member = (name: string) =>
      createUser({ email: `${name}@example.org`, displayName: name, passwordHash: "hash", role: "member", now });
    const owner = member("owner");
    const other = member("other");
    const report: AgentHostReport = {
      agentVersion: "1.0.0",
      protocol: AGENT_PROTOCOL_VERSION,
      os: "win32",
      arch: "x64",
      cores: 8,
      totalRamBytes: 16 * 1024 ** 3,
      freeRamBytes: 10 * 1024 ** 3,
      paused: false,
      tools: { foldx: { state: "ready", version: "5.1", detail: null, expiry: "2099-12-31" }, p2rank: { state: "ready", version: "2.6", detail: null } },
      foldxSource: "guided",
      foldxBundleVersion: "1",
    };
    insertAgentToken({ id: "agent-1", userId: owner.id, tokenHash: "token-hash", name: "Workstation", now });
    updateAgentReport("agent-1", { now, hostJson: JSON.stringify(report), paused: false });

    const sessionCookie = (userId: string) => {
      let cookie = "";
      const res = { append: (_header: string, value: string) => { cookie = value.split(";")[0]; } };
      startSession({ headers: {} } as express.Request, res as unknown as express.Response, userId, now);
      return cookie;
    };
    const availableViaAgent = async (cookie?: string) => {
      const response = await fetch(`${baseUrl}/api/v1/diagnostics`, { headers: cookie ? { cookie } : {} });
      return (await response.json()).foldxDetail.availableViaAgent;
    };

    expect(await availableViaAgent()).toBe(false);
    expect(await availableViaAgent(sessionCookie(owner.id))).toBe(true);
    expect(await availableViaAgent(sessionCookie(other.id))).toBe(false);
    closeAccountsDb();
  });

  it("gives an anonymous reader the telemetry counts, including runs recorded after an earlier poll", async () => {
    resetObservabilityTelemetryForTests();
    const read = async () => (await (await fetch(`${baseUrl}/api/v1/diagnostics`)).json()).coreTelemetry;
    expect((await read()).totalRuns).toBe(0);

    recordCoreStageTelemetry({
      locusSpeculation: "none",
      totalMs: 90,
      loopBlockedMs: 3,
      stages: [{ stage: "clinvar", startOffsetMs: 0, settleOffsetMs: 40, durationMs: 40, status: "ok", cacheHit: true, cacheSource: "l1" }],
    });

    expect(await read()).toMatchObject({ totalRuns: 1, totalMs: { p50: 90, p95: 90 } });
    resetObservabilityTelemetryForTests();
  });

  it("exposes resolverShadow and coreTelemetry summaries on /api/v1/diagnostics", async () => {
    const body = await (await fetch(`${baseUrl}/api/v1/diagnostics`)).json();

    expect(body.resolverShadow).toMatchObject({
      enabled: expect.any(Boolean),
      inFlight: expect.any(Number),
      evaluated: expect.any(Number),
      skippedBusy: expect.any(Number),
      outOfScope: expect.any(Number),
      persisted: {
        dbRows: expect.any(Number),
        bufferedRows: expect.any(Number),
      },
    });
    expect(body.resolverShadow.localLatencyMs).toHaveProperty("p50");
    expect(body.resolverShadow.localLatencyMs).toHaveProperty("p95");
    expect(body.resolverShadow.protvarLatencyMs).toHaveProperty("p50");
    expect(body.resolverShadow.protvarLatencyMs).toHaveProperty("p95");

    expect(body.coreTelemetry).toMatchObject({
      totalRuns: expect.any(Number),
      persistedRows: expect.any(Number),
      bufferedRows: expect.any(Number),
      locusSpeculation: expect.any(Object),
      stages: expect.any(Object),
    });
    expect(body.coreTelemetry.loopBlockedMs).toHaveProperty("p50");
    expect(body.coreTelemetry.loopBlockedMs).toHaveProperty("p95");
    expect(body.coreTelemetry.loopBlockedMs).toHaveProperty("max");
    expect(body.coreTelemetry.totalMs).toHaveProperty("p50");
    expect(body.coreTelemetry.totalMs).toHaveProperty("p95");
  });
});

describe("GET /api/v1/diagnostics — Gemini configuration states", () => {
  const SERVER_KEY = "server-held-gemini-key-0123456789";
  const BROWSER_KEY = "browser-held-gemini-key-0123456789";
  const SECRET = "test-session-secret-fixed-32-chars!";
  let server: Server;
  let baseUrl: string;

  const token = (expiresAt: number) => encryptSession({ apiKey: BROWSER_KEY, expiresAt }, SECRET);
  const readDiagnostics = async (sessionId?: string) => {
    const res = await fetch(`${baseUrl}/api/v1/diagnostics`, {
      headers: sessionId ? { "x-gemini-session-id": sessionId } : {},
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(SERVER_KEY);
    expect(text).not.toContain(BROWSER_KEY);
    return JSON.parse(text);
  };

  beforeEach(async () => {
    vi.stubEnv("APP_SESSION_SECRET", SECRET);
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.spyOn(adapterRegistry, "checkAllHealth").mockResolvedValue({ ensembl: health() });
    const app = express();
    app.use("/api/v1", apiRouter);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("reports a browser-only valid session without calling the server configured", async () => {
    expect(await readDiagnostics(token(Date.now() + 60_000))).toMatchObject({
      serverGeminiConfigured: false,
      geminiSessionState: "active",
      geminiReady: false,
    });
  });

  it("reports a server-only key with no browser session", async () => {
    vi.stubEnv("GEMINI_API_KEY", SERVER_KEY);

    expect(await readDiagnostics()).toMatchObject({
      serverGeminiConfigured: true,
      geminiSessionState: "none",
      geminiReady: true,
    });
  });

  it("reports an expired session as expired, beside the server key's own state", async () => {
    expect(await readDiagnostics(token(Date.now() - 1_000))).toMatchObject({
      serverGeminiConfigured: false,
      geminiSessionState: "expired",
      geminiReady: false,
    });

    vi.stubEnv("GEMINI_API_KEY", SERVER_KEY);
    expect(await readDiagnostics(token(Date.now() - 1_000))).toMatchObject({
      serverGeminiConfigured: true,
      geminiSessionState: "expired",
    });
  });

  it("reports an unconfigured server and browser, and does not count a placeholder key", async () => {
    const unconfigured = { serverGeminiConfigured: false, geminiSessionState: "none", geminiReady: false };
    expect(await readDiagnostics()).toMatchObject(unconfigured);

    vi.stubEnv("GEMINI_API_KEY", "MY_GEMINI_API_KEY");
    expect(await readDiagnostics()).toMatchObject(unconfigured);
  });

  it("calls a session expired, not an error, when the server cannot decrypt any session", async () => {
    const sessionId = token(Date.now() + 60_000);
    vi.stubEnv("APP_SESSION_SECRET", "");

    expect(await readDiagnostics(sessionId)).toMatchObject({ geminiSessionState: "expired" });
  });
});

describe("GET /api/v1/diagnostics — E2E_OFFLINE_PROBES", () => {
  const API_TOKEN = "offline-probe-test-api-token-0123456789";
  let server: Server;
  let baseUrl: string;
  let sidecarProbes: number;

  const readDiagnostics = async () => {
    const res = await fetch(`${baseUrl}/api/v1/diagnostics`, {
      headers: { authorization: `Bearer ${API_TOKEN}` },
    });
    expect(res.status).toBe(200);
    return res.json();
  };

  beforeEach(async () => {
    sidecarProbes = 0;
    vi.stubEnv("APP_API_TOKEN", API_TOKEN);
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === `${CONFIG.services.sidecarBaseUrl}/health`) {
        sidecarProbes++;
        return new Response(JSON.stringify({ status: "ok", state: "ready" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return realFetch(input, init);
    });

    const app = express();
    app.use("/api/v1", apiRouter);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    delete process.env.E2E_OFFLINE_PROBES;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("skips sidecar and live adapter health probes when E2E_OFFLINE_PROBES=1 outside production", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("E2E_OFFLINE_PROBES", "1");
    const checkAllSpy = vi.spyOn(adapterRegistry, "checkAllHealth").mockResolvedValue({ ensembl: health() });

    const body = await readDiagnostics();

    expect(sidecarProbes).toBe(0);
    expect(checkAllSpy).not.toHaveBeenCalled();
    expect(body.modelServerReady).toBe(false);
    expect(body.modelServerState).toBe("offline");

    const adapters = adapterRegistry.getAll();
    expect(adapters.length).toBeGreaterThan(0);
    for (const adapter of adapters) {
      expect(body.serviceHealth[adapter.id]).toMatchObject({
        healthy: true,
        latencyMs: 1,
        message: "Offline E2E probe",
        timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      });
    }
  });

  it("ignores E2E_OFFLINE_PROBES=1 when NODE_ENV is production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("E2E_OFFLINE_PROBES", "1");
    const checkAllSpy = vi
      .spyOn(adapterRegistry, "checkAllHealth")
      .mockResolvedValue({ ensembl: health({ message: "Live Ensembl probe" }) });

    const body = await readDiagnostics();

    expect(sidecarProbes).toBe(1);
    expect(checkAllSpy).toHaveBeenCalledTimes(1);
    expect(body.modelServerReady).toBe(true);
    expect(body.modelServerState).toBe("ready");
    expect(body.serviceHealth.ensembl).toMatchObject({
      healthy: true,
      message: "Live Ensembl probe",
    });
  });
});
