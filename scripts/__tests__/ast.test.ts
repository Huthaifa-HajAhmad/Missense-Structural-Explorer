import path from "path";
import { describe, expect, it } from "vitest";
import {
  applySpanEdits,
  extractAstDeclaredNames,
  extractAstModuleSpecifiers,
  extractAstStringTexts,
  parseTsModule,
  resolveModuleTarget,
  stripCommentsAst,
} from "../lib/ast.ts";

describe("scripts/lib/ast — shared oxc-parser AST & codemod toolkit (Plan Step 1)", () => {
  it("strips line, block, and JSX comments while preserving URLs, regex quotes, nested templates, and line numbers", () => {
    const code = [
      'const url = "https://example.com/api"; // trailing comment',
      'const quoteRegex = /"/g; /* inline block */ const slashStar = "/* keep */";',
      "const nested = `outer ${flag ? `inner // keep` : '/* keep */'} end`;",
      "/* multi",
      "   line */",
      "export const after = 42;",
    ].join("\n");

    const stripped = stripCommentsAst("sample.ts", code);
    expect(stripped.split("\n")).toHaveLength(code.split("\n").length);
    expect(stripped).toContain('"https://example.com/api"');
    expect(stripped).toContain('/* keep */');
    expect(stripped).toContain("inner // keep");
    expect(stripped).not.toContain("trailing comment");
    expect(stripped).not.toContain("inline block");
    expect(stripped).not.toContain("multi");
    expect(stripped.split("\n")[5]).toBe("export const after = 42;");
  });

  it("extracts static, dynamic-template, require, TSImportType, and vi.mock specifiers without comment or string confusion", () => {
    const code = [
      'const docUrl = "https://example.com"; import/*inline*/"../server/secret-a.ts";',
      'const fakeInString = \'import { bad } from "../server/not-real.ts"\';',
      "export async function load() { return import(`../server/secret-b.ts`); }",
      'const cjs = require("../server/secret-c.cjs");',
      'export type Imported = import("../shared/contracts.ts").AnalysisResult;',
      'import type { PureType } from "../shared/types.ts";',
      'import { type InlineType } from "../shared/inline.ts";',
      'vi.mock("../services/biophysics.ts", () => ({}));',
    ].join("\n");

    const specs = extractAstModuleSpecifiers("src/sample.ts", code);
    expect(specs.map((s) => ({ specifier: s.specifier, kind: s.kind, typeOnly: s.typeOnly }))).toEqual([
      { specifier: "../server/secret-a.ts", kind: "import", typeOnly: false },
      { specifier: "../server/secret-b.ts", kind: "dynamic-import", typeOnly: false },
      { specifier: "../server/secret-c.cjs", kind: "require", typeOnly: false },
      { specifier: "../shared/contracts.ts", kind: "ts-import-type", typeOnly: true },
      { specifier: "../shared/types.ts", kind: "import", typeOnly: true },
      { specifier: "../shared/inline.ts", kind: "import", typeOnly: true },
      { specifier: "../services/biophysics.ts", kind: "vi-mock", typeOnly: false },
    ]);
  });

  it("applies reverse-sorted AST span edits deterministically and refuses overlapping spans", () => {
    const code = [
      'import { a } from "../services/biophysics.ts";',
      'vi.mock("../services/biophysics.ts");',
    ].join("\n");

    const specs = extractAstModuleSpecifiers("server/routes/test.ts", code);
    const rewritten = applySpanEdits(
      code,
      specs.map((s) => ({
        start: s.literalSpan[0],
        end: s.literalSpan[1],
        replacement: "../services/stability/biophysics.ts",
      })),
    );

    expect(rewritten).toBe(
      [
        'import { a } from "../services/stability/biophysics.ts";',
        'vi.mock("../services/stability/biophysics.ts");',
      ].join("\n"),
    );

    expect(() =>
      applySpanEdits("abcdef", [
        { start: 1, end: 4, replacement: "X" },
        { start: 3, end: 5, replacement: "Y" },
      ]),
    ).toThrow(/overlap/i);
  });

  it("extracts string texts and declared names from AST while ignoring comments", () => {
    const code = [
      "// retiredFunctionName and https://comment-only.example.org/docs",
      'export function realFunction() { return "https://api.real-host.org/v1"; }',
      "export const REAL_CONST = 1;",
    ].join("\n");

    const names = extractAstDeclaredNames("server/sample.ts", code);
    expect(names.has("realFunction")).toBe(true);
    expect(names.has("REAL_CONST")).toBe(true);
    expect(names.has("retiredFunctionName")).toBe(false);

    const strings = extractAstStringTexts("server/sample.ts", code);
    expect(strings.map((s) => s.value)).toEqual(["https://api.real-host.org/v1"]);
  });

  it("maps ESM .js specifiers to .ts targets including root server.ts", () => {
    const root = path.resolve("/repo");
    const exists = (p: string) => p === path.resolve(root, "server.ts") || p === path.resolve(root, "src", "shared", "foo.ts");
    expect(resolveModuleTarget("../../server.js", path.resolve(root, "src", "hooks", "x.ts"), root, exists)).toBe(
      path.resolve(root, "server.ts"),
    );
    expect(resolveModuleTarget("./foo.js", path.resolve(root, "src", "shared", "bar.ts"), root, exists)).toBe(
      path.resolve(root, "src", "shared", "foo.ts"),
    );
  });

  it("computes exact 1-based line numbers via binary search", () => {
    const parsed = parseTsModule("a.ts", "const a = 1;\nconst b = 2;\nconst c = 3;");
    expect(parsed.lineOf(0)).toBe(1);
    expect(parsed.lineOf(14)).toBe(2);
    expect(parsed.lineOf(28)).toBe(3);
  });
});
