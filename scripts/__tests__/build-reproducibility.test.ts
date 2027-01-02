import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkBuildReproducibility, REPO_ROOT } from "../check-build-reproducibility.ts";

const TEST_OCI_IMAGE =
  "node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb";

function removeLinkSafe(linkPath: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(linkPath);
  } catch {
    return;
  }
  if (!stat.isSymbolicLink()) return;
  try {
    fs.unlinkSync(linkPath);
  } catch {
    fs.rmdirSync(linkPath);
  }
}

function writeFileEnsureDir(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function normalizeCmpPath(p: fs.PathLike): string {
  return path.resolve(String(p)).replace(/\\/g, "/").toLowerCase();
}

describe("Build Reproducibility Gate (scripts/check-build-reproducibility.ts)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("passes across the real repository with 0 violations", () => {
    expect(checkBuildReproducibility()).toEqual([]);
  });

  it("enforces immutable digest-pinned images, exact Node/Python toolchain parity, frozen lockfiles, OCI public copy, and .nvmrc", () => {
    const customDockerfiles = new Map<string, string>([
      [
        path.join(REPO_ROOT, "Dockerfile"),
        [
          "FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS builder",
          "COPY --from=ghcr.io/astral-sh/uv:latest /uv /usr/local/bin/",
          "RUN npm i && uv python install 3.12 && uv sync --project tools --no-dev --python 3.12",
          "FROM node:22.23.5-bookworm-slim AS runner",
          "COPY --from=builder /app/tools/.venv ./tools/.venv",
        ].join("\n"),
      ],
      [
        path.join(REPO_ROOT, "deploy", "Dockerfile.oci"),
        ["FROM debian AS runner", "COPY src ./src"].join("\n"),
      ],
    ]);
    const customWorkflows = new Map<string, string>([
      [
        path.join(REPO_ROOT, ".github", "workflows", "ci.yml"),
        [
          "      - name: Set up Node",
          "        uses: actions/setup-node@v5",
          "        with:",
          "          node-version: '22'",
          "      - run: npm install && uv python install 3.12 && uv sync --project tools",
        ].join("\n"),
      ],
    ]);

    const violations = checkBuildReproducibility({
      rootDir: REPO_ROOT,
      customDockerfiles,
      customWorkflows,
      customNvmrc: "22.23.5\n",
      customPythonVersion: "3.12.13\n",
      checkCopyClosure: false,
    });

    expect(violations.map((v) => `${v.file}:${v.rule}`)).toEqual([
      "Dockerfile:NODE_TOOLCHAIN_PARITY",
      "Dockerfile:NO_FLOATING_LATEST_IMAGE",
      "Dockerfile:FROZEN_PYTHON_LOCKFILE",
      "Dockerfile:PYTHON_VERSION_PIN",
      "Dockerfile:PYTHON_VERSION_PIN",
      "Dockerfile:FROZEN_NODE_LOCKFILE",
      "Dockerfile:IMMUTABLE_DOCKER_IMAGE",
      "Dockerfile:DOCKER_UV_PYTHON_COPY",
      "deploy/Dockerfile.oci:NO_FLOATING_LATEST_IMAGE",
      "deploy/Dockerfile.oci:OCI_PUBLIC_ASSETS_PARITY",
      ".github/workflows/ci.yml:NODE_TOOLCHAIN_PARITY",
      ".github/workflows/ci.yml:FROZEN_PYTHON_LOCKFILE",
      ".github/workflows/ci.yml:PYTHON_VERSION_PIN",
      ".github/workflows/ci.yml:FROZEN_NODE_LOCKFILE",
    ]);
  });

  it("rejects missing or loose .nvmrc / tools/.python-version pins", () => {
    const violations = checkBuildReproducibility({
      rootDir: REPO_ROOT,
      customDockerfiles: new Map(),
      customWorkflows: new Map(),
      customNvmrc: "22\n",
      customPythonVersion: "3.12\n",
      checkCopyClosure: false,
    });

    expect(violations.map((v) => `${v.file}:${v.rule}`)).toEqual([
      ".nvmrc:NVMRC_PRESENT",
      "tools/.python-version:PYTHON_VERSION_PIN",
    ]);
  });

  const checkToolchainPins = (pins: { customAgentBundleScript?: string; customPackageJson?: string }) =>
    checkBuildReproducibility({
      rootDir: REPO_ROOT,
      customDockerfiles: new Map(),
      customWorkflows: new Map(),
      customNvmrc: "22.23.5\n",
      customPythonVersion: "3.12.13\n",
      checkCopyClosure: false,
      ...pins,
    }).map((v) => `${v.file}:${v.line}:${v.rule}`);

  it("rejects an agent bundle script whose NODE_VERSION differs from .nvmrc or is missing", () => {
    expect(checkToolchainPins({ customAgentBundleScript: 'import fs from "fs";\nconst NODE_VERSION = "v22.23.3";\n' })).toEqual([
      "scripts/build-agent-bundle.ts:2:NODE_TOOLCHAIN_PARITY",
    ]);
    expect(checkToolchainPins({ customAgentBundleScript: "const NODE_RELEASE = 1;\n" })).toEqual([
      "scripts/build-agent-bundle.ts:1:NODE_TOOLCHAIN_PARITY",
    ]);
    expect(checkToolchainPins({ customAgentBundleScript: 'const NODE_VERSION = "v22.23.5";\n' })).toEqual([]);
  });

  it("rejects a package.json engines.node floor below 22.22.3", () => {
    const withEngine = (node: string): string => JSON.stringify({ engines: { node } });
    for (const stale of [">=22.5.0", ">=22.22.2", "^22.22.3"]) {
      expect(checkToolchainPins({ customPackageJson: withEngine(stale) })).toEqual([
        "package.json:1:NODE_TOOLCHAIN_PARITY",
      ]);
    }
    expect(checkToolchainPins({ customPackageJson: "{}" })).toEqual(["package.json:1:NODE_TOOLCHAIN_PARITY"]);
    for (const current of [">=22.22.3", ">=22.23.0", ">=24.0.0"]) {
      expect(checkToolchainPins({ customPackageJson: withEngine(current) })).toEqual([]);
    }
  });

  it("catches uncopied cross-directory imports before OCI verify:image (TS2307 guard)", () => {
    const ociPath = path.join(REPO_ROOT, "deploy", "Dockerfile.oci");
    const ociWithoutSandboxCopy = fs
      .readFileSync(ociPath, "utf8")
      .replace(/^COPY tests\/e2e-sandbox\.ts \.\/tests\/\r?\n/m, "");

    const violations = checkBuildReproducibility({
      rootDir: REPO_ROOT,
      customDockerfiles: new Map([[ociPath, ociWithoutSandboxCopy]]),
      customWorkflows: new Map(),
      checkCopyClosure: true,
    });

    expect(violations).toHaveLength(1);
    expect(violations[0].rule).toBe("OCI_BUILDER_COPY_CLOSURE");
    expect(violations[0].message).toContain("tests/e2e-sandbox.ts");
    expect(violations[0].message).toContain("sandbox-isolation.test.ts");
  });

  it("performs 0 fs.existsSync calls during a full repository check", () => {
    const existsSpy = vi.spyOn(fs, "existsSync");
    const violations = checkBuildReproducibility({ rootDir: REPO_ROOT });
    expect(violations).toEqual([]);
    expect(existsSpy).toHaveBeenCalledTimes(0);
  });

  it("normalizes trailing slashes, rejects bare directories without index files, and ignores root-escaping imports", () => {
    const outerDir = fs.mkdtempSync(path.join(os.tmpdir(), "repro-slash-"));
    const repoDir = path.join(outerDir, "repo");
    try {
      writeFileEnsureDir(path.join(outerDir, "outside.ts"), "export const outside = 1;\n");
      fs.mkdirSync(path.join(repoDir, "public"), { recursive: true });
      writeFileEnsureDir(path.join(repoDir, "extra", "with-index", "index.ts"), "export const withIndex = 1;\n");
      writeFileEnsureDir(path.join(repoDir, "extra", "without-index", "helper.ts"), "export const helper = 1;\n");
      writeFileEnsureDir(
        path.join(repoDir, "src", "entry.ts"),
        [
          'import { withIndex } from "../extra/with-index/";',
          'import "../extra/without-index";',
          'import "../extra/without-index/";',
          'import { outside } from "../../outside";',
          "export const sum = withIndex + outside;",
        ].join("\n"),
      );

      const ociPath = path.join(repoDir, "deploy", "Dockerfile.oci");
      const ociContent = [
        `FROM ${TEST_OCI_IMAGE} AS builder`,
        "COPY public ./public",
        "COPY src ./src",
        "RUN npm run verify:image",
      ].join("\n");

      const existsSpy = vi.spyOn(fs, "existsSync");
      const violations = checkBuildReproducibility({
        rootDir: repoDir,
        customDockerfiles: new Map([[ociPath, ociContent]]),
        customWorkflows: new Map(),
        customNvmrc: "22.23.5\n",
        customPythonVersion: "3.12.13\n",
        checkCopyClosure: true,
      });

      expect(violations).toHaveLength(1);
      expect(violations[0].rule).toBe("OCI_BUILDER_COPY_CLOSURE");
      expect(violations[0].message).toContain("extra/with-index/index.ts");
      expect(existsSpy).toHaveBeenCalledTimes(0);
    } finally {
      fs.rmSync(outerDir, { recursive: true, force: true });
    }
  });

  it("performs 0 fs.readdirSync and 0 fs.existsSync calls when checkCopyClosure is false", () => {
    const readdirSpy = vi.spyOn(fs, "readdirSync");
    const existsSpy = vi.spyOn(fs, "existsSync");
    const ociPath = path.join(REPO_ROOT, "deploy", "Dockerfile.oci");
    const ociContent = [
      `FROM ${TEST_OCI_IMAGE} AS builder`,
      "COPY public ./public",
      "COPY src ./src",
      "RUN npm run verify:image",
    ].join("\n");

    const violations = checkBuildReproducibility({
      rootDir: REPO_ROOT,
      customDockerfiles: new Map([[ociPath, ociContent]]),
      customWorkflows: new Map(),
      checkCopyClosure: false,
    });

    expect(violations).toEqual([]);
    expect(readdirSpy).toHaveBeenCalledTimes(0);
    expect(existsSpy).toHaveBeenCalledTimes(0);
  });

  it("isolates per-call rootDir state and walks each directory only once across stages", () => {
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), "repro-iso-a-"));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), "repro-iso-b-"));
    try {
      fs.mkdirSync(path.join(rootA, "public"), { recursive: true });
      writeFileEnsureDir(path.join(rootA, "extra", "onlyInA.ts"), "export const a = 1;\n");
      writeFileEnsureDir(
        path.join(rootA, "src", "index.ts"),
        'import { a } from "../extra/onlyInA";\nexport const out = a;\n',
      );

      fs.mkdirSync(path.join(rootB, "public"), { recursive: true });
      writeFileEnsureDir(path.join(rootB, "extra", "onlyInB.ts"), "export const b = 2;\n");
      writeFileEnsureDir(
        path.join(rootB, "src", "index.ts"),
        [
          'import "../extra/onlyInA";',
          'import { b } from "../extra/onlyInB";',
          "export const out = b;",
        ].join("\n"),
      );

      const twoStageOci = [
        `FROM ${TEST_OCI_IMAGE} AS stage1`,
        "COPY public ./public",
        "COPY src ./src",
        "RUN npm run verify:image",
        `FROM ${TEST_OCI_IMAGE} AS stage2`,
        "COPY public ./public",
        "COPY src ./src",
        "RUN npm run verify:image",
      ].join("\n");

      const existsSpy = vi.spyOn(fs, "existsSync");
      const readdirSpy = vi.spyOn(fs, "readdirSync");
      const violationsA = checkBuildReproducibility({
        rootDir: rootA,
        customDockerfiles: new Map([[path.join(rootA, "deploy", "Dockerfile.oci"), twoStageOci]]),
        customWorkflows: new Map(),
        customNvmrc: "22.23.5\n",
        customPythonVersion: "3.12.13\n",
        checkCopyClosure: true,
      });

      expect(violationsA).toHaveLength(2);
      expect(violationsA.every((v) => v.message.includes("extra/onlyInA.ts"))).toBe(true);
      expect(existsSpy).toHaveBeenCalledTimes(0);

      const walkedDirsA = readdirSpy.mock.calls.map(([dir]) => normalizeCmpPath(dir));
      expect(new Set(walkedDirsA).size).toBe(walkedDirsA.length);
      expect(walkedDirsA.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual(
        [rootA, path.join(rootA, "extra"), path.join(rootA, "public"), path.join(rootA, "src")]
          .map(normalizeCmpPath)
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      );

      const violationsB = checkBuildReproducibility({
        rootDir: rootB,
        customDockerfiles: new Map([[path.join(rootB, "deploy", "Dockerfile.oci"), twoStageOci]]),
        customWorkflows: new Map(),
        customNvmrc: "22.23.5\n",
        customPythonVersion: "3.12.13\n",
        checkCopyClosure: true,
      });

      expect(violationsB).toHaveLength(2);
      expect(violationsB.every((v) => v.message.includes("extra/onlyInB.ts"))).toBe(true);
      expect(violationsB.some((v) => v.message.includes("extra/onlyInA.ts"))).toBe(false);
    } finally {
      fs.rmSync(rootA, { recursive: true, force: true });
      fs.rmSync(rootB, { recursive: true, force: true });
    }
  });

  it("handles symlink/junction traversal, cycles, dangling links, and skips ignored junctions before statSync", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "repro-sym-root-"));
    const externalPkgDir = fs.mkdtempSync(path.join(os.tmpdir(), "repro-sym-ext-"));
    const externalIgnoredDir = fs.mkdtempSync(path.join(os.tmpdir(), "repro-sym-ign-"));
    const danglingTargetDir = fs.mkdtempSync(path.join(os.tmpdir(), "repro-sym-dead-"));
    const createdLinks: string[] = [];

    const addJunction = (target: string, linkPath: string): void => {
      fs.symlinkSync(target, linkPath, "junction");
      createdLinks.push(linkPath);
    };

    try {
      fs.mkdirSync(path.join(tempRoot, "public"), { recursive: true });
      fs.mkdirSync(path.join(tempRoot, "src"), { recursive: true });
      fs.mkdirSync(path.join(tempRoot, "tools"), { recursive: true });
      writeFileEnsureDir(path.join(tempRoot, "tests", "uncopied.ts"), "export const uncopied = 1;\n");
      writeFileEnsureDir(
        path.join(externalPkgDir, "consumer.ts"),
        'import { uncopied } from "../../tests/uncopied.ts";\nexport const c = uncopied;\n',
      );
      writeFileEnsureDir(path.join(externalPkgDir, "singleFile.ts"), "export const single = 1;\n");
      writeFileEnsureDir(path.join(externalIgnoredDir, "ignored.ts"), "export const ignored = 1;\n");

      addJunction(externalPkgDir, path.join(tempRoot, "src", "linked-sub"));
      addJunction(tempRoot, path.join(tempRoot, "src", "cycle-root"));
      addJunction(path.join(tempRoot, "src"), path.join(tempRoot, "src", "cycle-src"));
      addJunction(danglingTargetDir, path.join(tempRoot, "src", "dangling-link"));
      fs.rmdirSync(danglingTargetDir);
      addJunction(externalIgnoredDir, path.join(tempRoot, "node_modules"));
      addJunction(externalIgnoredDir, path.join(tempRoot, "tools", ".venv"));

      try {
        const linkedFilePath = path.join(tempRoot, "src", "linkedFile.ts");
        fs.symlinkSync(path.join(externalPkgDir, "singleFile.ts"), linkedFilePath, "file");
        createdLinks.push(linkedFilePath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EPERM" && code !== "ENOSYS") throw err;
      }

      const statSpy = vi.spyOn(fs, "statSync");
      const realpathSpy = vi.spyOn(fs, "realpathSync");
      const readdirSpy = vi.spyOn(fs, "readdirSync");

      const ociPath = path.join(tempRoot, "deploy", "Dockerfile.oci");
      const ociContent = [
        `FROM ${TEST_OCI_IMAGE} AS builder`,
        "COPY public ./public",
        "COPY src ./src",
        "RUN npm run verify:image",
      ].join("\n");

      const violations = checkBuildReproducibility({
        rootDir: tempRoot,
        customDockerfiles: new Map([[ociPath, ociContent]]),
        customWorkflows: new Map(),
        customNvmrc: "22.23.5\n",
        customPythonVersion: "3.12.13\n",
        checkCopyClosure: true,
      });

      expect(
        violations.some(
          (v) =>
            v.rule === "OCI_BUILDER_COPY_CLOSURE" &&
            v.message.includes("src/linked-sub/consumer.ts") &&
            v.message.includes("tests/uncopied.ts"),
        ),
      ).toBe(true);

      const forbiddenPrefixes = [
        normalizeCmpPath(path.join(tempRoot, "node_modules")),
        normalizeCmpPath(path.join(tempRoot, "tools", ".venv")),
        normalizeCmpPath(externalIgnoredDir),
      ];
      const touchesForbidden = (arg: fs.PathLike): boolean => {
        const norm = normalizeCmpPath(arg);
        return forbiddenPrefixes.some((prefix) => norm === prefix || norm.startsWith(`${prefix}/`));
      };

      expect(statSpy.mock.calls.some(([p]) => touchesForbidden(p))).toBe(false);
      expect(realpathSpy.mock.calls.some(([p]) => touchesForbidden(p))).toBe(false);
      expect(readdirSpy.mock.calls.some(([p]) => touchesForbidden(p))).toBe(false);
    } finally {
      for (const linkPath of createdLinks) removeLinkSafe(linkPath);
      expect(fs.existsSync(path.join(externalPkgDir, "consumer.ts"))).toBe(true);
      expect(fs.existsSync(path.join(externalIgnoredDir, "ignored.ts"))).toBe(true);
      fs.rmSync(tempRoot, { recursive: true, force: true });
      fs.rmSync(externalPkgDir, { recursive: true, force: true });
      fs.rmSync(externalIgnoredDir, { recursive: true, force: true });
      fs.rmSync(danglingTargetDir, { recursive: true, force: true });
    }
  });
});
