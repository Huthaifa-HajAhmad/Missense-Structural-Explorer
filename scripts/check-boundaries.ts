import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { extractAstModuleSpecifiers, resolveModuleTarget, stripCommentsAst } from "./lib/ast.ts";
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
  | "NO_SERVER_RUNTIME_CYCLES";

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

interface RuntimeEdge {
  toNorm: string;
  specifier: string;
  line: number;
}

/**
 * Detects pure-runtime (`!typeOnly`) import cycles across non-test server modules via Tarjan's SCC.
 */
function findServerRuntimeCycleViolations(
  nonTestServerFiles: string[],
  edgesByFile: ReadonlyMap<string, RuntimeEdge[]>,
  fileByNorm: ReadonlyMap<string, string>,
  rootDir: string,
): BoundaryViolation[] {
  const violations: BoundaryViolation[] = [];
  let nextIndex = 0;
  const stack: string[] = [];
  const onStack = new Set<string>();
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const sccs: string[][] = [];

  const strongConnect = (v: string): void => {
    indices.set(v, nextIndex);
    lowlink.set(v, nextIndex);
    nextIndex++;
    stack.push(v);
    onStack.add(v);

    for (const edge of edgesByFile.get(v) ?? []) {
      const w = edge.toNorm;
      if (!fileByNorm.has(w)) continue;
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const component: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        onStack.delete(w);
        component.push(w);
      } while (w !== v);

      if (component.length > 1) {
        sccs.push(component);
      }
    }
  };

  const sortedNodes = nonTestServerFiles
    .map((f) => path.resolve(f).toLowerCase())
    .sort((a, b) => a.localeCompare(b));

  for (const node of sortedNodes) {
    if (!indices.has(node)) {
      strongConnect(node);
    }
  }

  for (const component of sccs) {
    const memberSet = new Set(component);
    const sortedMembers = [...component].sort((a, b) => a.localeCompare(b));
    const entryNorm = sortedMembers[0];
    const entryFile = fileByNorm.get(entryNorm)!;
    const cycleEdge = (edgesByFile.get(entryNorm) ?? []).find((e) => memberSet.has(e.toNorm));
    const readableMembers = sortedMembers
      .map((m) => path.relative(rootDir, fileByNorm.get(m)!).replace(/\\/g, "/"))
      .join(" <-> ");

    violations.push({
      file: path.relative(rootDir, entryFile).replace(/\\/g, "/"),
      line: cycleEdge?.line ?? 1,
      importPath: cycleEdge?.specifier ?? "",
      rule: "NO_SERVER_RUNTIME_CYCLES",
      message: `Runtime circular import cycle detected across server modules (${readableMembers}). Extract shared leaf helpers or use \`import type\`.`,
    });
  }

  return violations;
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

  const nonTestServerFiles: string[] = [];
  const serverFileByNorm = new Map<string, string>();
  const runtimeServerEdges = new Map<string, RuntimeEdge[]>();

  // 1. Check Server Files
  for (const filePath of serverFiles) {
    const relFromRoot = path.relative(rootDir, filePath).replace(/\\/g, "/");
    const fileIsTest = isTestOrSupportFile(filePath);
    const inServices = isInsideDir(filePath, serverServicesDir);
    const inRoutes =
      isInsideDir(filePath, serverRoutesDir) ||
      path.resolve(filePath).toLowerCase() === serverRoutesBarrel.toLowerCase();

    if (!fileIsTest) {
      const norm = path.resolve(filePath).toLowerCase();
      nonTestServerFiles.push(filePath);
      serverFileByNorm.set(norm, filePath);
      runtimeServerEdges.set(norm, []);
    }

    const content = customFiles ? readCustomOrDisk(filePath, customFiles) : undefined;
    const imports = extractModuleSpecifiers(filePath, content);

    for (const { specifier, line, typeOnly } of imports) {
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

      if (
        !fileIsTest &&
        !typeOnly &&
        (isInsideDir(resolved, serverDir) || path.resolve(resolved).toLowerCase() === rootServerFile.toLowerCase()) &&
        !isTestOrSupportFile(resolved)
      ) {
        const fromNorm = path.resolve(filePath).toLowerCase();
        runtimeServerEdges.get(fromNorm)?.push({
          toNorm: path.resolve(resolved).toLowerCase(),
          specifier,
          line,
        });
      }
    }
  }

  // Rule 10: Zero runtime circular imports across non-test server modules
  violations.push(
    ...findServerRuntimeCycleViolations(nonTestServerFiles, runtimeServerEdges, serverFileByNorm, rootDir),
  );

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
      const isNonSharedClientTarget = isInsideDir(resolved, srcDir) && !isInsideDir(resolved, sharedDir);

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

      // Rule 3: Shared cannot import outside src/shared
      if (isShared && (isServerTarget || isNonSharedClientTarget)) {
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
