import { readdirSync, readFileSync } from "fs";
import path from "path";
import { visitorKeys, type Node } from "oxc-parser";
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

function extractTagsFromOptionsArg(arg: any): string[] {
  if (!arg || arg.type !== "ObjectExpression") return [];
  const tags: string[] = [];
  for (const prop of arg.properties ?? []) {
    if (prop.type !== "Property") continue;
    const keyName =
      prop.key?.type === "Identifier"
        ? prop.key.name
        : prop.key?.type === "Literal"
          ? String(prop.key.value)
          : null;
    if (keyName !== "tag" && keyName !== "tags") continue;
    if (prop.value?.type === "Literal" && typeof prop.value.value === "string") {
      tags.push(prop.value.value);
    } else if (prop.value?.type === "ArrayExpression") {
      for (const el of prop.value.elements ?? []) {
        if (el?.type === "Literal" && typeof el.value === "string") {
          tags.push(el.value);
        }
      }
    }
  }
  return tags;
}

function calleeActionName(callee: any): "test" | "describe" | null {
  if (!callee) return null;
  if (callee.type === "Identifier" && (callee.name === "test" || callee.name === "describe")) {
    return callee.name;
  }
  if (
    callee.type === "MemberExpression" &&
    callee.object?.type === "Identifier" &&
    (callee.object.name === "test" || callee.object.name === "describe")
  ) {
    const propName = callee.property?.type === "Identifier" ? callee.property.name : "";
    if (propName === "describe") return "describe";
    if (propName === "only" || propName === "skip" || propName === "fixme") {
      return callee.object.name;
    }
  }
  return null;
}

interface DiscoveredE2ETest {
  file: string;
  line: number;
  tags: string[];
}

function collectE2ETestTags(filePath: string, relFile: string): DiscoveredE2ETest[] {
  const sourceText = readFileSync(filePath, "utf8");
  const { program, lineOf } = parseTsModule(filePath, sourceText);
  const found: DiscoveredE2ETest[] = [];

  const visit = (node: Node | null | undefined, inheritedTags: string[]) => {
    if (!node || typeof node !== "object") return;
    let nextInherited = inheritedTags;

    if (node.type === "CallExpression") {
      const kind = calleeActionName(node.callee);
      if (kind === "describe" || kind === "test") {
        const ownTags =
          node.arguments.length >= 3 ? extractTagsFromOptionsArg(node.arguments[1]) : [];
        const merged = Array.from(new Set([...inheritedTags, ...ownTags]));
        if (kind === "test") {
          found.push({
            file: relFile,
            line: lineOf(node.start),
            tags: merged,
          });
        } else {
          nextInherited = merged;
        }
      }
    }

    for (const key of visitorKeys[node.type as keyof typeof visitorKeys] ?? []) {
      const value = (node as unknown as Record<string, unknown>)[key];
      for (const item of Array.isArray(value) ? value : [value]) {
        if (item && typeof item === "object" && "type" in item) {
          visit(item as Node, nextInherited);
        }
      }
    }
  };

  visit(program, []);
  return found;
}

describe("e2e assertion & CI reachability guards", () => {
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

  it("requires explicit tags on every .e2e.ts test and keeps e2e.yml aligned with offline coverage", () => {
    const testsDir = path.join(REPO_ROOT, "tests");
    const e2eFiles = collectTsFiles(testsDir).filter((f) => f.endsWith(".e2e.ts"));
    expect(e2eFiles.length).toBeGreaterThan(0);

    const rawWorkflowText = readFileSync(
      path.join(REPO_ROOT, ".github/workflows/e2e.yml"),
      "utf8"
    );
    const activeWorkflowLines = rawWorkflowText
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith("#"))
      .join("\n");

    const excludeMatch = /--exclude-tag\s+"([^"]+)"/.exec(activeWorkflowLines);
    expect(excludeMatch, "e2e.yml must execute --exclude-tag for default PR runs").not.toBeNull();
    const excludedByCi = new Set(
      (excludeMatch?.[1] ?? "")
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean)
    );
    expect(excludedByCi).toEqual(new Set(["live", "proof", "webgl"]));
    expect(activeWorkflowLines).toMatch(/\bnpx\s+e2e\s+run\s+--config\s+e2e\.accounts\.config\.ts\b/);

    const untagged: string[] = [];
    const missingDirectoryTag: string[] = [];
    let totalDiscovered = 0;
    let excludedCount = 0;
    let offlineCiReachableCount = 0;

    for (const file of e2eFiles) {
      const rel = path.relative(REPO_ROOT, file).replace(/\\/g, "/");
      const discovered = collectE2ETestTags(file, rel);
      expect(discovered.length, `${rel} declared no test(...) blocks`).toBeGreaterThan(0);

      for (const t of discovered) {
        totalDiscovered++;
        if (t.tags.length === 0) {
          untagged.push(`${t.file}:${t.line}`);
        }
        if (rel.startsWith("tests/proof/") && !t.tags.includes("proof")) {
          missingDirectoryTag.push(`${t.file}:${t.line} under tests/proof/ must carry 'proof' tag`);
        }
        if (rel.startsWith("tests/accounts/") && !t.tags.includes("accounts")) {
          missingDirectoryTag.push(`${t.file}:${t.line} under tests/accounts/ must carry 'accounts' tag`);
        }
        if (t.tags.some((tag) => excludedByCi.has(tag))) {
          excludedCount++;
        } else {
          offlineCiReachableCount++;
        }
      }
    }

    expect(untagged).toEqual([]);
    expect(missingDirectoryTag).toEqual([]);
    expect(offlineCiReachableCount).toBeGreaterThan(0);
    expect(excludedCount).toBeGreaterThan(0);
    expect(offlineCiReachableCount + excludedCount).toBe(totalDiscovered);
  });
});
