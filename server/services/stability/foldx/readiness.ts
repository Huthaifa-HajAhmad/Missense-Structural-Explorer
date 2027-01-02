import fs from "fs";
import path from "path";
import { detectFoldxBinaryAndDir, FOLDX_MIN_BINARY_BYTES, isScriptLauncher } from "./detector.ts";
import { FOLDX_EXPIRY_WARN_DAYS, foldxBuildExpired, foldxBuildExpiry } from "./expiry.ts";

export type FoldxReadinessState =
  | "installed"
  | "expiring"
  | "expired"
  | "available-via-agent"
  | "unavailable";

/**
 * Whether a FoldX program this host can run is installed, and what it still needs to run.
 *
 * `/diagnostics` and `/capabilities` both answer "is FoldX usable?", and they answered it
 * differently. The diagnostics scan accepted any `foldx*` file, so a binary with no `rotabase.txt`
 * beside it read as ready — and every job then failed in the runner, which refuses to start
 * without that parameter file. This mirrors what the runner does: the same binary detection, the
 * same `rotabase.txt` search, the same Box64 rule for an x86_64 program on an arm64 host, and the
 * academic build's date-based expiry check. A program that has all of these but failed when the server
 * last tried to run it (`recordFoldxSelfTest`) is not ready either.
 *
 * Shared by `/diagnostics`, `/capabilities`, queue execution, and background guards so every
 * surface gives one answer.
 */
export interface FoldxReadiness {
  /** Installed, with its parameter file, runnable on this host, not past its build expiry, and no failed self-test. */
  ready: boolean;
  state: FoldxReadinessState;
  binaryFound: boolean;
  rotabasePresent: boolean;
  /** An x86_64 FoldX program on an arm64 Linux host runs only under Box64. */
  box64Required: boolean;
  box64Present: boolean;
  buildExpiry: string | null;
  buildExpired: boolean;
  expiring: boolean;
  daysUntilExpiry: number | null;
  availableViaAgent: boolean;
}

let selfTestFailed = false;

/**
 * Called by `infra/host-probe.ts` after each self-test. That module imports this one, so the result is
 * handed over here; importing it from there would make an import cycle.
 */
export function recordFoldxSelfTest(result: { failed: boolean }): void {
  selfTestFailed = result.failed;
}

/** The last launcher warned about: readiness is asked often, the warning is needed once. */
let warnedLauncher: string | null = null;

/**
 * The program named in `FOLDX_BINARY` may be a small launcher script, so the size floor that skips broken
 * downloads does not apply to it: it must be non-empty and marked executable.
 */
function isFoldxLauncher(file: string, st: fs.Stats): boolean {
  if (file !== process.env.FOLDX_BINARY || st.size === 0) return false;
  if ((st.mode & 0o111) !== 0) return true;
  if (warnedLauncher !== file) {
    warnedLauncher = file;
    console.warn(`[FoldX] FOLDX_BINARY (${file}) is smaller than a FoldX program and not executable, so it is ignored. If it is a launcher script, run chmod +x on it.`);
  }
  return false;
}

function isFoldxProgram(file: string): boolean {
  try {
    const st = fs.statSync(file);
    return st.isFile() && (st.size > FOLDX_MIN_BINARY_BYTES || isFoldxLauncher(file, st));
  } catch {
    return false;
  }
}

export function resolveFoldxRotabasePresent(foldxDir: string): boolean {
  // Mirrors the search in stability/foldx/runner.ts; keep the two lists in step.
  return [
    foldxDir ? path.join(foldxDir, "rotabase.txt") : "",
    path.join(process.cwd(), "tools", "foldx", "rotabase.txt"),
    path.join(process.cwd(), "tools", "foldx_linux", "rotabase.txt"),
    path.join("/app/tools/foldx", "rotabase.txt"),
    path.join("/app/tools/foldx_linux", "rotabase.txt"),
    path.join(process.cwd(), "rotabase.txt"),
  ].some(p => p && fs.existsSync(p));
}

export function resolveFoldxReadiness(options?: { now?: number; agentAvailable?: boolean }): FoldxReadiness {
  const now = options?.now ?? Date.now();
  const availableViaAgent = Boolean(options?.agentAvailable);
  const { foldxBin, foldxDir } = detectFoldxBinaryAndDir();
  // The detector hands back the bare name `foldx` when it found nothing. That must not be read as
  // a file in the working directory.
  const binaryFound = foldxBin !== "foldx" && isFoldxProgram(foldxBin);

  const rotabasePresent = resolveFoldxRotabasePresent(foldxDir);

  // The runner only switches to Box64 when the binary it is about to run exists at this path.
  const box64Required =
    binaryFound &&
    !isScriptLauncher(foldxBin) &&
    process.platform === "linux" &&
    (process.arch === "arm64" || process.arch === "arm");
  const box64Present = fs.existsSync(process.env.BOX64_PATH || "/usr/local/bin/box64");

  const hostRunnable = binaryFound && rotabasePresent && (!box64Required || box64Present);
  const buildExpiry = binaryFound ? foldxBuildExpiry(foldxBin) : null;
  const buildExpired = Boolean(buildExpiry && foldxBuildExpired(buildExpiry, now));
  const msLeft = buildExpiry ? Date.parse(`${buildExpiry}T23:59:59.999Z`) - now : null;
  const daysUntilExpiry = msLeft !== null && Number.isFinite(msLeft) ? Math.floor(msLeft / 86_400_000) : null;
  const expiring = Boolean(
    buildExpiry && !buildExpired && daysUntilExpiry !== null && daysUntilExpiry <= FOLDX_EXPIRY_WARN_DAYS,
  );
  const ready = hostRunnable && !buildExpired && !selfTestFailed;
  const state: FoldxReadinessState = ready
    ? expiring
      ? "expiring"
      : "installed"
    : availableViaAgent
      ? "available-via-agent"
      : binaryFound && buildExpired
        ? "expired"
        : "unavailable";

  return {
    ready,
    state,
    binaryFound,
    rotabasePresent,
    box64Required,
    box64Present,
    buildExpiry,
    buildExpired,
    expiring,
    daysUntilExpiry,
    availableViaAgent,
  };
}
