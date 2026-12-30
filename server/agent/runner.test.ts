import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const foldxInternalMock = vi.fn();
const pocketInternalMock = vi.fn();

vi.mock("../services/stability/foldx/runner.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/stability/foldx/runner.ts")>()),
  generateMutantPdbInternal: (...args: unknown[]) => foldxInternalMock(...args),
}));

vi.mock("../services/structure/pocket/runner.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/structure/pocket/runner.ts")>()),
  findBindingPocketInternal: (...args: unknown[]) => pocketInternalMock(...args),
}));

import {
  PayloadError,
  checkPayload,
  failureClassOf,
  foldxOptionsFrom,
  runJob,
} from "./runner.ts";
import { enterAgentHome, paths, saveState } from "./state.ts";
import { parseQueueMutation } from "../services/stability/foldx-queue-job.ts";
import { buildFoldxCacheKey } from "../services/infra/foldx-job-registry.ts";

const VALID_PDB =
  "ATOM      1  N   ALA A   5      11.104  13.205  -9.943  1.00 85.00           N\n" +
  "ATOM      2  CA  ALA A   5      11.500  14.500 -10.500  1.00 85.00           C\n";

describe("Remote compute agent runner boundaries, failure classification, and server parity", () => {
  let agentHome: string;
  let prevAgentHome: string | undefined;

  beforeEach(() => {
    prevAgentHome = process.env.AGENT_HOME;
    agentHome = fs.mkdtempSync(path.join(os.tmpdir(), "mse-runner-test-"));
    process.env.AGENT_HOME = agentHome;
    foldxInternalMock.mockReset();
    pocketInternalMock.mockReset();
  });

  afterEach(() => {
    if (prevAgentHome === undefined) {
      delete process.env.AGENT_HOME;
    } else {
      process.env.AGENT_HOME = prevAgentHome;
    }
    fs.rmSync(agentHome, { recursive: true, force: true });
  });

  it("validates FoldX conditions strictly and defaults seed to 12345 for cache-key parity with the server", () => {
    const parsed = foldxOptionsFrom({ pH: 7.4, temperature: 298, ionicStrength: 0.05, extraIgnored: "rm -rf /" });
    expect(parsed).toEqual({
      pH: 7.4,
      temperature: 298,
      ionicStrength: 0.05,
      seed: 12345,
    });

    // Server cache key built with default options must agree with the agent's normalized options.
    const serverKey = buildFoldxCacheKey(VALID_PDB, "AA5V", { pH: 7.4, temperature: 298, ionicStrength: 0.05, seed: 12345 });
    const agentKey = buildFoldxCacheKey(VALID_PDB, "AA5V", parsed);
    expect(agentKey).toBe(serverKey);
    expect(parseQueueMutation("AA5V")).toEqual({ wtAa: "A", chain: "A", position: 5, mutAa: "V" });

    expect(() => foldxOptionsFrom({ pH: 15 })).toThrow(PayloadError);
    expect(() => foldxOptionsFrom({ temperature: 100 })).toThrow(PayloadError);
    expect(() => foldxOptionsFrom({ ionicStrength: -0.1 })).toThrow(PayloadError);
    expect(() => foldxOptionsFrom({ seed: Number.NaN })).toThrow(PayloadError);
  });

  it("enforces checkPayload size, regex, residue, and job-kind invariants", () => {
    expect(() =>
      checkPayload({
        id: "j1",
        type: "foldx",
        deadlineMs: 5000,
        payload: { wtPdb: VALID_PDB, mutation: "AA5V", uniprotId: "P00441" },
      } as any)
    ).not.toThrow();

    expect(() =>
      checkPayload({
        id: "j2",
        type: "foldx",
        deadlineMs: 5000,
        payload: { wtPdb: "too short", mutation: "AA5V" },
      } as any)
    ).toThrow(/missing or too large/);

    expect(() =>
      checkPayload({
        id: "j3",
        type: "foldx",
        deadlineMs: 5000,
        payload: { wtPdb: VALID_PDB, mutation: "AA5V;whoami" },
      } as any)
    ).toThrow(/mutation code is not valid/);

    expect(() =>
      checkPayload({
        id: "j4",
        type: "p2rank",
        deadlineMs: 5000,
        payload: { pdbText: VALID_PDB, mutIndex: 5, targetChain: "A" },
      } as any)
    ).not.toThrow();

    expect(() =>
      checkPayload({
        id: "j5",
        type: "p2rank",
        deadlineMs: 5000,
        payload: { pdbText: VALID_PDB, mutIndex: 5.5 },
      } as any)
    ).toThrow(/residue number is not valid/);

    expect(() =>
      checkPayload({
        id: "j6",
        type: "shell" as any,
        deadlineMs: 5000,
        payload: {},
      } as any)
    ).toThrow(/unknown job kind/);
  });

  it("maps failure reasons accurately in failureClassOf", () => {
    expect(failureClassOf(new Error("anything"), true)).toBe("aborted");
    expect(failureClassOf(new Error("FoldX binary not found"), false)).toBe("tool_missing");
    expect(failureClassOf(new Error("Residue A5 not found in the PDB structure"), false)).toBe("input");
    expect(failureClassOf(Object.assign(new Error("killed"), { killed: true }), false)).toBe("timeout");
    expect(failureClassOf(new Error("unexpected segmentation fault"), false)).toBe("tool_failed");
  });

  it("executes FoldX jobs, forwards phase updates, and cleans up the job scratch directory", async () => {
    const phases: string[] = [];
    let observedDir = "";
    foldxInternalMock.mockImplementation(async (_pdb, _mut, _u, jobDir, _sig, _opts, onPhase) => {
      observedDir = jobDir;
      expect(fs.existsSync(jobDir)).toBe(true);
      await onPhase?.("repairing");
      await onPhase?.("building");
      return { pdb: VALID_PDB, ddG: 1.42, status: "success" };
    });

    const controller = new AbortController();
    const outcome = await runJob(
      {
        id: "job/../../escape-attempt",
        type: "foldx",
        deadlineMs: 10_000,
        payload: { wtPdb: VALID_PDB, mutation: "AA5V", uniprotId: "P00441" },
      } as any,
      { signal: controller.signal, onPhase: (p) => { phases.push(p); } }
    );

    expect(outcome.kind).toBe("result");
    expect(phases).toEqual(["repairing", "building"]);
    expect(observedDir.startsWith(paths.scratch())).toBe(true);
    expect(fs.existsSync(observedDir)).toBe(false);
  });

  it("refuses P2Rank fallback/unavailable answers so the server runs P2Rank instead of storing fpocket output", async () => {
    pocketInternalMock.mockResolvedValue({
      status: "fallback",
      provenance: { engine: "fpocket" },
      pocketResidues: [5],
    });

    const outcome = await runJob(
      {
        id: "job-p2rank-fallback",
        type: "p2rank",
        deadlineMs: 10_000,
        payload: { pdbText: VALID_PDB, mutIndex: 5, targetChain: "A" },
      } as any,
      { signal: new AbortController().signal }
    );

    expect(outcome).toMatchObject({
      kind: "fail",
      errorClass: "tool_failed",
    });
  });

  it("aborts an overrun job on deadline expiry and classifies it as timeout while cleaning scratch", async () => {
    let dirDuringRun = "";
    foldxInternalMock.mockImplementation(
      (_pdb, _mut, _u, jobDir, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          dirDuringRun = jobDir;
          signal.addEventListener("abort", () => reject(new Error("killed on deadline")), { once: true });
        })
    );

    const outcome = await runJob(
      {
        id: "job-timeout",
        type: "foldx",
        deadlineMs: 1000,
        payload: { wtPdb: VALID_PDB, mutation: "AA5V" },
      } as any,
      { signal: new AbortController().signal }
    );

    expect(outcome.kind).toBe("fail");
    if (outcome.kind === "fail") {
      expect(outcome.errorClass).toBe("timeout");
    }
    expect(dirDuringRun).not.toBe("");
    expect(fs.existsSync(dirDuringRun)).toBe(false);
  });

  it("enterAgentHome restores a single foldx.replaced-* backup for guided or paired team state and sweeps temp dirs", () => {
    const prevCwd = process.cwd();
    const prevFoldxDir = process.env.FOLDX_DIR;
    const prevFoldxCache = process.env.FOLDX_CACHE_DIR;
    const prevJavaHome = process.env.P2RANK_JAVA_HOME;
    try {
      // Case 1: guided FoldX recovers from a single foldx.replaced-* backup and sweeps leftovers.
      fs.mkdirSync(paths.tools(), { recursive: true });
      fs.mkdirSync(path.join(paths.tools(), "foldx.replaced-aaaa1111"), { recursive: true });
      fs.writeFileSync(path.join(paths.tools(), "foldx.replaced-aaaa1111", "foldx_bin"), "guided");
      fs.mkdirSync(path.join(paths.tools(), "jre.staging-bbbb2222"), { recursive: true });
      fs.mkdirSync(path.join(paths.tools(), "p2rank.staging-cccc3333"), { recursive: true });
      fs.mkdirSync(path.join(paths.tools(), "foldx.staged-dddd4444"), { recursive: true });
      fs.mkdirSync(path.join(paths.tools(), "foldx.old-eeee5555"), { recursive: true });
      saveState({
        serverUrl: null,
        token: null,
        agentId: null,
        name: "Desk",
        paused: false,
        foldxSource: "guided",
        foldxBundleVersion: null,
      });

      enterAgentHome();
      expect(fs.readFileSync(path.join(paths.foldx(), "foldx_bin"), "utf8")).toBe("guided");
      expect(fs.readdirSync(paths.tools())).toEqual(["foldx"]);

      // Case 2: unpaired team state must NOT restore foldx.replaced-* (must sweep it instead).
      fs.rmSync(paths.foldx(), { recursive: true, force: true });
      fs.mkdirSync(path.join(paths.tools(), "foldx.replaced-99990000"), { recursive: true });
      saveState({
        serverUrl: null,
        token: null,
        agentId: null,
        name: "Desk",
        paused: false,
        foldxSource: "team",
        foldxBundleVersion: "2",
      });
      enterAgentHome();
      expect(fs.existsSync(paths.foldx())).toBe(false);
      expect(fs.readdirSync(paths.tools())).toEqual([]);

      // Case 3: paired team state DOES restore a single foldx.replaced-* backup.
      fs.mkdirSync(path.join(paths.tools(), "foldx.replaced-77778888"), { recursive: true });
      fs.writeFileSync(path.join(paths.tools(), "foldx.replaced-77778888", "foldx_bin"), "team");
      saveState({
        serverUrl: "https://example.org",
        token: "valid-token",
        agentId: "a1",
        name: "Desk",
        paused: false,
        foldxSource: "team",
        foldxBundleVersion: "2",
      });
      enterAgentHome();
      expect(fs.readFileSync(path.join(paths.foldx(), "foldx_bin"), "utf8")).toBe("team");
      expect(fs.readdirSync(paths.tools())).toEqual(["foldx"]);

      // Case 4: multiple foldx.replaced-* dirs are ambiguous -> none restored, all swept.
      fs.rmSync(paths.foldx(), { recursive: true, force: true });
      fs.mkdirSync(path.join(paths.tools(), "foldx.replaced-1111aaaa"), { recursive: true });
      fs.mkdirSync(path.join(paths.tools(), "foldx.replaced-2222bbbb"), { recursive: true });
      enterAgentHome();
      expect(fs.existsSync(paths.foldx())).toBe(false);
      expect(fs.readdirSync(paths.tools())).toEqual([]);
    } finally {
      process.chdir(prevCwd);
      if (prevFoldxDir === undefined) delete process.env.FOLDX_DIR;
      else process.env.FOLDX_DIR = prevFoldxDir;
      if (prevFoldxCache === undefined) delete process.env.FOLDX_CACHE_DIR;
      else process.env.FOLDX_CACHE_DIR = prevFoldxCache;
      if (prevJavaHome === undefined) delete process.env.P2RANK_JAVA_HOME;
      else process.env.P2RANK_JAVA_HOME = prevJavaHome;
    }
  });

  it("enterAgentHome sweeps leftover scratch job folders and *.part downloads while preserving complete archives and cache", () => {
    const prevCwd = process.cwd();
    const prevFoldxDir = process.env.FOLDX_DIR;
    const prevFoldxCache = process.env.FOLDX_CACHE_DIR;
    const prevJavaHome = process.env.P2RANK_JAVA_HOME;
    try {
      fs.mkdirSync(path.join(paths.scratch(), "stale-job-1"), { recursive: true });
      fs.writeFileSync(path.join(paths.scratch(), "stale-job-1", "input.pdb"), "ATOM");
      fs.mkdirSync(paths.downloads(), { recursive: true });
      fs.writeFileSync(path.join(paths.downloads(), "jre.zip.part"), "partial");
      fs.writeFileSync(path.join(paths.downloads(), "p2rank.tar.gz"), "complete");
      fs.mkdirSync(paths.cache(), { recursive: true });
      fs.writeFileSync(path.join(paths.cache(), "repaired.pdb"), "cached");

      enterAgentHome();
      expect(fs.readdirSync(paths.scratch())).toEqual([]);
      expect(fs.existsSync(path.join(paths.downloads(), "jre.zip.part"))).toBe(false);
      expect(fs.existsSync(path.join(paths.downloads(), "p2rank.tar.gz"))).toBe(true);
      expect(fs.existsSync(path.join(paths.cache(), "repaired.pdb"))).toBe(true);
    } finally {
      process.chdir(prevCwd);
      if (prevFoldxDir === undefined) delete process.env.FOLDX_DIR;
      else process.env.FOLDX_DIR = prevFoldxDir;
      if (prevFoldxCache === undefined) delete process.env.FOLDX_CACHE_DIR;
      else process.env.FOLDX_CACHE_DIR = prevFoldxCache;
      if (prevJavaHome === undefined) delete process.env.P2RANK_JAVA_HOME;
      else process.env.P2RANK_JAVA_HOME = prevJavaHome;
    }
  });
});
