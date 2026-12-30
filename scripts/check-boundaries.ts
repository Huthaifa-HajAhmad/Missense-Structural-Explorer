import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  extractAstModuleSpecifiers,
  extractAstModuleSpecifiersFromParsed,
  parseTsModule,
  resolveModuleTarget,
} from "./lib/ast.ts";
import { probeTreeCache, saveTreeCacheGate } from "./lib/tree-cache.ts";
import { layerRuleViolations, type LayerRuleId, type PreparsedLayerEdge } from "./layer-rules.ts";
import { verifiedResidueViolations, type PreparsedVerifiedResidueModule } from "./verified-residue-rule.ts";

/**
 * The repository root, derived from THIS FILE rather than from the process cwd.
 *
 * The default used to be `process.cwd()` and nothing verified that cwd was the repository, so running
 * the checker from anywhere else scanned a directory containing no `server/` and no `src/`, found no
 * files, and printed "passed: 0 violations found" with exit 0. A guard that passes because it looked at
 * nothing is precisely the failure this file exists to catch elsewhere; it should not commit it itself.
 */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export type BoundaryRuleId =
  | "SERVER_CANNOT_IMPORT_NON_SHARED_CLIENT"
  | "CLIENT_CANNOT_IMPORT_SERVER"
  | "SHARED_CANNOT_IMPORT_OUTSIDE"
  | "SERVER_CANNOT_IMPORT_SCRIPTS"
  | "STORES_CANNOT_IMPORT_COMPONENTS"
  | "ONLY_ITS_MODULE_CONSTRUCTS_VERIFIED_RESIDUE"
  | "SERVICES_CANNOT_IMPORT_ROUTES"
  | "ROUTES_CANNOT_IMPORT_SQLITE"
  | "PROD_CANNOT_IMPORT_TESTS"
  | LayerRuleId;

export interface BoundaryViolation {
  file: string;
  line: number;
  importPath: string;
  rule: BoundaryRuleId;
  message: string;
}

const IGNORED_DIRS = new Set([
  "node_modules",
  "dist",
  "scratch",
  "temp_jobs",
  ".git",
  ".gemini",
  ".e2e",
  "coverage",
  "graphify-out",
  "logs",
  ".venv",
  ".antigravity",
  ".kilo",
  ".zvec-grep",
]);
const WORKING_TREE_DIRS = ["server", "src", "scripts", "tests", "tools", "deploy"] as const;
const SERVER_FILE_EXTS = [".ts", ".js", ".cjs", ".mjs"] as const;
const SRC_FILE_EXTS = [".ts", ".tsx", ".js", ".jsx"] as const;
const FORBIDDEN_ROUTE_STORAGE_PACKAGES = new Set(["node:sqlite", "sqlite", "ioredis"]);

function isLocalSpecifier(specifier: string): boolean {
  return specifier.startsWith(".") || specifier.startsWith("@/") || specifier === "@";
}

function toPosixRel(resolvedRoot: string, absOrRel: string): string {
  return path.relative(resolvedRoot, path.resolve(resolvedRoot, absOrRel)).replace(/\\/g, "/");
}

interface WorkingTreeIndex {
  exactSet: Set<string>;
  lowerMap: Map<string, string>;
  serverFiles: string[];
  srcFiles: string[];
}

function scanWorkingTree(resolvedRoot: string): WorkingTreeIndex {
  const exactSet = new Set<string>();
  const lowerMap = new Map<string, string>();
  const serverFiles: string[] = [];
  const srcFiles: string[] = [];
  const visitedRealDirs = new Set<string>();

  const recordFile = (fullPath: string, relPosix: string, bucket: "server" | "src" | "other"): void => {
    exactSet.add(relPosix);
    const lower = relPosix.toLowerCase();
    if (!lowerMap.has(lower)) lowerMap.set(lower, relPosix);
    if (bucket === "server" && SERVER_FILE_EXTS.some((ext) => relPosix.endsWith(ext))) {
      serverFiles.push(fullPath);
    } else if (bucket === "src" && SRC_FILE_EXTS.some((ext) => relPosix.endsWith(ext))) {
      srcFiles.push(fullPath);
    }
  };

  const walk = (absDir: string, relDir: string, bucket: "server" | "src" | "other"): void => {
    let realDir: string;
    try {
      realDir = fs.realpathSync(absDir);
    } catch {
      return;
    }
    const realKey = process.platform === "win32" ? realDir.toLowerCase() : realDir;
    if (visitedRealDirs.has(realKey)) return;
    visitedRealDirs.add(realKey);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const fullPath = path.join(absDir, entry.name);
      const relPosix = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(fullPath, relPosix, bucket);
      } else if (entry.isFile()) {
        recordFile(fullPath, relPosix, bucket);
      } else if (entry.isSymbolicLink()) {
        try {
          const stat = fs.statSync(fullPath);
          if (stat.isDirectory()) walk(fullPath, relPosix, bucket);
          else if (stat.isFile()) recordFile(fullPath, relPosix, bucket);
        } catch {
          // Broken symlink: skip
        }
      }
    }
  };

  for (const dirName of WORKING_TREE_DIRS) {
    const absDir = path.join(resolvedRoot, dirName);
    if (!fs.existsSync(absDir)) continue;
    const bucket = dirName === "server" ? "server" : dirName === "src" ? "src" : "other";
    walk(absDir, dirName, bucket);
  }

  const rootServerFile = path.join(resolvedRoot, "server.ts");
  if (fs.existsSync(rootServerFile)) {
    recordFile(rootServerFile, "server.ts", "server");
  }

  return { exactSet, lowerMap, serverFiles, srcFiles };
}

export function isInsideDir(targetPath: string, parentDir: string): boolean {
  const normTarget = path.resolve(targetPath).toLowerCase();
  const normParent = path.resolve(parentDir).toLowerCase();
  return normTarget === normParent || normTarget.startsWith(normParent + path.sep);
}

export function extractModuleSpecifiers(
  filePath: string,
  fileContent?: string,
): Array<{ specifier: string; line: number; typeOnly: boolean }> {
  const rawContent = fileContent !== undefined ? fileContent : fs.readFileSync(filePath, "utf-8");
  return extractAstModuleSpecifiers(filePath, rawContent, { includeViMock: false }).map((entry) => ({
    specifier: entry.specifier,
    line: entry.line,
    typeOnly: entry.typeOnly,
  }));
}

export function resolveImportTarget(
  importSpecifier: string,
  fromFile: string,
  rootDir: string,
  customFiles?: Map<string, string>,
): string | null {
  const normalizedCustom = customFiles
    ? new Set(Array.from(customFiles.keys(), (k) => path.resolve(k).toLowerCase()))
    : null;
  const exists = (candidate: string): boolean => {
    if (normalizedCustom?.has(path.resolve(candidate).toLowerCase())) return true;
    try {
      return fs.existsSync(candidate) && fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  };
  return resolveModuleTarget(importSpecifier, fromFile, rootDir, exists);
}

export function checkBoundaries(rootDir: string = REPO_ROOT, customFiles?: Map<string, string>): BoundaryViolation[] {
  const resolvedRoot = path.resolve(rootDir);
  if (
    !customFiles &&
    (!fs.existsSync(path.join(resolvedRoot, "server")) || !fs.existsSync(path.join(resolvedRoot, "src")))
  ) {
    throw new Error(
      `boundary check: "${rootDir}" is not the repository root (no server/ and src/), so scanning it would report success while checking nothing`,
    );
  }

  const violations: BoundaryViolation[] = [];
  const serverDir = path.resolve(resolvedRoot, "server");
  const serverServicesDir = path.resolve(resolvedRoot, "server", "services");
  const serverRoutesDir = path.resolve(resolvedRoot, "server", "routes");
  const serverRoutesBarrel = path.resolve(resolvedRoot, "server", "routes.ts");
  const srcDir = path.resolve(resolvedRoot, "src");
  const sharedDir = path.resolve(resolvedRoot, "src", "shared");
  const srcTestSupportDir = path.resolve(resolvedRoot, "src", "test");
  const srcDevSupportDir = path.resolve(resolvedRoot, "src", "dev");
  const rootServerFile = path.resolve(resolvedRoot, "server.ts");
  const scriptsDir = path.resolve(resolvedRoot, "scripts");
  const storesDir = path.resolve(resolvedRoot, "src", "stores");
  const componentsDir = path.resolve(resolvedRoot, "src", "components");

  const isTestFile = (p: string) =>
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(p) || /[\\/](__tests__|tests)[\\/]/.test(p);
  const isTestOrSupportFile = (p: string) =>
    isTestFile(p) || isInsideDir(p, srcTestSupportDir) || isInsideDir(p, srcDevSupportDir);

  const workingTree = scanWorkingTree(resolvedRoot);
  const customExactSet = new Set<string>();
  const customLowerMap = new Map<string, string>();
  const customContentByLowerAbs = new Map<string, string>();

  if (customFiles) {
    for (const [rawKey, content] of customFiles.entries()) {
      const absKey = path.resolve(resolvedRoot, rawKey);
      const relPosix = toPosixRel(resolvedRoot, absKey);
      customExactSet.add(relPosix);
      const lowerRel = relPosix.toLowerCase();
      if (!customLowerMap.has(lowerRel)) customLowerMap.set(lowerRel, relPosix);
      customContentByLowerAbs.set(absKey.toLowerCase(), content);
    }
  }

  const readFileFast = (filePath: string): string => {
    if (customFiles) {
      const direct = customFiles.get(filePath);
      if (direct !== undefined) return direct;
      const lower = customContentByLowerAbs.get(path.resolve(resolvedRoot, filePath).toLowerCase());
      if (lower !== undefined) return lower;
    }
    return fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf-8") : "";
  };

  const resolveFast = (importSpecifier: string, fromFile: string): string | null => {
    if (!isLocalSpecifier(importSpecifier)) return null;
    let matchedCanonical: string | null = null;
    const exists = (candidate: string): boolean => {
      const relPosix = toPosixRel(resolvedRoot, candidate);
      if (customFiles) {
        if (customExactSet.has(relPosix)) {
          matchedCanonical = relPosix;
          return true;
        }
        const customCanon = customLowerMap.get(relPosix.toLowerCase());
        if (customCanon !== undefined) {
          matchedCanonical = customCanon;
          return true;
        }
      }
      if (workingTree.exactSet.has(relPosix)) {
        matchedCanonical = relPosix;
        return true;
      }
      const diskCanon = workingTree.lowerMap.get(relPosix.toLowerCase());
      if (diskCanon !== undefined) {
        matchedCanonical = diskCanon;
        return true;
      }
      return false;
    };
    const resolved = resolveModuleTarget(importSpecifier, fromFile, resolvedRoot, exists);
    if (!resolved) return null;
    return matchedCanonical ? path.resolve(resolvedRoot, matchedCanonical) : resolved;
  };

  let serverFiles: string[];
  let srcFiles: string[];

  if (customFiles) {
    serverFiles = Array.from(customFiles.keys()).filter(
      (f) => isInsideDir(f, serverDir) || path.resolve(f).toLowerCase() === rootServerFile.toLowerCase(),
    );
    srcFiles = Array.from(customFiles.keys()).filter((f) => isInsideDir(f, srcDir));
  } else {
    serverFiles = workingTree.serverFiles;
    srcFiles = workingTree.srcFiles;
  }

  const preparsedLayer = new Map<string, { edges: PreparsedLayerEdge[] }>();
  const preparsedResidue = new Map<string, PreparsedVerifiedResidueModule>();

  // 1. Check Server Files
  for (const filePath of serverFiles) {
    const relFromRoot = path.relative(resolvedRoot, filePath).replace(/\\/g, "/");
    const fileIsTest = isTestOrSupportFile(filePath);
    const inServices = isInsideDir(filePath, serverServicesDir);
    const inRoutes =
      isInsideDir(filePath, serverRoutesDir) ||
      path.resolve(filePath).toLowerCase() === serverRoutesBarrel.toLowerCase();

    const content = readFileFast(filePath);
    const parsed = parseTsModule(filePath, content);
    const imports = extractAstModuleSpecifiersFromParsed(parsed, { includeViMock: false });
    const edges: PreparsedLayerEdge[] = [];

    for (const { specifier, line } of imports) {
      // Rule 8: Route handlers cannot open SQLite or Redis connections directly
      if (inRoutes && !fileIsTest && FORBIDDEN_ROUTE_STORAGE_PACKAGES.has(specifier)) {
        violations.push({
          file: relFromRoot,
          line,
          importPath: specifier,
          rule: "ROUTES_CANNOT_IMPORT_SQLITE",
          message: `Route module imports storage driver "${specifier}" directly. Move persistence/locking into server/services/ or server/auth/ with lazy initialization.`,
        });
      }

      const resolved = resolveFast(specifier, filePath);
      edges.push({ specifier, line, resolved });
      if (!resolved) continue;

      if (isInsideDir(resolved, srcDir) && !isInsideDir(resolved, sharedDir)) {
        violations.push({
          file: relFromRoot,
          line,
          importPath: specifier,
          rule: "SERVER_CANNOT_IMPORT_NON_SHARED_CLIENT",
          message: `Server file imports from client outside of src/shared: "${specifier}". Move shared primitives to src/shared/.`,
        });
      }

      if (isInsideDir(resolved, scriptsDir) && !fileIsTest) {
        violations.push({
          file: relFromRoot,
          line,
          importPath: specifier,
          rule: "SERVER_CANNOT_IMPORT_SCRIPTS",
          message: `Server file imports from scripts/, which is tooling: "${specifier}". Move the implementation into server/ and leave a thin CLI wrapper in scripts/.`,
        });
      }

      // Rule 7: Services layer cannot import upward from routes layer
      const targetInRoutes =
        isInsideDir(resolved, serverRoutesDir) ||
        path.resolve(resolved).toLowerCase() === serverRoutesBarrel.toLowerCase();
      if (inServices && targetInRoutes) {
        violations.push({
          file: relFromRoot,
          line,
          importPath: specifier,
          rule: "SERVICES_CANNOT_IMPORT_ROUTES",
          message: `Service module imports upward from server/routes: "${specifier}". Move shared server contracts or state down into server/services/.`,
        });
      }

      // Rule 9: Production modules cannot import test files
      if (!fileIsTest && isTestFile(resolved)) {
        violations.push({
          file: relFromRoot,
          line,
          importPath: specifier,
          rule: "PROD_CANNOT_IMPORT_TESTS",
          message: `Production module imports test file "${specifier}". Extract shared fixtures or helpers to a non-test module.`,
        });
      }
    }

    if (!fileIsTest) {
      preparsedLayer.set(filePath, { edges });
    }
    if (!isTestFile(filePath)) {
      preparsedResidue.set(filePath, { code: content, program: parsed.program, lineOf: parsed.lineOf });
    }
  }

  // 2. Check Client Files & Shared Files
  for (const filePath of srcFiles) {
    const relFromRoot = path.relative(resolvedRoot, filePath).replace(/\\/g, "/");
    const isShared = isInsideDir(filePath, sharedDir);
    const fileIsTest = isTestOrSupportFile(filePath);
    const content = readFileFast(filePath);
    const parsed = parseTsModule(filePath, content);
    const imports = extractAstModuleSpecifiersFromParsed(parsed, { includeViMock: false });
    const edges: PreparsedLayerEdge[] = [];

    for (const { specifier, line } of imports) {
      const resolved = resolveFast(specifier, filePath);
      edges.push({ specifier, line, resolved });
      if (!resolved) continue;

      const resolvedLower = path.resolve(resolved).toLowerCase();
      const isServerTarget =
        isInsideDir(resolved, serverDir) || resolvedLower === rootServerFile.toLowerCase();

      // Rule 2: Client cannot import server
      if (!isShared && isServerTarget) {
        violations.push({
          file: relFromRoot,
          line,
          importPath: specifier,
          rule: "CLIENT_CANNOT_IMPORT_SERVER",
          message: `Client file imports from server: "${specifier}". Client must communicate via API client or shared contracts.`,
        });
      }

      // Rule 3: Shared cannot import outside src/shared. Its tests may still use tooling (scripts/, tests/).
      const testUsesTooling = fileIsTest && !isServerTarget && !isInsideDir(resolved, srcDir);
      if (isShared && !isInsideDir(resolved, sharedDir) && !testUsesTooling) {
        violations.push({
          file: relFromRoot,
          line,
          importPath: specifier,
          rule: "SHARED_CANNOT_IMPORT_OUTSIDE",
          message: `Shared module imports outside src/shared: "${specifier}". Shared modules must be pure and self-contained.`,
        });
      }

      // Rule 5: Store cannot import components (unconditional now that reportStatus lives in src/shared/)
      if (isInsideDir(filePath, storesDir) && isInsideDir(resolved, componentsDir)) {
        violations.push({
          file: relFromRoot,
          line,
          importPath: specifier,
          rule: "STORES_CANNOT_IMPORT_COMPONENTS",
          message: `Store module imports from src/components: "${specifier}". Move the shared logic into src/shared/.`,
        });
      }

      // Rule 9: Production modules cannot import test files
      if (!fileIsTest && isTestFile(resolved)) {
        violations.push({
          file: relFromRoot,
          line,
          importPath: specifier,
          rule: "PROD_CANNOT_IMPORT_TESTS",
          message: `Production module imports test file "${specifier}". Extract shared fixtures or helpers to a non-test module.`,
        });
      }
    }

    if (!fileIsTest) {
      preparsedLayer.set(filePath, { edges });
    }
    if (!isTestFile(filePath)) {
      preparsedResidue.set(filePath, { code: content, program: parsed.program, lineOf: parsed.lineOf });
    }
  }

  // Layer rules: inward-only dependencies per layer and no test tooling in production (see `layer-rules.ts`).
  violations.push(
    ...layerRuleViolations(
      [...serverFiles, ...srcFiles],
      resolvedRoot,
      readFileFast,
      resolveFast,
      isTestOrSupportFile,
      preparsedLayer,
    ),
  );

  // Rule 6: only its own module may construct a VerifiedResidue (see `verified-residue-rule.ts`).
  violations.push(
    ...verifiedResidueViolations(
      [...serverFiles, ...srcFiles],
      resolvedRoot,
      readFileFast,
      isTestFile,
      preparsedResidue,
    ),
  );

  return violations;
}

// CLI runner
const currentFilePath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFilePath)) {
  const cacheOpts = { env: process.env, argv: process.argv };
  const probe = probeTreeCache<{ ok: true }>(REPO_ROOT, "check-boundaries", cacheOpts);
  if (probe.hit) {
    console.log("\x1b[32m✔ Architectural boundary check passed: 0 violations found.\x1b[0m");
    process.exit(0);
  }
  const violations = checkBoundaries();
  if (violations.length === 0) {
    if (probe.snapshot) {
      saveTreeCacheGate(REPO_ROOT, "check-boundaries", probe.snapshot, { ok: true }, cacheOpts);
    }
    console.log("\x1b[32m✔ Architectural boundary check passed: 0 violations found.\x1b[0m");
    process.exit(0);
  } else {
    console.error(`\x1b[31m✖ Architectural boundary check failed: ${violations.length} violation(s) found:\x1b[0m\n`);
    for (const v of violations) {
      console.error(`  \x1b[33m${v.file}:${v.line}\x1b[0m [${v.rule}]`);
      console.error(`    ${v.message}\n`);
    }
    process.exit(1);
  }
}
