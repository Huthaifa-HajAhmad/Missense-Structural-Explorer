#!/usr/bin/env node
/**
 * Functional domains schematic geometry check.
 *
 * Builds tools/function-track-geometry, renders it in a headless Chromium-based browser, reads the
 * assertions the page computed from live SVG geometry, prints them and exits non-zero if any failed.
 *
 * Usage:  npm run test:function-track
 * Env:    GEOMETRY_BROWSER=/path/to/chrome   override browser discovery
 *         TRACK_SHOT=1                       also write function-track.png next to dist/
 *         TRACK_H=<pixels>                   override the viewport height
 *
 * Why a browser: getBBox(), computed colours and outline styles, and :focus-visible are all
 * live-layout facts. jsdom answers none of them.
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

const LABEL = "function-track-check";
const here = path.dirname(fileURLToPath(import.meta.url));
const shot = path.join(here, "function-track.png");
/** Must match expectedCheckCount() in main.tsx: a shorter report means the run did not complete. */
const EXPECTED_ASSERTIONS = 241;
// The width the cases are drawn against. The height no longer needs a screenshot-only bump: the
// saved render is `fullPage`, so it captures every case whatever the viewport height is.
const viewport = () => ({ width: 1060, height: Number(process.env.TRACK_H) || 3000 });

/** Run against an existing Chromium browser and Vite dev server (used by scripts/run-geometry.mjs). */
export async function runGeometryCheck({ browserInstance, baseUrl }) {
  const saveShot = isTruthyEnv(process.env.TRACK_SHOT) || isTruthyEnv(process.env.CI);
  return runGeometryPageInBrowser({
    browserInstance,
    url: `${baseUrl}tools/function-track-geometry/index.html`,
    label: LABEL,
    viewport: viewport(),
    expectedAssertions: EXPECTED_ASSERTIONS,
    screenshotPath: shot,
    saveScreenshot: saveShot,
  });
}

if (isCliMain(import.meta.url)) {
// Resolve the browser before the Vite build so a missing browser fails immediately with exit 2.
const browser = findBrowser(LABEL);
const distIndex = buildHarness({ here, label: LABEL });
const saveShot = isTruthyEnv(process.env.TRACK_SHOT);
const report = await readGeometryReport({
  distIndex,
  label: LABEL,
  browser,
  viewport: viewport(),
  screenshotPath: saveShot ? shot : null,
});

reportAndExit({
  label: LABEL,
  report,
  expectedAssertions: EXPECTED_ASSERTIONS,
  notes: saveShot ? ["", `${LABEL}: screenshot → ${shot}`] : [],
});
}
