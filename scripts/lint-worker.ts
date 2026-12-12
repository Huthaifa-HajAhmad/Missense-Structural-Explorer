import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkBoundaries } from "./check-boundaries.ts";
import { checkBuildReproducibility } from "./check-build-reproducibility.ts";
import { checkConventions } from "./check-conventions.ts";
import { auditFocusIndicators, readSources } from "./check-focus-indicators.mjs";
import { checkFormatting } from "./check-formatting.ts";
import { analyzeUnusedExports } from "./check-unused-exports.ts";
import { checkDockerfileGateSafety, checkVerifyParity } from "./check-verify-parity.ts";
import { buildCodeMap, staleTables } from "./code-map.ts";

export type LintWorkerTask = "exports" | "boundaries" | "code-map" | "fast-gates";

export interface WorkerGateResult {
  gate: string;
  label: string;
  ok: boolean;
  elapsedMs: number;
  issues: string[];
}

function runFastGates(rootDir: string): WorkerGateResult[] {
  const results: WorkerGateResult[] = [];

  const tFormat = performance.now();
  const fmt = checkFormatting({ rootDir });
  results.push({
    gate: "format",
    label: "format:check",
    ok: fmt.violations.length === 0,
    elapsedMs: Math.round(performance.now() - tFormat),
    issues: fmt.violations.map((v) => `${v.file}:${v.line} [${v.rule}] ${v.message}`),
  });

  const tConv = performance.now();
  const conv = checkConventions(rootDir);
  results.push({
    gate: "conventions",
    label: "lint:conventions",
    ok: conv.length === 0,
    elapsedMs: Math.round(performance.now() - tConv),
    issues: conv.map((v) => `${v.file}:${v.line} [${v.rule}] ${v.message}`),
  });

  const tFocus = performance.now();
  const focusSources = readSources(rootDir);
  if (focusSources.size === 0) {
    results.push({
      gate: "focus",
      label: "focus-indicators",
      ok: false,
      elapsedMs: Math.round(performance.now() - tFocus),
      issues: ["check-focus-indicators: found no source files under src/ — refusing to report success."],
    });
  } else {
    const focus = auditFocusIndicators(focusSources);
    results.push({
      gate: "focus",
      label: "focus-indicators",
      ok: focus.violations.length === 0,
      elapsedMs: Math.round(performance.now() - tFocus),
      issues: focus.violations.map(
        (v: { file: string; line: number; kind: string; excerpt: string }) =>
          `${v.file}:${v.line} [${v.kind}] ${v.excerpt}`,
      ),
    });
  }

  const tParity = performance.now();
  const parity = [...checkVerifyParity({ rootDir }), ...checkDockerfileGateSafety({ rootDir })];
  results.push({
    gate: "parity",
    label: "verify-parity",
    ok: parity.length === 0,
    elapsedMs: Math.round(performance.now() - tParity),
    issues: parity.map((v) => `${v.file}:${v.line} [${v.rule}] npm run ${v.script} — ${v.message}`),
  });

  const tRepro = performance.now();
  const repro = checkBuildReproducibility({ rootDir });
  results.push({
    gate: "reproducibility",
    label: "lint:reproducibility",
    ok: repro.length === 0,
    elapsedMs: Math.round(performance.now() - tRepro),
    issues: repro.map((v) => `${v.file}:${v.line} [${v.rule}] ${v.message}`),
  });

  return results;
}

function executeTask(task: LintWorkerTask, rootDir: string): WorkerGateResult[] {
  if (task === "fast-gates") {
    return runFastGates(rootDir);
  }

  if (task === "boundaries") {
    const started = performance.now();
    const violations = checkBoundaries(rootDir);
    return [
      {
        gate: "boundaries",
        label: "lint:boundaries",
        ok: violations.length === 0,
        elapsedMs: Math.round(performance.now() - started),
        issues: violations.map((v) => `${v.file}:${v.line} [${v.rule}] ${v.message}`),
      },
    ];
  }

  if (task === "exports") {
    const started = performance.now();
    const { violations } = analyzeUnusedExports({ rootDir });
    return [
      {
        gate: "exports",
        label: "lint:exports",
        ok: violations.length === 0,
        elapsedMs: Math.round(performance.now() - started),
        issues: violations.map((v) => `${v.file}:${v.line} [${v.rule}] ${v.message}`),
      },
    ];
  }

  const started = performance.now();
  const map = buildCodeMap(rootDir);
  if (map.problems.length > 0) {
    return [
      {
        gate: "code-map",
        label: "map:check",
        ok: false,
        elapsedMs: Math.round(performance.now() - started),
        issues: map.problems,
      },
    ];
  }
  const stale = staleTables(rootDir, map);
  return [
    {
      gate: "code-map",
      label: "map:check",
      ok: stale.length === 0,
      elapsedMs: Math.round(performance.now() - started),
      issues:
        stale.length === 0
          ? []
          : [`Code map is out of date: ${stale.join(", ")}. Run \`npm run map\` and commit doc/code-map/.`],
    },
  ];
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFile)) {
  const [, , taskArg, rootDirArg] = process.argv;
  try {
    if (
      taskArg !== "exports" &&
      taskArg !== "boundaries" &&
      taskArg !== "code-map" &&
      taskArg !== "fast-gates"
    ) {
      throw new Error(`Unknown lint-worker task "${taskArg ?? ""}"`);
    }
    const results = executeTask(taskArg, rootDirArg || path.resolve(path.dirname(currentFile), ".."));
    process.stdout.write(`${JSON.stringify({ results })}\n`);
  } catch (error) {
    const msg = error instanceof Error ? error.stack || error.message : String(error);
    process.stderr.write(`${JSON.stringify({ error: msg })}\n`);
    process.exit(1);
  }
}
