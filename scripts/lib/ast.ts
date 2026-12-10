import fs from "fs";
import path from "path";
import { parseSync, visitorKeys } from "oxc-parser";
import type { Comment, Node, Program } from "oxc-parser";

export interface ParsedTsModule {
  program: Program;
  comments: Comment[];
  /** 1-based line number for a 0-based UTF-16 offset in `code`. */
  lineOf: (offset: number) => number;
}

export type ModuleSpecifierKind =
  | "import"
  | "export"
  | "dynamic-import"
  | "require"
  | "ts-import-type"
  | "vi-mock";

export interface AstModuleSpecifier {
  specifier: string;
  line: number;
  kind: ModuleSpecifierKind;
  /** True when the dependency edge is erased at TypeScript compile time (`import type`, `{ type X }`, `TSImportType`). */
  typeOnly: boolean;
  /** Span of the enclosing AST statement/call node `[start, end]`. */
  nodeSpan: [number, number];
  /** Span of the inner module path characters (excluding surrounding quotes/backticks) `[start, end]`. */
  literalSpan: [number, number];
}

export interface SpanEdit {
  start: number;
  end: number;
  replacement: string;
}

type LooseNode = Record<string, any>;

export function buildLineIndex(code: string): (offset: number) => number {
  const newlineOffsets: number[] = [];
  for (let i = 0; i < code.length; i++) {
    if (code.charCodeAt(i) === 10) newlineOffsets.push(i);
  }
  return (offset: number): number => {
    let lo = 0;
    let hi = newlineOffsets.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (newlineOffsets[mid] < offset) lo = mid + 1;
      else hi = mid;
    }
    return lo + 1;
  };
}

export function parseTsModule(filePath: string, code: string): ParsedTsModule {
  const parsed = parseSync(filePath, code);
  if (parsed.errors.length > 0) {
    throw new SyntaxError(`AST parse failed for ${filePath}: ${parsed.errors[0].message}`);
  }
  return {
    program: parsed.program,
    comments: parsed.comments,
    lineOf: buildLineIndex(code),
  };
}

export function childrenOf(node: Node): Node[] {
  const record = node as unknown as LooseNode;
  const out: Node[] = [];
  for (const key of visitorKeys[node.type] ?? []) {
    const value = record[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item === "object" && "type" in item) out.push(item as Node);
      }
    } else if (value && typeof value === "object" && "type" in value) {
      out.push(value as Node);
    }
  }
  return out;
}

export function walkAst(
  root: Node,
  visit: (node: Node, parent: Node | null, ancestors: readonly Node[]) => void,
): void {
  const ancestors: Node[] = [];
  const step = (node: Node, parent: Node | null): void => {
    visit(node, parent, ancestors);
    ancestors.push(node);
    for (const child of childrenOf(node)) step(child, node);
    ancestors.pop();
  };
  step(root, null);
}

/**
 * Replaces every AST comment span (`//`, `/* ... *\/`, JSX `{/* ... *\/}`) with spaces while keeping
 * `\r` and `\n` intact, so line numbers and column offsets outside comments stay exact.
 */
export function stripCommentsAst(filePath: string, code: string): string {
  const { comments } = parseTsModule(filePath, code);
  if (comments.length === 0) return code;
  const chars = code.split("");
  for (const comment of comments) {
    for (let i = comment.start; i < comment.end && i < chars.length; i++) {
      const ch = chars[i];
      if (ch !== "\n" && ch !== "\r") chars[i] = " ";
    }
  }
  return chars.join("");
}

function staticStringLiteral(node: LooseNode | null | undefined): { value: string; innerSpan: [number, number] } | null {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") {
    return { value: node.value, innerSpan: [node.start + 1, node.end - 1] };
  }
  if (node.type === "TemplateLiteral" && Array.isArray(node.expressions) && node.expressions.length === 0) {
    const cooked = node.quasis?.[0]?.value?.cooked;
    if (typeof cooked === "string") {
      return { value: cooked, innerSpan: [node.start + 1, node.end - 1] };
    }
  }
  return null;
}

/**
 * Extracts all module specifiers from a TypeScript/JavaScript/JSX module via `oxc-parser`.
 * Unlike regex scanning, strings and comments can never masquerade as imports or erase real imports.
 */
export function extractAstModuleSpecifiers(
  filePath: string,
  code: string,
  options?: { includeViMock?: boolean },
): AstModuleSpecifier[] {
  const includeViMock = options?.includeViMock ?? true;
  const { program, lineOf } = parseTsModule(filePath, code);
  const results: AstModuleSpecifier[] = [];

  walkAst(program, (node) => {
    const n = node as unknown as LooseNode;

    if (n.type === "ImportDeclaration" && n.source) {
      const lit = staticStringLiteral(n.source);
      if (!lit) return;
      const specs: LooseNode[] = Array.isArray(n.specifiers) ? n.specifiers : [];
      const allInlineType =
        specs.length > 0 && specs.every((s) => s.type === "ImportSpecifier" && s.importKind === "type");
      results.push({
        specifier: lit.value,
        line: lineOf(n.start),
        kind: "import",
        typeOnly: n.importKind === "type" || allInlineType,
        nodeSpan: [n.start, n.end],
        literalSpan: lit.innerSpan,
      });
      return;
    }

    if ((n.type === "ExportNamedDeclaration" || n.type === "ExportAllDeclaration") && n.source) {
      const lit = staticStringLiteral(n.source);
      if (!lit) return;
      const specs: LooseNode[] = Array.isArray(n.specifiers) ? n.specifiers : [];
      const allInlineType =
        n.type === "ExportNamedDeclaration" &&
        specs.length > 0 &&
        specs.every((s) => s.exportKind === "type");
      results.push({
        specifier: lit.value,
        line: lineOf(n.start),
        kind: "export",
        typeOnly: n.exportKind === "type" || allInlineType,
        nodeSpan: [n.start, n.end],
        literalSpan: lit.innerSpan,
      });
      return;
    }

    if (n.type === "ImportExpression" && n.source) {
      const lit = staticStringLiteral(n.source);
      if (!lit) return;
      results.push({
        specifier: lit.value,
        line: lineOf(n.start),
        kind: "dynamic-import",
        typeOnly: false,
        nodeSpan: [n.start, n.end],
        literalSpan: lit.innerSpan,
      });
      return;
    }

    if (n.type === "TSImportType" && n.source) {
      const lit = staticStringLiteral(n.source);
      if (!lit) return;
      results.push({
        specifier: lit.value,
        line: lineOf(n.start),
        kind: "ts-import-type",
        typeOnly: true,
        nodeSpan: [n.start, n.end],
        literalSpan: lit.innerSpan,
      });
      return;
    }

    if (n.type === "TSExternalModuleReference" && n.expression) {
      const lit = staticStringLiteral(n.expression);
      if (!lit) return;
      results.push({
        specifier: lit.value,
        line: lineOf(n.start),
        kind: "require",
        typeOnly: false,
        nodeSpan: [n.start, n.end],
        literalSpan: lit.innerSpan,
      });
      return;
    }

    if (n.type === "CallExpression" && Array.isArray(n.arguments) && n.arguments.length >= 1) {
      if (n.callee?.type === "Identifier" && n.callee.name === "require") {
        const lit = staticStringLiteral(n.arguments[0]);
        if (!lit) return;
        results.push({
          specifier: lit.value,
          line: lineOf(n.start),
          kind: "require",
          typeOnly: false,
          nodeSpan: [n.start, n.end],
          literalSpan: lit.innerSpan,
        });
        return;
      }

      if (
        includeViMock &&
        n.callee?.type === "MemberExpression" &&
        !n.callee.computed &&
        n.callee.object?.type === "Identifier" &&
        n.callee.object.name === "vi" &&
        (n.callee.property?.name === "mock" ||
          n.callee.property?.name === "doMock" ||
          n.callee.property?.name === "unmock")
      ) {
        const lit = staticStringLiteral(n.arguments[0]);
        if (!lit) return;
        results.push({
          specifier: lit.value,
          line: lineOf(n.start),
          kind: "vi-mock",
          typeOnly: false,
          nodeSpan: [n.start, n.end],
          literalSpan: lit.innerSpan,
        });
      }
    }
  });

  return results;
}

/**
 * Extracts every non-import string literal, template element, and JSX text value from the AST.
 * Comments are never included.
 */
export function extractAstStringTexts(
  filePath: string,
  code: string,
): Array<{ value: string; line: number; start: number; end: number }> {
  const { program, lineOf } = parseTsModule(filePath, code);
  const out: Array<{ value: string; line: number; start: number; end: number }> = [];

  walkAst(program, (node, parent) => {
    const n = node as unknown as LooseNode;
    const p = parent as unknown as LooseNode | null;
    if (
      p &&
      (p.type === "ImportDeclaration" ||
        p.type === "ExportNamedDeclaration" ||
        p.type === "ExportAllDeclaration" ||
        p.type === "TSImportType" ||
        p.type === "TSExternalModuleReference") &&
      p.source === n
    ) {
      return;
    }
    if (n.type === "Literal" && typeof n.value === "string") {
      out.push({ value: n.value, line: lineOf(n.start), start: n.start, end: n.end });
    } else if (n.type === "TemplateElement" && typeof n.value?.cooked === "string") {
      out.push({ value: n.value.cooked, line: lineOf(n.start), start: n.start, end: n.end });
    } else if (n.type === "JSXText" && typeof n.value === "string" && n.value.trim().length > 0) {
      out.push({ value: n.value, line: lineOf(n.start), start: n.start, end: n.end });
    }
  });

  return out;
}

/**
 * Collects every identifier and property name present in AST code nodes (declarations, methods,
 * properties, types), excluding comments and string contents unless they are literal property keys.
 */
export function extractAstDeclaredNames(filePath: string, code: string): Set<string> {
  const { program } = parseTsModule(filePath, code);
  const names = new Set<string>();

  walkAst(program, (node) => {
    const n = node as unknown as LooseNode;
    if (n.type === "Identifier" && typeof n.name === "string") {
      names.add(n.name);
    } else if (n.type === "PrivateIdentifier" && typeof n.name === "string") {
      names.add(n.name);
    } else if (
      (n.type === "Property" || n.type === "MethodDefinition" || n.type === "PropertyDefinition" || n.type === "TSPropertySignature") &&
      n.key?.type === "Literal" &&
      typeof n.key.value === "string"
    ) {
      names.add(n.key.value);
    }
  });

  return names;
}

/**
 * Resolves a relative (`./`, `../`) or `@/` module specifier to an absolute path in `rootDir`,
 * mapping TypeScript ESM `.js`/`.mjs`/`.cjs`/`.jsx` extensions onto `.ts`/`.tsx` and directory
 * `/index.ts(x)` files when present.
 */
export function resolveModuleTarget(
  importSpecifier: string,
  fromFile: string,
  rootDir: string,
  fileExists: (candidate: string) => boolean = (candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile(),
): string | null {
  let rawResolved: string | null = null;
  if (importSpecifier.startsWith(".")) {
    rawResolved = path.resolve(path.dirname(fromFile), importSpecifier);
  } else if (importSpecifier.startsWith("@/")) {
    rawResolved = path.resolve(rootDir, importSpecifier.slice(2));
  } else if (importSpecifier === "@") {
    rawResolved = path.resolve(rootDir);
  }
  if (!rawResolved) return null;

  const stripped = rawResolved.replace(/\.(?:[cm]?tsx?|[cm]?jsx?)$/i, "");
  const candidates = [
    rawResolved,
    `${rawResolved}.ts`,
    `${rawResolved}.tsx`,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${stripped}.mts`,
    `${stripped}.cts`,
    `${stripped}.js`,
    `${stripped}.mjs`,
    `${stripped}.cjs`,
    path.join(rawResolved, "index.ts"),
    path.join(rawResolved, "index.tsx"),
  ];

  for (const candidate of candidates) {
    try {
      if (fileExists(candidate)) return candidate;
    } catch {
      // Synthetic path in unit tests: fall through to normalized fallback.
    }
  }

  if (/\.[cm]?jsx?$/i.test(rawResolved) && stripped !== rawResolved) {
    return `${stripped}.ts`;
  }
  return rawResolved;
}

/**
 * Applies a batch of non-overlapping AST span edits in reverse offset order.
 * Throws immediately if any span is out of bounds or overlaps another edit.
 */
export function applySpanEdits(code: string, edits: readonly SpanEdit[]): string {
  if (edits.length === 0) return code;

  const uniqueMap = new Map<string, SpanEdit>();
  for (const edit of edits) {
    if (edit.start < 0 || edit.end < edit.start || edit.end > code.length) {
      throw new RangeError(`Invalid span edit [${edit.start}, ${edit.end}] for source of length ${code.length}`);
    }
    const key = `${edit.start}:${edit.end}`;
    const existing = uniqueMap.get(key);
    if (existing && existing.replacement !== edit.replacement) {
      throw new Error(`Conflicting span edits at [${edit.start}, ${edit.end}]`);
    }
    uniqueMap.set(key, edit);
  }

  const sorted = [...uniqueMap.values()].sort((a, b) => b.start - a.start || b.end - a.end);
  for (let i = 0; i < sorted.length - 1; i++) {
    const later = sorted[i];
    const earlier = sorted[i + 1];
    if (earlier.end > later.start) {
      throw new Error(
        `Overlapping span edits: [${earlier.start}, ${earlier.end}] overlaps [${later.start}, ${later.end}]`,
      );
    }
  }

  let output = code;
  for (const edit of sorted) {
    output = output.slice(0, edit.start) + edit.replacement + output.slice(edit.end);
  }
  return output;
}
