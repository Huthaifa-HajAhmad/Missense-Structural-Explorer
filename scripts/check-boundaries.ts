import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { extractAstModuleSpecifiers, resolveModuleTarget, stripCommentsAst } from "./lib/ast.ts";
import { layerRuleViolations, type LayerRuleId } from "./layer-rules.ts";
import { verifiedResidueViolations } from "./verified-residue-rule.ts";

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

const IGNORED_DIRS = new Set(["node_modules", "dist", "scratch", "temp_jobs", ".git", ".gemini"]);
const FORBIDDEN_ROUTE_STORAGE_PACKAGES = new Set(["node:sqlite", "sqlite", "ioredis"]);

function getFilesRecursively(dir: string, extensions: string[]): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });

  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...getFilesRecursively(fullPath, extensions));
    } else if (extensions.some((ext) => entry.name.endsWith(ext))) {
      results.push(fullPath);
    }
  }

  return results;
}

export function isInsideDir(targetPath: string, parentDir: string): boolean {
  const normTarget = path.resolve(targetPath).toLowerCase();
  const normParent = path.resolve(parentDir).toLowerCase();
  return normTarget === normParent || normTarget.startsWith(normParent + path.sep);
}

/** AST-backed comment stripper (replaces the old URL-breaking regex implementation). */
export function stripCommentsPreservingLineNumbers(code: string, filePath = "module.tsx"): string {
  return stripCommentsAst(filePath, code);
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

function readCustomOrDisk(filePath: string, customFiles?: Map<string, string>): string {
  if (customFiles) {
    if (customFiles.has(filePath)) return customFiles.get(filePath)!;
    const targetNorm = path.resolve(filePath).toLowerCase();
    for (const [k, v] of customFiles.entries()) {
      if (path.resolve(k).toLowerCase() === targetNorm) return v;
    }
  }
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf-8") : "";
}

export function checkBoundaries(rootDir: string = REPO_ROOT, customFiles?: Map<string, string>): BoundaryViolation[] {
  if (
    !customFiles &&
    (!fs.existsSync(path.join(rootDir, "server")) || !fs.existsSync(path.join(rootDir, "src")))
  ) {
    throw new Error(
      `boundary check: "${rootDir}" is not the repository root (no server/ and src/), so scanning it would report success while checking nothing`,
    );
  }

  const violations: BoundaryViolation[] = [];
  const serverDir = path.resolve(rootDir, "server");
  const serverServicesDir = path.resolve(rootDir, "server", "services");
  const serverRoutesDir = path.resolve(rootDir, "server", "routes");
  const serverRoutesBarrel = path.resolve(rootDir, "server", "routes.ts");
  const srcDir = path.resolve(rootDir, "src");
  const sharedDir = path.resolve(rootDir, "src", "shared");
  const srcTestSupportDir = path.resolve(rootDir, "src", "test");
  const srcDevSupportDir = path.resolve(rootDir, "src", "dev");
  const rootServerFile = path.resolve(rootDir, "server.ts");
  const scriptsDir = path.resolve(rootDir, "scripts");
  const storesDir = path.resolve(rootDir, "src", "stores");
  const componentsDir = path.resolve(rootDir, "src", "components");

  const isTestFile = (p: string) =>
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(p) || /[\\/](__tests__|tests)[\\/]/.test(p);
  const isTestOrSupportFile = (p: string) =>
    isTestFile(p) || isInsideDir(p, srcTestSupportDir) || isInsideDir(p, srcDevSupportDir);

  let serverFiles: string[];
  let srcFiles: string[];

  if (customFiles) {
    serverFiles = Array.from(customFiles.keys()).filter(
      (f) => isInsideDir(f, serverDir) || path.resolve(f).toLowerCase() === rootServerFile.toLowerCase(),
    );
    srcFiles = Array.from(customFiles.keys()).filter((f) => isInsideDir(f, srcDir));
  } else {
    serverFiles = getFilesRecursively(serverDir, [".ts", ".js", ".cjs", ".mjs"]);
    if (fs.existsSync(rootServerFile)) {
      serverFiles.push(rootServerFile);
    }
    srcFiles = getFilesRecursively(srcDir, [".ts", ".tsx", ".js", ".jsx"]);
  }

  // 1. Check Server Files
  for (const filePath of serverFiles) {
    const relFromRoot = path.relative(rootDir, filePath).replace(/\\/g, "/");
    const fileIsTest = isTestOrSupportFile(filePath);
    const inServices = isInsideDir(filePath, serverServicesDir);
    const inRoutes =
      isInsideDir(filePath, serverRoutesDir) ||
      path.resolve(filePath).toLowerCase() === serverRoutesBarrel.toLowerCase();

    const content = customFiles ? readCustomOrDisk(filePath, customFiles) : undefined;
    const imports = extractModuleSpecifiers(filePath, content);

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

      const resolved = resolveImportTarget(specifier, filePath, rootDir, customFiles);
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
  }


  // 2. Check Client Files & Shared Files
  for (const filePath of srcFiles) {
    const relFromRoot = path.relative(rootDir, filePath).replace(/\\/g, "/");
    const isShared = isInsideDir(filePath, sharedDir);
    const fileIsTest = isTestOrSupportFile(filePath);
    const content = customFiles ? readCustomOrDisk(filePath, customFiles) : undefined;
    const imports = extractModuleSpecifiers(filePath, content);

    for (const { specifier, line } of imports) {
      const resolved = resolveImportTarget(specifier, filePath, rootDir, customFiles);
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
  }

  // Layer rules: inward-only dependencies per layer and no test tooling in production (see `layer-rules.ts`).
  violations.push(
    ...layerRuleViolations(
      [...serverFiles, ...srcFiles],
      rootDir,
      (file) => readCustomOrDisk(file, customFiles),
      (specifier, fromFile) => resolveImportTarget(specifier, fromFile, rootDir, customFiles),
      isTestOrSupportFile,
    ),
  );

  // Rule 6: only its own module may construct a VerifiedResidue (see `verified-residue-rule.ts`).
  violations.push(
    ...verifiedResidueViolations(
      [...serverFiles, ...srcFiles],
      rootDir,
      (file) => readCustomOrDisk(file, customFiles),
      isTestFile,
    ),
  );

  return violations;
}

// CLI runner
const currentFilePath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFilePath)) {
  const violations = checkBoundaries();
  if (violations.length === 0) {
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
