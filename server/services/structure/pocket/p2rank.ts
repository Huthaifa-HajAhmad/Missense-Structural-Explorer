import path from "path";
import fs from "fs";
import { resolveP2RankConcurrency, resolveP2RankJvmOpts, resolveP2RankThreads } from "../../../config.ts";
import { discoverJavaHome } from "./java-detector.ts";
import { readPocketDescriptorVolume } from "./descriptor-volume.ts";
import { execFileAsync, metered, treeKilledOnStop } from "./tool-process.ts";
import { type DetectedPocket, type JobPaths, type ScoreAndVolume } from "./types.ts";

/**
 * The P2Rank `-c` profile for this structure.
 *
 * P2Rank's README: the default profile uses B-factor as a feature and is meant for X-ray structures;
 * predicted models (AlphaFold, ESMFold), NMR ensembles and cryo-EM must use `alphafold`, and
 * probabilities are calibrated per profile. Nothing upstream says what kind of structure a
 * client-supplied `pdbText` is, so the file's own `EXPDTA` record decides: only an explicit X-ray
 * declaration selects the default profile, and anything else (no record, a predicted model, NMR,
 * EM) keeps `alphafold`. `P2RANK_CONFIG_PROFILE` overrides both.
 */
export function selectP2RankProfile(pdbText: string): string {
  const override = process.env.P2RANK_CONFIG_PROFILE?.trim();
  if (override) return override;
  if (pdbText.startsWith("ATOM  ") || pdbText.startsWith("HETATM")) return "alphafold";
  const atomIdx = pdbText.indexOf("\nATOM  ");
  const hetIdx = pdbText.indexOf("\nHETATM");
  const cut = atomIdx === -1 ? hetIdx : hetIdx === -1 ? atomIdx : Math.min(atomIdx, hetIdx);
  const header = cut === -1 ? pdbText : pdbText.slice(0, cut);
  const methods = header.match(/^EXPDTA\s+(.+)$/gm) ?? [];
  const isXray = methods.length > 0 && methods.every(line => /X-RAY\s+DIFFRACTION/i.test(line));
  return isXray ? "default" : "alphafold";
}

/** Locate the P2Rank launcher: a bundled distribution under tools/p2rank wins over PATH. */
function discoverP2RankCommand(): string {
  let p2rankCmd = "p2rank";
  const localP2rankDir = path.join(process.cwd(), "tools", "p2rank");
  if (fs.existsSync(localP2rankDir)) {
    const files = fs.readdirSync(localP2rankDir);
    let foundCmd = "";
    for (const f of files) {
      const subPath = path.join(localP2rankDir, f);
      if (fs.statSync(subPath).isDirectory()) {
        const batFile = path.join(subPath, "prank.bat");
        const shFile = path.join(subPath, "prank");
        if (process.platform === "win32" && fs.existsSync(batFile)) {
          foundCmd = batFile;
          break;
        } else if (fs.existsSync(shFile)) {
          foundCmd = shFile;
          break;
        }
      }
    }
    if (foundCmd) {
      p2rankCmd = foundCmd;
      if (process.platform !== "win32") {
        try {
          fs.chmodSync(p2rankCmd, 0o755);
        } catch (chmodErr: any) {
          console.warn(`[Pocket Finder ML] Failed to set executable permissions on ${p2rankCmd}:`, chmodErr.message);
        }
      }
      console.log(`[Pocket Finder ML] Auto-detected local P2Rank binary: ${p2rankCmd}`);
    }
  }
  return p2rankCmd;
}

/** Run the P2Rank launcher (a batch script on Windows), metered and tree-killed on stop. Returns its stdout. */
async function runP2RankCommand(cmd: string, args: string[], opt: any): Promise<string> {
  let resolvedCmd = cmd;
  if (process.platform === "win32" && !resolvedCmd.includes(".") && !path.isAbsolute(resolvedCmd)) {
    resolvedCmd = `${cmd}.bat`;
  }

  const isBatch = resolvedCmd.toLowerCase().endsWith(".bat") || resolvedCmd.toLowerCase().endsWith(".cmd");
  if (isBatch && process.platform === "win32") {
    const shellBinary = process.env.ComSpec || "cmd.exe";
    const quotedCmdLine = `"${[resolvedCmd, ...args].map(a => `"${a.replace(/"/g, '""')}"`).join(" ")}"`;
    const { stdout } = await treeKilledOnStop(metered(execFileAsync(shellBinary, ["/d", "/s", "/c", quotedCmdLine], {
      ...opt,
      windowsVerbatimArguments: true
    })), opt.signal);
    return stdout.toString("utf8");
  }
  const { stdout } = await treeKilledOnStop(metered(execFileAsync(resolvedCmd, args, opt)), opt.signal);
  return stdout.toString("utf8");
}

/**
 * Abort-aware concurrency gate whose permit ceiling tracks `resolveP2RankConcurrency()`
 * dynamically. Waiters aborted while queued reject immediately and never leak a permit.
 */
export class P2RankConcurrencyGate {
  private active = 0;
  private waiters: Array<{
    grant: () => void;
    reject: (err: unknown) => void;
    cleanup: () => void;
  }> = [];
  private readonly getMaxPermits: () => number;

  constructor(getMaxPermits: () => number = resolveP2RankConcurrency) {
    this.getMaxPermits = getMaxPermits;
  }

  get activeCount(): number {
    return this.active;
  }

  get queuedCount(): number {
    return this.waiters.length;
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("This operation was aborted", "AbortError");
    }

    const limit = Math.max(1, this.getMaxPermits());
    if (this.active < limit && this.waiters.length === 0) {
      this.active++;
      return this.makeRelease();
    }

    return new Promise<() => void>((resolve, reject) => {
      let settled = false;
      const entry = {
        grant: () => {
          if (settled) return;
          settled = true;
          entry.cleanup();
          this.active++;
          resolve(this.makeRelease());
        },
        reject: (err: unknown) => {
          if (settled) return;
          settled = true;
          entry.cleanup();
          reject(err);
        },
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
        }
      };

      const onAbort = () => {
        const idx = this.waiters.indexOf(entry);
        if (idx !== -1) this.waiters.splice(idx, 1);
        entry.reject(signal?.reason ?? new DOMException("This operation was aborted", "AbortError"));
        this.drain();
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.waiters.push(entry);
      this.drain();
    });
  }

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      this.drain();
    };
  }

  private drain(): void {
    while (this.waiters.length > 0 && this.active < Math.max(1, this.getMaxPermits())) {
      const next = this.waiters.shift();
      next?.grant();
    }
  }
}

export const p2rankConcurrencyGate = new P2RankConcurrencyGate(resolveP2RankConcurrency);

/**
 * Injects scoped P2Rank JVM flags into `JAVA_TOOL_OPTIONS` for a child-process environment,
 * preserving any existing non-empty `JAVA_TOOL_OPTIONS` without duplicating tokens.
 * Never mutates the caller's environment object.
 */
export function applyP2RankJvmOptions(
  env: NodeJS.ProcessEnv,
  jvmOpts: string = resolveP2RankJvmOpts()
): NodeJS.ProcessEnv {
  const nextEnv: NodeJS.ProcessEnv = { ...env };
  const extraTokens = jvmOpts.trim().split(/\s+/).filter(Boolean);
  if (extraTokens.length === 0) return nextEnv;

  const existingRaw = (nextEnv.JAVA_TOOL_OPTIONS ?? "").trim();
  const existingTokens = new Set(existingRaw ? existingRaw.split(/\s+/).filter(Boolean) : []);
  const toAppend: string[] = [];
  for (const token of extraTokens) {
    if (!existingTokens.has(token)) {
      existingTokens.add(token);
      toAppend.push(token);
    }
  }
  if (toAppend.length === 0) return nextEnv;

  nextEnv.JAVA_TOOL_OPTIONS = existingRaw ? `${existingRaw} ${toAppend.join(" ")}` : toAppend.join(" ");
  return nextEnv;
}

/** Build the `p2rank predict` CLI arguments including `-threads` and descriptor export. */
export function buildP2RankPredictArgs(
  profile: string,
  paths: JobPaths,
  threads: number = resolveP2RankThreads()
): string[] {
  return [
    "predict",
    "-f",
    path.resolve(paths.pdbPath),
    "-o",
    path.resolve(paths.outDir),
    "-c",
    profile,
    "-threads",
    String(threads),
    "-visualizations",
    "0",
    "-export_pocket_descriptors",
    "1"
  ];
}

export type P2RankCommandRunner = (cmd: string, args: string[], opt: any) => Promise<string>;
let p2rankCommandRunner: P2RankCommandRunner = runP2RankCommand;

/** For tests: intercept P2Rank subprocess execution without spawning a JVM. */
export function _setP2RankCommandRunner(runner: P2RankCommandRunner | null): void {
  p2rankCommandRunner = runner ?? runP2RankCommand;
}

/** Child-process environment for P2Rank, with scoped JVM options and discovered JAVA_HOME. */
async function p2rankEnvironment(): Promise<NodeJS.ProcessEnv> {
  const env = applyP2RankJvmOptions({ ...process.env });
  const discoveredJavaHome = await discoverJavaHome();
  if (discoveredJavaHome) {
    env.JAVA_HOME = discoveredJavaHome;
    console.log(`[Pocket Finder ML] Injecting discovered JAVA_HOME: ${discoveredJavaHome}`);
  } else if (discoveredJavaHome === "") {
    delete env.JAVA_HOME;
  }
  return env;
}

function p2rankTimeoutMs(): number {
  const configured = process.env.P2RANK_TIMEOUT_S ? parseInt(process.env.P2RANK_TIMEOUT_S, 10) * 1000 : 120000;
  return Math.max(90000, isNaN(configured) ? 120000 : configured);
}

/**
 * Run `p2rank predict` on the job's PDB file; the results are left in the output folder.
 *
 * `-c <profile>` selects the model. The default profile uses B-factor as a
 * feature and is intended for X-ray structures; the README states that
 * predicted structures (AlphaFold, ESMFold), NMR ensembles and cryo-EM maps
 * must use `-c alphafold`, and that probabilities are calibrated per profile
 * and must not be compared across them. This app's pipeline feeds predicted
 * models (pLDDT in the B-factor column), so `alphafold` is the correct
 * default here. The default profile is used only when the file itself declares X-ray
 * diffraction (`selectP2RankProfile`); `P2RANK_CONFIG_PROFILE` overrides both.
 *
 * `-export_pocket_descriptors 1` makes P2Rank write a second CSV containing
 * real per-pocket geometry, including volume. Without it the predictions CSV
 * has no volume column at all, which is why the volume used to be a surface
 * point count multiplied by ten.
 */
export async function runP2RankTool(profile: string, paths: JobPaths, signal?: AbortSignal): Promise<void> {
  const release = await p2rankConcurrencyGate.acquire(signal);
  try {
    console.log(`[Pocket Finder ML] Probing P2Rank CLI tool on temporary PDB structure...`);
    const cmd = discoverP2RankCommand();
    const args = buildP2RankPredictArgs(profile, paths, resolveP2RankThreads());
    const env = await p2rankEnvironment();
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("This operation was aborted", "AbortError");
    }
    const options = {
      timeout: p2rankTimeoutMs(),
      cwd: paths.jobDir,
      signal,
      env,
      detached: process.platform !== "win32"
    };

    let stdout: string;
    try {
      stdout = await p2rankCommandRunner(cmd, args, options);
    } catch (execErr: any) {
      if (execErr.code !== "ENOENT" || cmd !== "p2rank") throw execErr;
      console.log(`[Pocket Finder ML] 'p2rank' command not recognized. Trying 'prank' as fallback...`);
      stdout = await p2rankCommandRunner("prank", args, options);
    }
    console.log(`[P2Rank STDOUT]:`, stdout.slice(0, 300));
  } finally {
    release();
  }
}

/**
 * The 0–100 score and the volume for a P2Rank pocket, each with its provenance.
 *
 * The score carries one of two different quantities, and the payload says which.
 * `probability` is P2Rank's calibrated probability that the pocket is a
 * true binding site, per model profile. When it rounds to zero the code
 * substitutes `score * 5` — a rescaled raw score with no probabilistic
 * meaning. Reporting both as a percentage is what made the UI call a
 * rescaled score a "binding probability".
 *
 * Volume is only reported when it was measured. The predictions CSV has no
 * volume column, so the previous `sasPoints * 10` fallback published a
 * surface-point count as a volume in cubic Ångströms — a fabricated unit,
 * whose magnitude also scales with P2Rank's `-tessellation` setting. A real
 * volume comes from the `-export_pocket_descriptors` file, read defensively:
 * the descriptor file's exact name and column set live in P2Rank's
 * `documentation/export-pocket-descriptors.md`, which is not part of the
 * bundled distribution, so the file is located by pattern and its columns
 * are resolved from its own header. If anything about it is unexpected,
 * `pocketVolumeSource` stays "unavailable" and the client reports no volume.
 */
export function p2rankScoreAndVolume(
  selectedPocket: DetectedPocket,
  outDir: string,
  preloadedVolume?: number | null
): ScoreAndVolume {
  let pocketScore: number;
  let pocketScoreSource: "probability" | "rescaled_raw_score" | "unavailable";
  const calibratedProbability = Math.round(selectedPocket.probability * 100);
  if (!isNaN(calibratedProbability) && calibratedProbability !== 0) {
    pocketScore = calibratedProbability;
    pocketScoreSource = "probability";
  } else if (Number.isFinite(selectedPocket.score)) {
    pocketScore = Math.min(98, Math.round(selectedPocket.score * 5));
    pocketScoreSource = "rescaled_raw_score";
  } else {
    pocketScore = 0;
    pocketScoreSource = "unavailable";
  }

  let pocketVolume: number;
  let pocketVolumeSource: "measured" | "unavailable";
  if (selectedPocket.volume && !isNaN(selectedPocket.volume)) {
    pocketVolume = Math.round(selectedPocket.volume);
    pocketVolumeSource = "measured";
  } else {
    const descriptorVolume =
      preloadedVolume !== undefined ? preloadedVolume : readPocketDescriptorVolume(outDir, selectedPocket.id);
    if (descriptorVolume !== null) {
      pocketVolume = Math.round(descriptorVolume);
      pocketVolumeSource = "measured";
    } else {
      pocketVolume = 0;
      pocketVolumeSource = "unavailable";
    }
  }
  return { pocketScore, pocketScoreSource, pocketVolume, pocketVolumeSource };
}
