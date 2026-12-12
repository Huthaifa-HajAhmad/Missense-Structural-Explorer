import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { LintWorkerTask, WorkerGateResult } from "../lint-worker.ts";
import {
  LINT_GATE_MODULES,
  LINT_GATE_SCRIPTS,
  parseCliGateArgs,
  REPO_ROOT,
  runAllLintGates,
} from "../run-lint.ts";

describe("Parallel static lint runner (scripts/run-lint.ts)", () => {
  it("declares all 8 npm-script gates and 2 direct module gates", () => {
    expect(LINT_GATE_SCRIPTS).toEqual([
      "format:check",
      "lint:boundaries",
      "lint:conventions",
      "lint:exports",
      "lint:reproducibility",
      "map:check",
      "lint:rules",
      "typecheck",
    ]);
    expect(LINT_GATE_MODULES).toEqual([
      "scripts/check-focus-indicators.mjs",
      "scripts/check-verify-parity.ts",
    ]);
  });

  it("derives lint:rules and typecheck CLI arguments directly from package.json and rejects chained scripts", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(parseCliGateArgs(pkg.scripts["lint:rules"], "oxlint")).toEqual(["--type-aware"]);
    expect(parseCliGateArgs(pkg.scripts.typecheck, "tsc")).toEqual(["--noEmit"]);

    expect(() => parseCliGateArgs("oxlint --type-aware && echo hi", "oxlint")).toThrow(/chained/i);
    expect(() => parseCliGateArgs("eslint .", "oxlint")).toThrow(/start with "oxlint"/i);
    expect(() => parseCliGateArgs(undefined, "tsc")).toThrow(/missing/i);
  });

  it("waits for all gates via Promise.allSettled, preserves order, and forwards package.json args", async () => {
    const seenArgs: { oxlint?: string[]; tsc?: string[] } = {};
    const settledOrder: string[] = [];

    const summary = await runAllLintGates({
      rootDir: REPO_ROOT,
      customRunners: {
        runWorkerTask: async (task: LintWorkerTask): Promise<WorkerGateResult[]> => {
          if (task === "exports") return [{ gate: "exports", label: "lint:exports", ok: true, elapsedMs: 5, issues: [] }];
          if (task === "boundaries") {
            return [{ gate: "boundaries", label: "lint:boundaries", ok: true, elapsedMs: 5, issues: [] }];
          }
          if (task === "code-map") {
            await new Promise((r) => setTimeout(r, 20));
            settledOrder.push("code-map");
            return [{ gate: "code-map", label: "map:check", ok: true, elapsedMs: 20, issues: [] }];
          }
          return [
            { gate: "format", label: "format:check", ok: true, elapsedMs: 5, issues: [] },
            { gate: "conventions", label: "lint:conventions", ok: true, elapsedMs: 5, issues: [] },
            { gate: "focus", label: "focus-indicators", ok: true, elapsedMs: 5, issues: [] },
            { gate: "parity", label: "verify-parity", ok: true, elapsedMs: 5, issues: [] },
            { gate: "reproducibility", label: "lint:reproducibility", ok: true, elapsedMs: 5, issues: [] },
          ];
        },
        runOxlint: async (args) => {
          seenArgs.oxlint = args;
          throw new Error("simulated oxlint crash");
        },
        runTypecheck: async (args) => {
          seenArgs.tsc = args;
          await new Promise((r) => setTimeout(r, 25));
          settledOrder.push("typecheck");
          return { gate: "typecheck", label: "typecheck", ok: true, elapsedMs: 25, issues: [] };
        },
      },
    });

    expect(seenArgs.oxlint).toEqual(["--type-aware"]);
    expect(seenArgs.tsc).toEqual(["--noEmit"]);
    // Slower sibling gates still settled even though oxlint rejected immediately.
    expect(settledOrder).toEqual(["code-map", "typecheck"]);
    expect(summary.ok).toBe(false);
    expect(summary.results).toHaveLength(10);
    expect(summary.results.map((r) => r.gate)).toEqual([
      "format",
      "boundaries",
      "focus",
      "conventions",
      "exports",
      "parity",
      "reproducibility",
      "code-map",
      "oxlint",
      "typecheck",
    ]);
    const oxlint = summary.results.find((r) => r.gate === "oxlint");
    expect(oxlint?.ok).toBe(false);
    expect(oxlint?.issues).toEqual(["simulated oxlint crash"]);
  });

  it("synthesizes a failed gate result if a worker task throws so summary.ok becomes false", async () => {
    const summary = await runAllLintGates({
      rootDir: REPO_ROOT,
      customRunners: {
        runWorkerTask: async (task) => {
          if (task === "boundaries") throw new Error("worker crash");
          if (task === "exports") return [{ gate: "exports", label: "lint:exports", ok: true, elapsedMs: 1, issues: [] }];
          if (task === "code-map") return [{ gate: "code-map", label: "map:check", ok: true, elapsedMs: 1, issues: [] }];
          return [
            { gate: "format", label: "format:check", ok: true, elapsedMs: 1, issues: [] },
            { gate: "conventions", label: "lint:conventions", ok: true, elapsedMs: 1, issues: [] },
            { gate: "focus", label: "focus-indicators", ok: true, elapsedMs: 1, issues: [] },
            { gate: "parity", label: "verify-parity", ok: true, elapsedMs: 1, issues: [] },
            { gate: "reproducibility", label: "lint:reproducibility", ok: true, elapsedMs: 1, issues: [] },
          ];
        },
        runOxlint: async () => ({ gate: "oxlint", label: "lint:rules", ok: true, elapsedMs: 1, issues: [] }),
        runTypecheck: async () => ({ gate: "typecheck", label: "typecheck", ok: true, elapsedMs: 1, issues: [] }),
      },
    });

    expect(summary.ok).toBe(false);
    const boundaries = summary.results.find((r) => r.gate === "boundaries");
    expect(boundaries?.ok).toBe(false);
    expect(boundaries?.issues).toEqual(["worker crash"]);
  });
});
