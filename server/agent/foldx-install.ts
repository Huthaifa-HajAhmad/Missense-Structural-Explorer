/**
 * foldx-install.ts — how the agent puts a new FoldX copy in place without risking the one that works.
 *
 * A new copy is unpacked into a folder beside the live one and tested there. It replaces the live folder
 * only when the test passes, so a bad bundle or zip leaves the computer as it was.
 */
import crypto from "crypto";
import { execFile } from "child_process";
import fs from "fs";
import path from "path";
import { installFoldxArchive, type FoldxArchiveCheck } from "../services/infra/foldx-archive.ts";
import { foldxRanNormally, judgeSelfTest, parseFoldxBanner, type ToolCheck, type ToolRun } from "../services/infra/host-probe.ts";
import { getFoldxExecutionTarget } from "../services/stability/foldx/detector.ts";

/** True when this computer's owner asked to use only the FoldX copy they provide themselves. */
export function guidedFoldxOnly(): boolean {
  return (process.env.AGENT_FOLDX_SOURCE ?? "").trim().toLowerCase() === "guided";
}

export const GUIDED_ONLY_REFUSAL =
  "This computer is set to use only your own FoldX copy (AGENT_FOLDX_SOURCE=guided). Drop your FoldX zip onto this page instead.";

const SELF_TEST_TIMEOUT_MS = 60_000;

/** A new copy that failed its self-test, as opposed to one that could not be downloaded or written. */
export class FoldxRejected extends Error {}

function runOnce(binaryPath: string): Promise<ToolRun> {
  const target = getFoldxExecutionTarget(binaryPath, []);
  const failedToStart = (err: NodeJS.ErrnoException): ToolRun => ({ code: null, output: "", timedOut: false, spawnError: `${err.code}: ${err.message}` });
  return new Promise((resolve) => {
    // A file that is not a real program can make `execFile` throw at once instead of calling back.
    try {
      execFile(target.file, target.args, { cwd: path.dirname(binaryPath), timeout: SELF_TEST_TIMEOUT_MS, windowsHide: true }, (err, stdout, stderr) => {
        const output = `${stdout}${stderr}`;
        const code: unknown = err?.code ?? 0;
        if (err && typeof code === "string") return resolve(failedToStart(err as NodeJS.ErrnoException));
        resolve({ code: typeof code === "number" ? code : null, output, timedOut: Boolean(err?.killed), spawnError: null });
      });
    } catch (err) {
      resolve(failedToStart(err as NodeJS.ErrnoException));
    }
  });
}

/** The server's FoldX self-test (`host-probe.ts`), run on a copy that is not installed yet. */
export async function runFoldxSelfTest(binaryPath: string): Promise<ToolCheck> {
  const run = await runOnce(binaryPath);
  return judgeSelfTest("foldx", run, parseFoldxBanner(run.output), foldxRanNormally(run));
}

/**
 * Installs a checked archive into `destDir` only if `test` accepts the unpacked program. `test` returns
 * a reader-facing problem, thrown as {@link FoldxRejected}, or null.
 */
export async function installIfItPasses(
  check: Extract<FoldxArchiveCheck, { ok: true }>,
  destDir: string,
  test: (binaryPath: string) => Promise<string | null>,
): Promise<void> {
  const suffix = crypto.randomBytes(4).toString("hex");
  const staged = `${destDir}.staged-${suffix}`;
  const old = `${destDir}.replaced-${suffix}`;
  try {
    const problem = await test(await installFoldxArchive(check, staged));
    if (problem) throw new FoldxRejected(problem);
    if (fs.existsSync(destDir)) await fs.promises.rename(destDir, old);
    try {
      await fs.promises.rename(staged, destDir);
    } catch (err) {
      if (fs.existsSync(old)) await fs.promises.rename(old, destDir);
      throw err;
    }
    // Only once the new copy is in place: after a failed swap this folder may hold the only working one.
    await fs.promises.rm(old, { recursive: true, force: true }).catch(() => {});
  } finally {
    await fs.promises.rm(staged, { recursive: true, force: true }).catch(() => {});
  }
}
