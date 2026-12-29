import path from "path";
import fs from "fs";
import crypto from "crypto";
import { execFile } from "child_process";
import { Worker } from "node:worker_threads";
import { promisify } from "util";
import { LRUCache } from "lru-cache";
import { BURIAL_RSA_BANDS } from "../../../src/shared/burialEvidence.ts";
import { toolsVenvPython, wasKilledByTimeout } from "../infra/tools-python.ts";
import { resolveTempJobsDir } from "../../utils/runtime-paths.ts";
import { defaultCacheRegistry } from "../infra/cache.ts";
import { sharedFlight, type SharedFlights } from "../infra/shared-flight.ts";
import {
  buildSasaWorkerEvalSource,
  computeStructureSasa,
  type ComputedResidueSasa,
  type ComputedStructureSasa,
} from "./shrake-rupley.ts";

const execFileAsync = promisify(execFile);
const structureSasaCache = new LRUCache<string, ComputedStructureSasa>({
  max: 32,
  ttl: 30 * 60 * 1000,
});
defaultCacheRegistry.registerCache("structureSasaCache", structureSasaCache, { ttlDesc: "30m" });

const sasaFlights: SharedFlights<ComputedStructureSasa | { error: string }> = new Map();
let sasaClearEpoch = 0;

export function clearStructureSasaCache(): void {
  sasaClearEpoch++;
  structureSasaCache.clear();
  sasaFlights.clear();
}

defaultCacheRegistry.onClear(clearStructureSasaCache);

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

interface PendingSasaTask {
  resolve: (value: ComputedStructureSasa | { error: string }) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface SasaWorkerHandle {
  worker: Worker;
  pending: Map<number, PendingSasaTask>;
}

let sasaWorker: SasaWorkerHandle | null = null;
let nextSasaWorkerTaskId = 1;

function failSasaWorkerHandle(handle: SasaWorkerHandle, err: Error, terminate: boolean): void {
  if (sasaWorker === handle) {
    sasaWorker = null;
  }
  const entries = Array.from(handle.pending.values());
  handle.pending.clear();
  for (const entry of entries) {
    clearTimeout(entry.timer);
    entry.reject(err);
  }
  if (terminate) {
    void handle.worker.terminate();
  }
}

function ensureSasaWorker(): SasaWorkerHandle {
  if (sasaWorker) return sasaWorker;
  const worker = new Worker(buildSasaWorkerEvalSource(), {
    eval: true,
    execArgv: [],
    workerData: {
      coreMax: BURIAL_RSA_BANDS.coreMax,
      surfaceMin: BURIAL_RSA_BANDS.surfaceMin,
    },
  });
  worker.unref();
  const handle: SasaWorkerHandle = {
    worker,
    pending: new Map(),
  };
  worker.on("message", (msg: { id: number; result: ComputedStructureSasa | { error: string } }) => {
    const task = handle.pending.get(msg.id);
    if (!task) return;
    handle.pending.delete(msg.id);
    clearTimeout(task.timer);
    if (handle.pending.size === 0) {
      handle.worker.unref();
    }
    task.resolve(msg.result);
  });
  worker.on("error", (err: unknown) => {
    const error = err instanceof Error ? err : new Error(String(err));
    failSasaWorkerHandle(handle, error, true);
  });
  worker.on("exit", (code: number) => {
    failSasaWorkerHandle(handle, new Error(`SASA worker exited unexpectedly (code ${code}).`), false);
  });
  sasaWorker = handle;
  return handle;
}

function runSasaWorker(pdbText: string, timeoutMs?: number): Promise<ComputedStructureSasa | { error: string }> {
  const timeout = timeoutMs ?? 15_000;
  const handle = ensureSasaWorker();
  const id = nextSasaWorkerTaskId++;
  return new Promise<ComputedStructureSasa | { error: string }>((resolve, reject) => {
    const timer = setTimeout(() => {
      failSasaWorkerHandle(
        handle,
        new Error(`The accessibility worker did not finish within ${Math.round(timeout / 1000)} s because the server was busy.`),
        true
      );
    }, timeout);
    handle.pending.set(id, { resolve, reject, timer });
    handle.worker.ref();
    try {
      handle.worker.postMessage({ id, pdbText });
    } catch (err) {
      handle.pending.delete(id);
      clearTimeout(timer);
      if (handle.pending.size === 0) {
        handle.worker.unref();
      }
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function getOrComputeStructureSasa(pdbText: string): ComputedStructureSasa | { error: string } {
  const hash = crypto.createHash("sha256").update(pdbText).digest("hex");
  const cached = structureSasaCache.get(hash);
  if (cached) return cached;
  const computed = computeStructureSasa(pdbText);
  if (!("error" in computed)) {
    structureSasaCache.set(hash, computed);
  }
  return computed;
}

async function getOrComputeStructureSasaAsync(
  pdbText: string,
  timeoutMs?: number
): Promise<ComputedStructureSasa | { error: string }> {
  const hash = crypto.createHash("sha256").update(pdbText).digest("hex");
  const cached = structureSasaCache.get(hash);
  if (cached) return cached;

  try {
    return await sharedFlight(sasaFlights, hash, async () => {
      const again = structureSasaCache.get(hash);
      if (again) return again;
      const epochAtStart = sasaClearEpoch;
      const computed = await runSasaWorker(pdbText, timeoutMs);
      if (!("error" in computed) && sasaClearEpoch === epochAtStart) {
        structureSasaCache.set(hash, computed);
      }
      return computed;
    });
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/** Cap inline pure-TS SASA at 1.5M PDB chars so huge complexes offload cleanly to the inline worker thread. */
const MAX_INLINE_SASA_PDB_CHARS = 1_500_000;

/** The accessibility of one residue, with its burial word and secondary structure. */
export async function executeSasaEval(
  pdbText: string,
  chain: string,
  position: number,
  options?: SasaRunnerOptions
): Promise<SasaEvalResult> {
  // Explicit executor or uv-fallback test options stay routed to uncached runSasaTool.
  if (options?.executor || options?.forceUvFallback) {
    return computeSasaEval(pdbText, chain, position, options);
  }

  const computed =
    pdbText.length > MAX_INLINE_SASA_PDB_CHARS
      ? await getOrComputeStructureSasaAsync(pdbText, options?.timeoutMs)
      : getOrComputeStructureSasa(pdbText);
  if ("error" in computed) {
    return { status: "error", message: computed.error };
  }

  const residues = computed.byChain.get(chain);
  let target: ComputedResidueSasa | undefined;
  if (residues) {
    for (const r of residues) {
      if (r.resId === position) {
        if (r.icode === " ") {
          target = r;
          break;
        }
        if (!target) target = r;
      }
    }
  }
  if (!target) {
    return { status: "error", message: `Residue ${position} in chain ${chain} not found.` };
  }
  return {
    status: "success",
    resName: target.resName,
    resId: target.resId,
    sasa: target.sasa,
    maxSasa: target.maxSasa,
    rsa: target.rsa,
    burialStatus: target.burialStatus,
    sse: "c",
  };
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

/** The relative accessibility of every standard residue of a chain, in one pure-TS pass. */
export async function executeSasaAll(pdbText: string, chain: string, options?: SasaRunnerOptions): Promise<SasaAllResult> {
  if (options?.executor || options?.forceUvFallback) {
    const out = await runSasaTool(pdbText, chain, "all", options);
    return out.ok ? (out.parsed as unknown as SasaAllSuccess) : { status: "error", message: out.message };
  }

  const computed =
    pdbText.length > MAX_INLINE_SASA_PDB_CHARS
      ? await getOrComputeStructureSasaAsync(pdbText, options?.timeoutMs)
      : getOrComputeStructureSasa(pdbText);
  if ("error" in computed) {
    return { status: "error", message: computed.error };
  }

  const residues = computed.byChain.get(chain) ?? [];
  if (residues.length === 0) {
    return { status: "error", message: `Chain ${chain} has no standard residues.` };
  }
  return {
    status: "success",
    residues: residues.map(r => ({ resId: r.resId, resName: r.resName, rsa: r.rsa })),
  };
}
