import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const TREE_CACHE_SCHEMA_VERSION = 1;
const CACHE_REL_PATH = path.join("node_modules", ".cache", "mse-gates", "tree-cache-v1.json");
const RACY_GIT_WINDOW_MS = 1000;

const WATCHED_DIRS = [
  "src",
  "server",
  "scripts",
  "tests",
  "tools",
  "deploy",
  ".github",
  ".agents",
  "doc/code-map",
] as const;

const SKIP_DIR_NAMES = new Set([
  ".git",
  "node_modules",
  "dist",
  "scratch",
  ".e2e",
  "temp_jobs",
  "logs",
  "graphify-out",
  ".venv",
  "__pycache__",
  ".pytest_cache",
  "coverage",
  ".gemini",
  ".antigravity",
  ".kilo",
  ".zvec-grep",
  ".impeccable",
]);

export interface FileHashMemo {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  sha256: string;
}

export interface GitIndexMemo {
  sha256: string;
  trackedFiles: string[];
}

export interface GateCacheEntry<T = unknown> {
  digest: string;
  writtenAtMs: number;
  payload: T;
}

type CompactFileHashMemo = [size: number, mtimeMs: number, ctimeMs: number, sha256: string];

interface TreeCacheDocument {
  schemaVersion: number;
  nodeVersion: string;
  writtenAtMs: number;
  gitIndex: GitIndexMemo | null;
  files: Record<string, CompactFileHashMemo>;
  entries: Record<string, GateCacheEntry>;
}

export interface TreeCacheBypassOptions {
  env?: NodeJS.ProcessEnv;
  argv?: readonly string[];
  hasCustomRunners?: boolean;
  hasCustomFiles?: boolean;
  hasCustomScripts?: boolean;
  hasCustomWorkflows?: boolean;
  fix?: boolean;
  updateRatchet?: boolean;
}

export interface TreeDigestSnapshot {
  digest: string;
  fileCount: number;
  hashedFiles: number;
  gitIndex: GitIndexMemo | null;
  files: Record<string, FileHashMemo>;
  writtenAtMs: number;
}

export interface TreeCacheProbe<T> {
  bypassed: boolean;
  hit: boolean;
  payload: T | null;
  snapshot: TreeDigestSnapshot | null;
}

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosix(rel: string): string {
  return rel.replace(/\\/g, "/");
}

function isTruthyEnv(value: string | undefined): boolean {
  if (!value) return false;
  const norm = value.trim().toLowerCase();
  return norm !== "" && norm !== "0" && norm !== "false";
}

export function getTreeCachePath(rootDir: string): string {
  return path.join(rootDir, CACHE_REL_PATH);
}

function hasNodeModulesDir(rootDir: string): boolean {
  try {
    return fs.statSync(path.join(rootDir, "node_modules")).isDirectory();
  } catch {
    return false;
  }
}

export function shouldBypassTreeCache(options: TreeCacheBypassOptions = {}): boolean {
  const env = options.env ?? process.env;
  const argv = options.argv ?? [];
  if (isTruthyEnv(env.CI)) return true;
  if (isTruthyEnv(env.MSE_NO_LINT_CACHE)) return true;
  if (options.hasCustomRunners) return true;
  if (options.hasCustomFiles) return true;
  if (options.hasCustomScripts) return true;
  if (options.hasCustomWorkflows) return true;
  if (options.fix) return true;
  if (options.updateRatchet) return true;
  if (argv.includes("--fix") || argv.includes("--update-ratchet")) return true;
  return false;
}

function readCacheDocument(rootDir: string): TreeCacheDocument | null {
  if (!hasNodeModulesDir(rootDir)) return null;
  const cachePath = getTreeCachePath(rootDir);
  try {
    const raw = fs.readFileSync(cachePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<TreeCacheDocument>;
    if (
      parsed.schemaVersion !== TREE_CACHE_SCHEMA_VERSION ||
      parsed.nodeVersion !== process.version ||
      typeof parsed.writtenAtMs !== "number" ||
      typeof parsed.files !== "object" ||
      parsed.files === null ||
      typeof parsed.entries !== "object" ||
      parsed.entries === null
    ) {
      return null;
    }
    return {
      schemaVersion: TREE_CACHE_SCHEMA_VERSION,
      nodeVersion: process.version,
      writtenAtMs: parsed.writtenAtMs,
      gitIndex:
        parsed.gitIndex &&
        typeof parsed.gitIndex.sha256 === "string" &&
        Array.isArray(parsed.gitIndex.trackedFiles)
          ? parsed.gitIndex
          : null,
      files: parsed.files,
      entries: parsed.entries,
    };
  } catch {
    return null;
  }
}

function shouldSkipRelPath(relPosix: string): boolean {
  if (!relPosix) return true;
  if (relPosix === "data" || relPosix.startsWith("data/")) return true;
  if (/\.sqlite/i.test(relPosix)) return true;
  if (relPosix.endsWith(".tsbuildinfo")) return true;
  return false;
}

function isSkippedUntrackedRootFile(name: string): boolean {
  if (name === ".DS_Store" || name === "Thumbs.db") return true;
  if (name.endsWith(".log") || name.endsWith(".tmp")) return true;
  if (name === ".env") return true;
  if (name.startsWith(".env.") && !name.startsWith(".env.example")) return true;
  return false;
}

function resolveSimpleGitIndexSha256(rootDir: string, env: NodeJS.ProcessEnv): string | null {
  if (env.GIT_INDEX_FILE || env.GIT_DIR || env.GIT_WORK_TREE) return null;
  if (fs.existsSync(path.join(rootDir, ".gitmodules"))) return null;

  const dotGit = path.join(rootDir, ".git");
  let dotGitStat: fs.Stats;
  try {
    dotGitStat = fs.statSync(dotGit);
  } catch {
    return null;
  }

  let gitDir: string;
  if (dotGitStat.isDirectory()) {
    gitDir = dotGit;
  } else if (dotGitStat.isFile()) {
    try {
      const pointer = fs.readFileSync(dotGit, "utf8");
      const match = /^gitdir:\s*(.+)$/m.exec(pointer);
      if (!match) return null;
      gitDir = path.resolve(rootDir, match[1].trim());
    } catch {
      return null;
    }
  } else {
    return null;
  }

  if (fs.existsSync(path.join(gitDir, "info", "sparse-checkout"))) return null;
  try {
    for (const name of fs.readdirSync(gitDir)) {
      if (name.startsWith("sharedindex.")) return null;
    }
  } catch {
    return null;
  }

  const indexPath = path.join(gitDir, "index");
  if (!fs.existsSync(indexPath)) return "EMPTY_GIT_INDEX";
  try {
    const bytes = fs.readFileSync(indexPath);
    return crypto.createHash("sha256").update(bytes).digest("hex");
  } catch {
    return null;
  }
}

function resolveTrackedFiles(
  rootDir: string,
  prevDoc: TreeCacheDocument | null,
  env: NodeJS.ProcessEnv,
): GitIndexMemo | null {
  const indexSha256 = resolveSimpleGitIndexSha256(rootDir, env);
  if (
    indexSha256 !== null &&
    prevDoc?.gitIndex &&
    prevDoc.gitIndex.sha256 === indexSha256
  ) {
    return prevDoc.gitIndex;
  }

  const listing = spawnSync("git", ["ls-files", "-z"], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });
  if (listing.status !== 0) {
    throw new Error(`tree-cache: git ls-files failed in "${rootDir}": ${listing.stderr || "not a git checkout"}`);
  }

  const trackedFiles = listing.stdout
    .split("\0")
    .filter((entry) => entry.length > 0)
    .map(toPosix);

  return indexSha256 === null ? null : { sha256: indexSha256, trackedFiles };
}

function walkWatchedDir(
  absDir: string,
  relDir: string,
  out: Set<string>,
  visitedRealDirs: Set<string>,
  checkRealPath: boolean,
): void {
  if (checkRealPath) {
    let realDir: string;
    try {
      realDir = fs.realpathSync(absDir);
    } catch {
      return;
    }
    const realKey = process.platform === "win32" ? realDir.toLowerCase() : realDir;
    if (visitedRealDirs.has(realKey)) return;
    visitedRealDirs.add(realKey);
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return;
  }

  const absPrefix = absDir.endsWith(path.sep) ? absDir : `${absDir}${path.sep}`;
  for (const entry of entries) {
    const name = entry.name;
    if (SKIP_DIR_NAMES.has(name)) continue;
    const rel = `${relDir}/${name}`;
    if (shouldSkipRelPath(rel)) continue;

    if (entry.isDirectory()) {
      walkWatchedDir(`${absPrefix}${name}`, rel, out, visitedRealDirs, false);
    } else if (entry.isFile()) {
      out.add(rel);
    } else if (entry.isSymbolicLink()) {
      const childAbs = `${absPrefix}${name}`;
      try {
        const stat = fs.statSync(childAbs);
        if (stat.isDirectory()) walkWatchedDir(childAbs, rel, out, visitedRealDirs, true);
        else if (stat.isFile()) out.add(rel);
      } catch {
        // Broken symlink: skip
      }
    }
  }
}

function collectCandidatePaths(rootDir: string, trackedList: readonly string[]): string[] {
  const union = new Set<string>();
  for (const rel of trackedList) {
    if (!shouldSkipRelPath(rel)) union.add(rel);
  }

  const visitedRealDirs = new Set<string>();
  for (const dir of WATCHED_DIRS) {
    walkWatchedDir(path.join(rootDir, ...dir.split("/")), dir, union, visitedRealDirs, true);
  }

  // Top-level doc/*.md files (e.g. doc/STATE_MACHINES.md) even if untracked.
  const docDir = path.join(rootDir, "doc");
  try {
    for (const entry of fs.readdirSync(docDir, { withFileTypes: true })) {
      if (!entry.name.endsWith(".md")) continue;
      const rel = `doc/${entry.name}`;
      if (shouldSkipRelPath(rel)) continue;
      if (entry.isFile()) {
        union.add(rel);
      } else if (entry.isSymbolicLink()) {
        try {
          if (fs.statSync(path.join(docDir, entry.name)).isFile()) union.add(rel);
        } catch {
          // Broken symlink
        }
      }
    }
  } catch {
    // doc/ absent in minimal synthetic repos
  }

  // Root-level files (config, lockfiles, markdown, Dockerfiles, server.ts, etc.).
  try {
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (SKIP_DIR_NAMES.has(entry.name)) continue;
      if (isSkippedUntrackedRootFile(entry.name) || shouldSkipRelPath(entry.name)) continue;
      if (entry.isFile()) {
        union.add(entry.name);
      } else if (entry.isSymbolicLink()) {
        try {
          if (fs.statSync(path.join(rootDir, entry.name)).isFile()) union.add(entry.name);
        } catch {
          // Broken symlink
        }
      }
    }
  } catch {
    // Unreadable rootDir
  }

  // Installed package state lockfile written by npm inside skipped node_modules/.
  try {
    if (fs.statSync(path.join(rootDir, "node_modules", ".package-lock.json")).isFile()) {
      union.add("node_modules/.package-lock.json");
    }
  } catch {
    // node_modules/.package-lock.json absent or unreadable
  }

  return Array.from(union).sort(compareCodeUnit);
}

function computeTreeDigestInternal(
  rootDir: string,
  prevDoc: TreeCacheDocument | null,
  env: NodeJS.ProcessEnv,
): TreeDigestSnapshot {
  const startedAtMs = Date.now();
  const gitIndex = resolveTrackedFiles(rootDir, prevDoc, env);
  const trackedList = gitIndex
    ? gitIndex.trackedFiles
    : (() => {
        const listing = spawnSync("git", ["ls-files", "-z"], {
          cwd: rootDir,
          encoding: "utf8",
          maxBuffer: 20 * 1024 * 1024,
        });
        if (listing.status !== 0) {
          throw new Error(`tree-cache: git ls-files failed in "${rootDir}": ${listing.stderr || "not a git checkout"}`);
        }
        return listing.stdout.split("\0").filter((e) => e.length > 0).map(toPosix);
      })();

  const trackedSet = new Set(trackedList);
  const allPaths = collectCandidatePaths(rootDir, trackedList);

  const merkleChunks: string[] = [`mse-tree-cache-v${TREE_CACHE_SCHEMA_VERSION}\x00node:${process.version}\x00`];
  const rootPrefix = rootDir.endsWith(path.sep) ? rootDir : `${rootDir}${path.sep}`;
  const prevFiles = prevDoc ? prevDoc.files : null;
  const prevWrittenAtMs = prevDoc ? prevDoc.writtenAtMs : 0;

  const nextFiles: Record<string, FileHashMemo> = {};
  let hashedFiles = 0;
  let fileCount = 0;

  for (let i = 0; i < allPaths.length; i++) {
    const relPath = allPaths[i];
    const isTracked = trackedSet.has(relPath);
    const absPath = `${rootPrefix}${relPath}`;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(absPath);
    } catch {
      if (isTracked) {
        merkleChunks.push(`${relPath}\x001\x00MISSING\n`);
        fileCount += 1;
      }
      continue;
    }

    if (!stat.isFile()) continue;

    const memo = prevFiles ? prevFiles[relPath] : undefined;
    const racy = prevDoc !== null && Math.abs(prevWrittenAtMs - stat.mtimeMs) < RACY_GIT_WINDOW_MS;
    let contentSha256: string;

    if (
      memo !== undefined &&
      !racy &&
      memo[0] === stat.size &&
      memo[1] === stat.mtimeMs &&
      memo[2] === stat.ctimeMs
    ) {
      contentSha256 = memo[3];
    } else {
      try {
        const bytes = fs.readFileSync(absPath);
        contentSha256 = crypto.createHash("sha256").update(bytes).digest("hex");
        hashedFiles += 1;
      } catch {
        if (isTracked) {
          merkleChunks.push(`${relPath}\x001\x00UNREADABLE\n`);
          fileCount += 1;
        }
        continue;
      }
    }

    nextFiles[relPath] = {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      sha256: contentSha256,
    };
    merkleChunks.push(`${relPath}\x00${isTracked ? "1" : "0"}\x00${contentSha256}\n`);
    fileCount += 1;
  }

  const digest = crypto.createHash("sha256").update(merkleChunks.join("")).digest("hex");

  return {
    digest,
    fileCount,
    hashedFiles,
    gitIndex,
    files: nextFiles,
    writtenAtMs: startedAtMs,
  };
}

export function computeTreeDigest(rootDir: string, options: TreeCacheBypassOptions = {}): TreeDigestSnapshot {
  const env = options.env ?? process.env;
  const prevDoc = shouldBypassTreeCache(options) ? null : readCacheDocument(rootDir);
  return computeTreeDigestInternal(rootDir, prevDoc, env);
}

export function probeTreeCache<T = unknown>(
  rootDir: string,
  gate: string,
  options: TreeCacheBypassOptions = {},
): TreeCacheProbe<T> {
  if (shouldBypassTreeCache(options)) {
    return { bypassed: true, hit: false, payload: null, snapshot: null };
  }
  if (!hasNodeModulesDir(rootDir)) {
    return { bypassed: false, hit: false, payload: null, snapshot: null };
  }

  const prevDoc = readCacheDocument(rootDir);
  let snapshot: TreeDigestSnapshot;
  try {
    snapshot = computeTreeDigestInternal(rootDir, prevDoc, options.env ?? process.env);
  } catch {
    return { bypassed: false, hit: false, payload: null, snapshot: null };
  }

  const entry = prevDoc?.entries[gate];
  if (entry && entry.digest === snapshot.digest) {
    return {
      bypassed: false,
      hit: true,
      payload: entry.payload as T,
      snapshot,
    };
  }

  return {
    bypassed: false,
    hit: false,
    payload: null,
    snapshot,
  };
}

export function saveTreeCacheGate<T>(
  rootDir: string,
  gate: string,
  snapshot: TreeDigestSnapshot,
  payload: T,
  options: TreeCacheBypassOptions = {},
): boolean {
  if (shouldBypassTreeCache(options)) return false;
  if (!hasNodeModulesDir(rootDir)) return false;

  const existingDoc = readCacheDocument(rootDir);
  let postSnapshot: TreeDigestSnapshot;
  try {
    postSnapshot = computeTreeDigestInternal(rootDir, existingDoc, options.env ?? process.env);
  } catch {
    return false;
  }
  if (postSnapshot.digest !== snapshot.digest) {
    return false;
  }

  const nextEntries: Record<string, GateCacheEntry> = {};
  if (existingDoc) {
    for (const [key, entry] of Object.entries(existingDoc.entries)) {
      if (entry.digest === postSnapshot.digest) {
        nextEntries[key] = entry;
      }
    }
  }
  nextEntries[gate] = {
    digest: postSnapshot.digest,
    writtenAtMs: Date.now(),
    payload,
  };

  const compactFiles: Record<string, CompactFileHashMemo> = {};
  for (const [relPath, memo] of Object.entries(postSnapshot.files)) {
    compactFiles[relPath] = [memo.size, memo.mtimeMs, memo.ctimeMs, memo.sha256];
  }

  const nextDoc: TreeCacheDocument = {
    schemaVersion: TREE_CACHE_SCHEMA_VERSION,
    nodeVersion: process.version,
    writtenAtMs: postSnapshot.writtenAtMs,
    gitIndex: postSnapshot.gitIndex,
    files: compactFiles,
    entries: nextEntries,
  };

  const cachePath = getTreeCachePath(rootDir);
  const cacheDir = path.dirname(cachePath);
  const tmpPath = path.join(
    cacheDir,
    `tree-cache-v1.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );

  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(tmpPath, JSON.stringify(nextDoc), "utf8");
    fs.renameSync(tmpPath, cachePath);
    return true;
  } catch {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failures
    }
    return false;
  }
}
