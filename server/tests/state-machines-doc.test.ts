import { describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";
import { extractAstDeclaredNames, extractAstStringTexts } from "../../scripts/lib/ast.ts";

/**
 * doc/STATE_MACHINES.md names the files and functions behind each state machine. When code is renamed
 * or removed and the document is not updated, the document starts sending readers (people and agents)
 * to things that do not exist. This test fails then, and says which names to fix.
 *
 * AST-backed: TS/TSX symbols are checked against real AST identifiers, property keys, and single-token
 * executable string literals (e.g. env var `"JOB_RETENTION_DAYS"`, event `"unhandledRejection"`), never
 * comments or multi-word prose sentences.
 */
const ROOT = path.resolve(__dirname, "..", "..");
const DOC = fs.readFileSync(path.join(ROOT, "doc", "STATE_MACHINES.md"), "utf8");
const SOURCE_DIRS = ["server", "src", "deploy"];
const PATH_BASES = ["", "server", "src", "server/services", "server/services/infra"];
const SINGLE_TOKEN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" || entry.name.startsWith(".") ? [] : sourceFiles(full);
    return /\.(ts|tsx|py)$/.test(entry.name) ? [full] : [];
  });
}

function collectExecutableSymbolsFromTs(filePath: string, code: string): Set<string> {
  const out = extractAstDeclaredNames(filePath, code);
  for (const str of extractAstStringTexts(filePath, code)) {
    if (SINGLE_TOKEN.test(str.value)) out.add(str.value);
  }
  return out;
}

const files = SOURCE_DIRS.flatMap((dir) => sourceFiles(path.join(ROOT, dir)));
const fileNames = new Set(files.map((f) => path.basename(f)));

const declaredSymbols = new Set<string>();
for (const file of files) {
  const code = fs.readFileSync(file, "utf8");
  if (file.endsWith(".py")) {
    const withoutComments = code.replace(/#.*$/gm, "");
    for (const m of withoutComments.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g)) {
      declaredSymbols.add(m[0]);
    }
  } else {
    for (const sym of collectExecutableSymbolsFromTs(file, code)) {
      declaredSymbols.add(sym);
    }
  }
}

const quoted = [...DOC.matchAll(/`([^`\s]+)`/g)].map((m) => m[1].replace(/\(\)$/, ""));

const isPath = (token: string) => /\.(ts|tsx|py|md)$/.test(token) && !token.includes("*");
const isCodeName = (token: string) =>
  /^[a-z]+[A-Z][A-Za-z0-9]*$/.test(token) ||
  /^[A-Z][a-z]+[A-Z][A-Za-z0-9]*$/.test(token) ||
  /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(token);

function pathExists(token: string): boolean {
  if (!token.includes("/")) return fileNames.has(token) || fs.existsSync(path.join(ROOT, "doc", token));
  return PATH_BASES.some((base) => fs.existsSync(path.join(ROOT, base, token)));
}

describe("doc/STATE_MACHINES.md", () => {
  it("names only files that exist", () => {
    expect([...new Set(quoted.filter(isPath))].filter((p) => !pathExists(p))).toEqual([]);
  });

  it("names only functions, classes and constants that exist in executable AST declarations", () => {
    expect([...new Set(quoted.filter(isCodeName))].filter((name) => !declaredSymbols.has(name))).toEqual([]);
  });

  it("does not count symbols mentioned only inside comments or multi-word prose strings", () => {
    const sample = [
      "// retiredLegacyFunction was removed in Phase 6",
      'const msg = "retiredLegacyFunction is no longer called";',
      "export function activeStateMachineFn() {}",
    ].join("\n");
    const syms = collectExecutableSymbolsFromTs("sample.ts", sample);
    expect(syms.has("activeStateMachineFn")).toBe(true);
    expect(syms.has("retiredLegacyFunction")).toBe(false);
  });
});
