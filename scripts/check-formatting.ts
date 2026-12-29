import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inspectSingleFile, normalizeBufferContent, type FormattingViolation } from "./formatting-rules.ts";

/**
 * Structural formatting & file-hygiene gate (mirrors `.editorconfig`).
 *
 * Enforces deterministic cross-platform invariants across source, configuration, workflow, and rule
 * files without imposing an opinionated line-wrapping rewrite across 1,600 modules:
 *   - UTF-8 without byte-order mark (`NO_UTF8_BOM`) — catches Windows PowerShell 5.1 BOM writes
 *   - LF (`\n`) line endings (`LF_LINE_ENDINGS`) — matches `.gitattributes` `* text=auto eol=lf`
 *   - Space indentation (`NO_TAB_INDENTATION`) — no leading tabs in TS/JS/CSS/JSON/YAML
 *   - No trailing horizontal whitespace (`NO_TRAILING_WHITESPACE`) — except Markdown two-space breaks
 *   - Single trailing newline (`FINAL_NEWLINE`) on non-empty files
 *   - No unresolved Git conflict markers (`NO_MERGE_CONFLICT_MARKERS`): the `<<<<<<< ` and `>>>>>>> ` lines,
 *     because a bare `=======` is also a Markdown heading underline
 *   - Valid JSON (`VALID_JSON`); `tsconfig*.json` and `.oxlintrc.json` may hold comments
 *
 * Usage:
 *   tsx scripts/check-formatting.ts          # check mode (wired into `npm run lint`)
 *   tsx scripts/check-formatting.ts --fix    # in-place normalization (`npm run format`)
 */

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SCOPED_PREFIXES = ["src/", "server/", "scripts/", "tests/", ".github/", ".agents/"];
const SCOPED_ROOT_FILES = new Set([
  "server.ts",
  "vite.config.ts",
  "e2e.config.ts",
  "e2e.agent.ts",
  "e2e.bugbash.config.ts",
  "ecosystem.config.cjs",
  "package.json",
  "tsconfig.json",
  "components.json",
  "metadata.json",
  ".oxlintrc.json",
  ".editorconfig",
  ".gitattributes",
  "index.html",
  "ifc-harness.html",
  "AGENTS.md",
  "CLAUDE.md",
]);

const TEXT_EXTENSIONS = /\.(ts|tsx|js|jsx|mjs|cjs|css|scss|json|yml|yaml|md|html|sh|sql)$/;

function isScopedFormattedFile(relPath: string): boolean {
  if (SCOPED_ROOT_FILES.has(relPath)) return true;
  if (relPath === "scripts/git-hooks/pre-commit") return true;
  if (!SCOPED_PREFIXES.some((prefix) => relPath.startsWith(prefix))) return false;
  return TEXT_EXTENSIONS.test(relPath);
}

function listCandidateFormattedFiles(rootDir: string): string[] {
  if (!fs.existsSync(path.join(rootDir, "server")) || !fs.existsSync(path.join(rootDir, "src"))) {
    throw new Error(
      `formatting check: "${rootDir}" is not the repository root (missing server/ or src/); refusing to pass vacuously`,
    );
  }

  const gitLs = spawnSync("git", ["ls-files", "-z"], {
    cwd: rootDir,
    encoding: "utf-8",
    maxBuffer: 20 * 1024 * 1024,
  });

  if (gitLs.status !== 0) {
    throw new Error(`formatting check: git ls-files failed in "${rootDir}": ${gitLs.stderr || "not a git checkout"}`);
  }

  return gitLs.stdout
    .split("\0")
    .filter((rel) => rel.length > 0 && isScopedFormattedFile(rel))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function listFormattedFiles(rootDir: string = REPO_ROOT): string[] {
  return listCandidateFormattedFiles(rootDir).filter((rel) => fs.existsSync(path.join(rootDir, rel)));
}

export interface CheckFormattingOptions {
  rootDir?: string;
  /** Synthetic relativePath -> file contents map for deterministic unit tests. */
  customFiles?: Map<string, Buffer | string>;
  /** Write normalized content back to disk for fixable rules. */
  fix?: boolean;
}

export interface FormattingResult {
  scannedFiles: number;
  fixedFiles: string[];
  violations: FormattingViolation[];
}

export function checkFormatting(options: CheckFormattingOptions = {}): FormattingResult {
  const rootDir = options.rootDir ?? REPO_ROOT;
  const fixedFiles: string[] = [];
  const violations: FormattingViolation[] = [];

  if (options.customFiles) {
    for (const [rawPath, content] of options.customFiles) {
      const rel = rawPath.replace(/\\/g, "/");
      const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf-8");
      violations.push(...inspectSingleFile(rel, buf));
    }
    return { scannedFiles: options.customFiles.size, fixedFiles, violations };
  }

  const files = listCandidateFormattedFiles(rootDir);
  let scannedFiles = 0;

  for (const rel of files) {
    const abs = path.join(rootDir, rel);
    let buf: Buffer;
    try {
      buf = fs.readFileSync(abs);
    } catch (err) {
      // Skip unstaged deletions without a prior per-file existsSync probe.
      if (typeof err === "object" && err !== null && (err as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      throw err;
    }
    scannedFiles += 1;

    if (options.fix) {
      const normalized = normalizeBufferContent(rel, buf);
      if (!normalized.equals(buf)) {
        fs.writeFileSync(abs, normalized);
        fixedFiles.push(rel);
        buf = normalized;
      }
    }

    violations.push(...inspectSingleFile(rel, buf));
  }

  if (scannedFiles === 0) {
    throw new Error("formatting check: found 0 tracked files to check; refusing to report success");
  }

  return { scannedFiles, fixedFiles, violations };
}

const currentFilePath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFilePath)) {
  const fix = process.argv.includes("--fix");
  const result = checkFormatting({ fix });

  if (fix && result.fixedFiles.length > 0) {
    console.log(`\x1b[36mNormalized formatting in ${result.fixedFiles.length} file(s).\x1b[0m`);
  }

  if (result.violations.length === 0) {
    console.log(
      `\x1b[32m✔ Formatting & file-hygiene check passed (${result.scannedFiles} files verified against .editorconfig).\x1b[0m`,
    );
    process.exit(0);
  } else {
    console.error(
      `\x1b[31m✖ Formatting & file-hygiene check failed: ${result.violations.length} violation(s) found:\x1b[0m\n`,
    );
    for (const v of result.violations) {
      console.error(`  \x1b[33m${v.file}:${v.line}\x1b[0m [${v.rule}]`);
      console.error(`    ${v.message}\n`);
    }
    if (result.violations.some((v) => v.fixable) && !fix) {
      console.error("  Run `npm run format` to automatically fix whitespace, BOM, and line-ending violations.\n");
    }
    process.exit(1);
  }
}
