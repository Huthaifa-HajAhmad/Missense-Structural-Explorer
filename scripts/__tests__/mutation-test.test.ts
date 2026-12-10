import { describe, expect, it } from "vitest";
import {
  collectAstMutants,
  discoverTestsFromCodeMap,
  parseMutationCliArgs,
} from "../mutation-test.ts";

describe("In-memory AST mutation runner primitives & CLI validation", () => {
  it("mutates runtime comparisons, logical operators, and booleans while skipping TS types and console calls", () => {
    const sample = [
      "export interface Bound<T extends Record<string, boolean>> { ok: boolean; }",
      "export function check(x: number, flag = true): boolean {",
      '  console.warn("log " + x, !flag);',
      '  const label = "prefix-" + String(x);',
      "  if (x >= 10 && !flag) return false;",
      "  return label.length > 0;",
      "}",
    ].join("\n");

    const mutants = collectAstMutants("src/shared/synthetic.ts", sample);
    expect(mutants.length).toBeGreaterThan(0);

    // Must never mutate line 1 (TS interface), line 3 (console.warn), or line 4 (string concatenation '+').
    expect(mutants.some((m) => m.line === 1)).toBe(false);
    expect(mutants.some((m) => m.line === 3)).toBe(false);
    expect(mutants.some((m) => m.line === 4)).toBe(false);

    // Must generate boundary/logical/boolean mutants on lines 2, 5, and 6.
    expect(mutants.some((m) => m.line === 2 && m.original === "true" && m.replacement === "false")).toBe(true);
    expect(mutants.some((m) => m.line === 5 && m.original === ">=" && m.replacement === ">")).toBe(true);
    expect(mutants.some((m) => m.line === 5 && m.original === "&&" && m.replacement === "||")).toBe(true);
    expect(mutants.some((m) => m.line === 5 && m.kind === "UnaryNegation")).toBe(true);
    expect(mutants.some((m) => m.line === 5 && m.original === "false" && m.replacement === "true")).toBe(true);

    // Line-range filter restricts mutants cleanly and produces a non-empty subset.
    const line6Only = collectAstMutants("src/shared/synthetic.ts", sample, [6, 6]);
    expect(line6Only.length).toBeGreaterThan(0);
    expect(line6Only.every((m) => m.line === 6)).toBe(true);
  });

  it("parses flag-before-file CLI arguments and rejects malformed --lines or --threshold inputs", () => {
    const parsed = parseMutationCliArgs([
      "--lines",
      "15-99",
      "--threshold",
      "85.5",
      "server/utils/concurrency.ts",
      "--json",
    ]);
    expect(parsed).toEqual({
      fileArg: "server/utils/concurrency.ts",
      lineRange: [15, 99],
      testsOverride: null,
      threshold: 85.5,
      asJson: true,
    });

    expect(() => parseMutationCliArgs(["src/a.ts", "--lines", "99-15"])).toThrow(/Invalid --lines/);
    expect(() => parseMutationCliArgs(["src/a.ts", "--lines", "abc"])).toThrow(/Invalid --lines/);
    expect(() => parseMutationCliArgs(["src/a.ts", "--threshold", "abc"])).toThrow(/Invalid --threshold/);
    expect(() => parseMutationCliArgs(["src/a.ts", "--threshold", "120"])).toThrow(/Invalid --threshold/);
    expect(() => parseMutationCliArgs(["--lines", "1-10"])).toThrow(/Usage:/);
  });

  it("discovers direct and barrel test suites from doc/code-map CSV tables", () => {
    const tests = discoverTestsFromCodeMap("src/shared/acmgClassifier.ts");
    expect(tests).toContain("src/shared/__tests__/acmgClassifier.test.ts");
  });
});
