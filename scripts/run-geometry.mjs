#!/usr/bin/env node
/**
 * Shared-server, shared-browser runner for the five headless-Chromium geometry harnesses
 * (`npm run verify:geometry`).
 *
 * Starts one Vite dev server (with upfront dependency pre-bundling for all five entries) and one
 * headless Chromium instance, then executes each harness in its own isolated browser context so
 * DOM, theme, and focus state never leak across suites while eliminating four redundant Vite builds
 * and four redundant browser launches.
 *
 * Pass `--verbose` for full assertion logs.
 *
 * `npm run test:geometry:focus` (`tools/structure-focus/check.mjs`) is left out on purpose. It is an
 * opt-in WebGL (browser 3D graphics) harness that downloads live AFDB (AlphaFold Database) structures,
 * and `verify:geometry` runs offline.
 */
import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findBrowser } from "../tools/geometry-harness.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const CHECKS = [
  { name: "header", entryHtml: path.join(ROOT, "tools/header-geometry/index.html"), load: () => import("../tools/header-geometry/check.mjs") },
  { name: "function-track", entryHtml: path.join(ROOT, "tools/function-track-geometry/index.html"), load: () => import("../tools/function-track-geometry/check.mjs") },
  { name: "landscape", entryHtml: path.join(ROOT, "tools/landscape-geometry/index.html"), load: () => import("../tools/landscape-geometry/check.mjs") },
  { name: "report", entryHtml: path.join(ROOT, "tools/report-geometry/index.html"), load: () => import("../tools/report-geometry/check.mjs") },
  { name: "review", entryHtml: path.join(ROOT, "tools/review-preview/index.html"), load: () => import("../tools/review-preview/check.mjs") },
];

// Schedule the slowest interactive/tall suites first so they overlap with the lighter layout renders.
const RUN_ORDER = [4, 1, 3, 0, 2];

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

async function runSingleCheck(check, browserInstance, baseUrl) {
  const started = performance.now();
  try {
    const mod = await check.load();
    const res = await mod.runGeometryCheck({ browserInstance, baseUrl });
    return {
      name: check.name,
      code: res.code ?? 1,
      elapsedMs: Math.round(performance.now() - started),
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
    };
  } catch (err) {
    return {
      name: check.name,
      code: 2,
      elapsedMs: Math.round(performance.now() - started),
      stdout: "",
      stderr: err instanceof Error ? err.stack || err.message : String(err),
    };
  }
}

async function main() {
  const verbose = process.argv.includes("--verbose");
  const browserPath = findBrowser("verify:geometry");
  const concurrency = Math.min(CHECKS.length, Math.max(1, os.availableParallelism()));
  const started = performance.now();
  const prevNodeEnv = process.env.NODE_ENV;
  // Vite disables CJS dep optimization under NODE_ENV=test, breaking browser ESM imports.
  process.env.NODE_ENV = "development";

  let server;
  let browser;
  try {
    const [{ createServer }, { chromium }] = await Promise.all([
      import("vite"),
      import("playwright-core"),
    ]);

    server = await createServer({
      root: ROOT,
      mode: "development",
      logLevel: verbose ? "info" : "error",
      optimizeDeps: {
        entries: CHECKS.map((c) => c.entryHtml),
      },
      server: {
        host: "127.0.0.1",
        port: 0,
        hmr: false,
        watch: null,
        fs: { allow: [ROOT, realpathSync(path.join(ROOT, "node_modules"))] },
      },
    });
    await server.listen();
    const rawBaseUrl = server.resolvedUrls?.local?.[0];
    if (!rawBaseUrl) throw new Error("Vite dev server did not expose a local URL.");
    const baseUrl = rawBaseUrl.endsWith("/") ? rawBaseUrl : `${rawBaseUrl}/`;

    browser = await chromium.launch({
      executablePath: browserPath,
      headless: true,
      args: ["--hide-scrollbars", "--disable-gpu"],
    });

    let nextPos = 0;
    const results = new Array(CHECKS.length);

    async function worker() {
      while (nextPos < RUN_ORDER.length) {
        const idx = RUN_ORDER[nextPos++];
        results[idx] = await runSingleCheck(CHECKS[idx], browser, baseUrl);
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
    console.log(`✔ verify:geometry: ${results.length}/${results.length} suites passed in ${totalSec}s (shared Vite + Chromium, concurrency ${concurrency})`);
  } finally {
    await browser?.close().catch(() => {});
    await server?.close().catch(() => {});
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  }
}

main().catch((err) => {
  console.error(`verify:geometry runner failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 2;
});
