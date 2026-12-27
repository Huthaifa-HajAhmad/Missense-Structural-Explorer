#!/usr/bin/env node
/**
 * Report tab geometry check.
 *
 * Builds tools/report-geometry, renders it in a headless Chromium-based browser, reads the
 * assertions the page computed from live layout and CSS geometry, prints them and exits non-zero
 * if any failed.
 *
 * Usage:  npm run test:geometry:report
 * Env:    GEOMETRY_BROWSER=/path/to/chrome   override browser discovery
 *         REPORT_SHOT=1                      also write report-geometry.png next to dist/
 *
 * Why a browser: a card title sharing a left edge with its body, a sticky export bar with nothing
 * scrolling above it, criterion codes on one line and container-query layouts are live-layout facts.
 * jsdom answers none of them.
 *
 * The render and the read live in ../geometry-harness.mjs, which waits for the page's own report
 * element instead of dumping the DOM once at a fixed time budget (issue #338).
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildHarness, findBrowser, readGeometryReport, reportAndExit } from "../geometry-harness.mjs";

const LABEL = "report-geometry-check";
const here = path.dirname(fileURLToPath(import.meta.url));
const shot = path.join(here, "report-geometry.png");
/** Must match the expected count in main.tsx: a shorter report means the run did not complete. */
const EXPECTED_ASSERTIONS = 50;

// Resolve the browser before the Vite build so a missing browser fails immediately with exit 2.
const browser = findBrowser(LABEL);
const distIndex = buildHarness({ here, label: LABEL });
const report = await readGeometryReport({
  distIndex,
  label: LABEL,
  browser,
  viewport: { width: 1500, height: 3400 },
  screenshotPath: process.env.REPORT_SHOT ? shot : null,
});

reportAndExit({
  label: LABEL,
  report,
  expectedAssertions: EXPECTED_ASSERTIONS,
  notes: process.env.REPORT_SHOT ? ["", `${LABEL}: screenshot → ${shot}`] : [],
});
