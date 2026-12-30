import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { probeTreeCache, saveTreeCacheGate } from "./lib/tree-cache.ts";
import type { LintWorkerTask, WorkerGateResult } from "./lint-worker.ts";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const LINT_GATE_SCRIPTS = [
  "format:check",
  "lint:boundaries",
  "lint:conventions",
  "lint:exports",
  "lint:reproducibility",
  "map:check",
  "lint:rules",
  "typecheck",
] as const;

export const LINT_GATE_MODULES = [
  "scripts/check-focus-indicators.mjs",
  "scripts/check-verify-parity.ts",
] as const;

export interface LintGateResult extends WorkerGateResult {
  output?: string;
}

export interface RunLintSummary {
  ok: boolean;
  totalElapsedMs: number;
  results: LintGateResult[];
}

export function parseCliGateArgs(scriptBody: string | undefined, expectedBin: string): string[] {
  const raw = scriptBody?.trim();
  if (!raw) {
    throw new Error(`package.json is missing required lint gate script for "${expectedBin}"`);
  }
  if (/&&|\|\||[;|`\r\n]/.test(raw)) {
    throw new Error(`Refusing chained or compound shell expression in "${expectedBin}" script: ${raw}`);
  }
  const tokens = raw
    .match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)
    ?.map((token) => token.replace(/^["']|["']$/g, ""));
  if (!tokens || tokens.length === 0 || tokens[0] !== expectedBin) {
    throw new Error(`Expected script for "${expectedBin}" to start with "${expectedBin}", got: ${raw}`);
  }
  return tokens.slice(1);
}

const WORKER_TASK_FALLBACK: Record<LintWorkerTask, Array<{ gate: string; label: string }>> = {
  exports: [{ gate: "exports", label: "lint:exports" }],
  boundaries: [{ gate: "boundaries", label: "lint:boundaries" }],
  "code-map": [{ gate: "code-map", label: "map:check" }],
  "fast-gates": [
    { gate: "format", label: "format:check" },
    { gate: "conventions", label: "lint:conventions" },
    { gate: "focus", label: "focus-indicators" },
    { gate: "parity", label: "verify-parity" },
    { gate: "reproducibility", label: "lint:reproducibility" },
  ],
};

function spawnNodeCliGate(
  gate: string,
  label: string,
  scriptPath: string,
  args: string[],
  rootDir: string,
): Promise<LintGateResult> {
  const started = performance.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: rootDir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (err) => {
      resolve({
        gate,
        label,
        ok: false,
        elapsedMs: Math.round(performance.now() - started),
        issues: [err.message],
      });
    });
    child.on("close", (code) => {
      const combined = [
        Buffer.concat(stdout).toString("utf8").trim(),
        Buffer.concat(stderr).toString("utf8").trim(),
      ]
        .filter(Boolean)
        .join("\n");
      resolve({
        gate,
        label,
        ok: code === 0,
        elapsedMs: Math.round(performance.now() - started),
        issues: code === 0 ? [] : combined ? [combined] : [`${label} exited with code ${code ?? 1}`],
        output: combined || undefined,
      });
    });
  });
}

function runWorkerSubprocess(
  task: LintWorkerTask,
  rootDir: string,
  tsxLoader: string,
  workerScript: string,
): Promise<WorkerGateResult[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--import", tsxLoader, workerScript, task, rootDir],
      {
        cwd: rootDir,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      const outText = Buffer.concat(stdout).toString("utf8").trim();
      const errText = Buffer.concat(stderr).toString("utf8").trim();
      if (code !== 0) {
        reject(new Error(`lint-worker "${task}" failed (exit ${code ?? 1}): ${errText || outText}`));
        return;
      }
      const lastLine = outText.split(/\r?\n/).pop() ?? "";
      try {
        const parsed = JSON.parse(lastLine) as { results?: WorkerGateResult[]; error?: string };
        if (parsed.error) reject(new Error(parsed.error));
        else resolve(parsed.results ?? []);
      } catch (parseErr) {
        reject(
          new Error(
            `lint-worker "${task}" produced invalid JSON (${parseErr instanceof Error ? parseErr.message : String(parseErr)}): ${outText}`,
          ),
        );
      }
    });
  });
}

async function runWorkerTasks(
  rootDir: string,
  customRunWorkerTask?: (task: LintWorkerTask, rootDir: string) => Promise<WorkerGateResult[]>,
): Promise<LintGateResult[]> {
  const tasks: LintWorkerTask[] = ["exports", "boundaries", "code-map", "fast-gates"];
  const concurrency = Math.min(tasks.length, Math.max(1, os.availableParallelism()));
  const workerScript = path.join(path.dirname(fileURLToPath(import.meta.url)), "lint-worker.ts");
  const tsxLoader = pathToFileURL(path.join(rootDir, "node_modules", "tsx", "dist", "loader.mjs")).href;

  let nextIdx = 0;
  const collected: LintGateResult[] = [];

  const runSlot = async (): Promise<void> => {
    while (nextIdx < tasks.length) {
      const task = tasks[nextIdx++];
      const started = performance.now();
      try {
        const results = customRunWorkerTask
          ? await customRunWorkerTask(task, rootDir)
          : await runWorkerSubprocess(task, rootDir, tsxLoader, workerScript);
        collected.push(...results);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const elapsedMs = Math.round(performance.now() - started);
        for (const fallback of WORKER_TASK_FALLBACK[task]) {
          collected.push({
            gate: fallback.gate,
            label: fallback.label,
            ok: false,
            elapsedMs,
            issues: [msg],
          });
        }
      }
    }
  };

  await Promise.allSettled(Array.from({ length: concurrency }, () => runSlot()));
  return collected;
}

const GATE_ORDER = [
  "format",
  "boundaries",
  "focus",
  "conventions",
  "exports",
  "parity",
  "reproducibility",
  "code-map",
  "oxlint",
  "typecheck",
];

function settleCliResult(
  settled: PromiseSettledResult<LintGateResult>,
  gate: string,
  label: string,
): LintGateResult {
  if (settled.status === "fulfilled") return settled.value;
  return {
    gate,
    label,
    ok: false,
    elapsedMs: 0,
    issues: [settled.reason instanceof Error ? settled.reason.message : String(settled.reason)],
  };
}

export async function runAllLintGates(
  options: {
    rootDir?: string;
    customRunners?: {
      runWorkerTask?: (task: LintWorkerTask, rootDir: string) => Promise<WorkerGateResult[]>;
      runOxlint?: (args: string[], rootDir: string) => Promise<LintGateResult>;
      runTypecheck?: (args: string[], rootDir: string) => Promise<LintGateResult>;
    };
  } = {},
): Promise<RunLintSummary> {
  const rootDir = options.rootDir ?? REPO_ROOT;
  const started = performance.now();
  const cacheOpts = {
    env: process.env,
    argv: process.argv,
    hasCustomRunners: Boolean(options.customRunners),
  };
  const cacheProbe = probeTreeCache<{ results: LintGateResult[] }>(rootDir, "run-lint", cacheOpts);
  if (
    cacheProbe.hit &&
    Array.isArray(cacheProbe.payload?.results) &&
    cacheProbe.payload.results.length === GATE_ORDER.length &&
    cacheProbe.payload.results.every((r) => r.ok)
  ) {
    return {
      ok: true,
      totalElapsedMs: Math.round(performance.now() - started),
      results: cacheProbe.payload.results.map((r) => ({ ...r, elapsedMs: 0 })),
    };
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  const scripts = pkg.scripts ?? {};
  const oxlintArgs = parseCliGateArgs(scripts["lint:rules"], "oxlint");
  const tscArgs = parseCliGateArgs(scripts.typecheck, "tsc");

  const oxlintBin = path.join(rootDir, "node_modules", "oxlint", "bin", "oxlint");
  const tscBin = path.join(rootDir, "node_modules", "typescript", "bin", "tsc");

  const runOxlint =
    options.customRunners?.runOxlint ??
    ((args: string[], dir: string) => spawnNodeCliGate("oxlint", "lint:rules", oxlintBin, args, dir));
  const runTypecheck =
    options.customRunners?.runTypecheck ??
    ((args: string[], dir: string) => spawnNodeCliGate("typecheck", "typecheck", tscBin, args, dir));

  const [workerSettled, oxlintSettled, tscSettled] = await Promise.allSettled([
    runWorkerTasks(rootDir, options.customRunners?.runWorkerTask),
    runOxlint(oxlintArgs, rootDir),
    runTypecheck(tscArgs, rootDir),
  ]);

  const workerResults = workerSettled.status === "fulfilled" ? workerSettled.value : [];
  const oxlintResult = settleCliResult(oxlintSettled, "oxlint", "lint:rules");
  const tscResult = settleCliResult(tscSettled, "typecheck", "typecheck");

  const byGate = new Map<string, LintGateResult>();
  for (const res of [...workerResults, oxlintResult, tscResult]) {
    byGate.set(res.gate, res);
  }

  const ordered = GATE_ORDER.map((gate) => byGate.get(gate)).filter((r): r is LintGateResult => r !== undefined);
  const ok = ordered.length === GATE_ORDER.length && ordered.every((r) => r.ok);
  if (ok && cacheProbe.snapshot) {
    saveTreeCacheGate(rootDir, "run-lint", cacheProbe.snapshot, { results: ordered }, cacheOpts);
  }

  return {
    ok,
    totalElapsedMs: Math.round(performance.now() - started),
    results: ordered,
  };
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFile)) {
  const verbose = process.argv.includes("--verbose");

  runAllLintGates()
    .then((summary) => {
      const secs = (summary.totalElapsedMs / 1000).toFixed(2);
      if (summary.ok) {
        const names = summary.results.map((r) => r.gate).join(", ");
        console.log(
          `\x1b[32m✔ lint:\x1b[0m ${summary.results.length}/${summary.results.length} gates passed in ${secs}s (${names})`,
        );
        if (verbose) {
          for (const r of summary.results) {
            console.log(`  - ${r.label.padEnd(22)} ${String(r.elapsedMs).padStart(6)} ms`);
          }
        }
        return;
      }

      const failed = summary.results.filter((r) => !r.ok);
      console.error(
        `\x1b[31m✖ lint failed:\x1b[0m ${failed.length} of ${summary.results.length} gate(s) failed in ${secs}s:\n`,
      );
      for (const r of failed) {
        console.error(`\x1b[33m── ${r.label} (${r.elapsedMs} ms) ──\x1b[0m`);
        for (const issue of r.issues) {
          console.error(issue);
        }
        console.error("");
      }
      process.exitCode = 1;
    })
    .catch((err) => {
      console.error(`\x1b[31m✖ lint runner crashed:\x1b[0m ${err instanceof Error ? err.stack || err.message : String(err)}`);
      process.exitCode = 1;
    });
}
