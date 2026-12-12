import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkBuildReproducibility, REPO_ROOT } from "../check-build-reproducibility.ts";

describe("Build Reproducibility Gate (scripts/check-build-reproducibility.ts)", () => {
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
});
