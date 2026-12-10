import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync, visitorKeys } from "oxc-parser";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export interface AstMutant {
  id: string;
  file: string;
  absFile: string;
  line: number;
  kind: "BinaryOperator" | "LogicalOperator" | "UnaryNegation" | "BooleanLiteral";
  original: string;
  replacement: string;
  lineText: string;
  mutatedSource: string;
}

const BINARY_MUTATIONS: Record<string, readonly string[]> = {
  ">=": [">", "<"],
  "<=": ["<", ">"],
  ">": [">=", "<="],
  "<": ["<=", ">="],
  "===": ["!=="],
  "!==": ["==="],
  "==": ["!="],
  "!=": ["=="],
  "+": ["-"],
  "-": ["+"],
};

const LOGICAL_MUTATIONS: Record<string, readonly string[]> = {
  "&&": ["||"],
  "||": ["&&"],
};

const SKIP_KEYS = new Set([
  "typeAnnotation",
  "typeParameters",
  "typeArguments",
  "returnType",
  "implements",
  "superTypeArguments",
]);

function lineAt(source: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

function isSkippedNode(node: any): boolean {
  if (
    typeof node.type === "string" &&
    node.type.startsWith("TS") &&
    node.type !== "TSAsExpression" &&
    node.type !== "TSSatisfiesExpression" &&
    node.type !== "TSNonNullExpression"
  ) {
    return true;
  }
  return (
    node.type === "CallExpression" &&
    node.callee?.type === "MemberExpression" &&
    node.callee.object?.type === "Identifier" &&
    node.callee.object.name === "console"
  );
}

function isStringConcatPlus(node: any): boolean {
  return (
    node.operator === "+" &&
    ((node.left?.type === "Literal" && typeof node.left.value === "string") ||
      (node.right?.type === "Literal" && typeof node.right.value === "string") ||
      node.left?.type === "TemplateLiteral" ||
      node.right?.type === "TemplateLiteral")
  );
}

function emitNodeMutants(
  node: any,
  parent: any,
  source: string,
  add: (kind: AstMutant["kind"], start: number, end: number, replacement: string) => void
): void {
  if (node.type === "BinaryExpression" && BINARY_MUTATIONS[node.operator] && !isStringConcatPlus(node)) {
    const idx = source.slice(node.left.end, node.right.start).indexOf(node.operator);
    if (idx !== -1) {
      const opStart = node.left.end + idx;
      for (const rep of BINARY_MUTATIONS[node.operator]) {
        add("BinaryOperator", opStart, opStart + node.operator.length, rep);
      }
    }
  } else if (node.type === "LogicalExpression" && LOGICAL_MUTATIONS[node.operator]) {
    const idx = source.slice(node.left.end, node.right.start).indexOf(node.operator);
    if (idx !== -1) {
      const opStart = node.left.end + idx;
      for (const rep of LOGICAL_MUTATIONS[node.operator]) {
        add("LogicalOperator", opStart, opStart + node.operator.length, rep);
      }
    }
  } else if (node.type === "UnaryExpression" && node.operator === "!" && node.prefix) {
    const argSrc = source.slice(node.argument.start, node.argument.end);
    add("UnaryNegation", node.start, node.end, `(${argSrc})`);
  } else if (node.type === "Literal" && typeof node.value === "boolean" && parent?.type !== "Property") {
    add("BooleanLiteral", node.start, node.end, node.value ? "false" : "true");
  }
}

export function collectAstMutants(
  relFile: string,
  sourceOverride?: string,
  lineRange: [number, number] | null = null
): AstMutant[] {
  const normRel = relFile.replace(/\\/g, "/");
  const absFile = path.resolve(REPO_ROOT, normRel).replace(/\\/g, "/");
  const source = sourceOverride ?? fs.readFileSync(absFile, "utf8");
  const parsed = parseSync(absFile, source);
  if (parsed.errors.length > 0) {
    throw new Error(`Cannot parse ${normRel}: ${parsed.errors[0].message}`);
  }

  const lines = source.split(/\r?\n/);
  const mutants: AstMutant[] = [];
  const add = (kind: AstMutant["kind"], start: number, end: number, replacement: string): void => {
    const line = lineAt(source, start);
    if (lineRange && (line < lineRange[0] || line > lineRange[1])) return;
    const original = source.slice(start, end);
    const mutatedSource = source.slice(0, start) + replacement + source.slice(end);
    if (original === replacement || parseSync(absFile, mutatedSource).errors.length > 0) return;
    mutants.push({
      id: `${normRel}:${line}:${mutants.length + 1}`,
      file: normRel,
      absFile,
      line,
      kind,
      original,
      replacement,
      lineText: (lines[line - 1] ?? "").trim(),
      mutatedSource,
    });
  };

  const visit = (node: any, parent: any): void => {
    if (!node || typeof node !== "object" || isSkippedNode(node)) return;
    emitNodeMutants(node, parent, source, add);
    for (const key of visitorKeys[node.type as keyof typeof visitorKeys] ?? []) {
      if (SKIP_KEYS.has(key)) continue;
      const val = node[key];
      for (const item of Array.isArray(val) ? val : [val]) {
        if (item && typeof item === "object" && "type" in item) visit(item, node);
      }
    }
  };

  visit(parsed.program, null);
  return mutants;
}

export function discoverTestsFromCodeMap(relFile: string, rootDir = REPO_ROOT): string[] {
  const norm = relFile.replace(/\\/g, "/");
  const dir = path.posix.dirname(norm);
  const candidates = new Set([norm, `${dir}/index.ts`, `${dir}.ts`]);
  const found = new Set<string>();

  for (const mapName of ["test-map-server.csv", "test-map-src.csv"]) {
    const csvPath = path.join(rootDir, "doc/code-map", mapName);
    if (!fs.existsSync(csvPath)) continue;
    for (const rawLine of fs.readFileSync(csvPath, "utf8").split(/\r?\n/).slice(1)) {
      const c1 = rawLine.indexOf(",");
      const c2 = rawLine.indexOf(",", c1 + 1);
      if (c1 === -1 || c2 === -1 || !candidates.has(rawLine.slice(0, c1))) continue;
      const testsCell = rawLine.slice(c2 + 1).replace(/^"|"$/g, "");
      for (const t of testsCell.split(";").map((s) => s.trim()).filter(Boolean)) found.add(t);
    }
  }
  return [...found].sort((a, b) => a.localeCompare(b));
}
