#!/usr/bin/env node
/**
 * Parallel runner for the five headless-Chromium geometry harnesses (`npm run verify:geometry`).
 *
 * Each harness uses its own Vite build `dist/` directory, an isolated Playwright browser instance,
 * and (for `review-preview`) an ephemeral local port, so executing them concurrently preserves
 * isolation while cutting wall-clock time and keeping green stdout compact (`--verbose` prints full logs).
 */
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const CHECKS = [
  { name: "header", script: "tools/header-geometry/check.mjs" },
  { name: "function-track", script: "tools/function-track-geometry/check.mjs" },
  { name: "landscape", script: "tools/landscape-geometry/check.mjs" },
  { name: "report", script: "tools/report-geometry/check.mjs" },
  { name: "review", script: "tools/review-preview/check.mjs" },
];

function summarizeOutput(stdout) {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line.includes("all ") && line.includes("assertions passed")) {
      return line;
    }
    if (line.startsWith("{") && line.includes('"passed":')) {
      try {
        const parsed = JSON.parse(line);
        return `${parsed.passed}/${parsed.total} checks passed`;
      } catch {
        // Fallback below
      }
    }
  }
  return "passed";
}

function runSingleCheck(check) {
  const started = performance.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, check.script)], {
      cwd: ROOT,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", (err) => {
      resolve({
        name: check.name,
        code: 1,
        elapsedMs: Math.round(performance.now() - started),
        stdout: "",
        stderr: err.message,
      });
    });
    child.on("close", (code) => {
      resolve({
        name: check.name,
        code: code ?? 1,
        elapsedMs: Math.round(performance.now() - started),
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
  });
}

async function main() {
  const verbose = process.argv.includes("--verbose");
  const concurrency = Math.min(CHECKS.length, Math.max(1, os.availableParallelism()));
  const started = performance.now();

  let nextIdx = 0;
  const results = new Array(CHECKS.length);

  async function worker() {
    while (nextIdx < CHECKS.length) {
      const idx = nextIdx++;
      results[idx] = await runSingleCheck(CHECKS[idx]);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const totalSec = ((performance.now() - started) / 1000).toFixed(2);
  const failed = results.filter((r) => r.code !== 0);

  if (failed.length > 0) {
    for (const res of results) {
      if (res.code === 0) {
        console.log(`✔ geometry:${res.name} (${res.elapsedMs} ms) — ${summarizeOutput(res.stdout)}`);
      } else {
        console.error(`\n✖ geometry:${res.name} failed (exit ${res.code}, ${res.elapsedMs} ms):`);
        if (res.stdout.trim()) process.stdout.write(res.stdout);
        if (res.stderr.trim()) process.stderr.write(res.stderr);
      }
    }
    process.exitCode = failed[0].code || 1;
    return;
  }

  for (const res of results) {
    console.log(`✔ geometry:${res.name.padEnd(15)} ${String(res.elapsedMs).padStart(6)} ms — ${summarizeOutput(res.stdout)}`);
    if (verbose) {
      if (res.stdout.trim()) process.stdout.write(res.stdout);
      if (res.stderr.trim()) process.stderr.write(res.stderr);
    }
  }
  console.log(`✔ verify:geometry: ${results.length}/${results.length} suites passed in ${totalSec}s (concurrency ${concurrency})`);
}

main().catch((err) => {
  console.error(`verify:geometry runner failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
