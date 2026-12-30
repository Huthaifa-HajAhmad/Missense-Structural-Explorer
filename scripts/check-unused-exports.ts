import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  collectHtmlUses,
  collectModule,
  countIdentifiers,
  trackedResolver,
  type ModuleFacts,
  type ResolveSpecifier,
} from "./unused-exports/collect.ts";
import { probeTreeCache, saveTreeCacheGate } from "./lib/tree-cache.ts";

/**
 * Finds exports in `src/` and `server/` that no other tracked file imports.
 *
 *   - `DEAD_EXPORT`: nothing imports it and the file does not use it either (or it is an unused
 *     `export default` or re-export). Delete it.
 *   - `UNUSED_EXPORT`: only its own file uses it. Drop the `export` keyword. Older cases are listed in
 *     `scripts/unused-exports-ratchet.json` and may only be removed from it, never added.
 *   - `STALE_RATCHET_ENTRY`: a listed case that is no longer internal-only. Run `--update-ratchet`, so
 *     the list shrinks as soon as an entry is fixed and cannot quietly cover a new one later.
 *
 * Every tracked file counts as an importer (tests and scripts too). Only value exports are checked;
 * import cycles are Oxlint's `import/no-cycle`, and broken imports are `tsc`'s.
 */

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const RATCHET_FILE = "scripts/unused-exports-ratchet.json";

export type UnusedExportRule = "DEAD_EXPORT" | "UNUSED_EXPORT" | "STALE_RATCHET_ENTRY";

export interface UnusedExportViolation {
  file: string;
  line: number;
  symbol: string;
  rule: UnusedExportRule;
  message: string;
}

/** Files that something outside the module graph loads (Vite, the e2e runner, worker threads). */
export const ENTRY_POINTS = new Set([
  "server.ts",
  "src/main.tsx",
  "src/dev/ifcHarness.tsx",
  "vite.config.ts",
  "e2e.config.ts",
  "e2e.agent.ts",
  "e2e.bugbash.config.ts",
  "server/agent/main.ts",
  "server/workers/structural-diff-worker.ts",
  "server/workers/analysis-db-worker.ts",
  "server/workers/dbnsfp-reader-worker.ts",
]);

export interface UnusedExportOptions {
  rootDir?: string;
  /** `relativePath -> source` instead of the tracked files, for tests. */
  customFiles?: Map<string, string>;
  /** `"file::symbol"` cases allowed to stay internal-only. Defaults to the ratchet file (none for `customFiles`). */
  ratchet?: Set<string>;
}

export interface UnusedExportAnalysis {
  violations: UnusedExportViolation[];
  /** Every internal-only export found, ratcheted or not: what `--update-ratchet` writes. */
  internalOnly: string[];
}

const CODE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;

function isTestOrFixture(rel: string): boolean {
  return /\.(test|spec|fixture)\.[cm]?[jt]sx?$/.test(rel) || /(^|\/)(__tests__|tests?)\//.test(rel);
}

function isChecked(rel: string): boolean {
  return (rel.startsWith("src/") || rel.startsWith("server/")) && !isTestOrFixture(rel) && !ENTRY_POINTS.has(rel);
}

function readTrackedFiles(rootDir: string): Map<string, string> {
  if (!fs.existsSync(path.join(rootDir, "server")) || !fs.existsSync(path.join(rootDir, "src"))) {
    throw new Error(`unused-exports check: "${rootDir}" is not the repository root (no server/ and src/)`);
  }
  const listing = spawnSync("git", ["ls-files", "-z"], { cwd: rootDir, encoding: "utf-8", maxBuffer: 20 * 1024 * 1024 });
  if (listing.status !== 0) throw new Error(`unused-exports check: git ls-files failed in "${rootDir}"`);
  const files = new Map<string, string>();
  for (const rel of listing.stdout.split("\0")) {
    const abs = path.join(rootDir, rel);
    if ((CODE_FILE.test(rel) || rel.endsWith(".html")) && fs.existsSync(abs)) files.set(rel, fs.readFileSync(abs, "utf-8"));
  }
  return files;
}

function readRatchet(rootDir: string): Set<string> {
  const file = path.join(rootDir, RATCHET_FILE);
  if (!fs.existsSync(file)) return new Set();
  return new Set((JSON.parse(fs.readFileSync(file, "utf-8")) as { internalOnlyExports: string[] }).internalOnlyExports);
}

/** Who imports which names of each module, with re-exports followed to the module that declares them. */
function usedNames(modules: Map<string, ModuleFacts>, htmlUses: string[]): Map<string, Set<string>> {
  const used = new Map<string, Set<string>>();
  const mark = (target: string, name: string): boolean => {
    const names = used.get(target) ?? new Set<string>();
    used.set(target, names);
    if (names.has(name)) return false;
    names.add(name);
    return true;
  };
  for (const facts of modules.values()) {
    for (const [target, names] of facts.uses) for (const name of names) mark(target, name);
  }
  for (const target of htmlUses) mark(target, "*");

  let changed = true;
  while (changed) {
    changed = false;
    for (const [file, facts] of modules) {
      const names = used.get(file);
      if (!names) continue;
      for (const r of facts.namedReexports) {
        if (names.has("*") || names.has(r.exported)) changed = mark(r.target, r.local) || changed;
      }
      for (const target of facts.starReexports) {
        for (const name of [...names]) changed = mark(target, name) || changed;
      }
    }
  }
  return used;
}

function deadMessage(symbol: string, isReexport: boolean): string {
  if (symbol === "default") return "Nothing imports this `export default`. Remove it.";
  if (isReexport) return `Nothing imports the re-export "${symbol}". Remove it.`;
  return `Nothing uses "${symbol}", inside or outside this file. Delete it.`;
}

function fileViolations(file: string, facts: ModuleFacts, used: Set<string> | undefined, source: string): {
  dead: UnusedExportViolation[];
  internalOnly: Array<{ key: string; line: number; symbol: string }>;
} {
  const dead: UnusedExportViolation[] = [];
  const internalOnly: Array<{ key: string; line: number; symbol: string }> = [];
  const unused = [...facts.exports].filter(([name, info]) => info.kind === "value" && !used?.has(name));
  if (used?.has("*") || unused.length === 0) return { dead, internalOnly };

  const counts = facts.identifierCounts ?? countIdentifiers(file, source);
  for (const [symbol, info] of unused) {
    const refs = info.localName ? (counts.get(info.localName) ?? 0) : 0;
    if (symbol === "default" || info.isReexport || refs <= 1) {
      dead.push({ file, line: info.line, symbol, rule: "DEAD_EXPORT", message: deadMessage(symbol, info.isReexport) });
    } else {
      internalOnly.push({ key: `${file}::${symbol}`, line: info.line, symbol });
    }
  }
  return { dead, internalOnly };
}

export function analyzeUnusedExports(options: UnusedExportOptions = {}): UnusedExportAnalysis {
  const rootDir = options.rootDir ?? REPO_ROOT;
  const sources = options.customFiles ?? readTrackedFiles(rootDir);
  const ratchet = options.ratchet ?? (options.customFiles ? new Set<string>() : readRatchet(rootDir));
  const resolve: ResolveSpecifier = trackedResolver(rootDir, new Set(sources.keys()));

  const modules = new Map<string, ModuleFacts>();
  const htmlUses: string[] = [];
  for (const [rel, source] of sources) {
    if (rel.endsWith(".html")) htmlUses.push(...collectHtmlUses(rel, source, resolve));
    else modules.set(rel, collectModule(rel, source, resolve));
  }
  const used = usedNames(modules, htmlUses);

  const violations: UnusedExportViolation[] = [];
  const internalOnly: string[] = [];
  for (const [file, facts] of modules) {
    if (!isChecked(file)) continue;
    const found = fileViolations(file, facts, used.get(file), sources.get(file)!);
    violations.push(...found.dead);
    for (const { key, line, symbol } of found.internalOnly) {
      internalOnly.push(key);
      if (ratchet.has(key)) continue;
      violations.push({ file, line, symbol, rule: "UNUSED_EXPORT", message: `Only ${file} uses "${symbol}". Drop the \`export\` keyword.` });
    }
  }

  const current = new Set(internalOnly);
  for (const key of [...ratchet].filter((k) => !current.has(k)).sort()) {
    const [file, symbol] = key.split("::");
    violations.push({ file: RATCHET_FILE, line: 1, symbol, rule: "STALE_RATCHET_ENTRY",
      message: `"${key}" is no longer an internal-only export. Run \`npm run lint:exports -- --update-ratchet\` to remove it (${file}).` });
  }
  return { violations, internalOnly: internalOnly.sort() };
}

function writeRatchet(entries: string[]): void {
  const body = {
    description:
      "Older exports that only their own file uses. Never add entries: drop `export` instead. Exports nothing uses at all are always an error.",
    internalOnlyExports: entries,
  };
  fs.writeFileSync(path.join(REPO_ROOT, RATCHET_FILE), `${JSON.stringify(body, null, 2)}\n`, "utf-8");
  console.log(`Updated ${RATCHET_FILE} (${entries.length} entries).`);
}

const currentFilePath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFilePath)) {
  const updateRatchet = process.argv.includes("--update-ratchet");
  const cacheOpts = { env: process.env, argv: process.argv, updateRatchet };
  const probe = updateRatchet
    ? null
    : probeTreeCache<{ ok: true }>(REPO_ROOT, "check-unused-exports", cacheOpts);
  if (probe?.hit) {
    console.log("\x1b[32m✔ Unused-export check passed: no dead exports, no new internal-only exports.\x1b[0m");
    process.exit(0);
  }
  let analysis = analyzeUnusedExports();
  if (updateRatchet) {
    // The update may only shrink the list: entries still found stay, new internal-only exports stay errors.
    const ratchet = readRatchet(REPO_ROOT);
    writeRatchet(analysis.internalOnly.filter((key) => ratchet.has(key)));
    analysis = analyzeUnusedExports();
  }
  if (analysis.violations.length === 0) {
    if (probe?.snapshot) {
      saveTreeCacheGate(REPO_ROOT, "check-unused-exports", probe.snapshot, { ok: true }, cacheOpts);
    }
    console.log("\x1b[32m✔ Unused-export check passed: no dead exports, no new internal-only exports.\x1b[0m");
    process.exit(0);
  }
  console.error(`\x1b[31m✖ Unused-export check failed: ${analysis.violations.length} violation(s):\x1b[0m\n`);
  for (const v of analysis.violations) {
    console.error(`  \x1b[33m${v.file}:${v.line}\x1b[0m [${v.rule}] ${v.message}`);
  }
  process.exit(1);
}
