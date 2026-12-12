import path from "path";
import fs from "fs";
import crypto from "crypto";
import { execFile } from "child_process";
import { promisify } from "util";
import { toolsVenvPython, wasKilledByTimeout } from "../infra/tools-python.ts";
import { resolveTempJobsDir } from "../../utils/runtime-paths.ts";
import { memo } from "../infra/memo.ts";

const execFileAsync = promisify(execFile);

export interface SasaEvalSuccess {
  status: "success";
  resName: string;
  resId: number;
  sasa: number;
  maxSasa: number;
  rsa: number;
  burialStatus: "core" | "surface" | "boundary";
  sse: string;
}

export interface SasaEvalFailure {
  status: "error";
  message: string;
}

export type SasaEvalResult = SasaEvalSuccess | SasaEvalFailure;

export interface SasaRunnerOptions {
  timeoutMs?: number;
  /** Force fallback to uv run for testing */
  forceUvFallback?: boolean;
  /** Custom executor for testing and subprocess mocking */
  executor?: (command: string, args: string[], options: { timeout: number }) => Promise<{ stdout: string }>;
}

/** Every standard residue of one chain: the same method and rounding as the single-residue mode. */
export interface SasaAllSuccess {
  status: "success";
  residues: Array<{ resId: number; resName: string; rsa: number }>;
}

export type SasaAllResult = SasaAllSuccess | SasaEvalFailure;

type ToolOutput = { ok: true; parsed: Record<string, unknown> } | { ok: false; message: string };

/**
 * Runs tools/sasa_eval.py on PDB text with a two-tier strategy and returns its parsed JSON.
 * 1. Direct execution via the tools virtualenv Python (fastest in production Linux / Docker containers).
 * 2. Automatic fallback to `uv run --no-project` if the virtualenv interpreter is missing, crashes,
 *    or encounters platform DLL mismatches.
 *
 * A TIMEOUT of the first tier is not one of those cases. On the production VM the direct run was cut
 * off at its 15 s limit while the two CPUs were busy; the fallback then ran the same script again
 * through `uv`, which also had to download and build its packages, and it was cut off at 15 s too.
 * The structure got no accessibility value either way, and the burial reading (the slowest source of
 * the core run) took 30 s instead of 15. A script that is too slow here is not made faster by a
 * slower launcher, so a timeout is reported as a timeout and the fallback is skipped.
 *
 * Both modes (one residue, or every residue) share it, so they cannot drift in how they start or fail.
 */
async function runSasaTool(pdbText: string, chain: string, target: string, options?: SasaRunnerOptions): Promise<ToolOutput> {
  const tempDir = path.join(resolveTempJobsDir(), `sasa_${crypto.randomUUID()}`);
  await fs.promises.mkdir(tempDir, { recursive: true });
  const pdbPath = path.join(tempDir, "protein.pdb");
  await fs.promises.writeFile(pdbPath, pdbText, "utf8");

  const pythonScript = path.join(process.cwd(), "tools", "sasa_eval.py");
  const timeout = options?.timeoutMs ?? 15000;
  const execAsync = options?.executor ?? execFileAsync;
  const read = (stdout: string): ToolOutput => {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(stdout.trim()) as Record<string, unknown>;
    } catch {
      // Not an execution failure: the tier that ran this already printed it, and the other tier would
      // run the same script and print the same bytes. Return the message the caller shows, without
      // falling through to a redundant re-run.
      return { ok: false, message: "The accessibility script returned text that was not the expected JSON report." };
    }
    return parsed.status === "success"
      ? { ok: true, parsed }
      : { ok: false, message: typeof parsed.message === "string" ? parsed.message : "The accessibility script returned no value." };
  };

  try {
    const venvPython = options?.forceUvFallback ? null : toolsVenvPython();

    if (venvPython) {
      try {
        const { stdout } = await execAsync(venvPython, [pythonScript, pdbPath, chain, target], { timeout });
        return read(stdout);
      } catch (venvErr) {
        if (wasKilledByTimeout(venvErr)) {
          console.warn(`[SASA-Runner] The accessibility script did not finish in ${Math.round(timeout / 1000)}s (the host is busy); not retrying through uv.`);
          return { ok: false, message: `The accessibility script did not finish within ${Math.round(timeout / 1000)} s because the server was busy.` };
        }
        console.warn("[SASA-Runner] Direct venv execution failed, falling back to uv run --no-project:", (venvErr as Error).message);
      }
    }

    // Tier 2: Resilient standalone fallback using uv with PEP 723 metadata
    try {
      const { stdout } = await execAsync("uv", ["run", "--no-project", pythonScript, pdbPath, chain, target], { timeout });
      return read(stdout);
    } catch (uvErr) {
      console.warn("[SASA-Runner] Fallback uv execution failed:", (uvErr as Error).message);
      const code = (uvErr as { code?: string })?.code;
      return {
        ok: false,
        message:
          code === "ENOENT"
            ? "The accessibility script could not start: neither Python venv nor uv was found."
            : "The accessibility script failed to run (Python with uv and Biopython is required)."
      };
    }
  } finally {
    try {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    } catch {}
  }
}

/** The accessibility of one residue, with its burial word and secondary structure. */
export async function executeSasaEval(
  pdbText: string,
  chain: string,
  position: number,
  options?: SasaRunnerOptions
): Promise<SasaEvalResult> {
  /**
   * An injected executor is a test seam, not a run: a memo would answer one test with another's mock.
   * Everything else — the real tool — is memoized on its inputs.
   */
  if (options?.executor) return computeSasaEval(pdbText, chain, position, options);

  /**
   * ONE Python run per (structure, chain, residue), shared by everyone who asks at the same time.
   *
   * The same question is asked two or three times per analysis, by different services and at the same
   * moment: the core run's burial reading (`pocket/disruption.ts`), the ESM3 structural evaluation
   * (`esm3_forge.ts`), and — when the first of those found no accessibility value — the orchestrator's
   * burial refresh. Each used to spawn the script again: the interpreter start plus the biopython and
   * biotite imports, then Shrake-Rupley over the WHOLE structure, which is the expensive part and is
   * the same work whether one residue or all of them is asked for. On the production VM's two CPUs
   * that is 15 s a run, and running them concurrently is what made each of them time out.
   *
   * The answer is identical because the tool is a pure function of these three values. A failure is
   * not remembered (see `infra/memo.ts`), so a busy host can still be retried.
   */
  const key = { pdb: crypto.createHash("sha256").update(pdbText).digest("hex"), chain, position };
  return memo("sasa:one", key, () => computeSasaEval(pdbText, chain, position, options), result => result.status === "success");
}

async function computeSasaEval(
  pdbText: string,
  chain: string,
  position: number,
  options?: SasaRunnerOptions
): Promise<SasaEvalResult> {
  const out = await runSasaTool(pdbText, chain, position.toString(), options);
  return out.ok ? (out.parsed as unknown as SasaEvalSuccess) : { status: "error", message: out.message };
}

/** The relative accessibility of every standard residue of a chain, in one run of the tool. */
export async function executeSasaAll(pdbText: string, chain: string, options?: SasaRunnerOptions): Promise<SasaAllResult> {
  const out = await runSasaTool(pdbText, chain, "all", options);
  return out.ok ? (out.parsed as unknown as SasaAllSuccess) : { status: "error", message: out.message };
}
