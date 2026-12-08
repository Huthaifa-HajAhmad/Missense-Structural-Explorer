import { describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";

/**
 * Agent instructions (AGENTS.md, .agents/rules, .agents/workflows, the project's own skills) and
 * doc/STATE_MACHINES.md name files, functions and npm scripts. When code is renamed or removed and the
 * text is not updated, the text starts sending readers (people and agents) to things that do not
 * exist. This test fails then, and says which names to fix.
 *
 * The vendored skills (e2e, good-css, better-ui and the like) describe other projects, so they are
 * not checked.
 */
const ROOT = path.resolve(__dirname, "..", "..");
const SOURCE_DIRS = ["server", "src", "deploy", "scripts", "tests", "tools"];
const PATH_BASES = ["", "server", "src", "src/components", "server/services", "server/services/infra", ".github/workflows"];
const PROJECT_SKILLS = [".agents/skills/evidence-tab-refactor", ".agents/skills/verify-missense-resolve"];

/** Names that are correct but live outside this repository's source, each with its reason. */
const EXTERNAL = new Set([
  // Written by `e2e run`, so they exist only after a run.
  ".e2e/report.json",
  // A scratch entry point the preview-harness reference tells you to create and not commit.
  "src/preview/main.tsx",
  // Error codes printed by the e2e runner and by Chromium, not by this code.
  "APP_UNREACHABLE",
  "ASSERTION_FAILED",
  "ERR_CONNECTION_RESET",
  // A Playwright launch option and a host tool name.
  "executablePath",
  "AskUserQuestion",
]);

function walk(dir: string, keep: (name: string) => boolean): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" || entry.name.startsWith(".") ? [] : walk(full, keep);
    return keep(entry.name) ? [full] : [];
  });
}

const sourceFiles = SOURCE_DIRS.flatMap((dir) => walk(path.join(ROOT, dir), (name) => /\.(ts|tsx|py|mjs|cjs|js|css)$/.test(name)));
const fileNames = new Set(sourceFiles.map((f) => path.basename(f)));
const allSource = sourceFiles.map((f) => fs.readFileSync(f, "utf8")).join("\n");
const scripts: Record<string, string> = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).scripts;

const markdown = (dir: string) => walk(path.join(ROOT, dir), (name) => name.endsWith(".md"));
const documents = [
  path.join(ROOT, "AGENTS.md"),
  path.join(ROOT, "doc", "STATE_MACHINES.md"),
  ...markdown(".agents/rules"),
  ...markdown(".agents/workflows"),
  ...PROJECT_SKILLS.flatMap(markdown),
];

const isPath = (token: string) => /\.(ts|tsx|py|md|mjs|json|ya?ml)$/.test(token) && !/[*<]/.test(token);
const isCodeName = (token: string) =>
  /^[a-z]+[A-Z][A-Za-z0-9]*$/.test(token) || /^[A-Z][a-z]+[A-Z][A-Za-z0-9]*$/.test(token) || /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(token);

function pathExists(token: string, document: string): boolean {
  const skillRoot = PROJECT_SKILLS.map((s) => path.join(ROOT, s)).find((s) => document.startsWith(s));
  const bases = [...PATH_BASES.map((b) => path.join(ROOT, b)), path.dirname(document), ...(skillRoot ? [skillRoot] : [])];
  if (bases.some((base) => fs.existsSync(path.join(base, token)))) return true;
  return !token.includes("/") && (fileNames.has(token) || fs.existsSync(path.join(ROOT, "doc", token)));
}

describe.each(documents.map((d) => [path.relative(ROOT, d).replace(/\\/g, "/"), d]))("%s", (_name, document) => {
  const text = fs.readFileSync(document, "utf8");
  const quoted = [...new Set([...text.matchAll(/`([^`\s]+)`/g)].map((m) => m[1].replace(/\(\)$/, "")))].filter((t) => !EXTERNAL.has(t));

  it("names only files that exist", () => {
    expect(quoted.filter(isPath).filter((p) => !pathExists(p, document))).toEqual([]);
  });

  it("names only functions, classes and constants that exist in the code", () => {
    expect(quoted.filter(isCodeName).filter((name) => !allSource.includes(name))).toEqual([]);
  });

  it("names only npm scripts that exist", () => {
    const named = [...new Set([...text.matchAll(/npm run ([a-z][\w:.-]*)/g)].map((m) => m[1]))];
    expect(named.filter((script) => !(script in scripts))).toEqual([]);
  });
});
