import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync, visitorKeys } from "oxc-parser";
import type { Node } from "oxc-parser";
import { readDockerfiles } from "./check-verify-parity.ts";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export type ReproducibilityRule =
  | "NO_FLOATING_LATEST_IMAGE"
  | "IMMUTABLE_DOCKER_IMAGE"
  | "NODE_TOOLCHAIN_PARITY"
  | "PYTHON_VERSION_PIN"
  | "FROZEN_PYTHON_LOCKFILE"
  | "FROZEN_NODE_LOCKFILE"
  | "DOCKER_UV_PYTHON_COPY"
  | "OCI_PUBLIC_ASSETS_PARITY"
  | "OCI_BUILDER_COPY_CLOSURE"
  | "NVMRC_PRESENT";

export interface ReproducibilityViolation {
  file: string;
  line: number;
  rule: ReproducibilityRule;
  message: string;
}

export interface CheckBuildReproducibilityOptions {
  rootDir?: string;
  customDockerfiles?: Map<string, string>;
  customWorkflows?: Map<string, string>;
  customNvmrc?: string | null;
  customPythonVersion?: string | null;
  customAgentBundleScript?: string | null;
  customPackageJson?: string | null;
  checkCopyClosure?: boolean;
}

interface ParsedImageRef {
  raw: string;
  repo: string;
  tag: string | null;
  hasDigest: boolean;
}

function parseDockerImageRef(rawRef: string): ParsedImageRef {
  const atIndex = rawRef.indexOf("@");
  const digestPart = atIndex === -1 ? "" : rawRef.slice(atIndex + 1);
  const nameAndTag = atIndex === -1 ? rawRef : rawRef.slice(0, atIndex);
  const lastSlash = nameAndTag.lastIndexOf("/");
  const lastSegment = lastSlash === -1 ? nameAndTag : nameAndTag.slice(lastSlash + 1);
  const colonIndex = lastSegment.indexOf(":");

  const tag = colonIndex === -1 ? null : lastSegment.slice(colonIndex + 1);
  const repo =
    colonIndex === -1
      ? nameAndTag
      : `${lastSlash === -1 ? "" : `${nameAndTag.slice(0, lastSlash + 1)}`}${lastSegment.slice(0, colonIndex)}`;

  return {
    raw: rawRef,
    repo,
    tag,
    hasDigest: /^sha256:[0-9a-f]{64}$/i.test(digestPart),
  };
}

function validateDockerImageRef(
  ref: string,
  kind: "FROM" | "COPY --from=",
  relFile: string,
  lineNo: number,
  pinnedNodeVersion: string | null,
  violations: ReproducibilityViolation[],
): void {
  const parsed = parseDockerImageRef(ref);
  if (!parsed.tag || parsed.tag.toLowerCase() === "latest") {
    violations.push({
      file: relFile,
      line: lineNo,
      rule: "NO_FLOATING_LATEST_IMAGE",
      message: `Dockerfile \`${kind}\` reference "${ref}" uses floating \`:latest\` or an untagged image; pin an exact tag and @sha256 digest.`,
    });
    return;
  }

  if (!parsed.hasDigest) {
    violations.push({
      file: relFile,
      line: lineNo,
      rule: "IMMUTABLE_DOCKER_IMAGE",
      message: `Dockerfile \`${kind}\` reference "${ref}" must pin an immutable \`@sha256:...\` digest alongside tag ":${parsed.tag}".`,
    });
  }

  if ((parsed.repo === "node" || parsed.repo.endsWith("/node")) && pinnedNodeVersion) {
    if (parsed.tag !== pinnedNodeVersion && !parsed.tag.startsWith(`${pinnedNodeVersion}-`)) {
      violations.push({
        file: relFile,
        line: lineNo,
        rule: "NODE_TOOLCHAIN_PARITY",
        message: `Node image "${ref}" must match \`.nvmrc\` (${pinnedNodeVersion}), e.g. \`node:${pinnedNodeVersion}-...\`.`,
      });
    }
  }
}

function readOptionalTextFile(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function readWorkflowFiles(
  rootDir: string,
  custom: Map<string, string> | undefined,
  entries: fs.Dirent[] | undefined,
): Map<string, string> {
  if (custom) return custom;
  const dir = path.join(rootDir, ".github", "workflows");
  const out = new Map<string, string>();
  if (!entries) return out;
  for (const entry of entries) {
    if (!entry.isFile() || !/\.ya?ml$/.test(entry.name)) continue;
    const full = path.join(dir, entry.name);
    out.set(full, fs.readFileSync(full, "utf8"));
  }
  return out;
}

function checkUvPythonPins(
  trimmedLine: string,
  relFile: string,
  lineNo: number,
  pinnedPython: string | null,
  violations: ReproducibilityViolation[],
): void {
  if (!pinnedPython) return;

  const installMatch = trimmedLine.match(/\buv\s+python\s+install\s+([^\s&|;]+)/);
  if (installMatch && installMatch[1] !== pinnedPython) {
    violations.push({
      file: relFile,
      line: lineNo,
      rule: "PYTHON_VERSION_PIN",
      message: `\`uv python install ${installMatch[1]}\` must match exact \`tools/.python-version\` (${pinnedPython}).`,
    });
  }

  const syncMatch = trimmedLine.match(/\buv\s+sync\b([^#\r\n]*)/);
  if (syncMatch) {
    const pyFlag = syncMatch[1].match(/(?:--python|-p)(?:=|\s+)([^\s&|;]+)/);
    if (pyFlag && pyFlag[1] !== pinnedPython) {
      violations.push({
        file: relFile,
        line: lineNo,
        rule: "PYTHON_VERSION_PIN",
        message: `\`uv sync --python ${pyFlag[1]}\` must match exact \`tools/.python-version\` (${pinnedPython}).`,
      });
    }
  }
}

const TS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"];
const RESOLVE_CANDIDATE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".mjs", ".cjs", ".js", ".json"];
const INDEX_CANDIDATES = ["index.ts", "index.tsx", "index.mts", "index.js"];

const IGNORED_DIR_NAMES = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "coverage",
  ".venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  "logs",
  "temp_jobs",
  "scratch",
  ".e2e",
  "graphify-out",
  ".clavix",
  ".antigravity",
  ".kilo",
]);

const IGNORED_REL_DIRS = new Set([
  "tools/p2rank",
  "tools/vesm",
  "tools/foldx",
  "tools/foldx_linux",
  "tools/graft",
  "tools/brand-mark/.browser-profile",
  "data/benchmark-structures",
]);

interface RepoFileIndex {
  files: Set<string>;
  dirs: Set<string>;
  resolveCache: Map<string, string | null>;
}

function buildRepoFileIndex(rootDir: string): RepoFileIndex {
  const files = new Set<string>();
  const dirs = new Set<string>();
  const resolveCache = new Map<string, string | null>();
  const visitedRealDirs = new Set<string>();
  const symlinkQueue: Array<{ absPath: string; relPath: string; realDir: string }> = [];

  let rootRealDir: string;
  try {
    rootRealDir = fs.realpathSync(rootDir);
  } catch {
    return { files, dirs, resolveCache };
  }
  visitedRealDirs.add(rootRealDir);

  const walk = (absDir: string, relDir: string, currentRealDir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const entryRel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (IGNORED_DIR_NAMES.has(entry.name) || IGNORED_REL_DIRS.has(entryRel)) continue;

      if (entry.isFile()) {
        files.add(entryRel);
      } else if (entry.isDirectory()) {
        dirs.add(entryRel);
        const childRealDir = path.join(currentRealDir, entry.name);
        visitedRealDirs.add(childRealDir);
        walk(path.join(absDir, entry.name), entryRel, childRealDir);
      } else if (entry.isSymbolicLink()) {
        const full = path.join(absDir, entry.name);
        let st: fs.Stats;
        try {
          st = fs.statSync(full);
        } catch {
          continue;
        }
        if (st.isFile()) {
          files.add(entryRel);
        } else if (st.isDirectory()) {
          dirs.add(entryRel);
          let realDir: string;
          try {
            realDir = fs.realpathSync(full);
          } catch {
            continue;
          }
          symlinkQueue.push({ absPath: full, relPath: entryRel, realDir });
        }
      }
    }
  };

  // Walk regular directories first so cycle symlinks cannot alias real paths.
  walk(rootDir, "", rootRealDir);
  while (symlinkQueue.length > 0) {
    const next = symlinkQueue.shift()!;
    if (visitedRealDirs.has(next.realDir)) continue;
    visitedRealDirs.add(next.realDir);
    walk(next.absPath, next.relPath, next.realDir);
  }
  return { files, dirs, resolveCache };
}

function probeRelativeTarget(files: Set<string>, norm: string): string | null {
  if (files.has(norm)) return norm;

  // Explicit extension (plus ESM `.js`/`.jsx` -> `.ts`/`.tsx` mapping)
  if (norm.endsWith(".js")) {
    const stem = norm.slice(0, -3);
    for (const ext of [".ts", ".tsx", ".mts"]) {
      const candidate = `${stem}${ext}`;
      if (files.has(candidate)) return candidate;
    }
  } else if (norm.endsWith(".jsx")) {
    const candidate = `${norm.slice(0, -4)}.tsx`;
    if (files.has(candidate)) return candidate;
  }

  for (const ext of RESOLVE_CANDIDATE_EXTS) {
    const candidate = `${norm}${ext}`;
    if (files.has(candidate)) return candidate;
  }
  for (const idx of INDEX_CANDIDATES) {
    const candidate = `${norm}/${idx}`;
    if (files.has(candidate)) return candidate;
  }
  return null;
}

function resolveRelativeTarget(index: RepoFileIndex, relBase: string): string | null {
  const norm = path.posix.normalize(relBase.replace(/\\/g, "/")).replace(/\/+$/, "");
  if (norm === "" || norm === "." || norm === ".." || norm.startsWith("../") || norm.startsWith("/")) {
    return null;
  }

  const cached = index.resolveCache.get(norm);
  if (cached !== undefined) return cached;

  const resolved = probeRelativeTarget(index.files, norm);
  index.resolveCache.set(norm, resolved);
  return resolved;
}

function walkTypeScriptSources(files: Set<string>, copiedDirs: Set<string>, copiedFiles: Set<string>): string[] {
  const hasTsExt = (name: string): boolean => TS_EXTENSIONS.some((ext) => name.endsWith(ext));
  const copiedDirPrefixes = [...copiedDirs].map((dir) => `${dir}/`);
  const out: string[] = [];

  for (const file of files) {
    if (!hasTsExt(file)) continue;
    if (copiedFiles.has(file) || copiedDirPrefixes.some((prefix) => file.startsWith(prefix))) {
      out.push(file);
    }
  }

  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function extractTsImports(relFile: string, source: string): Array<{ fileName: string; pos: number }> {
  const { program } = parseSync(relFile, source);
  const refs: Array<{ fileName: string; pos: number }> = [];

  const visit = (node: Node): void => {
    const rec = node as unknown as Record<string, any>;
    if (
      (node.type === "ImportDeclaration" ||
        node.type === "ExportAllDeclaration" ||
        node.type === "ExportNamedDeclaration") &&
      typeof rec.source?.value === "string"
    ) {
      refs.push({ fileName: rec.source.value, pos: rec.start ?? 0 });
    } else if (node.type === "ImportExpression" && rec.source?.type === "Literal" && typeof rec.source.value === "string") {
      refs.push({ fileName: rec.source.value, pos: rec.start ?? 0 });
    } else if (
      node.type === "CallExpression" &&
      rec.callee?.type === "Identifier" &&
      rec.callee.name === "require" &&
      rec.arguments?.[0]?.type === "Literal" &&
      typeof rec.arguments[0].value === "string"
    ) {
      refs.push({ fileName: rec.arguments[0].value, pos: rec.start ?? 0 });
    } else if (node.type === "TSImportType") {
      const arg = rec.argument ?? rec.source;
      const lit = arg?.type === "TSLiteralType" ? arg.literal : arg;
      if (lit?.type === "Literal" && typeof lit.value === "string") {
        refs.push({ fileName: lit.value, pos: rec.start ?? 0 });
      }
    }

    for (const key of visitorKeys[node.type] ?? []) {
      const value = rec[key];
      for (const item of Array.isArray(value) ? value : [value]) {
        if (item && typeof item === "object" && "type" in item) {
          visit(item as Node);
        }
      }
    }
  };

  visit(program);
  return refs;
}

function checkOciBuilderCopyClosure(
  rootDir: string,
  relDockerfile: string,
  content: string,
  getRepoIndex: () => RepoFileIndex,
  violations: ReproducibilityViolation[],
): void {
  const lines = content.split(/\r?\n/);

  interface StageCopyState {
    inStageWithVerifyImage: boolean;
    copiedDirs: Set<string>;
    copiedFiles: Set<string>;
    copySeenBeforeVerify: Array<{ sources: string[] }>;
    verifyImageLine: number | null;
  }

  let stage: StageCopyState | null = null;

  const analyzeStage = (s: StageCopyState | null): void => {
    if (!s || !s.inStageWithVerifyImage || s.verifyImageLine === null) return;
    const repoIndex = getRepoIndex();
    for (const item of s.copySeenBeforeVerify) {
      for (const rawSrc of item.sources) {
        if (rawSrc.includes("*") || rawSrc.includes("?")) continue;
        const norm = rawSrc.replace(/^\.\//, "").replace(/\/+$/, "");
        if (!norm || norm === ".") continue;
        if (repoIndex.dirs.has(norm)) s.copiedDirs.add(norm);
        else if (repoIndex.files.has(norm)) s.copiedFiles.add(norm);
      }
    }

    const isCopied = (relTarget: string): boolean => {
      if (s.copiedFiles.has(relTarget)) return true;
      for (const dir of s.copiedDirs) {
        if (relTarget === dir || relTarget.startsWith(`${dir}/`)) return true;
      }
      return false;
    };

    const sources = walkTypeScriptSources(repoIndex.files, s.copiedDirs, s.copiedFiles);
    for (const srcRel of sources) {
      const text = fs.readFileSync(path.join(rootDir, srcRel), "utf8");
      const importedFiles = extractTsImports(srcRel, text);
      for (const ref of importedFiles) {
        const spec = ref.fileName.split("?")[0];
        let baseRel: string | null = null;
        if (spec.startsWith("@/")) {
          baseRel = spec.slice(2);
        } else if (spec === "." || spec === ".." || spec.startsWith("./") || spec.startsWith("../")) {
          baseRel = path.posix.join(path.posix.dirname(srcRel), spec);
        }
        if (!baseRel) continue;

        const target = resolveRelativeTarget(repoIndex, baseRel);
        if (!target || isCopied(target)) continue;

        const line = text.slice(0, ref.pos).split(/\r?\n/).length;
        violations.push({
          file: relDockerfile,
          line: s.verifyImageLine,
          rule: "OCI_BUILDER_COPY_CLOSURE",
          message: `Builder copies \`${srcRel}\` (imports \`${target}\` at line ${line}), but \`${target}\` is not copied before \`npm run verify:image\`.`,
        });
      }
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const lineNo = i + 1;

    if (/^FROM\s+/i.test(trimmed)) {
      analyzeStage(stage);
      stage = {
        inStageWithVerifyImage: false,
        copiedDirs: new Set<string>(),
        copiedFiles: new Set<string>(),
        copySeenBeforeVerify: [],
        verifyImageLine: null,
      };
      continue;
    }

    if (!stage) continue;

    if (/^COPY\s+/i.test(trimmed) && !/^COPY\s+--from=/i.test(trimmed) && stage.verifyImageLine === null) {
      const tokens = trimmed
        .slice(4)
        .trim()
        .split(/\s+/)
        .filter((tok) => tok && !tok.startsWith("--"));
      if (tokens.length >= 2) {
        stage.copySeenBeforeVerify.push({ sources: tokens.slice(0, -1) });
      }
      continue;
    }

    if (/^RUN\b/.test(trimmed) && /\bnpm\s+run\s+verify:image\b/.test(trimmed)) {
      stage.inStageWithVerifyImage = true;
      stage.verifyImageLine = lineNo;
    }
  }

  analyzeStage(stage);
}

/** Lowest Node release that package.json may accept. `e2e` requires `^22.22.3 || >=24.8.0`. */
const ENGINE_FLOOR = [22, 22, 3] as const;

function meetsEngineFloor(range: string): boolean {
  const match = range.match(/^>=\s*(\d+)\.(\d+)\.(\d+)$/);
  if (!match) return false;
  for (let i = 0; i < ENGINE_FLOOR.length; i += 1) {
    const part = Number(match[i + 1]);
    if (part !== ENGINE_FLOOR[i]) return part > ENGINE_FLOOR[i];
  }
  return true;
}

/** Checks the Node pins outside Dockerfiles and workflows. A file that does not exist is not checked. */
function checkNodeToolchainPins(
  options: CheckBuildReproducibilityOptions,
  rootDir: string,
  pinnedNodeVersion: string | null,
  violations: ReproducibilityViolation[],
): void {
  const bundleScript =
    options.customAgentBundleScript !== undefined
      ? options.customAgentBundleScript
      : readOptionalTextFile(path.join(rootDir, "scripts", "build-agent-bundle.ts"));
  if (bundleScript !== null && pinnedNodeVersion) {
    const pin = bundleScript.match(/^const NODE_VERSION = "([^"]*)";/m);
    if (pin?.[1] !== `v${pinnedNodeVersion}`) {
      violations.push({
        file: "scripts/build-agent-bundle.ts",
        line: bundleScript.slice(0, pin?.index ?? 0).split("\n").length,
        rule: "NODE_TOOLCHAIN_PARITY",
        message: `The agent bundle must pin \`const NODE_VERSION = "v${pinnedNodeVersion}";\` to match \`.nvmrc\`.`,
      });
    }
  }

  const packageJson =
    options.customPackageJson !== undefined
      ? options.customPackageJson
      : readOptionalTextFile(path.join(rootDir, "package.json"));
  if (packageJson === null) return;
  const engine = (JSON.parse(packageJson) as { engines?: { node?: string } }).engines?.node;
  if (!meetsEngineFloor(engine ?? "")) {
    violations.push({
      file: "package.json",
      line: 1,
      rule: "NODE_TOOLCHAIN_PARITY",
      message: `\`engines.node\` must be a floor of \`>=${ENGINE_FLOOR.join(".")}\` or higher; found ${engine ?? "none"}.`,
    });
  }
}

export function checkBuildReproducibility(
  options: CheckBuildReproducibilityOptions = {},
): ReproducibilityViolation[] {
  const rootDir = options.rootDir ?? REPO_ROOT;

  let workflowEntries: fs.Dirent[] | undefined;
  if (!options.customWorkflows) {
    const workflowsDir = path.join(rootDir, ".github", "workflows");
    try {
      workflowEntries = fs.readdirSync(workflowsDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(
          `build-reproducibility check: "${rootDir}" has no .github/workflows, so scanning it would omit CI definitions`,
        );
      }
      throw err;
    }
  }

  const violations: ReproducibilityViolation[] = [];

  // 1. Validate `.nvmrc` exact version pin
  const nvmrcPath = path.join(rootDir, ".nvmrc");
  const nvmrcContent = options.customNvmrc !== undefined ? options.customNvmrc : readOptionalTextFile(nvmrcPath);
  const trimmedNvmrc = nvmrcContent?.trim() ?? "";
  const validNvmrc = /^22\.\d+\.\d+$/.test(trimmedNvmrc) ? trimmedNvmrc : null;
  if (!validNvmrc) {
    violations.push({
      file: ".nvmrc",
      line: 1,
      rule: "NVMRC_PRESENT",
      message: "Repository root must define `.nvmrc` pinned to an exact Node 22.x.y version (e.g. `22.23.5`).",
    });
  }

  checkNodeToolchainPins(options, rootDir, validNvmrc, violations);

  // 2. Validate `tools/.python-version` exact version pin
  const pyVersionPath = path.join(rootDir, "tools", ".python-version");
  const pyVersionContent =
    options.customPythonVersion !== undefined ? options.customPythonVersion : readOptionalTextFile(pyVersionPath);
  const trimmedPy = pyVersionContent?.trim() ?? "";
  const validPython = /^3\.12\.\d+$/.test(trimmedPy) ? trimmedPy : null;
  if (!validPython) {
    violations.push({
      file: "tools/.python-version",
      line: 1,
      rule: "PYTHON_VERSION_PIN",
      message: "`tools/.python-version` must pin an exact CPython 3.12.x patch version (e.g. `3.12.13`).",
    });
  }

  const dockerfiles = readDockerfiles(rootDir, options.customDockerfiles);
  const workflows = readWorkflowFiles(rootDir, options.customWorkflows, workflowEntries);
  const shouldCheckCopyClosure = options.checkCopyClosure ?? !options.customDockerfiles;
  let repoIndex: RepoFileIndex | null = null;
  const getRepoIndex = (): RepoFileIndex => {
    repoIndex ??= buildRepoFileIndex(rootDir);
    return repoIndex;
  };

  // 3. Validate Dockerfiles
  for (const [file, content] of dockerfiles) {
    const rel = path.relative(rootDir, file).replace(/\\/g, "/") || file;
    const lines = content.split(/\r?\n/);

    const stageAliases = new Set<string>();
    let currentStageStartLine = 0;
    let currentStageHasVenvCopy = false;
    let currentStageHasUvShareCopy = false;

    const flushStage = (): void => {
      if (currentStageHasVenvCopy && !currentStageHasUvShareCopy) {
        violations.push({
          file: rel,
          line: currentStageStartLine,
          rule: "DOCKER_UV_PYTHON_COPY",
          message:
            "Stage copies `/app/tools/.venv` from builder without copying `/root/.local/share/uv`, leaving the venv Python symlink dangling.",
        });
      }
    };

    lines.forEach((rawLine, index) => {
      const trimmed = rawLine.trim();
      if (trimmed.startsWith("#")) return;
      const lineNo = index + 1;

      const fromMatch = trimmed.match(/^FROM\s+(?:--platform=\S+\s+)?([^\s]+)(?:\s+AS\s+([^\s]+))?/i);
      if (fromMatch) {
        flushStage();
        currentStageStartLine = lineNo;
        currentStageHasVenvCopy = false;
        currentStageHasUvShareCopy = false;

        const baseImageRef = fromMatch[1];
        const stageAlias = fromMatch[2]?.toLowerCase();
        if (!stageAliases.has(baseImageRef.toLowerCase())) {
          validateDockerImageRef(baseImageRef, "FROM", rel, lineNo, validNvmrc, violations);
        }
        if (stageAlias) {
          stageAliases.add(stageAlias);
        }
      }

      const copyFromMatch = trimmed.match(/^COPY\s+--from=([^\s]+)/i);
      if (copyFromMatch) {
        const copyRef = copyFromMatch[1];
        const isStageAlias = stageAliases.has(copyRef.toLowerCase()) || /^\d+$/.test(copyRef);
        if (!isStageAlias) {
          validateDockerImageRef(copyRef, "COPY --from=", rel, lineNo, validNvmrc, violations);
        }
        if (trimmed.includes("/app/tools/.venv")) {
          currentStageHasVenvCopy = true;
        }
        if (trimmed.includes("/root/.local/share/uv")) {
          currentStageHasUvShareCopy = true;
        }
      }

      if (/\buv\s+sync\b/.test(trimmed) && !/--frozen\b/.test(trimmed)) {
        violations.push({
          file: rel,
          line: lineNo,
          rule: "FROZEN_PYTHON_LOCKFILE",
          message: "`uv sync` must include `--frozen` so `tools/uv.lock` is never mutated or drifted during builds.",
        });
      }

      checkUvPythonPins(trimmed, rel, lineNo, validPython, violations);

      if (/\bnpm\s+(?:install|i)\b/.test(trimmed)) {
        violations.push({
          file: rel,
          line: lineNo,
          rule: "FROZEN_NODE_LOCKFILE",
          message: "Use `npm ci` instead of `npm install` / `npm i` in build files so `package-lock.json` is strictly enforced.",
        });
      }
    });

    flushStage();

    if (rel === "deploy/Dockerfile.oci") {
      if (!/^\s*COPY\s+public\s+\.\/public\b/m.test(content)) {
        violations.push({
          file: rel,
          line: 1,
          rule: "OCI_PUBLIC_ASSETS_PARITY",
          message: "`deploy/Dockerfile.oci` must `COPY public ./public` so production images include `public/` static icons.",
        });
      }
      if (shouldCheckCopyClosure) {
        checkOciBuilderCopyClosure(rootDir, rel, content, getRepoIndex, violations);
      }
    }
  }

  // 4. Validate GitHub Actions workflows
  for (const [file, content] of workflows) {
    const rel = path.relative(rootDir, file).replace(/\\/g, "/") || file;
    const lines = content.split(/\r?\n/);

    lines.forEach((rawLine, index) => {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#")) return;
      const lineNo = index + 1;

      if (/\buv\s+sync\b/.test(trimmed) && !/--frozen\b/.test(trimmed)) {
        violations.push({
          file: rel,
          line: lineNo,
          rule: "FROZEN_PYTHON_LOCKFILE",
          message: "`uv sync` in CI must include `--frozen` to guarantee locked Python dependencies.",
        });
      }

      checkUvPythonPins(trimmed, rel, lineNo, validPython, violations);

      if (/\bnpm\s+(?:install|i)\b/.test(trimmed)) {
        violations.push({
          file: rel,
          line: lineNo,
          rule: "FROZEN_NODE_LOCKFILE",
          message: "Use `npm ci` instead of `npm install` / `npm i` in CI workflows.",
        });
      }

      if (/uses:\s*actions\/setup-node@/.test(trimmed)) {
        const usesIndent = rawLine.search(/\S/);
        let hasNvmrcFile = false;
        let floatingNodeVersionLine: number | null = null;

        for (let j = index + 1; j < lines.length; j += 1) {
          const nextRaw = lines[j];
          const nextTrimmed = nextRaw.trim();
          if (!nextTrimmed || nextTrimmed.startsWith("#")) continue;
          const nextIndent = nextRaw.search(/\S/);
          if (nextIndent < usesIndent || (/^-\s/.test(nextTrimmed) && nextIndent <= usesIndent)) {
            break;
          }
          if (/^node-version\s*:/.test(nextTrimmed)) {
            floatingNodeVersionLine = j + 1;
          }
          if (/^node-version-file\s*:\s*['"]?\.nvmrc['"]?(?:\s|$)/.test(nextTrimmed)) {
            hasNvmrcFile = true;
          }
        }

        if (floatingNodeVersionLine !== null || !hasNvmrcFile) {
          violations.push({
            file: rel,
            line: floatingNodeVersionLine ?? lineNo,
            rule: "NODE_TOOLCHAIN_PARITY",
            message: "`actions/setup-node` must configure `node-version-file: '.nvmrc'` instead of an unpinned `node-version`.",
          });
        }
      }
    });
  }

  return violations;
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFile)) {
  const violations = checkBuildReproducibility();
  if (violations.length === 0) {
    console.log("\x1b[32m✔ Build reproducibility check passed: 0 violations found.\x1b[0m");
  } else {
    console.error(`\x1b[31m✖ Build reproducibility check failed: ${violations.length} violation(s) found:\x1b[0m\n`);
    for (const v of violations) {
      console.error(`  \x1b[33m${v.file}:${v.line}\x1b[0m [${v.rule}]`);
      console.error(`    ${v.message}\n`);
    }
    process.exitCode = 1;
  }
}
