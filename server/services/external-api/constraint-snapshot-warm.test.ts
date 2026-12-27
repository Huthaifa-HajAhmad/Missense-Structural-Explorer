import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getConstraintIndex, warmConstraintIndex } from "./constraint-snapshot.ts";

/**
 * The gnomAD constraint snapshot must be loaded BEFORE the server accepts traffic, and a bad snapshot
 * must not stop the server starting.
 *
 * `getConstraintIndex` reads the file, checksums it, gunzips it and parses ~126,000 rows, all
 * synchronously. Measured on 2026-12-27: 281 ms and 91 MB of heap growth, during which the event loop
 * runs NOTHING — a 10 ms timer ticking beside it recorded eight normal ticks and then one 287 ms gap.
 * Node runs JavaScript on one thread, so for that time the process answers no request, no health check
 * and no stream heartbeat.
 *
 * Loaded lazily, that cost fell on the FIRST variant analysis after every restart or deploy, and every
 * other request in flight was stalled behind it. Nothing about the snapshot needs a request: it ships
 * with the server. `server.ts` therefore warms it before `app.listen`. The two warm-ups next to it
 * there are not comparable — `warmServerTools` runs in the background and `warmAtlasGrpcChannel` runs
 * inside the `app.listen` callback, after the server is already listening. This is the only one that
 * blocks startup, which is also why it must never throw.
 */
describe("the constraint snapshot is warmed off the request path", () => {
  it("serves the request path from the same index the warm-up built", () => {
    warmConstraintIndex();
    const first = getConstraintIndex();
    // Object identity, not timing: the request path reads the warm-up's own index rather than
    // building a second one.
    expect(getConstraintIndex()).toBe(first);
    expect(warmConstraintIndex()).toBeUndefined();
    expect(getConstraintIndex()).toBe(first);
  });

  it("does the loading itself, so the first request after it pays nothing", async () => {
    // A FRESH module, because the tests around this one leave the index built: on the live server the
    // warm-up is the first caller of all. Timing is the only way to tell a real warm-up from a no-op
    // that leaves the work for whoever asks next, and the two are 281 ms apart, so the margin is wide.
    vi.resetModules();
    const fresh = await import("./constraint-snapshot.ts");
    fresh.warmConstraintIndex();
    const startedAt = performance.now();
    const index = fresh.getConstraintIndex();
    const elapsed = performance.now() - startedAt;
    expect(elapsed, "the snapshot was already in memory, not read here").toBeLessThan(50);
    // The parse is the expensive part; a near-empty snapshot would make the measurement meaningless
    // and would hide the stall coming back.
    expect(index.snapshot.rows.length).toBeGreaterThan(50_000);
    expect(index.genes.size).toBeGreaterThan(10_000);
  });

  it("is warmed by the server before it starts listening", () => {
    // A source-level check because the bootstrap has no seam: the regression this guards against is
    // someone removing the warm-up, after which the stall returns silently and only in production.
    //
    // The whole line is matched, anchored to the start of a line, NOT just the call text. Searching
    // for "warmConstraintIndex(" also matches `// warmConstraintIndex();`, an `if` that is never
    // true, and `setTimeout(() => warmConstraintIndex(), 60_000)` — all three leave the stall in place
    // and a reviewer proved all three passed the earlier version of this check.
    const bootstrap = readFileSync(resolve("server.ts"), "utf8");
    const warmAt = bootstrap.search(/^ {2}warmConstraintIndex\(\);\r?$/m);
    const listenAt = bootstrap.indexOf("app.listen(");
    expect(warmAt, "server.ts calls warmConstraintIndex() as a plain statement").toBeGreaterThan(-1);
    expect(listenAt, "server.ts starts listening").toBeGreaterThan(-1);
    expect(warmAt, "and it warms it BEFORE the first request can arrive").toBeLessThan(listenAt);
  });

  it("logs and keeps going when the snapshot cannot be read, so one bad file does not stop the app", async () => {
    // The request path turns a missing or corrupt snapshot into unavailable constraint evidence and
    // keeps the rest of the analysis working (`core-data-fetcher.ts`, `regional-constraint.ts`), which
    // is what `doc/GNOMAD_CONSTRAINT.md` promises. A throw from the warm-up would instead reach
    // `startServer().catch` and `process.exit(1)`, taking every other feature down with it.
    vi.resetModules();
    vi.doMock("node:fs", async (importOriginal) => {
      const real = await importOriginal<typeof import("node:fs")>();
      return { ...real, readFileSync: () => { throw new Error("ENOENT: the snapshot is not there"); } };
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const broken = await import("./constraint-snapshot.ts");
      expect(() => broken.warmConstraintIndex()).not.toThrow();
      expect(logged, "the failure is reported, not hidden").toHaveBeenCalled();
      // The request path still throws, which is what the two callers already catch and report.
      expect(() => broken.getConstraintIndex()).toThrow(/snapshot is not there/);
    } finally {
      logged.mockRestore();
      vi.doUnmock("node:fs");
      vi.resetModules();
    }
  });
});
