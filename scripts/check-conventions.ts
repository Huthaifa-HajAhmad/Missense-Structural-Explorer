import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Comment, Node } from "oxc-parser";
import { parseTsModule, walkAst } from "./lib/ast.ts";

/**
 * Repository conventions that no Oxlint rule expresses:
 *
 *   1. `OXLINT_DISABLE_REQUIRES_REASON`: an `oxlint-disable` comment covers one line, names the rule, and
 *      gives a reason after `--` (AGENTS.md, "Lint").
 *   2. `NO_RETIRED_PLM_ENDPOINTS`: the runtime protein-language-model endpoints (`/predict/esm2`, `esm3`,
 *      `saprot`, `vesm`) were retired and must not come back in `src/` or `server/`.
 *   3. `INSPECTOR_FOCUS_BUS_OWNERSHIP`: other panes open an inspector section only through
 *      `requestInspectorFocus(INSPECTOR_SECTIONS.<id>)` from `src/lib/inspectorFocus.ts`, never with a raw
 *      section string or a raw `"cs:inspector-focus"` event.
 *
 * Raw `fetch` in server code and browser/Node globals in `src/shared/` are Oxlint's `no-restricted-globals`
 * (`.oxlintrc.json`), which knows when a local variable shadows the global.
 */

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export type ConventionRule = "OXLINT_DISABLE_REQUIRES_REASON" | "NO_RETIRED_PLM_ENDPOINTS" | "INSPECTOR_FOCUS_BUS_OWNERSHIP";

export interface ConventionViolation {
  file: string;
  line: number;
  rule: ConventionRule;
  message: string;
}

const SCANNED_DIRS = ["server", "src", "scripts", "tests"];
const IGNORED_DIRS = new Set(["node_modules", "dist", "scratch", "temp_jobs", ".git", ".gemini", ".e2e", "coverage"]);
const CODE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;
const RETIRED_PLM_ENDPOINT = /\/predict\/(?:esm2|esm3|saprot|vesm)\b/;
const INSPECTOR_FOCUS_OWNER = "src/lib/inspectorFocus.ts";
const MIN_REASON_LENGTH = 8;
const TYPE_WRAPPERS = new Set(["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "TSTypeAssertion", "ParenthesizedExpression"]);

type Loose = Record<string, any>;

function collectCodeFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (IGNORED_DIRS.has(entry.name)) return [];
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return collectCodeFiles(full);
    return CODE_FILE.test(entry.name) ? [full] : [];
  });
}

function isTestFile(rel: string): boolean {
  return /\.(test|spec|fixture)\.[cm]?[jt]sx?$/.test(rel) || /(^|\/)(__tests__|tests?)\//.test(rel);
}

function isAppFile(rel: string): boolean {
  return rel === "server.ts" || rel.startsWith("server/") || rel.startsWith("src/");
}

/** What is wrong with one `oxlint-disable…` directive, or null when it is line-scoped, named and explained. */
function directiveProblem(directive: string): string | null {
  const lineScoped = /^oxlint-disable-(?:next-)?line\b(.*)$/s.exec(directive);
  if (!lineScoped) return "A file-wide `oxlint-disable` is not allowed. Use `// oxlint-disable-next-line <rule> -- <reason>`.";
  const [rules, ...reasonParts] = lineScoped[1].split("--");
  if (reasonParts.length === 0) return `\`${directive}\` has no \`-- <reason>\`.`;
  if (rules.trim().length === 0) return "Name the rule being turned off before `-- <reason>`.";
  const reason = reasonParts.join("--").trim();
  if (reason.length < MIN_REASON_LENGTH) return `The reason "${reason}" is too short to say why the hit is a false alarm.`;
  return null;
}

function disableDirectiveViolations(rel: string, comments: Comment[], lineOf: (offset: number) => number): ConventionViolation[] {
  return comments.flatMap((comment) => {
    const directive = comment.value.replace(/^\*+/, "").trim();
    if (!directive.startsWith("oxlint-disable")) return [];
    const problem = directiveProblem(directive);
    return problem ? [{ file: rel, line: lineOf(comment.start), rule: "OXLINT_DISABLE_REQUIRES_REASON" as const, message: problem }] : [];
  });
}

function stringTextOf(node: Loose): string | null {
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateElement" && typeof node.value?.raw === "string") return node.value.raw;
  return null;
}

function isRawFocusRequest(node: Loose): boolean {
  if (node.type !== "CallExpression" || node.callee?.type !== "Identifier" || node.callee.name !== "requestInspectorFocus") return false;
  let arg = node.arguments?.[0];
  while (arg && TYPE_WRAPPERS.has(arg.type)) arg = arg.expression;
  return (arg?.type === "Literal" && typeof arg.value === "string") || arg?.type === "TemplateLiteral";
}

function astViolations(rel: string, program: Node, lineOf: (offset: number) => number): ConventionViolation[] {
  const checkPlm = isAppFile(rel);
  const checkFocus = rel.startsWith("src/") && rel !== INSPECTOR_FOCUS_OWNER;
  const found: ConventionViolation[] = [];
  const add = (node: Loose, rule: ConventionRule, message: string) => found.push({ file: rel, line: lineOf(node.start), rule, message });

  walkAst(program, (node) => {
    const n = node as unknown as Loose;
    const text = stringTextOf(n);
    if (checkPlm && text && RETIRED_PLM_ENDPOINT.test(text)) {
      add(n, "NO_RETIRED_PLM_ENDPOINTS", `"${text}" names a retired runtime protein-language-model endpoint.`);
    }
    if (checkFocus && text === "cs:inspector-focus") {
      add(n, "INSPECTOR_FOCUS_BUS_OWNERSHIP", `Use \`requestInspectorFocus\` or \`useInspectorFocus\` from ${INSPECTOR_FOCUS_OWNER}, not the raw event name.`);
    }
    if (checkFocus && isRawFocusRequest(n)) {
      add(n, "INSPECTOR_FOCUS_BUS_OWNERSHIP", "Pass `INSPECTOR_SECTIONS.<id>` to `requestInspectorFocus`, not a string.");
    }
  });
  return found;
}

function fileViolations(rel: string, source: string): ConventionViolation[] {
  const mayBreakAstRules = !isTestFile(rel) && (RETIRED_PLM_ENDPOINT.test(source) || source.includes("inspector-focus") || source.includes("requestInspectorFocus"));
  if (!source.includes("oxlint-disable") && !mayBreakAstRules) return [];
  const { program, comments, lineOf } = parseTsModule(rel, source);
  return [
    ...disableDirectiveViolations(rel, comments, lineOf),
    ...(mayBreakAstRules ? astViolations(rel, program, lineOf) : []),
  ];
}

function readRepositoryFiles(rootDir: string): Map<string, string> {
  if (!fs.existsSync(path.join(rootDir, "server")) || !fs.existsSync(path.join(rootDir, "src"))) {
    throw new Error(`convention check: "${rootDir}" is not the repository root (no server/ and src/)`);
  }
  const files = SCANNED_DIRS.flatMap((dir) => collectCodeFiles(path.join(rootDir, dir)));
  const rootServer = path.join(rootDir, "server.ts");
  if (fs.existsSync(rootServer)) files.push(rootServer);
  return new Map(files.map((abs) => [path.relative(rootDir, abs).replace(/\\/g, "/"), fs.readFileSync(abs, "utf-8")]));
}

/** `customFiles` maps repository-relative paths to source, for tests. */
export function checkConventions(rootDir: string = REPO_ROOT, customFiles?: Map<string, string>): ConventionViolation[] {
  const files = customFiles ?? readRepositoryFiles(rootDir);
  return [...files].flatMap(([rel, source]) => fileViolations(rel.replace(/\\/g, "/"), source));
}

const currentFilePath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFilePath)) {
  const violations = checkConventions();
  if (violations.length === 0) {
    console.log("\x1b[32m✔ Coding conventions check passed: 0 violations found.\x1b[0m");
    process.exit(0);
  }
  console.error(`\x1b[31m✖ Coding conventions check failed: ${violations.length} violation(s) found:\x1b[0m\n`);
  for (const v of violations) console.error(`  \x1b[33m${v.file}:${v.line}\x1b[0m [${v.rule}] ${v.message}`);
  process.exit(1);
}
