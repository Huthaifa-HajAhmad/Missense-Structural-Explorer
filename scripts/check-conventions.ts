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
 *   4. `NO_VACUOUS_WAITFOR`: callbacks passed to `@testing-library/{react,dom}` `waitFor` or `vi.waitFor`
 *      must contain a throwing statement or a call outside the non-throwing reader allowlist.
 *   5. `NO_HARDCODED_USER_PATHS`: non-test TS/JS files, `.mcp.json`, and non-vendored Python scripts under
 *      `scripts/`, `tools/`, and `deploy/` must not embed developer checkout paths (`C:/Users/<name>/...`,
 *      `/Users/<name>/...`, `/home/<name>/...`).
 *
 * Raw `fetch` in server code and browser/Node globals in `src/shared/` are Oxlint's `no-restricted-globals`
 * (`.oxlintrc.json`), which knows when a local variable shadows the global.
 */

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export type ConventionRule =
  | "OXLINT_DISABLE_REQUIRES_REASON"
  | "NO_RETIRED_PLM_ENDPOINTS"
  | "INSPECTOR_FOCUS_BUS_OWNERSHIP"
  | "NO_VACUOUS_WAITFOR"
  | "NO_HARDCODED_USER_PATHS";

export interface ConventionViolation {
  file: string;
  line: number;
  rule: ConventionRule;
  message: string;
}

const SCANNED_DIRS = ["server", "src", "scripts", "tests", "tools", "deploy"];
const PY_SCANNED_DIRS = ["scripts", "tools", "deploy"];
const IGNORED_DIRS = new Set(["node_modules", "dist", "scratch", "temp_jobs", ".git", ".gemini", ".e2e", "coverage"]);
const IGNORED_PY_DIRS = new Set([
  ...IGNORED_DIRS,
  "__pycache__",
  ".venv",
  "venv",
  "vendor",
  "third_party",
  "site-packages",
]);
const CODE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;
const RETIRED_PLM_ENDPOINT = /\/predict\/(?:esm2|esm3|saprot|vesm)\b/;
const INSPECTOR_FOCUS_OWNER = "src/lib/inspectorFocus.ts";
const MIN_REASON_LENGTH = 8;
const TYPE_WRAPPERS = new Set(["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "TSTypeAssertion", "ParenthesizedExpression"]);
const RTL_WAITFOR_SOURCE = /^@testing-library\/(?:react|dom)$/;
const NON_THROWING_READER_CALL =
  /^(?:querySelector|querySelectorAll|getElementById|getElementsBy\w+|queryBy\w+|queryAllBy\w+|getAttribute|hasAttribute|closest|matches|contains|Boolean|trim|slice|includes|split|map|filter|find|some|every)$/;
const HARDCODED_USER_PATH =
  /(?:[A-Za-z]:[/\\]+[Uu][Ss][Ee][Rr][Ss][/\\]+(?!<|(?:you|user|etc)(?=[/\\"'`\s,)\]};]|$))[A-Za-z0-9_][A-Za-z0-9._-]*(?=[/\\"'`\s,)\]};]|$)|(?<![A-Za-z0-9._-])\/(?:c\/[Uu][Ss][Ee][Rr][Ss]|Users)\/(?!<|(?:you|user|etc)(?=[/\\"'`\s,)\]};]|$))[A-Za-z0-9_][A-Za-z0-9._-]*(?=[/\\"'`\s,)\]};]|$)|(?<![A-Za-z0-9._-])\/home\/(?!<|(?:you|user|etc|runner|ubuntu|node|app)(?=[/\\"'`\s,)\]};]|$))[A-Za-z0-9_][A-Za-z0-9._-]*(?=[/\\"'`\s,)\]};]|$))/;

type Loose = Record<string, any>;

function isVendoredPath(rel: string): boolean {
  return rel === "tools/thermompnn" || rel.startsWith("tools/thermompnn/");
}

function collectFiles(dir: string, matcher: RegExp, ignoredDirs: Set<string>, rootDir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (ignoredDirs.has(entry.name)) return [];
    const full = path.join(dir, entry.name);
    if (isVendoredPath(path.relative(rootDir, full).replace(/\\/g, "/"))) return [];
    if (entry.isDirectory()) return collectFiles(full, matcher, ignoredDirs, rootDir);
    return matcher.test(entry.name) ? [full] : [];
  });
}

function isTestFile(rel: string): boolean {
  return (
    /\.(test|spec|fixtures?)\.[cm]?[jt]sx?$/.test(rel) ||
    /(^|\/)(__tests__|tests?|__fixtures__|fixtures?)\//.test(rel) ||
    /(?:^|\/)(?:test_[^/]+|[^/]+_test|fixture_[^/]+|[^/]+_fixtures?)\.py$/.test(rel)
  );
}

function hasIgnoredDir(rel: string, ignoredDirs: Set<string>): boolean {
  return rel
    .split("/")
    .slice(0, -1)
    .some((segment) => ignoredDirs.has(segment));
}

function isScannedPyFile(rel: string): boolean {
  return rel.endsWith(".py") && PY_SCANNED_DIRS.some((dir) => rel.startsWith(`${dir}/`));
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

function unwrapExpression(node: Loose | undefined): Loose | undefined {
  let cur = node;
  while (cur && (TYPE_WRAPPERS.has(cur.type) || cur.type === "ChainExpression")) cur = cur.expression;
  return cur;
}

function calleeNameOf(callNode: Loose): string | null {
  const callee = unwrapExpression(callNode.callee);
  if (!callee) return null;
  if (callee.type === "Identifier" && typeof callee.name === "string") return callee.name;
  if (callee.type === "MemberExpression") {
    if (!callee.computed && callee.property?.type === "Identifier" && typeof callee.property.name === "string") {
      return callee.property.name;
    }
    if (callee.computed && callee.property?.type === "Literal" && typeof callee.property.value === "string") {
      return callee.property.value;
    }
  }
  return null;
}

function callbackCanAssert(body: Loose): boolean {
  let canAssert = false;
  walkAst(body as unknown as Node, (node) => {
    if (canAssert) return;
    const n = node as unknown as Loose;
    if (n.type === "ThrowStatement") {
      canAssert = true;
      return;
    }
    if (n.type === "CallExpression") {
      const name = calleeNameOf(n);
      if (name === null || !NON_THROWING_READER_CALL.test(name)) canAssert = true;
    }
  });
  return canAssert;
}

function vacuousWaitForViolations(rel: string, program: Node, lineOf: (offset: number) => number): ConventionViolation[] {
  const rtlWaitForNames = new Set<string>();
  const rtlNamespaces = new Set<string>();
  walkAst(program, (node) => {
    const n = node as unknown as Loose;
    if (n.type !== "ImportDeclaration" || n.importKind === "type" || typeof n.source?.value !== "string") return;
    if (!RTL_WAITFOR_SOURCE.test(n.source.value)) return;
    for (const spec of n.specifiers ?? []) {
      if (spec.type === "ImportSpecifier" && spec.importKind !== "type") {
        const imported = spec.imported?.type === "Identifier" ? spec.imported.name : spec.imported?.value;
        if (imported === "waitFor" && spec.local?.name) rtlWaitForNames.add(spec.local.name);
      } else if (spec.type === "ImportNamespaceSpecifier" && spec.local?.name) {
        rtlNamespaces.add(spec.local.name);
      }
    }
  });

  const found: ConventionViolation[] = [];
  walkAst(program, (node) => {
    const n = node as unknown as Loose;
    if (n.type !== "CallExpression") return;
    const callee = unwrapExpression(n.callee);
    const isRtlCall =
      (callee?.type === "Identifier" && rtlWaitForNames.has(callee.name)) ||
      (callee?.type === "MemberExpression" &&
        !callee.computed &&
        callee.object?.type === "Identifier" &&
        rtlNamespaces.has(callee.object.name) &&
        callee.property?.type === "Identifier" &&
        callee.property.name === "waitFor");
    const isViWaitFor =
      callee?.type === "MemberExpression" &&
      !callee.computed &&
      callee.object?.type === "Identifier" &&
      callee.object.name === "vi" &&
      callee.property?.type === "Identifier" &&
      callee.property.name === "waitFor";
    if (!isRtlCall && !isViWaitFor) return;

    const cb = unwrapExpression(n.arguments?.[0]);
    if (!cb || (cb.type !== "ArrowFunctionExpression" && cb.type !== "FunctionExpression") || !cb.body) return;
    if (!callbackCanAssert(cb.body)) {
      found.push({
        file: rel,
        line: lineOf(n.start),
        rule: "NO_VACUOUS_WAITFOR",
        message: "`waitFor` callback contains no assertion or throwing call; assert with `expect(...)` instead of a bare lookup.",
      });
    }
  });
  return found;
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
    if (text && HARDCODED_USER_PATH.test(text)) {
      add(n, "NO_HARDCODED_USER_PATHS", `"${text}" embeds a hardcoded developer home/checkout path.`);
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

function lineUserPathViolations(rel: string, source: string): ConventionViolation[] {
  if (isTestFile(rel) || !HARDCODED_USER_PATH.test(source)) return [];
  const isPython = rel.endsWith(".py");
  const found: ConventionViolation[] = [];
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (isPython && line.trimStart().startsWith("#")) continue;
    if (HARDCODED_USER_PATH.test(line)) {
      found.push({
        file: rel,
        line: i + 1,
        rule: "NO_HARDCODED_USER_PATHS",
        message: "Line embeds a hardcoded developer home/checkout path.",
      });
    }
  }
  return found;
}

function fileViolations(rel: string, source: string): ConventionViolation[] {
  if (isVendoredPath(rel)) return [];
  const usesPyIgnore = rel.startsWith("tools/") || rel.startsWith("deploy/") || rel.endsWith(".py");
  if (hasIgnoredDir(rel, usesPyIgnore ? IGNORED_PY_DIRS : IGNORED_DIRS)) return [];
  if (rel === ".mcp.json" || isScannedPyFile(rel)) {
    return lineUserPathViolations(rel, source);
  }
  const testFile = isTestFile(rel);
  const mayBreakNonTestAst =
    !testFile &&
    (RETIRED_PLM_ENDPOINT.test(source) ||
      source.includes("inspector-focus") ||
      source.includes("requestInspectorFocus") ||
      HARDCODED_USER_PATH.test(source));
  const mayBreakWaitFor = testFile && source.includes("waitFor");
  if (!source.includes("oxlint-disable") && !mayBreakNonTestAst && !mayBreakWaitFor) return [];
  const { program, comments, lineOf } = parseTsModule(rel, source);
  return [
    ...disableDirectiveViolations(rel, comments, lineOf),
    ...(mayBreakNonTestAst ? astViolations(rel, program, lineOf) : []),
    ...(mayBreakWaitFor ? vacuousWaitForViolations(rel, program, lineOf) : []),
  ];
}

function readRepositoryFiles(rootDir: string): Map<string, string> {
  if (!fs.existsSync(path.join(rootDir, "server")) || !fs.existsSync(path.join(rootDir, "src"))) {
    throw new Error(`convention check: "${rootDir}" is not the repository root (no server/ and src/)`);
  }
  const files = [
    ...SCANNED_DIRS.flatMap((dir) =>
      collectFiles(path.join(rootDir, dir), CODE_FILE, dir === "tools" || dir === "deploy" ? IGNORED_PY_DIRS : IGNORED_DIRS, rootDir),
    ),
    ...PY_SCANNED_DIRS.flatMap((dir) => collectFiles(path.join(rootDir, dir), /\.py$/, IGNORED_PY_DIRS, rootDir)),
  ];
  const rootServer = path.join(rootDir, "server.ts");
  if (fs.existsSync(rootServer)) files.push(rootServer);
  const mcpConfig = path.join(rootDir, ".mcp.json");
  if (fs.existsSync(mcpConfig)) files.push(mcpConfig);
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
