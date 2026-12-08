import { describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";

/**
 * AGENTS.md and doc/STATE_MACHINES.md name files, functions and npm scripts. When code is renamed or
 * removed and the text is not updated, the text starts sending readers (people and agents) to things
 * that do not exist. This test fails then, and says which names to fix.
 */
const ROOT = path.resolve(__dirname, "..", "..");
const SOURCE_DIRS = ["server", "src", "deploy", "scripts", "tests", "tools"];
const PATH_BASES = ["", "server", "src", "server/services", "server/services/infra", "doc/code-map", ".github/workflows"];
const DOCUMENTS = ["AGENTS.md", "doc/STATE_MACHINES.md"];

function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" || entry.name.startsWith(".") ? [] : walk(full);
    return /\.(ts|tsx|py|mjs|cjs|js|css)$/.test(entry.name) ? [full] : [];
  });
}

const sourceFiles = SOURCE_DIRS.flatMap((dir) => walk(path.join(ROOT, dir)));
const fileNames = new Set(sourceFiles.map((f) => path.basename(f)));
const allSource = sourceFiles.map((f) => fs.readFileSync(f, "utf8")).join("\n");
const scripts: Record<string, string> = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).scripts;

const isPath = (token: string) => /\.(ts|tsx|py|md|mjs|json|ya?ml|csv)$/.test(token) && !/[*<]/.test(token);
const isCodeName = (token: string) =>
  /^[a-z]+[A-Z][A-Za-z0-9]*$/.test(token) || /^[A-Z][a-z]+[A-Z][A-Za-z0-9]*$/.test(token) || /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(token);

function pathExists(token: string): boolean {
  if (PATH_BASES.some((base) => fs.existsSync(path.join(ROOT, base, token)))) return true;
  return !token.includes("/") && (fileNames.has(token) || fs.existsSync(path.join(ROOT, "doc", token)));
}

describe.each(DOCUMENTS)("%s", (document) => {
  const text = fs.readFileSync(path.join(ROOT, document), "utf8");
  const quoted = [...new Set([...text.matchAll(/`([^`\s]+)`/g)].map((m) => m[1].replace(/\(\)$/, "")))];

  it("names only files that exist", () => {
    expect(quoted.filter(isPath).filter((p) => !pathExists(p))).toEqual([]);
  });

  it("names only functions, classes and constants that exist in the code", () => {
    expect(quoted.filter(isCodeName).filter((name) => !allSource.includes(name))).toEqual([]);
  });

  it("names only npm scripts that exist", () => {
    const named = [...new Set([...text.matchAll(/npm run ([a-z][\w:.-]*)/g)].map((m) => m[1]))];
    expect(named.filter((script) => !(script in scripts))).toEqual([]);
  });
});
