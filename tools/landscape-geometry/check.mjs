#!/usr/bin/env node
/**
 * Landscape tab geometry check.
 *
 * Builds tools/landscape-geometry, renders it in a headless Chromium-based browser, reads the
 * assertions the page computed from live layout and CSS geometry, prints them and exits non-zero
 * if any failed.
 *
 * Usage:  npm run test:geometry:landscape
 * Env:    GEOMETRY_BROWSER=/path/to/chrome   override browser discovery
 *         LAND_SHOT=1                        also write landscape-geometry.png next to dist/
 *
 * Why a browser: chip collisions, DOM order (verdict before evidence), hit-target sizes,
 * computed contrast and one-tab-stop grids are all live-layout facts. jsdom answers none of them.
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

const LABEL = "landscape-geometry-check";
const here = path.dirname(fileURLToPath(import.meta.url));
const shot = path.join(here, "landscape-geometry.png");
/** Must match the expected count in main.tsx: a shorter report means the run did not complete. */
const EXPECTED_ASSERTIONS = 38;
const VIEWPORT = { width: 1500, height: 3400 };

/** Run against an existing Chromium browser and Vite dev server (used by scripts/run-geometry.mjs). */
export async function runGeometryCheck({ browserInstance, baseUrl }) {
  const saveShot = isTruthyEnv(process.env.LAND_SHOT) || isTruthyEnv(process.env.CI);
  return runGeometryPageInBrowser({
    browserInstance,
    url: `${baseUrl}tools/landscape-geometry/index.html`,
    label: LABEL,
    viewport: VIEWPORT,
    expectedAssertions: EXPECTED_ASSERTIONS,
    screenshotPath: shot,
    saveScreenshot: saveShot,
  });
}

if (isCliMain(import.meta.url)) {
// Resolve the browser before the Vite build so a missing browser fails immediately with exit 2.
const browser = findBrowser(LABEL);
const distIndex = buildHarness({ here, label: LABEL });
const saveShot = isTruthyEnv(process.env.LAND_SHOT);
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
  notes: saveShot ? ["", `${LABEL}: screenshot → ${shot}`] : [],
});
}
