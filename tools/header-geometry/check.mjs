#!/usr/bin/env node
/**
 * Variant-header geometry check.
 *
 * Builds tools/header-geometry, renders it in a headless Chromium-based browser, reads the
 * assertions the page computed from live layout, prints them and exits non-zero if any failed.
 *
 * Usage:  npm run test:geometry
 * Env:    GEOMETRY_BROWSER=/path/to/chrome   override browser discovery
 *
 * Why a browser: jsdom has no layout engine, no container-query evaluation and no
 * font metrics, so the header's alignment, clipping, marker/numeral collisions and
 * reflow behaviour cannot be asserted in the vitest suite at all.
 *
 * The render and the read live in ../geometry-harness.mjs, which waits for the page's own report
 * element instead of dumping the DOM once at a fixed time budget (issue #338).
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildHarness,
  findBrowser,
  isCliMain,
  isTruthyEnv,
  readGeometryReport,
  reportAndExit,
  runGeometryPageInBrowser,
} from "../geometry-harness.mjs";

const LABEL = "geometry-check";
const here = path.dirname(fileURLToPath(import.meta.url));
const shot = path.join(here, "header-geometry.png");
/** Must match the total assertions pushed in main.tsx: a shorter report means a case did not run. */
const EXPECTED_ASSERTIONS = 124;
// Pinned, where the old launch took whatever window size the local browser defaulted to. Each case
// sets its own host width, so only the page-level shell check reads this; pinning it makes that
// check mean the same thing on a developer machine and on a CI runner.
const VIEWPORT = { width: 1280, height: 2000 };

/** Run against an existing Chromium browser and Vite dev server (used by scripts/run-geometry.mjs). */
export async function runGeometryCheck({ browserInstance, baseUrl }) {
  const saveShot = isTruthyEnv(process.env.HEADER_SHOT) || isTruthyEnv(process.env.CI);
  return runGeometryPageInBrowser({
    browserInstance,
    url: `${baseUrl}tools/header-geometry/index.html`,
    label: LABEL,
    viewport: VIEWPORT,
    expectedAssertions: EXPECTED_ASSERTIONS,
    screenshotPath: shot,
    saveScreenshot: saveShot,
    notesForReport: (report) => ["", `measured header heights: ${JSON.stringify(report.heights)}`],
  });
}

if (isCliMain(import.meta.url)) {
// Resolve the browser before the Vite build so a missing browser fails immediately with exit 2.
const browser = findBrowser(LABEL);
const distIndex = buildHarness({ here, label: LABEL });
const saveShot = isTruthyEnv(process.env.HEADER_SHOT) || isTruthyEnv(process.env.CI);
const report = await readGeometryReport({
  distIndex,
  label: LABEL,
  browser,
  viewport: VIEWPORT,
  screenshotPath: saveShot ? shot : null,
});

reportAndExit({
  label: LABEL,
  report,
  expectedAssertions: EXPECTED_ASSERTIONS,
  notes: [
    "",
    `measured header heights: ${JSON.stringify(report.heights)}`,
    ...(saveShot ? [`${LABEL}: screenshot → ${shot}`] : []),
  ],
});
}
