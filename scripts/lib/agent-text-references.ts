import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Pure reference-checking helper for agent-facing documents (`AGENTS.md`, `doc/STATE_MACHINES.md`,
 * and project skills). Extracted from `server/tests/agent-text-references.test.ts` so both the
 * unit test suite and `scripts/__tests__/agent-failure-evals.test.ts` share one source of truth.
 */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const SOURCE_DIRS = ["server", "src", "deploy", "scripts", "tests", "tools", "formal"];
const PATH_BASES = [
  "",
  "server",
  "src",
  "src/components",
  "server/services",
  "server/services/infra",
  "doc/code-map",
  ".github/workflows",
];
const SKILLS = [".agents/skills/evidence-tab-refactor", ".agents/skills/verify-missense-resolve"];

/** Names that are correct but live outside this repository's source, each with its reason. */
const EXTERNAL = new Set([
  // Written by `e2e run`, so it exists only after a run.
  ".e2e/report.json",
  // A scratch entry point the preview-harness reference tells you to create and not commit.
  "src/preview/main.tsx",
  // Error codes printed by the e2e runner and by Chromium, not by this code.
  "APP_UNREACHABLE",
  "ASSERTION_FAILED",
  "ERR_CONNECTION_RESET",
  // A Playwright launch option.
  "executablePath",
]);

export interface BrokenAgentReferences {
  missingPaths: string[];
  missingCodeNames: string[];
  missingScripts: string[];
}

function walk(dir: string, keep: (name: string) => boolean): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" || entry.name.startsWith(".") ? [] : walk(full, keep);
    return keep(entry.name) ? [full] : [];
  });
}

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export const AGENT_DOCUMENTS: string[] = [
  path.join(REPO_ROOT, "AGENTS.md"),
  path.join(REPO_ROOT, "CLAUDE.md"),
  path.join(REPO_ROOT, "doc", "STATE_MACHINES.md"),
  path.join(REPO_ROOT, "formal", "README.md"),
  ...SKILLS.flatMap((skill) => walk(path.join(REPO_ROOT, skill), (name) => name.endsWith(".md")).sort(byCodeUnit)),
].map((abs) => path.relative(REPO_ROOT, abs).replace(/\\/g, "/"));

let cachedSourceFiles: string[] | null = null;
let cachedFileNames: Set<string> | null = null;
let cachedAllSource: string | null = null;
let cachedScripts: Record<string, string> | null = null;

function getSourceFiles(): string[] {
  if (!cachedSourceFiles) {
    cachedSourceFiles = SOURCE_DIRS.flatMap((dir) =>
      walk(path.join(REPO_ROOT, dir), (name) => /\.(ts|tsx|py|mjs|cjs|js|css|sh|tla|lean)$/.test(name)),
    );
  }
  return cachedSourceFiles;
}

function getFileNames(): Set<string> {
  if (!cachedFileNames) {
    cachedFileNames = new Set(getSourceFiles().map((f) => path.basename(f)));
  }
  return cachedFileNames;
}

function getAllSource(): string {
  if (cachedAllSource === null) {
    cachedAllSource = getSourceFiles()
      .map((f) => fs.readFileSync(f, "utf8"))
      .join("\n");
  }
  return cachedAllSource;
}

function getScripts(): Record<string, string> {
  if (!cachedScripts) {
    cachedScripts = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")).scripts as Record<
      string,
      string
    >;
  }
  return cachedScripts;
}

const INCLUDE_DIRECTIVE = /(?:^|\s)@([A-Za-z0-9_./-]+\.(?:md|ts|tsx|py|mjs|cjs|sh|tla|lean|json|ya?ml|csv))\b/gm;
const isPath = (token: string): boolean =>
  /\.(ts|tsx|py|md|mjs|cjs|sh|tla|lean|json|ya?ml|csv)$/.test(token) &&
  !/^\.[A-Za-z0-9]+$/.test(token) &&
  !/[*<]/.test(token);
const isCodeName = (token: string): boolean =>
  /^[a-z]+[A-Z][A-Za-z0-9]*$/.test(token) ||
  /^[A-Z][a-z]+[A-Z][A-Za-z0-9]*$/.test(token) ||
  /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(token);

function pathExists(token: string, document: string): boolean {
  const skillRoot = SKILLS.map((s) => path.join(ROOT, s)).find((s) => document.startsWith(s));
  const bases = [
    ...PATH_BASES.map((b) => path.join(ROOT, b)),
    path.dirname(document),
    ...(skillRoot ? [skillRoot] : []),
  ];
  if (bases.some((base) => fs.existsSync(path.join(base, token)))) return true;
  return !token.includes("/") && (getFileNames().has(token) || fs.existsSync(path.join(ROOT, "doc", token)));
}

const ROOT = REPO_ROOT;

export function findBrokenAgentReferences(docPath: string, content?: string): BrokenAgentReferences {
  const absDoc = path.isAbsolute(docPath) ? docPath : path.join(REPO_ROOT, docPath);
  const text = content ?? fs.readFileSync(absDoc, "utf8");
  const backticked = [...text.matchAll(/`([^`\s]+)`/g)].map((m) => m[1].replace(/\(\)$/, ""));
  const included = [...text.matchAll(INCLUDE_DIRECTIVE)].map((m) => m[1]);
  const quoted = [...new Set([...backticked, ...included])].filter((t) => !EXTERNAL.has(t));
  const namedScripts = [...new Set([...text.matchAll(/npm run ([a-z][\w:.-]*)/g)].map((m) => m[1]))];
  const codeNames = quoted.filter(isCodeName);
  const allSource = codeNames.length > 0 ? getAllSource() : "";
  const scripts = getScripts();

  return {
    missingPaths: quoted.filter(isPath).filter((p) => !pathExists(p, absDoc)),
    missingCodeNames: codeNames.filter((name) => !allSource.includes(name)),
    missingScripts: namedScripts.filter((script) => !(script in scripts)),
  };
}
