/**
 * Tests for the parts of the layout-harness runner that decide pass from fail or setup failure.
 *
 * `npm run verify:geometry` already proves the whole path end to end — it builds four pages, renders
 * them and reads their reports. This file covers the places where the runner can misreport in a way
 * a green run would hide: reading a report that is not a report, calling a run a pass when it
 * verified nothing, exiting 1 (layout failure) instead of 2 (setup failure) on a broken build or
 * unlaunchable browser, or checking for a browser only after building.
 *
 * Nothing here mocks a browser or injects test-only parameters into the runner: the build and
 * launch failure checks invoke real Vite and real `playwright-core`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_REPORT_TIMEOUT_MS,
  buildHarness,
  decodeReport,
  readGeometryReport,
  reportAndExit,
} from "./geometry-harness.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** `process.exit` is how the runner reports; turn it into something a test can read. */
class ExitSignal extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`process.exit(${code})`);
    this.code = code;
  }
}

function exitCodeOf(run: () => unknown): number {
  try {
    run();
  } catch (err) {
    if (err instanceof ExitSignal) return err.code;
    throw err;
  }
  throw new Error("the runner returned instead of exiting");
}

async function asyncExitCodeOf(run: () => Promise<unknown>): Promise<number> {
  try {
    await run();
  } catch (err) {
    if (err instanceof ExitSignal) return err.code;
    throw err;
  }
  throw new Error("the runner returned instead of exiting");
}

const asSink = (value: unknown): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64");
const passing = (count: number) => Array.from({ length: count }, (_, i) => ({ name: `check-${i}`, pass: true, detail: "ok" }));

describe("the layout harness runner", () => {
  let errors: string[];

  beforeEach(() => {
    errors = [];
    vi.spyOn(process, "exit").mockImplementation(((code?: string | number | null) => {
      throw new ExitSignal(typeof code === "number" ? code : Number(code ?? 0));
    }) as never);
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void errors.push(String(args[0])));
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("exposes a 60-second default report timeout", () => {
    expect(DEFAULT_REPORT_TIMEOUT_MS).toBe(60_000);
  });

  describe("reading what the page wrote", () => {
    it("decodes the report a page reports normally", () => {
      const report = decodeReport({ encoded: asSink({ checks: passing(2) }), label: "test" });
      expect(report.checks).toHaveLength(2);
    });

    // Exit 2 throughout, never 1: 1 means "the layout is wrong", and a report the runner cannot read
    // says nothing about the layout. Each of these would otherwise be an unhandled throw.
    it("says so when a page marks itself finished with an empty report", () => {
      expect(exitCodeOf(() => decodeReport({ encoded: "   ", label: "test" }))).toBe(2);
      expect(errors.join(" ")).toContain("wrote no readable report");
    });

    it("says so when the payload is not JSON, rather than throwing", () => {
      const corrupt = Buffer.from("{not-json", "utf8").toString("base64");
      expect(exitCodeOf(() => decodeReport({ encoded: corrupt, label: "test" }))).toBe(2);
      expect(errors.join(" ")).toContain("failed to decode");
    });

    it("says so when the JSON parses but carries no checks", () => {
      expect(exitCodeOf(() => decodeReport({ encoded: asSink({ ok: true }), label: "test" }))).toBe(2);
      expect(errors.join(" ")).toContain("wrote no readable report");
    });
  });

  describe("deciding pass from fail", () => {
    it("refuses to pass an empty report even when no count was declared", () => {
      expect(exitCodeOf(() => reportAndExit({ label: "test", report: { checks: [] } }))).toBe(1);
      expect(errors.join(" ")).toContain("zero assertions");
    });

    it("refuses to pass a report shorter than the count its harness declares", () => {
      expect(exitCodeOf(() => reportAndExit({ label: "test", report: { checks: passing(118) }, expectedAssertions: 124 }))).toBe(1);
      expect(errors.join(" ")).toContain("118 assertions, expected 124");
    });

    it("fails when any single check failed", () => {
      const report = { checks: [...passing(3), { name: "bad", pass: false, detail: "mismatch" }] };
      expect(exitCodeOf(() => reportAndExit({ label: "test", report, expectedAssertions: 4 }))).toBe(1);
      expect(errors.join(" ")).toContain("1 of 4 assertions failed");
    });

    it("passes a complete report with every check passing", () => {
      expect(exitCodeOf(() => reportAndExit({ label: "test", report: { checks: passing(4) }, expectedAssertions: 4 }))).toBe(0);
    });
  });

  describe("building and launching a harness", () => {
    // Real Vite and real playwright-core invocations, not stubs: the point is the exit code on a
    // real setup failure, and a stub would prove only what the stub was told to return.
    it("reports a failed build as a setup failure (exit 2), not as a layout failure (exit 1)", () => {
      const scratchRoot = path.join(REPO_ROOT, "scratch");
      fs.mkdirSync(scratchRoot, { recursive: true });
      const empty = fs.mkdtempSync(path.join(scratchRoot, "geom-"));
      try {
        expect(exitCodeOf(() => buildHarness({ here: empty, label: "test" }))).toBe(2);
      } finally {
        fs.rmSync(empty, { recursive: true, force: true });
      }
    });

    it("reports an unlaunchable browser as a setup failure (exit 2), not an unhandled throw", async () => {
      const nonExecutable = path.join(REPO_ROOT, "package.json");
      const code = await asyncExitCodeOf(() =>
        readGeometryReport({
          distIndex: nonExecutable,
          label: "test",
          browser: nonExecutable,
          viewport: { width: 800, height: 600 },
        }),
      );
      expect(code).toBe(2);
      expect(errors.join(" ")).toContain("failed to launch browser");
    });
  });

  // Every harness must check for a browser before running Vite and declare how many assertions a
  // complete run produces. Without the count a page that reports one check (or zero) reads as a
  // pass; without the ordering a missing browser wastes a full build before exiting 2.
  describe("each harness checks browser order and declares its assertion count", () => {
    it.each([
      ["header-geometry", 124],
      ["function-track-geometry", 241],
      ["landscape-geometry", 38],
      ["report-geometry", 50],
      ["structure-focus", 36],
    ])("%s resolves the browser before building, pins %i assertions, and passes the count", (dir, expected) => {
      const script = fs.readFileSync(path.join(REPO_ROOT, "tools", dir as string, "check.mjs"), "utf8");
      const findMatch = /^const browser = findBrowser\(LABEL\);\r?$/m.exec(script);
      const buildMatch = /^const distIndex = buildHarness\(\{ here, label: LABEL \}\);\r?$/m.exec(script);
      expect(findMatch, "must resolve browser via anchored findBrowser(LABEL)").not.toBeNull();
      expect(buildMatch, "must build via anchored buildHarness(...)").not.toBeNull();
      expect(findMatch!.index).toBeLessThan(buildMatch!.index);
      expect(script).toMatch(new RegExp(`^const EXPECTED_ASSERTIONS = ${expected};\\r?$`, "m"));
      expect(script, "declared but never passed would be worse than not declared").toMatch(
        /^\s+expectedAssertions: EXPECTED_ASSERTIONS,\r?$/m,
      );
    });
  });
});
