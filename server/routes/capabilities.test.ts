import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import express from "express";
import type { Server } from "http";
import type { AddressInfo } from "net";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { registerCapabilitiesRoutes } from "./capabilities.ts";
import { hasLoaderVerifiedRaspIndex, RASP_SQLITE_PATH } from "../services/stability/energy-models.ts";
import { buildRaspSqliteDatabase } from "../services/stability/build-rasp-sqlite.ts";
import { closeAccountsDb, createUser, insertAgentToken, updateAgentReport } from "../auth/store.ts";
import { AGENT_PROTOCOL_VERSION } from "../../src/shared/agentProtocol.ts";
import { CONFIG } from "../config.ts";

/**
 * `/capabilities` had no test at all, and the gap showed in production terms: the route reported RaSP
 * as `ready` on the strength of the index's OWN completeness record â€” and that record endorses a
 * truncated index whose `rasp_index_meta` row survived the truncation. The shipped index was a
 * 35,000-of-8,770,220-row prefix. So the diagnostics screen called "ready" an index the loader
 * rejects, corroborating the very bug the screen exists to reveal.
 *
 * The payload already carried `indexCountsVerified` and nothing read it. These cases pin the rule that
 * replaces the claim: readiness requires the loader's own count of THIS file, and an uncounted index is
 * reported as unconfirmed rather than as broken or as ready.
 */

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  const router = express.Router();
  registerCapabilitiesRoutes(router);
  app.use("/api", router);
  await new Promise<void>(resolve => {
    server = app.listen(0, () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});

async function raspEntry(): Promise<any> {
  const res = await fetch(`${baseUrl}/api/capabilities`);
  expect(res.status, "the route must answer").toBe(200);
  const body: any = await res.json();
  const entry = body.engines?.find((e: any) => e.id === "rasp");
  expect(entry, "the RaSP capability entry must be present").toBeTruthy();
  return entry;
}

/**
 * A healthy RaSP index at the path the route actually reads.
 *
 * The readiness rule is three-state, and `unverified` — a healthy index that nothing has counted —
 * is the state this route was fixed to stop reporting as `unavailable`, which reads as "down" and
 * invites someone to rebuild a perfectly good 725 MB index.
 *
 * This suite never created that index. It appeared only when `energy-models.test.ts` happened to
 * have built one first, and that suite deletes it again in `afterAll`, so the case below passed
 * only when a cross-file race went its way. On a clean runner — which is every CI job — it does
 * not: observed as "an uncounted index must not read as down: expected 'unavailable' to be
 * 'unverified'". Arranging the precondition here makes the case deterministic while keeping the
 * assertion strict, rather than weakening it to match whatever happens to be on disk.
 *
 * It writes only the SQLite file the route inspects, built from a private CSV, and never deletes:
 * the sibling suite reads this same index concurrently, and on Windows an open handle makes an
 * unlink unreliable anyway.
 */
async function ensureHealthyRaspIndex(): Promise<void> {
  if (fs.existsSync(RASP_SQLITE_PATH)) return;

  const dataDir = path.dirname(RASP_SQLITE_PATH);
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

  // The same five-column shape the lookup suite uses: a completeness record plus a row to probe.
  const fixtureCsv = path.join(dataDir, "capabilities-rasp-fixture.csv");
  fs.writeFileSync(
    fixtureCsv,
    [
      "uniprot_id,pdb_chain,pdb,chain_id,variant,RaSP;score_ml,clinvar;Clinvar_signifiance,gnomad;AF",
      "P00439,X,X,X,R408H,1.45,Pathogenic,0.0001",
      "P00439,X,X,X,D12E,-0.32,Benign,0.05",
    ].join("\n") + "\n"
  );

  await buildRaspSqliteDatabase(fixtureCsv, RASP_SQLITE_PATH);
}

describe("GET /capabilities â€” RaSP readiness", () => {
  it("does not call an uncounted index ready", async () => {
    // Arrange the precondition this case is about; see ensureHealthyRaspIndex.
    await ensureHealthyRaspIndex();
    // Nothing has performed a RaSP lookup in this process, so nothing has counted the index â€” whatever
    // happens to be on disk. This is the state the route used to misreport.
    expect(hasLoaderVerifiedRaspIndex()).toBe(false);

    const rasp = await raspEntry();

    /**
     * THREE states, and unverified is the one a healthy-but-uncounted index sits in.
     *
     * It used to be unavailable, which reads as 'down' on a diagnostics screen and invites someone
     * to rebuild a perfectly good 725 MB index. The distinction the route now draws: ready only when
     * the loader has counted THIS file, unverified when the record claims usable but nothing has
     * counted it, unavailable when the record itself refuses.
     *
     * The unavailable branch is not covered here, because reaching it needs an index whose own record
     * is unusable and this repository ships a good one -- stated rather than implied.
     */
    expect(rasp.status, 'an uncounted index must not read as down').toBe('unverified');
    expect(rasp.status).not.toBe('ready');
    expect(rasp.details.indexCountsVerified).toBe(false);
    expect(rasp.details.databaseIndexed).toBe(false);
  });

  it("explains that readiness is UNCONFIRMED rather than saying the index is broken", async () => {
    const rasp = await raspEntry();

    expect(rasp.details.unavailableReason, "a not-ready entry must say why").toBeTruthy();

    if (fs.existsSync(RASP_SQLITE_PATH)) {
      // The record may well claim `usable: true` â€” that is exactly the claim the route no longer
      // trusts â€” so the reason must be the "unconfirmed" one, not a bare null and not a message
      // implying the index is missing or corrupt.
      expect(String(rasp.details.unavailableReason)).toMatch(/unconfirmed|not been verified/);
    }
  });

  it("still reports the index's own counts, and marks them unverified", async () => {
    // The numbers are useful on a diagnostics screen. Presenting them as CHECKED is what was wrong.
    const rasp = await raspEntry();

    expect(rasp.details.indexCountsVerified).toBe(false);
    expect(rasp.details).toHaveProperty("indexedVariants");
    expect(rasp.details).toHaveProperty("indexedProteins");
    expect(rasp.details.indexedVariants).not.toBeUndefined();
  });

  it("holds the invariant the bug violated: ready implies verified", async () => {
    const rasp = await raspEntry();

    if (rasp.status === "ready") {
      expect(
        rasp.details.indexCountsVerified,
        "an index reported ready must have been counted by the loader"
      ).toBe(true);
    }

    // And `databaseIndexed` can never be true for an uncounted index, which is the concrete state the
    // truncated deployment produced.
    expect(rasp.details.databaseIndexed).toBe(rasp.status === "ready");
  });
});

describe("FoldX on a paired computer, as an anonymous reader sees it", () => {
  it("is not advertised: a computer serves only its owner", async () => {
    closeAccountsDb();
    const now = Date.now();
    const user = createUser({ email: "member@lab.org", displayName: "Member", passwordHash: "hash", role: "member", now });
    insertAgentToken({ id: "agent-cap", userId: user.id, tokenHash: "tok-cap", name: "Lab PC", now });
    updateAgentReport("agent-cap", {
      now,
      paused: false,
      hostJson: JSON.stringify({
        agentVersion: "1.0.0", protocol: AGENT_PROTOCOL_VERSION, os: "win32", arch: "x64", cores: 8,
        totalRamBytes: 16 * 1024 ** 3, freeRamBytes: 8 * 1024 ** 3, paused: false,
        tools: {
          foldx: { state: "ready", version: "5.1", detail: null, expiry: "2999-12-31" },
          p2rank: { state: "missing", version: null, detail: null },
        },
        foldxSource: "guided", foldxBundleVersion: null,
      }),
    });

    const body: any = await (await fetch(`${baseUrl}/api/capabilities`)).json();
    const foldx = body.engines.filter((e: any) => e.details && "availableViaAgent" in e.details);
    expect(foldx.length).toBeGreaterThan(0);
    expect(foldx.map((e: any) => e.details.availableViaAgent)).toEqual(foldx.map(() => false));
    closeAccountsDb();
  });
});

/**
 * `exposeHostDetails` hides six things from anyone who is not a workspace admin on a production server:
 * the two FoldX binary paths, the RaSP database path, the P2Rank binary path and `javaHome`, the
 * machine's processor and Node version, and the Box64 build string. A path tells a reader how the
 * server's disk is laid out, and a build string names the exact commit it runs.
 *
 * Nothing tested it. Under Vitest `NODE_ENV` is "test", so the `!isProduction` half of the condition is
 * already true and a change that deleted the guard entirely would pass every test. `CONFIG.server` is a
 * plain object — `as const` only applies while compiling — so the flag can be set for one test and put
 * back, which is what `structure.test.ts` already does for the sidecar's base address.
 */
describe("host detail is for admins on a production server", () => {
  let hostServer: Server;
  let hostUrl = "";
  /** Set per request by the `x-test-role` header, standing in for a real signed-in session. */
  let role: "anonymous" | "member" | "admin" = "anonymous";

  beforeAll(async () => {
    const app = express();
    app.use((req, _res, next) => {
      (req as { principal?: unknown }).principal =
        role === "anonymous" ? { kind: "anonymous" } : { kind: "user", userId: "u1", user: { role } };
      next();
    });
    const router = express.Router();
    registerCapabilitiesRoutes(router);
    app.use("/api", router);
    await new Promise<void>(resolve => { hostServer = app.listen(0, () => resolve()); });
    hostUrl = `http://127.0.0.1:${(hostServer.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>(resolve => hostServer.close(() => resolve()));
  });

  /** Every detail field that `exposeHostDetails` is supposed to control, as a flat list of values. */
  async function hostDetailFields(): Promise<Record<string, unknown>> {
    const body: any = await (await fetch(`${hostUrl}/api/capabilities`)).json();
    const of = (id: string) => body.engines.find((e: any) => e.id === id)?.details ?? {};
    return {
      foldxLinuxPath: of("foldx_linux_elf").path,
      foldxWindowsPath: of("foldx_windows").path,
      raspSqlitePath: of("rasp").sqlitePath,
      p2rankBinaryPath: of("p2rank").binaryPath,
      p2rankJavaHome: of("p2rank").javaHome,
      box64Version: of("box64").version,
      arch: body.system?.arch,
      nodeVersion: body.system?.nodeVersion,
    };
  }

  it("hides paths, the processor, the Node version and the Box64 build from a visitor and a member", async () => {
    const wasProduction = CONFIG.server.isProduction;
    try {
      (CONFIG.server as { isProduction: boolean }).isProduction = true;
      for (const who of ["anonymous", "member"] as const) {
        role = who;
        for (const [field, value] of Object.entries(await hostDetailFields())) {
          expect(value, `${field} must not reach a ${who} reader`).toBeUndefined();
        }
      }
    } finally {
      (CONFIG.server as { isProduction: boolean }).isProduction = wasProduction;
      role = "anonymous";
    }
  });

  it("shows them to a workspace admin, who maintains the machine", async () => {
    const wasProduction = CONFIG.server.isProduction;
    try {
      (CONFIG.server as { isProduction: boolean }).isProduction = true;
      role = "admin";
      const fields = await hostDetailFields();
      expect(fields.arch, "the admin is who these fields exist for").toBeDefined();
      expect(fields.nodeVersion).toBeDefined();
    } finally {
      (CONFIG.server as { isProduction: boolean }).isProduction = wasProduction;
      role = "anonymous";
    }
  });
});

describe("each stability engine reports its own model, not the sidecar's general state", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => vi.restoreAllMocks());

  /** Engine statuses when the sidecar answers with `health`, or cannot be reached (null). */
  async function engineStatuses(health: Record<string, unknown> | null): Promise<Record<string, string>> {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith(baseUrl)) return realFetch(input, init);
      if (health && url === `${CONFIG.services.sidecarBaseUrl}/health`) return Response.json(health);
      throw new Error("offline");
    });
    const body: any = await (await fetch(`${baseUrl}/api/capabilities`)).json();
    return Object.fromEntries(body.engines.map((e: any) => [e.id, e.status]));
  }

  it.each([
    ["ready", "ready"],
    ["loading", "warming_up"],
    ["downloading", "warming_up"],
    ["failed", "unavailable"],
    ["standby", "standby"],
    [undefined, "standby"],
  ])("maps the model status %s to %s, whatever the other model does", async (model, expected) => {
    const thermo = await engineStatuses({
      status: "healthy", state: "ready", model_loaded: true, models: { thermompnn: model, stabilityoracle: "ready" },
    });
    expect(thermo).toMatchObject({ thermompnn: expected, stabilityoracle: "ready" });

    const oracle = await engineStatuses({
      status: "healthy", state: "warming_up", model_loaded: true, models: { thermompnn: "ready", stabilityoracle: model },
    });
    expect(oracle).toMatchObject({ thermompnn: "ready", stabilityoracle: expected });
  });

  it("reports both as standby when the sidecar cannot be reached", async () => {
    expect(await engineStatuses(null)).toMatchObject({ thermompnn: "standby", stabilityoracle: "standby" });
  });
});

describe("a FoldX program for another operating system", () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
  let root = "";

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(process, "platform", originalPlatform);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    { host: "linux", folder: "foldx", file: "foldx_1.exe", id: "foldx_windows", absent: "foldx_linux_elf" },
    { host: "win32", folder: "foldx_linux", file: "foldx", id: "foldx_linux_elf", absent: "foldx_windows" },
  ])("is standby on $host, because installed is not the same as able to run", async ({ host, folder, file, id, absent }) => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "foldx-other-os-"));
    fs.mkdirSync(path.join(root, "tools", folder), { recursive: true });
    fs.writeFileSync(path.join(root, "tools", folder, file), Buffer.alloc(1024 * 1024 + 1));
    vi.spyOn(process, "cwd").mockReturnValue(root);
    Object.defineProperty(process, "platform", { value: host, configurable: true });

    const body: any = await (await fetch(`${baseUrl}/api/capabilities`)).json();
    const engine = (wanted: string) => body.engines.find((e: any) => e.id === wanted);

    expect(engine(id).details.installed).toBe(true);
    expect(engine(id).status).toBe("standby");
    expect(engine(absent).status).toBe("unavailable");
  });
});
