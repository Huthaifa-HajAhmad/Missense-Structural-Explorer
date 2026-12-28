#!/usr/bin/env node
/**
 * 3D residue-focus check.
 *
 * Builds tools/structure-focus, renders the real `MolstarViewer` against the real AlphaFold DB model for SOD1 in a
 * headless Chromium with WebGL (SwiftShader), and waits for the page to signal `#geometry-result[data-complete="true"]`
 * over the DevTools protocol via `tools/geometry-harness.mjs` (issue #368). Prints every assertion and exits non-zero
 * if any failed or the run was incomplete.
 *
 * Usage:  npm run test:geometry:focus
 * Env:    GEOMETRY_BROWSER=/path/to/chrome   override browser discovery
 *         FOCUS_SHOT=1                       also write structure-focus.png next to dist/
 *
 * Why a browser: the claim is that companion residues become drawn atoms. jsdom has no WebGL and no Mol* plugin, so
 * the strongest thing it can check is that a prop was passed — which is exactly the failure that went unnoticed.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildHarness, findBrowser, readGeometryReport, reportAndExit } from "../geometry-harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const LABEL = "structure-focus-check";
const shot = path.join(here, "structure-focus.png");
/** Must match what main.tsx records (36 since ESMFold removal): a shorter report means the run did not finish, not that it passed. */
const EXPECTED_ASSERTIONS = 36;
/** Mol* loads the structure, runs DSSP, flights cameras, and switches modes several times. */
const REPORT_TIMEOUT_MS = 240_000;

const browser = findBrowser(LABEL);
const distIndex = buildHarness({ here, label: LABEL });
const screenshotPath = process.env.FOCUS_SHOT ? shot : null;
const report = await readGeometryReport({
  distIndex,
  label: LABEL,
  browser,
  viewport: { width: 1500, height: 1000 },
  screenshotPath,
  timeoutMs: REPORT_TIMEOUT_MS,
  // SwiftShader keeps WebGL2 available on headless runners without a physical GPU.
  browserArgs: ["--enable-unsafe-swiftshader"],
});

reportAndExit({
  label: LABEL,
  report,
  expectedAssertions: EXPECTED_ASSERTIONS,
  notes: screenshotPath ? [`\n${LABEL}: screenshot → ${screenshotPath}`] : [],
});
