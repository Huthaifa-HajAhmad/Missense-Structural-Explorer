import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import path from "path";
import { Worker } from "node:worker_threads";
import { clearStructureSasaCache, executeSasaAll, executeSasaEval } from "./sasa-runner.ts";
import { toolsVenvPython } from "../infra/tools-python.ts";

const workerCtorState = vi.hoisted(() => ({
  onConstruct: null as ((...args: unknown[]) => void) | null,
}));

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  class MockableWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      workerCtorState.onConstruct?.(...args);
      super(...args);
    }
  }
  return {
    ...actual,
    Worker: MockableWorker,
  };
});

afterEach(() => {
  workerCtorState.onConstruct = null;
  clearStructureSasaCache();
  vi.restoreAllMocks();
});

const mockCysPdb = `
ATOM      1  N   CYS A 182      11.104  13.207  10.000  1.00 90.00           N
ATOM      2  CA  CYS A 182      12.000  14.000  10.000  1.00 90.00           C
ATOM      3  C   CYS A 182      13.000  14.000  11.000  1.00 90.00           C
ATOM      4  O   CYS A 182      13.000  14.000  12.000  1.00 90.00           O
ATOM      5  CB  CYS A 182      12.000  15.000   9.000  1.00 90.00           C
ATOM      6  SG  CYS A 182      11.000  15.000   8.000  1.00 90.00           S
TER
`.trim();

describe("SASA Runner (Two-Tier Resilient Biophysical Execution)", () => {
  it("hermetically parses successful output from the primary interpreter", async () => {
    const mockOutput = JSON.stringify({
      status: "success",
      resName: "CYS",
      resId: 182,
      sasa: 224.36,
      maxSasa: 167.0,
      rsa: 1.3435,
      burialStatus: "surface",
      sse: "c"
    });

    const executor = vi.fn().mockResolvedValue({ stdout: mockOutput });
    const result = await executeSasaEval(mockCysPdb, "A", 182, { executor });

    expect(result.status).toBe("success");
    if (result.status === "success") {
      expect(result.resName).toBe("CYS");
      expect(result.resId).toBe(182);
      expect(result.sasa).toBe(224.36);
      expect(result.rsa).toBe(1.3435);
      expect(result.burialStatus).toBe("surface");
      expect(result.sse).toBe("c");
    }
  });

  it("transparently falls back to uv run --no-project when primary interpreter fails", async () => {
    const mockSuccessOutput = JSON.stringify({
      status: "success",
      resName: "CYS",
      resId: 182,
      sasa: 15.0,
      maxSasa: 167.0,
      rsa: 0.0898,
      burialStatus: "core",
      sse: "h"
    });

    // Fail if called with venv python; succeed if called with uv
    const executor = vi.fn().mockImplementation(async (command: string, args: string[]) => {
      if (command === "uv") {
        expect(args[0]).toBe("run");
        expect(args[1]).toBe("--no-project");
        return { stdout: mockSuccessOutput };
      }
      const err = new Error("Command failed: status 0xC000007B");
      (err as any).code = 3221225794;
      throw err;
    });

    const result = await executeSasaEval(mockCysPdb, "A", 182, { executor });
    expect(result.status).toBe("success");
    if (result.status === "success") {
      expect(result.burialStatus).toBe("core");
      expect(result.rsa).toBe(0.0898);
    }
  });

  /**
   * On the production VM the first run was cut off at its 15 s limit while both CPUs were busy; the
   * fallback then ran the SAME script again through `uv` (downloading and building packages first) and
   * was cut off at 15 s too. Two timeouts, 30 s of the core run's critical path, and no value either way.
   */
  it.runIf(toolsVenvPython() !== null)("does not retry through uv when the first run was stopped for taking too long", async () => {
    const executor = vi.fn().mockRejectedValue(Object.assign(new Error("Command failed: sasa_eval.py"), { killed: true, signal: "SIGTERM" }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await executeSasaEval(mockCysPdb, "A", 182, { executor, timeoutMs: 15000 });
    warn.mockRestore();

    expect(executor, "a timeout is not a launcher problem: the second launcher is slower still").toHaveBeenCalledTimes(1);
    expect(executor.mock.calls[0][0]).not.toBe("uv");
    expect(result.status).toBe("error");
    if (result.status === "error") expect(result.message).toContain("did not finish within 15 s");
  });

  it("returns clean structured error when the target residue is missing", async () => {
    const mockErrorOutput = JSON.stringify({
      status: "error",
      message: "Residue 999 in chain A not found."
    });

    const executor = vi.fn().mockResolvedValue({ stdout: mockErrorOutput });
    const result = await executeSasaEval(mockCysPdb, "A", 999, { executor });

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.message).toContain("Residue 999 in chain A not found");
    }
  });

  it("handles ENOENT when neither Python venv nor uv is found on the system", async () => {
    const executor = vi.fn().mockRejectedValue(Object.assign(new Error("spawn uv ENOENT"), { code: "ENOENT" }));
    const result = await executeSasaEval(mockCysPdb, "A", 182, { executor, forceUvFallback: true });

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.message).toContain("neither Python venv nor uv was found");
    }
  });

  // End-to-end integration check only when live tools runtime is present on host
  const venvPython = process.platform === "win32"
    ? path.join(process.cwd(), "tools", ".venv", "Scripts", "python.exe")
    : path.join(process.cwd(), "tools", ".venv", "bin", "python");

  if (fs.existsSync(venvPython)) {
    it("runs live end-to-end evaluation when local tools environment is provisioned", async () => {
      const result = await executeSasaEval(mockCysPdb, "A", 182);
      expect(result.status).toBe("success");
      if (result.status === "success") {
        expect(result.resName).toBe("CYS");
        expect(result.resId).toBe(182);
        expect(result.sasa).toBeGreaterThan(0);
      }
    });
  }
});

describe("executeSasaAll (every residue of a chain, one run)", () => {
  it("parses the residue list from the same two-tier runner, passing 'all' as the target", async () => {
    const executor = vi.fn().mockResolvedValue({ stdout: JSON.stringify({ status: "success", residues: [{ resId: 5, resName: "ALA", rsa: 0.0166 }, { resId: 6, resName: "VAL", rsa: 0.3 }] }) });
    const result = await executeSasaAll(mockCysPdb, "A", { executor });
    expect(result).toEqual({ status: "success", residues: [{ resId: 5, resName: "ALA", rsa: 0.0166 }, { resId: 6, resName: "VAL", rsa: 0.3 }] });
    expect(executor.mock.calls[0][1].slice(-2)).toEqual(["A", "all"]);
  });

  it("falls back to uv when the venv interpreter fails, as the single-residue mode does", async () => {
    const executor = vi.fn().mockImplementation(async (command: string) => {
      if (command === "uv") return { stdout: JSON.stringify({ status: "success", residues: [{ resId: 1, resName: "CYS", rsa: 0.5 }] }) };
      throw Object.assign(new Error("Command failed"), { code: 1 });
    });
    expect((await executeSasaAll(mockCysPdb, "A", { executor })).status).toBe("success");
  });

  it("reports the tool's own failure, and a missing runtime, as errors rather than an empty list", async () => {
    const failing = vi.fn().mockResolvedValue({ stdout: JSON.stringify({ status: "error", message: "Chain B has no standard residues." }) });
    expect(await executeSasaAll(mockCysPdb, "B", { executor: failing })).toEqual({ status: "error", message: "Chain B has no standard residues." });
    const missing = vi.fn().mockRejectedValue(Object.assign(new Error("spawn uv ENOENT"), { code: "ENOENT" }));
    const result = await executeSasaAll(mockCysPdb, "A", { executor: missing, forceUvFallback: true });
    expect(result.status).toBe("error");
  });

  it("agrees with the single-residue mode on the same structure (live, when the tools runtime exists)", async () => {
    if (!fs.existsSync(path.join(process.cwd(), "tools", ".venv", process.platform === "win32" ? "Scripts" : "bin"))) return;
    const pdb = fs.readFileSync(path.join(process.cwd(), "tools", "structure-focus", "sod1-afdb.pdb"), "utf8");
    const all = await executeSasaAll(pdb, "A");
    const one = await executeSasaEval(pdb, "A", 5);
    expect(all.status).toBe("success");
    expect(one.status).toBe("success");
    if (all.status === "success" && one.status === "success") {
      expect(all.residues.find((r) => r.resId === 5)?.rsa).toBe(one.rsa);
      expect(all.residues.length).toBe(154);
    }
  }, 60_000);
});

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * ONE RUN PER (structure, chain, residue)
 * ─────────────────────────────────────────────────────────────────────────────
 * The same accessibility question is asked two or three times per analysis, by different services and
 * at the same moment: the core burial reading, the ESM3 structural evaluation, and the orchestrator's
 * burial refresh. Each question paid for a Python start, the biopython/biotite imports and a
 * Shrake-Rupley pass over the WHOLE structure — and the runs competed for the same two CPUs, which is
 * what pushed them over their 15 s limit in the first place.
 */
describe("executeSasaEval — one run per question", () => {
  it("never memoises an injected executor, which is a test seam rather than a run", async () => {
    const first = vi.fn().mockResolvedValue({
      stdout: JSON.stringify({ status: "success", resName: "CYS", resId: 182, sasa: 1, maxSasa: 167, rsa: 0.006, burialStatus: "core", sse: "c" })
    });
    const second = vi.fn().mockResolvedValue({
      stdout: JSON.stringify({ status: "success", resName: "CYS", resId: 182, sasa: 2, maxSasa: 167, rsa: 0.012, burialStatus: "core", sse: "h" })
    });

    await executeSasaEval(mockCysPdb, "A", 182, { executor: first });
    const result = await executeSasaEval(mockCysPdb, "A", 182, { executor: second });

    expect(second, "one test's mock must never answer another test's question").toHaveBeenCalledTimes(1);
    expect(result.status).toBe("success");
    if (result.status === "success") expect(result.rsa).toBe(0.012);
  });

  it.runIf(toolsVenvPython() !== null)("matches Biopython ShrakeRupley across every SOD1 residue within 0.0001 RSA and exact burial band", async () => {
    const pdb = fs.readFileSync(path.join(process.cwd(), "tools", "structure-focus", "sod1-afdb.pdb"), "utf8");
    const tsAll = await executeSasaAll(pdb, "A");
    const pyAll = await executeSasaAll(pdb, "A", { forceUvFallback: true });
    expect(tsAll.status).toBe("success");
    expect(pyAll.status).toBe("success");
    if (tsAll.status === "success" && pyAll.status === "success") {
      expect(tsAll.residues.length).toBe(pyAll.residues.length);
      for (let i = 0; i < pyAll.residues.length; i++) {
        const tsRes = tsAll.residues[i];
        const pyRes = pyAll.residues[i];
        expect(tsRes.resId).toBe(pyRes.resId);
        expect(tsRes.resName).toBe(pyRes.resName);
        expect(Math.abs(tsRes.rsa - pyRes.rsa)).toBeLessThanOrEqual(0.0001);
        const band = (rsa: number) => (rsa <= 0.15 ? "core" : rsa >= 0.35 ? "surface" : "boundary");
        expect(band(tsRes.rsa)).toBe(band(pyRes.rsa));
      }
    }
  }, 60_000);

  it.runIf(toolsVenvPython() !== null)("answers a second caller of the same residue without running the tool again", async () => {
    // A structure untouched by any other test, so this measures a real first run and then a memo hit.
    const pdb = `${mockCysPdb}\nREMARK   one-run-per-question probe`;

    const first = await executeSasaEval(pdb, "A", 182);
    expect(first.status).toBe("success");

    const started = Date.now();
    const second = await executeSasaEval(pdb, "A", 182);
    const elapsed = Date.now() - started;

    expect(second).toEqual(first);
    expect(elapsed, "a remembered answer is a lookup, not a Python start").toBeLessThan(250);
  }, 60_000);
});

describe("executeSasaEval & executeSasaAll — >1.5 MB inline worker offload", () => {
  function padPdbPastLimit(pdbText: string, minChars = 1_500_001): string {
    const remarkLine = "REMARK 999 PADDING RECORD FOR LARGE COMPLEX INLINE WORKER OFFLOAD PARITY TEST\n";
    const needed = Math.max(1, Math.ceil((minChars - pdbText.length) / remarkLine.length));
    return remarkLine.repeat(needed) + pdbText;
  }

  it("offloads >1.5 MB PDBs to the inline worker, coalesces concurrent calls, caches warm hits, and guards mid-flight clears", async () => {
    const sod1Pdb = fs.readFileSync(path.join(process.cwd(), "tools", "structure-focus", "sod1-afdb.pdb"), "utf8");
    const inlineAll = await executeSasaAll(sod1Pdb, "A");
    const inline5 = await executeSasaEval(sod1Pdb, "A", 5);
    const inline20 = await executeSasaEval(sod1Pdb, "A", 20);
    expect(inlineAll.status).toBe("success");
    expect(inline5.status).toBe("success");
    expect(inline20.status).toBe("success");
    clearStructureSasaCache();

    const hugePdb = padPdbPastLimit(sod1Pdb);
    expect(hugePdb.length).toBeGreaterThan(1_500_000);

    const writeSpy = vi.spyOn(fs.promises, "writeFile").mockRejectedValue(new Error("must not write temp PDB or spawn Python/uv"));
    const postMessageSpy = vi.spyOn(Worker.prototype, "postMessage");
    const workerTimeoutMs = 14_321;
    const workerDispatches = () => postMessageSpy.mock.calls.length;

    const coldStart = performance.now();
    const [eval5, eval20, hugeAll] = await Promise.all([
      executeSasaEval(hugePdb, "A", 5, { timeoutMs: workerTimeoutMs }),
      executeSasaEval(hugePdb, "A", 20, { timeoutMs: workerTimeoutMs }),
      executeSasaAll(hugePdb, "A", { timeoutMs: workerTimeoutMs }),
    ]);
    const coldElapsedMs = performance.now() - coldStart;

    expect(writeSpy).not.toHaveBeenCalled();
    expect(eval5).toEqual(inline5);
    expect(eval20).toEqual(inline20);
    expect(hugeAll).toEqual(inlineAll);
    expect(workerDispatches()).toBe(1);

    postMessageSpy.mockClear();
    const warmStart = performance.now();
    const warm5 = await executeSasaEval(hugePdb, "A", 5, { timeoutMs: workerTimeoutMs });
    const warmAll = await executeSasaAll(hugePdb, "A", { timeoutMs: workerTimeoutMs });
    const warmElapsedMs = performance.now() - warmStart;

    expect(warm5).toEqual(inline5);
    expect(warmAll).toEqual(inlineAll);
    expect(workerDispatches()).toBe(0);
    expect(warmElapsedMs).toBeLessThan(coldElapsedMs);

    // Mid-flight clearStructureSasaCache() must prevent stale fill via sasaClearEpoch.
    clearStructureSasaCache();
    postMessageSpy.mockClear();
    const midFlight = executeSasaEval(hugePdb, "A", 5, { timeoutMs: workerTimeoutMs });
    expect(workerDispatches()).toBe(1);
    clearStructureSasaCache();
    expect(await midFlight).toEqual(inline5);

    postMessageSpy.mockClear();
    expect(await executeSasaEval(hugePdb, "A", 5, { timeoutMs: workerTimeoutMs })).toEqual(inline5);
    expect(workerDispatches()).toBe(1);

    postMessageSpy.mockClear();
    expect(await executeSasaEval(hugePdb, "A", 5, { timeoutMs: workerTimeoutMs })).toEqual(inline5);
    expect(workerDispatches()).toBe(0);
  }, 60_000);

  it("routes options.executor and options.forceUvFallback on >1.5 MB PDBs to runSasaTool uncached", async () => {
    const hugePdb = padPdbPastLimit(mockCysPdb);
    expect(hugePdb.length).toBeGreaterThan(1_500_000);

    const exec1 = vi.fn().mockResolvedValue({
      stdout: JSON.stringify({ status: "success", resName: "CYS", resId: 182, sasa: 10, maxSasa: 167, rsa: 0.0599, burialStatus: "core", sse: "c" }),
    });
    const exec2 = vi.fn().mockResolvedValue({
      stdout: JSON.stringify({ status: "success", resName: "CYS", resId: 182, sasa: 20, maxSasa: 167, rsa: 0.1198, burialStatus: "core", sse: "c" }),
    });
    const allExec = vi.fn().mockResolvedValue({
      stdout: JSON.stringify({ status: "success", residues: [{ resId: 182, resName: "CYS", rsa: 0.1198 }] }),
    });

    const r1 = await executeSasaEval(hugePdb, "A", 182, { executor: exec1 });
    const r2 = await executeSasaEval(hugePdb, "A", 182, { executor: exec2 });
    const rAll = await executeSasaAll(hugePdb, "A", { executor: allExec });

    expect(exec1).toHaveBeenCalledTimes(1);
    expect(exec2).toHaveBeenCalledTimes(1);
    expect(allExec).toHaveBeenCalledTimes(1);
    expect(allExec.mock.calls[0][1].slice(-2)).toEqual(["A", "all"]);
    expect(r1).toMatchObject({ status: "success", rsa: 0.0599 });
    expect(r2).toMatchObject({ status: "success", rsa: 0.1198 });
    expect(rAll).toEqual({ status: "success", residues: [{ resId: 182, resName: "CYS", rsa: 0.1198 }] });

    const uvExec1 = vi.fn().mockResolvedValue({
      stdout: JSON.stringify({ status: "success", resName: "CYS", resId: 182, sasa: 30, maxSasa: 167, rsa: 0.1796, burialStatus: "boundary", sse: "c" }),
    });
    const uvExec2 = vi.fn().mockResolvedValue({
      stdout: JSON.stringify({ status: "success", resName: "CYS", resId: 182, sasa: 40, maxSasa: 167, rsa: 0.2395, burialStatus: "boundary", sse: "c" }),
    });

    const u1 = await executeSasaEval(hugePdb, "A", 182, { executor: uvExec1, forceUvFallback: true });
    const u2 = await executeSasaEval(hugePdb, "A", 182, { executor: uvExec2, forceUvFallback: true });

    expect(uvExec1).toHaveBeenCalledTimes(1);
    expect(uvExec1.mock.calls[0][0]).toBe("uv");
    expect(uvExec1.mock.calls[0][1].slice(0, 2)).toEqual(["run", "--no-project"]);
    expect(uvExec2).toHaveBeenCalledTimes(1);
    expect(uvExec2.mock.calls[0][0]).toBe("uv");
    expect(uvExec2.mock.calls[0][1].slice(0, 2)).toEqual(["run", "--no-project"]);
    expect(u1).toMatchObject({ status: "success", rsa: 0.1796 });
    expect(u2).toMatchObject({ status: "success", rsa: 0.2395 });
  }, 30_000);

  it("rejects only a short-timeout caller without failing a shared flight or unrelated queued tasks", async () => {
    const sod1Pdb = fs.readFileSync(path.join(process.cwd(), "tools", "structure-focus", "sod1-afdb.pdb"), "utf8");
    const inline5 = await executeSasaEval(sod1Pdb, "A", 5);
    const inline20 = await executeSasaEval(sod1Pdb, "A", 20);
    expect(inline5.status).toBe("success");
    expect(inline20.status).toBe("success");
    clearStructureSasaCache();

    const base = padPdbPastLimit(sod1Pdb);
    const hugeShared = `${base}\nREMARK short-timeout-shared\n`;
    const hugeShortQueued = `${base}\nREMARK short-timeout-queued\n`;
    const hugeOtherQueued = `${base}\nREMARK short-timeout-other-queued\n`;

    const origPostMessage = Reflect.get(Worker.prototype, "postMessage") as (this: Worker, value: unknown) => void;
    const postSpy = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, value: unknown) {
      setTimeout(() => origPostMessage.call(this, value), 60);
    });
    const terminateSpy = vi.spyOn(Worker.prototype, "terminate");

    const [shortShared, longShared, shortQueued, otherQueued] = await Promise.all([
      executeSasaEval(hugeShared, "A", 5, { timeoutMs: 15 }),
      executeSasaEval(hugeShared, "A", 20, { timeoutMs: 15_000 }),
      executeSasaEval(hugeShortQueued, "A", 5, { timeoutMs: 15 }),
      executeSasaEval(hugeOtherQueued, "A", 5, { timeoutMs: 15_000 }),
    ]);

    expect(shortShared.status).toBe("error");
    if (shortShared.status === "error") expect(shortShared.message).toContain("did not finish within");
    expect(longShared).toEqual(inline20);
    expect(shortQueued.status).toBe("error");
    if (shortQueued.status === "error") expect(shortQueued.message).toContain("did not finish within");
    expect(otherQueued).toEqual(inline5);
    expect(terminateSpy).not.toHaveBeenCalled();
    expect(postSpy).toHaveBeenCalledTimes(2);
  }, 30_000);

  it("terminates and respawns the worker on active task timeout while letting queued tasks succeed", async () => {
    const sod1Pdb = fs.readFileSync(path.join(process.cwd(), "tools", "structure-focus", "sod1-afdb.pdb"), "utf8");
    const inline20 = await executeSasaEval(sod1Pdb, "A", 20);
    expect(inline20.status).toBe("success");
    clearStructureSasaCache();

    const base = padPdbPastLimit(sod1Pdb);
    const hugeHung = `${base}\nREMARK active-timeout-hung\n`;
    const hugeQueued = `${base}\nREMARK active-timeout-queued\n`;

    const terminateSpy = vi.spyOn(Worker.prototype, "terminate");
    const postSpy = vi.spyOn(Worker.prototype, "postMessage").mockImplementationOnce(() => {});

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const hungPromise = executeSasaEval(hugeHung, "A", 5, { timeoutMs: 15_000 });
      const queuedPromise = executeSasaEval(hugeQueued, "A", 20, { timeoutMs: 25_000 });

      expect(postSpy).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(15_000);
      vi.useRealTimers();

      const [hungRes, queuedRes] = await Promise.all([hungPromise, queuedPromise]);

      expect(hungRes.status).toBe("error");
      if (hungRes.status === "error") expect(hungRes.message).toContain("did not finish within 15 s");
      expect(terminateSpy).toHaveBeenCalledTimes(1);
      expect(postSpy).toHaveBeenCalledTimes(2);
      expect(postSpy.mock.instances[0]).not.toBe(postSpy.mock.instances[1]);
      expect(queuedRes).toEqual(inline20);
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);

  it("logs full worker error .stack server-side while returning a sanitized error message to callers", async () => {
    const sod1Pdb = fs.readFileSync(path.join(process.cwd(), "tools", "structure-focus", "sod1-afdb.pdb"), "utf8");
    const inline5 = await executeSasaEval(sod1Pdb, "A", 5);
    expect(inline5.status).toBe("success");
    clearStructureSasaCache();

    const hugeErrPdb = `${padPdbPastLimit(sod1Pdb)}\nREMARK worker-error-probe\n`;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const origPostMessage = Reflect.get(Worker.prototype, "postMessage") as (this: Worker, value: unknown) => void;
    vi.spyOn(Worker.prototype, "postMessage").mockImplementationOnce(function (this: Worker, value: unknown) {
      const { id } = value as { id: number };
      origPostMessage.call(this, { id, pdbText: null });
    });

    const failed = await executeSasaEval(hugeErrPdb, "A", 5);

    expect(failed.status).toBe("error");
    if (failed.status === "error") {
      expect(failed.message).toBe("The accessibility worker failed to evaluate the structure.");
      expect(failed.message).not.toMatch(/split|TypeError|Cannot read|\n\s+at /i);
    }
    expect(errorSpy).toHaveBeenCalled();
    const logged = errorSpy.mock.calls.flat().map(String).join("\n");
    expect(logged).toContain("TypeError");
    expect(logged).toMatch(/\n\s+at /);

    expect(await executeSasaEval(hugeErrPdb, "A", 5)).toEqual(inline5);
  }, 30_000);

  it("handles synchronous Worker constructor throws on active-timeout respawn without uncaught exceptions and recovers", async () => {
    const sod1Pdb = fs.readFileSync(path.join(process.cwd(), "tools", "structure-focus", "sod1-afdb.pdb"), "utf8");
    const inline20 = await executeSasaEval(sod1Pdb, "A", 20);
    expect(inline20.status).toBe("success");
    clearStructureSasaCache();

    const base = padPdbPastLimit(sod1Pdb);
    const hugeHung = `${base}\nREMARK respawn-timeout-hung\n`;
    const hugeQueued1 = `${base}\nREMARK respawn-timeout-queued-1\n`;
    const hugeQueued2 = `${base}\nREMARK respawn-timeout-queued-2\n`;

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const postSpy = vi.spyOn(Worker.prototype, "postMessage").mockImplementationOnce(() => {});
    const origTerminate = Reflect.get(Worker.prototype, "terminate") as (this: Worker) => Promise<number>;
    vi.spyOn(Worker.prototype, "terminate").mockImplementationOnce(function (this: Worker) {
      void origTerminate.call(this).catch(() => {});
      return Promise.reject(new Error("simulated terminate failure"));
    });

    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const hungPromise = executeSasaEval(hugeHung, "A", 5, { timeoutMs: 15_000 });
      const queued1Promise = executeSasaEval(hugeQueued1, "A", 20, { timeoutMs: 25_000 });
      const queued2Promise = executeSasaEval(hugeQueued2, "A", 20, { timeoutMs: 25_000 });

      expect(postSpy).toHaveBeenCalledTimes(1);

      let failedSpawns = 0;
      workerCtorState.onConstruct = () => {
        failedSpawns++;
        throw new Error(`simulated worker respawn failure #${failedSpawns}`);
      };

      expect(() => vi.advanceTimersByTime(15_000)).not.toThrow();
      vi.useRealTimers();

      const [hungRes, queued1Res, queued2Res] = await Promise.all([hungPromise, queued1Promise, queued2Promise]);
      await new Promise((resolve) => setImmediate(resolve));

      expect(unhandledRejections).toEqual([]);
      expect(failedSpawns).toBe(2);
      expect(hungRes.status).toBe("error");
      if (hungRes.status === "error") expect(hungRes.message).toContain("did not finish within 15 s");
      expect(queued1Res).toEqual({
        status: "error",
        message: "The accessibility worker failed to evaluate the structure.",
      });
      expect(queued2Res).toEqual({
        status: "error",
        message: "The accessibility worker failed to evaluate the structure.",
      });

      const logged = errorSpy.mock.calls.flat().map(String).join("\n");
      expect(logged).toContain("[SASA-Runner] Accessibility worker failed:");
      expect(logged).toContain("simulated worker respawn failure #1");
      expect(logged).toContain("simulated worker respawn failure #2");
      expect(logged).toMatch(/\n\s+at /);

      workerCtorState.onConstruct = null;
      const recovered = await executeSasaEval(hugeQueued1, "A", 20);
      expect(recovered).toEqual(inline20);
    } finally {
      vi.useRealTimers();
      process.off("unhandledRejection", onUnhandledRejection);
    }
  }, 30_000);

  it("handles synchronous Worker constructor throws on worker error respawn without uncaught exceptions and recovers", async () => {
    const sod1Pdb = fs.readFileSync(path.join(process.cwd(), "tools", "structure-focus", "sod1-afdb.pdb"), "utf8");
    const inline5 = await executeSasaEval(sod1Pdb, "A", 5);
    expect(inline5.status).toBe("success");
    clearStructureSasaCache();

    const base = padPdbPastLimit(sod1Pdb);
    const hugeActive = `${base}\nREMARK respawn-error-active\n`;
    const hugeQueued = `${base}\nREMARK respawn-error-queued\n`;

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const postSpy = vi.spyOn(Worker.prototype, "postMessage").mockImplementationOnce(() => {});
    const origTerminate = Reflect.get(Worker.prototype, "terminate") as (this: Worker) => Promise<number>;
    vi.spyOn(Worker.prototype, "terminate").mockImplementationOnce(function (this: Worker) {
      void origTerminate.call(this).catch(() => {});
      return Promise.reject(new Error("simulated error-path terminate failure"));
    });

    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    try {
      const activePromise = executeSasaEval(hugeActive, "A", 5, { timeoutMs: 15_000 });
      const queuedPromise = executeSasaEval(hugeQueued, "A", 5, { timeoutMs: 15_000 });

      expect(postSpy).toHaveBeenCalledTimes(1);
      const activeWorker = postSpy.mock.instances[0] as Worker;

      workerCtorState.onConstruct = () => {
        throw new Error("simulated error-respawn constructor failure");
      };

      expect(() => activeWorker.emit("error", new Error("simulated worker crash"))).not.toThrow();

      const [activeRes, queuedRes] = await Promise.all([activePromise, queuedPromise]);
      await new Promise((resolve) => setImmediate(resolve));

      expect(unhandledRejections).toEqual([]);
      expect(activeRes).toEqual({
        status: "error",
        message: "The accessibility worker failed to evaluate the structure.",
      });
      expect(queuedRes).toEqual({
        status: "error",
        message: "The accessibility worker failed to evaluate the structure.",
      });

      const logged = errorSpy.mock.calls.flat().map(String).join("\n");
      expect(logged).toContain("simulated error-respawn constructor failure");
      expect(logged).toMatch(/\n\s+at /);

      workerCtorState.onConstruct = null;
      const recovered = await executeSasaEval(hugeQueued, "A", 5);
      expect(recovered).toEqual(inline5);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }
  }, 30_000);
});
