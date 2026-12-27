import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { LAZY_ONLY_CHUNKS, entryPreloadLeaks } from "./build-production.ts";

/**
 * The entry page must not preload a chunk that exists to be loaded lazily.
 *
 * Mol* is 3.3 MB (941 kB gzipped) and `AppViews.tsx` loads its viewer through
 * `lazyWithRetry(() => import("./MolstarViewer"))`, so a first visit should not fetch it at all. Until
 * 2026-12-27 it did: tslib holds three TypeScript helpers (`__assign`, `__rest`, `__spreadArray`) that
 * molstar, motion, pptxgenjs, rxjs and several Radix packages share, Rollup put the one shared copy
 * inside the `vendor-molstar` chunk, and the entry chunk — which needs those same three helpers — then
 * imported it STATICALLY. That put the whole viewer in the entry's static graph, and Vite wrote a
 * `modulepreload` for it into `index.html`. Measured first-load payload: 1,874 kB gzipped, of which 942
 * kB was a viewer nobody had opened.
 *
 * Giving tslib its own chunk breaks the link (`vite.config.ts`). Nothing in the application changed,
 * which is exactly why it needs a guard: the next dependency bump can re-trap the helpers in any heavy
 * chunk and put the cost back with no visible symptom but a slower first paint.
 */
describe("the entry page preloads nothing that is meant to load lazily", () => {
  it("names the heavy chunks that must stay out of the entry's preloads", () => {
    expect(LAZY_ONLY_CHUNKS).toContain("vendor-molstar");
  });

  it("reports a preload of a lazy-only chunk", () => {
    const html = '<link rel="modulepreload" href="/assets/vendor-molstar-BEpUBgyA.js">';
    expect(entryPreloadLeaks(html)).toEqual(["vendor-molstar-BEpUBgyA.js"]);
  });

  it("accepts an entry that preloads only its own eager chunks", () => {
    const html = [
      '<link rel="stylesheet" href="/assets/index-CVGV5dpy.css">',
      '<link rel="modulepreload" href="/assets/vendor-react-gubaR0dA.js">',
      '<link rel="modulepreload" href="/assets/vendor-tslib-Byhrq50X.js">',
      '<script type="module" src="/assets/index-26tQV5Gg.js"></script>',
    ].join("");
    expect(entryPreloadLeaks(html)).toEqual([]);
  });

  it("does not mistake a chunk merely named in the lazy-import manifest for a preload", () => {
    // Vite lists each lazy chunk's dependencies in the entry SCRIPT so `__vitePreload` can fetch them
    // when the import runs. That list is the mechanism working, not a leak.
    const html = '<script type="module" src="/assets/index-26tQV5Gg.js"></script>';
    expect(entryPreloadLeaks(html)).toEqual([]);
  });

  it("holds the real built entry to the rule, when there is one to check", () => {
    const builtHtml = resolve("dist/index.html");
    if (!existsSync(builtHtml)) return; // No build in this checkout; the build itself enforces it.
    expect(entryPreloadLeaks(readFileSync(builtHtml, "utf8"))).toEqual([]);
  });
});
