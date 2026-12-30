import { builtinModules } from "node:module";
import path from "node:path";
import { extractAstModuleSpecifiers } from "./lib/ast.ts";

/**
 * Layer rules that `check-boundaries.ts` runs after its own import rules.
 *
 * They keep each layer pointing inward: browser code stays free of Node and server packages, `src/shared/`
 * stays pure, `src/types/` and `src/api/` stay below the UI, worker threads stay below HTTP, and no
 * production file imports test tooling. Test and support files are skipped, because they legitimately
 * reach across layers.
 */

export type LayerRuleId =
  | "SHARED_CANNOT_IMPORT_IMPURE_PACKAGE"
  | "CLIENT_CANNOT_IMPORT_NODE_OR_SERVER_PACKAGES"
  | "CLIENT_CANNOT_IMPORT_TOOLING"
  | "PROD_CANNOT_IMPORT_TEST_PACKAGES"
  | "TYPES_CANNOT_IMPORT_RUNTIME_LAYERS"
  | "API_CANNOT_IMPORT_UI_OR_STATE"
  | "WORKERS_CANNOT_IMPORT_HTTP_LAYER";

export interface LayerViolation {
  file: string;
  line: number;
  importPath: string;
  rule: LayerRuleId;
  message: string;
}

/** The only packages `src/shared/` may import: it runs in the browser bundle and in Node workers alike. */
const ALLOWED_SHARED_PACKAGES = new Set(["zod"]);

const SERVER_ONLY_PACKAGES = new Set([
  "express", "express-rate-limit", "helmet", "cors", "compression", "ioredis", "piscina", "dotenv",
  "@grpc/grpc-js", "@grpc/proto-loader",
]);
const NODE_BUILTINS = new Set(builtinModules);
const TEST_PACKAGES = new Set(["vitest", "fast-check", "e2e", "jsdom"]);
const TEST_PACKAGE_SCOPES = ["@testing-library/", "@e2e-dev/", "@vitest/"];

/** Which layer a file belongs to, and where its imports may point. Paths are lowercase and absolute. */
interface Layout {
  rootDir: string;
  src: string;
  shared: string;
  types: string;
  typesFile: string;
  api: string;
  uiAndState: string[];
  workers: string;
  httpLayer: string[];
  httpFiles: string[];
  tooling: string[];
}

interface ImportEdge {
  rel: string;
  specifier: string;
  line: number;
  /** The file it points at, or null for a package. */
  target: string | null;
}

function norm(p: string): string {
  return path.resolve(p).toLowerCase();
}

function inside(target: string, dir: string): boolean {
  return target === dir || target.startsWith(dir + path.sep);
}

function insideAny(target: string, dirs: string[]): boolean {
  return dirs.some((dir) => inside(target, dir));
}

function layoutOf(rootDir: string): Layout {
  const at = (...parts: string[]) => norm(path.join(rootDir, ...parts));
  return {
    rootDir,
    src: at("src"),
    shared: at("src", "shared"),
    types: at("src", "types"),
    typesFile: at("src", "types.ts"),
    api: at("src", "api"),
    uiAndState: [at("src", "components"), at("src", "stores"), at("src", "hooks")],
    workers: at("server", "workers"),
    httpLayer: [at("server", "routes")],
    httpFiles: [at("server", "routes.ts"), at("server", "express-config.ts"), at("server", "middleware.ts")],
    tooling: [at("scripts"), at("tools"), at("deploy"), at("tests"), at("src", "test"), at("src", "dev")],
  };
}

/** `@scope/name/sub` gives `@scope/name`; `node:fs` and `fs/promises` give `fs`. */
function packageNameOf(specifier: string): string {
  const bare = specifier.replace(/^node:/, "");
  const parts = bare.split("/");
  return bare.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

function isTestPackage(pkg: string): boolean {
  return TEST_PACKAGES.has(pkg) || TEST_PACKAGE_SCOPES.some((scope) => pkg.startsWith(scope));
}

function isNodeOrServerPackage(specifier: string, pkg: string): boolean {
  return specifier.startsWith("node:") || NODE_BUILTINS.has(pkg) || SERVER_ONLY_PACKAGES.has(pkg);
}

function isLocalSpecifier(specifier: string): boolean {
  return specifier.startsWith(".") || specifier.startsWith("@/") || specifier === "@";
}

function violation(edge: ImportEdge, rule: LayerRuleId, message: string): LayerViolation {
  return { file: edge.rel, line: edge.line, importPath: edge.specifier, rule, message };
}

function packageViolations(file: string, edge: ImportEdge, layout: Layout): LayerViolation[] {
  const pkg = packageNameOf(edge.specifier);
  const found: LayerViolation[] = [];
  if (isTestPackage(pkg)) {
    found.push(violation(edge, "PROD_CANNOT_IMPORT_TEST_PACKAGES", `Production file imports the test package "${edge.specifier}".`));
  }
  if (inside(file, layout.shared) && !ALLOWED_SHARED_PACKAGES.has(pkg)) {
    found.push(violation(edge, "SHARED_CANNOT_IMPORT_IMPURE_PACKAGE",
      `src/shared/ runs in the browser and in Node, so it may import only [${[...ALLOWED_SHARED_PACKAGES].join(", ")}], not "${edge.specifier}".`));
  } else if (inside(file, layout.src) && isNodeOrServerPackage(edge.specifier, pkg)) {
    found.push(violation(edge, "CLIENT_CANNOT_IMPORT_NODE_OR_SERVER_PACKAGES",
      `Browser code imports the Node or server package "${edge.specifier}".`));
  }
  if (inside(file, layout.workers) && pkg === "express") {
    found.push(violation(edge, "WORKERS_CANNOT_IMPORT_HTTP_LAYER", `Worker thread imports Express ("${edge.specifier}").`));
  }
  return found;
}

function isTypesLayer(file: string, layout: Layout): boolean {
  return inside(file, layout.types) || file === layout.typesFile;
}

function localViolations(file: string, edge: ImportEdge, target: string, layout: Layout): LayerViolation[] {
  const found: LayerViolation[] = [];
  if (inside(file, layout.src) && !inside(file, layout.shared) && insideAny(target, layout.tooling)) {
    found.push(violation(edge, "CLIENT_CANNOT_IMPORT_TOOLING",
      `Browser code imports "${edge.specifier}" from tooling (scripts/, tools/, deploy/, tests/, src/test/ or src/dev/).`));
  }
  const runtimeClient = inside(target, layout.src) && !inside(target, layout.shared) && !isTypesLayer(target, layout);
  if (isTypesLayer(file, layout) && runtimeClient) {
    found.push(violation(edge, "TYPES_CANNOT_IMPORT_RUNTIME_LAYERS",
      `src/types may depend only on src/types and src/shared, not "${edge.specifier}".`));
  }
  if (inside(file, layout.api) && insideAny(target, layout.uiAndState)) {
    found.push(violation(edge, "API_CANNOT_IMPORT_UI_OR_STATE",
      `src/api imports the components, hooks or stores layer ("${edge.specifier}"). Keep the API client below the UI.`));
  }
  if (inside(file, layout.workers) && (insideAny(target, layout.httpLayer) || layout.httpFiles.includes(target))) {
    found.push(violation(edge, "WORKERS_CANNOT_IMPORT_HTTP_LAYER",
      `Worker thread imports the HTTP layer ("${edge.specifier}"). Workers may use server/services, server/utils and src/shared.`));
  }
  return found;
}

type Resolve = (specifier: string, fromFile: string) => string | null;

function edgesOf(file: string, code: string, layout: Layout, resolve: Resolve): ImportEdge[] {
  const rel = path.relative(layout.rootDir, file).replace(/\\/g, "/");
  return extractAstModuleSpecifiers(file, code, { includeViMock: false }).map(({ specifier, line }) => {
    const resolved = isLocalSpecifier(specifier) ? resolve(specifier, file) : null;
    return { rel, specifier, line, target: resolved ? norm(resolved) : null };
  });
}

export interface PreparsedLayerEdge {
  specifier: string;
  line: number;
  resolved: string | null;
}

export function layerRuleViolations(
  files: readonly string[],
  rootDir: string,
  read: (file: string) => string,
  resolve: Resolve,
  isTestOrSupportFile: (file: string) => boolean,
  preparsed?: ReadonlyMap<string, { edges: readonly PreparsedLayerEdge[] }>,
): LayerViolation[] {
  const layout = layoutOf(rootDir);
  const found: LayerViolation[] = [];
  for (const file of files) {
    if (isTestOrSupportFile(file)) continue;
    const abs = norm(file);
    const cached = preparsed?.get(file);
    const edges = cached
      ? (() => {
          const rel = path.relative(layout.rootDir, file).replace(/\\/g, "/");
          return cached.edges.map((e) => ({
            rel,
            specifier: e.specifier,
            line: e.line,
            target: e.resolved ? norm(e.resolved) : null,
          }));
        })()
      : edgesOf(file, read(file), layout, resolve);
    for (const edge of edges) {
      if (edge.target) found.push(...localViolations(abs, edge, edge.target, layout));
      else if (!isLocalSpecifier(edge.specifier)) found.push(...packageViolations(abs, edge, layout));
    }
  }
  return found;
}
