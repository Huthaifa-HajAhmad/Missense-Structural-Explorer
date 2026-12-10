import { readdirSync, readFileSync } from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../scripts/check-boundaries.ts";
import { parseTsModule, walkAst } from "../../scripts/lib/ast.ts";

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(fullPath));
    } else if (entry.name.endsWith(".ts")) {
      out.push(fullPath);
    }
  }
  return out;
}

function findBareExpectCalls(filePath: string): Array<{ line: number; text: string }> {
  const sourceText = readFileSync(filePath, "utf8");
  const { program, lineOf } = parseTsModule(filePath, sourceText);
  const lines = sourceText.split(/\r?\n/);
  const violations: Array<{ line: number; text: string }> = [];

  walkAst(program, (node, parent) => {
    const n = node as unknown as Record<string, any>;
    const p = parent as unknown as Record<string, any> | null;
    if (
      n.type === "CallExpression" &&
      n.callee?.type === "Identifier" &&
      n.callee.name === "expect"
    ) {
      // Every expect(...) call must chain a matcher (`.toBe(...)`, `.not.toBeVisible()`, etc.).
      const chained = p?.type === "MemberExpression" && p.object === n;
      if (!chained) {
        const line = lineOf(n.start);
        violations.push({ line, text: (lines[line - 1] ?? "").trim() });
      }
    }
  });

  return violations;
}

describe("e2e assertion guards", () => {
  it("chains a matcher onto every expect(...) call in tests/", () => {
    const testsDir = path.join(REPO_ROOT, "tests");
    const files = collectTsFiles(testsDir);
    expect(files.length).toBeGreaterThan(0);

    const bare: string[] = [];
    for (const file of files) {
      const rel = path.relative(REPO_ROOT, file).replace(/\\/g, "/");
      for (const hit of findBareExpectCalls(file)) {
        bare.push(`${rel}:${hit.line}: ${hit.text}`);
      }
    }

    expect(bare).toEqual([]);
  });
});
