import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LAZY_ONLY_CHUNKS, entryPreloadLeaks, assertEntryPreloadsNothingLazy } from "./build-production.ts";

/**
 * The entry page must not preload a chunk that exists to be loaded lazily.
 *
 * The Mol* chunk is 3.34 MB raw / 938 kB gzipped, and `AppViews.tsx` loads its viewer through
 * `lazyWithRetry(() => import("./MolstarViewer"))`, so a first visit should not fetch it at all. Until
 * 2026-12-27 it did. `rxjs`, which Mol* depends on, and Radix's `react-remove-scroll` and `use-sidecar`,
 * which the eagerly loaded app shell depends on, all import tslib. Rollup put the one shared copy of
 * tslib inside the `vendor-molstar` chunk (molstar is forced into a named chunk by `manualChunks`), and
 * the entry chunk — which needs `__assign`, `__rest` and `__spreadArray` from it — then imported that
 * chunk STATICALLY. That put the whole viewer in the entry's static graph, and Vite wrote a
 * `modulepreload` for it into `index.html`. Measured first-load payload: 1,869.6 kB gzipped, of which
 * 940.5 kB was a viewer nobody had opened.
 *
 * Giving tslib its own chunk breaks the link (`vite.config.ts`). Nothing in the application changed,
 * which is exactly why it needs a guard: the next dependency bump can re-trap the helpers in any heavy
 * chunk and put the cost back with no visible symptom but a slower first paint.
 *
 * Sizes here are gzip -9 and bytes / 1000, the decimal unit Vite prints.
 */
describe("the entry page preloads nothing that is meant to load lazily", () => {
  it("names the heavy chunks that must stay out of the entry's preloads", () => {
    expect(LAZY_ONLY_CHUNKS).toContain("vendor-molstar");
    // pptxgenjs is ~1 MB and only reached through `await import(...)` in the report exporters.
    expect(LAZY_ONLY_CHUNKS).toContain("pptxgen");
  });

  it("reports a lazy-only chunk the page preloads", () => {
    const html = '<link rel="modulepreload" href="/assets/vendor-molstar-BEpUBgyA.js">';
    expect(entryPreloadLeaks(html)).toEqual(["vendor-molstar-BEpUBgyA.js"]);
  });

  it("reports a lazy-only chunk the page loads as a script, not only one it preloads", () => {
    const html = '<script type="module" src="/assets/pptxgen.es-hVJxfKNU.js"></script>';
    expect(entryPreloadLeaks(html)).toEqual(["pptxgen.es-hVJxfKNU.js"]);
  });

  it("accepts an entry that fetches only its own eager chunks", () => {
    const html = [
      '<link rel="stylesheet" href="/assets/index-CVGV5dpy.css">',
      '<link rel="modulepreload" href="/assets/vendor-react-gubaR0dA.js">',
      '<link rel="modulepreload" href="/assets/vendor-tslib-Byhrq50X.js">',
      '<script type="module" src="/assets/index-26tQV5Gg.js"></script>',
    ].join("");
    expect(entryPreloadLeaks(html)).toEqual([]);
  });

  it("does not mistake a chunk merely NAMED in the lazy-import manifest for one the page fetches", () => {
    // Vite lists each lazy chunk's dependencies so `__vite__mapDeps` can fetch them when the dynamic
    // import runs. That list is the mechanism working, not a leak, so a name that appears anywhere
    // other than an href or a src must not count. Matching `assets/<name>` anywhere in the page
    // instead of only in those two attributes passed every other test in this file.
    const html = [
      '<script>const __vite__mapDeps=["assets/vendor-molstar-BEpUBgyA.js","assets/pptxgen.es-hVJxfKNU.js"]</script>',
      '<script type="module" src="/assets/index-26tQV5Gg.js"></script>',
    ].join("");
    expect(entryPreloadLeaks(html)).toEqual([]);
  });
});

/**
 * The build gate itself, on a throwaway `dist` directory.
 *
 * The earlier version of this file checked the repository's real `dist/index.html` instead. That was
 * two bugs: with no build in the checkout it asserted nothing, and with a build made BEFORE the fix it
 * failed even though the source was correct, so anyone pulling the branch saw a red suite until they
 * rebuilt. A directory built here proves the same rule and depends on nothing outside the test.
 */
describe("the production build refuses to ship an entry page that fetches a lazy chunk", () => {
  const withDist = (entryHtml: string, assets: string[], run: (dir: string) => void): void => {
    const dir = mkdtempSync(join(tmpdir(), "entry-preload-"));
    try {
      mkdirSync(join(dir, "assets"));
      for (const name of assets) writeFileSync(join(dir, "assets", name), "// built\n", "utf8");
      writeFileSync(join(dir, "index.html"), entryHtml, "utf8");
      run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const BOTH_CHUNKS = ["vendor-molstar-BEpUBgyA.js", "pptxgen.es-hVJxfKNU.js"];

  it("throws, naming the chunk and where to fix it", () => {
    withDist(
      '<link rel="modulepreload" href="/assets/vendor-molstar-BEpUBgyA.js">',
      BOTH_CHUNKS,
      (dir) => expect(() => assertEntryPreloadsNothingLazy(dir)).toThrow(/vendor-molstar-BEpUBgyA\.js.*manualChunks/s),
    );
  });

  it("passes an entry page that fetches none of them", () => {
    withDist(
      '<script type="module" src="/assets/index-26tQV5Gg.js"></script>',
      [...BOTH_CHUNKS, "index-26tQV5Gg.js"],
      (dir) => expect(() => assertEntryPreloadsNothingLazy(dir)).not.toThrow(),
    );
  });

  it("throws when a watched chunk name no longer exists in the build", () => {
    // Renaming a chunk in `manualChunks` would otherwise leave this guard matching nothing and
    // passing every build, which is the quiet way a guard stops guarding.
    withDist(
      '<script type="module" src="/assets/index-26tQV5Gg.js"></script>',
      ["index-26tQV5Gg.js", "pptxgen.es-hVJxfKNU.js"],
      (dir) => expect(() => assertEntryPreloadsNothingLazy(dir)).toThrow(/emits no chunk named vendor-molstar/),
    );
  });

  it("throws when the build wrote no entry page at all", () => {
    const dir = mkdtempSync(join(tmpdir(), "entry-preload-"));
    try {
      expect(() => assertEntryPreloadsNothingLazy(dir)).toThrow(/dist\/index\.html was not written/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is run by the production build, after the client bundle exists", () => {
    // A source-level check: deleting the call leaves every assertion above passing, because they all
    // test the function rather than the build that is supposed to invoke it.
    const build = readFileSync(new URL("./build-production.ts", import.meta.url), "utf8");
    const calledAt = build.search(/^ {2}assertEntryPreloadsNothingLazy\(distDir\);\r?$/m);
    expect(calledAt, "runProductionBuild calls the gate as a plain statement").toBeGreaterThan(-1);
    expect(calledAt, "and only once the Vite build has written index.html").toBeGreaterThan(build.indexOf("runViteClientBuild(rootDir, verbose)"));
  });
});
