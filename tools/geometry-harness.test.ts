/**
 * Tests for the parts of the layout-harness runner that decide pass from fail.
 *
 * `npm run verify:geometry` already proves the whole path end to end — it builds four pages, renders
 * them and reads their reports — so this file does not re-test launching a browser. It covers the two
 * places where the runner can be wrong in a way a green run would hide: reading a report that is not
 * a report, and calling a run a pass when it verified nothing. Issue #338 produced both.
 *
 * Nothing here mocks a browser. A test that asserts a stubbed `chromium.launch` was called verifies
 * the stub, and buying that coverage would mean adding parameters to the runner that exist only for
 * tests.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildHarness, decodeReport, reportAndExit } from "./geometry-harness.mjs";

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

  describe("building a harness", () => {
    // A real Vite run against a directory with no config, not a stubbed one: the point of the test is
    // the exit code, and a stub would prove only that the stub returned what it was told to.
    it("reports a failed build as a setup failure (exit 2), not as a layout failure (exit 1)", () => {
      const empty = fs.mkdtempSync(path.join(REPO_ROOT, "scratch-geometry-"));
      try {
        expect(exitCodeOf(() => buildHarness({ here: empty, label: "test" }))).toBe(2);
      } finally {
        fs.rmSync(empty, { recursive: true, force: true });
      }
    });
  });

  // Every harness must declare how many assertions a complete run produces. Without it a page that
  // reports one check reads as a pass, which is how #338's partial read nearly went unnoticed: the
  // header harness declared no count, so a report with none at all exited 0.
  describe("each harness declares its assertion count", () => {
    it.each([
      ["header-geometry", 124],
      ["function-track-geometry", 241],
      ["landscape-geometry", 38],
      ["report-geometry", 50],
    ])("%s pins %i assertions and hands the count to the runner", (dir, expected) => {
      const script = fs.readFileSync(path.join(REPO_ROOT, "tools", dir as string, "check.mjs"), "utf8");
      expect(script).toMatch(new RegExp(`^const EXPECTED_ASSERTIONS = ${expected};\\r?$`, "m"));
      expect(script, "declared but never passed would be worse than not declared").toMatch(
        /^\s+expectedAssertions: EXPECTED_ASSERTIONS,\r?$/m,
      );
    });
  });
});
