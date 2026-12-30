/**
 * Shared machinery for the layout ("geometry") harnesses in `tools/*-geometry/`.
 *
 * Each harness bundles a real component with the real stylesheet, renders it in a headless
 * Chromium-based browser, and lets the page measure itself: `getBBox()`, computed colours,
 * container queries, font metrics and `:focus-visible` are live-layout facts that jsdom cannot
 * answer, so the vitest suite cannot assert them at all. The page writes its findings into
 * `#geometry-result` as base64-encoded JSON, and the harness reads them back out.
 *
 * Reading the page used to be a ONE-SHOT dump: Chrome was launched with `--virtual-time-budget`
 * plus `--dump-dom`, which prints the DOM once, when the budget expires. The page fills
 * `#geometry-result` from a `requestAnimationFrame` that runs after `document.fonts.ready`, so the
 * dump could win that race and the harness then looked broken instead of failing an assertion.
 * Issue #338 recorded a run on `main` where all three attempts (8 s, 30 s, 30 s) read nothing and
 * stopped a deploy; a bigger budget did not help (virtual time advances faster than wall-clock time
 * while the page is idle, and on Windows Edge --dump-dom could also print nothing at all).
 *
 * This module drives the browser over the DevTools protocol with `playwright-core` instead and waits
 * for the page to say it has finished: `#geometry-result[data-complete="true"]`, which each page sets
 * on its last write. There is no race left to retry around: either the page reports within the
 * real-time timeout, or it genuinely never reported.
 *
 * Env:  GEOMETRY_BROWSER=/path/to/chrome  (or CHROME_PATH, or BROWSER_PATH) override discovery.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { localTmpEnv } from "../scripts/with-local-tmp.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** How long the page may take to write its report, in real wall-clock milliseconds. */
export const DEFAULT_REPORT_TIMEOUT_MS = 60_000;

/** True when an env flag is set and not explicitly disabled ("false" or "0"). */
export function isTruthyEnv(value) {
  return Boolean(value && value !== "false" && value !== "0");
}

/** True when the caller module is executed directly as the Node entry script. */
export function isCliMain(metaUrl) {
  return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(metaUrl));
}

/**
 * The Chromium that Playwright downloaded for this repo, if any. Preferred over system browsers for
 * deterministic layout and WebGL behavior matching CI.
 */
function chromiumRevision(name) {
  const match = name.match(/(\d+)$/);
  return match ? Number(match[1]) : -1;
}

function playwrightBrowser() {
  const envRoot = process.env.PLAYWRIGHT_BROWSERS_PATH;
  const roots = [
    envRoot && envRoot !== "0" ? envRoot : undefined,
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "ms-playwright"),
    process.env.HOME && path.join(process.env.HOME, ".cache", "ms-playwright"),
    process.env.HOME && path.join(process.env.HOME, "Library", "Caches", "ms-playwright"),
  ].filter(Boolean);
  for (const root of roots) {
    if (!existsSync(root)) continue;
    let versions;
    try {
      versions = readdirSync(root)
        .filter((name) => name.startsWith("chromium"))
        .sort((a, b) => chromiumRevision(b) - chromiumRevision(a) || b.localeCompare(a));
    } catch {
      continue;
    }
    for (const version of versions) {
      const bases = [
        "chrome-headless-shell-win64/chrome-headless-shell.exe",
        "chrome-headless-shell-linux64/chrome-headless-shell",
        "chrome-headless-shell-mac-arm64/chrome-headless-shell",
        "chrome-win64/chrome.exe",
        "chrome-win/chrome.exe",
        "chrome-linux/chrome",
        "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        "chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium",
        "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
      ];
      for (const base of bases) {
        const candidate = path.join(root, version, base);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

/** The browser to drive, or a clear instruction and exit code 2 when there is none. */
export function findBrowser(label) {
  for (const candidate of [
    process.env.GEOMETRY_BROWSER,
    process.env.CHROME_PATH,
    process.env.BROWSER_PATH,
  ]) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  const detected = playwrightBrowser();
  if (detected && existsSync(detected)) return detected;
  for (const candidate of [
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  console.error(
    `${label}: no Chromium-based browser found.\n` +
      "  Set GEOMETRY_BROWSER=/path/to/chrome (or CHROME_PATH) and re-run."
  );
  process.exit(2);
}

/**
 * Build one harness with its own Vite config and return the built entry page.
 * `here` is the harness directory, as `path.dirname(fileURLToPath(import.meta.url))` gives it.
 */
export function buildHarness({ here, label }) {
  console.log(`${label}: building the harness…`);
  // localTmpEnv: esbuild's temp-file delete fails on Windows in the default temp directory.
  const result = spawnSync(
    process.execPath,
    [path.join(ROOT, "node_modules", "vite", "bin", "vite.js"), "build", "--config", path.join(here, "vite.config.ts")],
    { cwd: ROOT, stdio: "inherit", shell: false, env: localTmpEnv() }
  );
  if (result.error) {
    console.error(`${label}: failed to run vite: ${result.error.message}`);
    process.exit(2);
  }
  if ((result.status ?? 1) !== 0) {
    // Exit 2, not 1: 1 is reserved for "layout assertions failed", so a broken Vite build must
    // report as a harness/setup failure rather than a layout regression.
    console.error(`${label}: build failed (exit ${result.status ?? 1}).`);
    process.exit(2);
  }
  const distIndex = path.join(here, "dist", "index.html");
  if (!existsSync(distIndex)) {
    console.error(`${label}: expected build output at ${distIndex}`);
    process.exit(2);
  }
  return distIndex;
}

/** Wait for the page's own report, or explain what the page did instead and exit 2. */
async function waitForReport({ page, label, timeoutMs }) {
  // Two details matter here.
  //   `state: "attached"`, not the default "visible": the sink is a `<pre id="geometry-result" hidden>`,
  //   so waiting for visibility would time out on a page that reported perfectly well.
  //   `[data-complete="true"]`, not merely non-empty: function-track publishes after every case so a
  //   crash still shows what it reached, and reading the first non-empty value gave 20 of its 241
  //   assertions. The page sets the attribute on its last write.
  const handle = await page
    .waitForSelector('#geometry-result[data-complete="true"]', { state: "attached", timeout: timeoutMs })
    .catch(() => null);
  if (handle) return (await handle.textContent()) ?? "";

  console.error(`${label}: the page did not write #geometry-result within ${timeoutMs} ms.`);
  const readable = await page.textContent("#geometry-report").catch(() => null);
  if (readable) console.error(`  #geometry-report says:\n${readable.slice(0, 4000)}`);
  else console.error("  #geometry-report was empty too, so the page never finished rendering.");
  process.exit(2);
}

export function decodeReport({ encoded, label }) {
  // A page can mark itself complete and still write nothing readable or invalid JSON. Say so plainly
  // rather than letting `JSON.parse` throw, which would exit 1 and read as "the layout is wrong".
  let report;
  try {
    const json = Buffer.from(encoded.trim(), "base64").toString("utf8");
    report = json ? JSON.parse(json) : null;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error(`${label}: failed to decode #geometry-result JSON: ${detail}`);
    process.exit(2);
  }
  if (!report || !Array.isArray(report.checks)) {
    console.error(`${label}: the page marked itself complete but wrote no readable report.`);
    console.error(`  #geometry-result held ${encoded.length} character(s).`);
    process.exit(2);
  }
  return report;
}

/**
 * Render the built page and return the report it measured.
 *
 * `viewport` sets the window the page lays itself out in; some harnesses need a tall one so every
 * case renders. `screenshotPath` saves the render that was measured, which is the only way a CI
 * failure is readable after the fact.
 */
export async function readGeometryReport({
  distIndex,
  label,
  browser,
  viewport,
  screenshotPath = null,
  timeoutMs = DEFAULT_REPORT_TIMEOUT_MS,
  browserArgs = ["--disable-gpu"],
}) {
  console.log(`${label}: rendering in ${path.basename(browser)}…`);
  let instance;
  try {
    const { chromium } = await import("playwright-core");
    instance = await chromium.launch({
      executablePath: browser,
      headless: true,
      // The built page loads its fonts and chunks from file://, which a Chromium default refuses.
      args: ["--allow-file-access-from-files", "--hide-scrollbars", ...browserArgs],
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error(`${label}: failed to launch browser (${browser}): ${detail}`);
    process.exit(2);
  }
  try {
    let page;
    const failures = [];
    try {
      const context = await instance.newContext({ viewport, deviceScaleFactor: 1 });
      page = await context.newPage();
      page.on("pageerror", (error) => failures.push(error.message));
      await page.goto(pathToFileURL(distIndex).href);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.error(`${label}: failed to open ${distIndex}: ${detail}`);
      process.exit(2);
    }
    const encoded = await waitForReport({ page, label, timeoutMs });
    if (screenshotPath) {
      try {
        await page.screenshot({ path: screenshotPath, fullPage: true });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        console.error(`${label}: failed to write screenshot ${screenshotPath}: ${detail}`);
        process.exit(2);
      }
    }
    if (failures.length > 0) console.warn(`${label}: the page logged ${failures.length} error(s): ${failures.join(" | ")}`);
    return decodeReport({ encoded, label });
  } finally {
    await instance.close().catch(() => {});
  }
}

/**
 * Print every check, then exit: 0 when they all passed, 1 when any failed, when the report is shorter
 * than it should be, or when it is empty. A short report means some case never rendered, and without
 * these checks an empty `checks` array reads as a pass that verified nothing. The empty case is
 * checked separately so a caller that omits `expectedAssertions` still cannot pass on nothing.
 *
 * @param {object} options
 * @param {string} options.label how this harness names itself in its output
 * @param {{ checks: Array<{ name: string, pass: boolean, detail: string }> }} options.report
 * @param {number} [options.expectedAssertions] how many checks a complete run produces
 * @param {string[]} [options.notes] extra lines to print after the checks
 */
export function reportAndExit({ label, report, expectedAssertions, notes = [] }) {
  for (const check of report.checks) {
    console.log(`${check.pass ? "PASS" : "FAIL"}  ${check.name} — ${check.detail}`);
  }
  for (const note of notes) console.log(note);

  if (report.checks.length === 0) {
    console.error(`\n${label}: the page reported zero assertions, so nothing was verified.`);
    process.exit(1);
  }

  if (expectedAssertions !== undefined && report.checks.length !== expectedAssertions) {
    console.error(
      `\n${label}: incomplete run — ${report.checks.length} assertions, expected ${expectedAssertions}.` +
        "\n  The harness did not verify everything it claims to; the report above is not a pass."
    );
    process.exit(1);
  }

  const failed = report.checks.filter((check) => !check.pass);
  if (failed.length > 0) {
    console.error(`\n${label}: ${failed.length} of ${report.checks.length} assertions failed.`);
    process.exit(1);
  }
  console.log(`\n${label}: all ${report.checks.length} assertions passed.`);
  process.exit(0);
}

/**
 * Evaluate one geometry harness page inside an already-launched Chromium instance, using an
 * isolated browser context so multiple harnesses share one browser and Vite server without
 * leaking DOM, theme, or focus state. Never calls `process.exit`.
 */
export async function runGeometryPageInBrowser({
  browserInstance,
  url,
  label,
  viewport,
  expectedAssertions,
  screenshotPath = null,
  saveScreenshot = false,
  timeoutMs = DEFAULT_REPORT_TIMEOUT_MS,
  notesForReport = () => [],
}) {
  const failures = [];
  const context = await browserInstance.newContext({ viewport, deviceScaleFactor: 1 });
  let stderr = "";
  let stdout = "";
  const appendError = (line) => {
    stderr += `${line}\n`;
  };
  const trySaveShot = async (page, required) => {
    if (!screenshotPath) return true;
    try {
      await page.screenshot({ path: screenshotPath, fullPage: true });
      return true;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      appendError(`${label}: failed to write screenshot ${screenshotPath}: ${detail}`);
      return !required;
    }
  };

  try {
    const page = await context.newPage();
    page.on("pageerror", (error) => failures.push(error.message));
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      appendError(`${label}: failed to open ${url}: ${detail}`);
      return { code: 2, stdout, stderr, passed: 0, total: expectedAssertions ?? 0 };
    }

    const handle = await page
      .waitForSelector('#geometry-result[data-complete="true"]', { state: "attached", timeout: timeoutMs })
      .catch(() => null);
    if (!handle) {
      appendError(`${label}: the page did not write #geometry-result within ${timeoutMs} ms.`);
      const readable = await page.textContent("#geometry-report").catch(() => null);
      if (readable) appendError(`  #geometry-report says:\n${readable.slice(0, 4000)}`);
      else appendError("  #geometry-report was empty too, so the page never finished rendering.");
      await trySaveShot(page, false);
      return { code: 2, stdout, stderr, passed: 0, total: expectedAssertions ?? 0 };
    }

    const encoded = (await handle.textContent()) ?? "";
    let report;
    try {
      const json = Buffer.from(encoded.trim(), "base64").toString("utf8");
      report = json ? JSON.parse(json) : null;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      appendError(`${label}: failed to decode #geometry-result JSON: ${detail}`);
      await trySaveShot(page, false);
      return { code: 2, stdout, stderr, passed: 0, total: expectedAssertions ?? 0 };
    }
    if (!report || !Array.isArray(report.checks)) {
      appendError(`${label}: the page marked itself complete but wrote no readable report.`);
      appendError(`  #geometry-result held ${encoded.length} character(s).`);
      await trySaveShot(page, false);
      return { code: 2, stdout, stderr, passed: 0, total: expectedAssertions ?? 0 };
    }

    if (failures.length > 0) {
      appendError(`${label}: the page logged ${failures.length} error(s): ${failures.join(" | ")}`);
    }

    const lines = report.checks.map((check) => `${check.pass ? "PASS" : "FAIL"}  ${check.name} — ${check.detail}`);
    const notes = [...notesForReport(report)];
    const failed = report.checks.filter((check) => !check.pass);
    let code = 0;

    if (report.checks.length === 0) {
      appendError(`\n${label}: the page reported zero assertions, so nothing was verified.`);
      code = 1;
    } else if (expectedAssertions !== undefined && report.checks.length !== expectedAssertions) {
      appendError(
        `\n${label}: incomplete run — ${report.checks.length} assertions, expected ${expectedAssertions}.` +
          "\n  The harness did not verify everything it claims to; the report above is not a pass."
      );
      code = 1;
    } else if (failed.length > 0) {
      appendError(`\n${label}: ${failed.length} of ${report.checks.length} assertions failed.`);
      code = 1;
    }

    if (screenshotPath && (saveScreenshot || code !== 0)) {
      const shotOk = await trySaveShot(page, code === 0 && saveScreenshot);
      if (shotOk) {
        notes.push("", `${label}: screenshot → ${screenshotPath}`);
      } else if (code === 0 && saveScreenshot) {
        code = 2;
      }
    }

    stdout = [...lines, ...notes].join("\n") + "\n";
    if (code === 0) {
      stdout += `\n${label}: all ${report.checks.length} assertions passed.\n`;
    }
    return { code, stdout, stderr, passed: report.checks.length - failed.length, total: report.checks.length };
  } finally {
    await context.close().catch(() => {});
  }
}
