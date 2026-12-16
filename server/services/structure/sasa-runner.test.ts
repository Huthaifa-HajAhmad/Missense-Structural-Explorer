import { describe, it, expect, vi } from "vitest";
import fs from "fs";
import path from "path";
import { executeSasaAll, executeSasaEval } from "./sasa-runner.ts";
import { toolsVenvPython } from "../infra/tools-python.ts";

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
