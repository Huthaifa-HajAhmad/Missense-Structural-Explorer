import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: vi.fn(actual.spawn),
  };
});
import { checkBoundaries, REPO_ROOT } from "../check-boundaries.ts";
import { checkFormatting } from "../check-formatting.ts";
import { analyzeUnusedExports } from "../check-unused-exports.ts";
import { checkVerifyParity } from "../check-verify-parity.ts";
import {
  computeTreeDigest,
  getTreeCachePath,
  probeTreeCache,
  saveTreeCacheGate,
  shouldBypassTreeCache,
} from "../lib/tree-cache.ts";
import { runAllLintGates, type LintGateResult } from "../run-lint.ts";
import { collectModule, trackedResolver } from "../unused-exports/collect.ts";

const tempDirs: string[] = [];

const ALL_GATE_RESULTS: LintGateResult[] = [
  ["format", "format:check"],
  ["boundaries", "lint:boundaries"],
  ["focus", "focus-indicators"],
  ["conventions", "lint:conventions"],
  ["exports", "lint:exports"],
  ["parity", "verify-parity"],
  ["reproducibility", "lint:reproducibility"],
  ["code-map", "map:check"],
  ["oxlint", "lint:rules"],
  ["typecheck", "typecheck"],
].map(([gate, label]) => ({
  gate,
  label,
  ok: true,
  elapsedMs: 12,
  issues: [],
}));

const REQUIRED_NON_TS_INPUTS = [
  "scripts/unused-exports-ratchet.json",
  ".github/workflows/ci.yml",
  "doc/code-map/routes.csv",
  "package.json",
  "tsconfig.json",
  ".oxlintrc.json",
  ".nvmrc",
  "AGENTS.md",
  "doc/STATE_MACHINES.md",
] as const;

function writeRepoFile(root: string, rel: string, content: string): string {
  const abs = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
  return abs;
}

function git(root: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function createTempGitRepo(options: { withNodeModules?: boolean } = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mse-tree-cache-"));
  tempDirs.push(root);

  git(root, "init");
  git(root, "config", "core.autocrlf", "false");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test User");

  if (options.withNodeModules !== false) {
    fs.mkdirSync(path.join(root, "node_modules"), { recursive: true });
  }

  writeRepoFile(root, "src/index.ts", "export const value = 1;\n");
  writeRepoFile(root, "server/index.ts", "export const serverReady = true;\n");
  writeRepoFile(root, "scripts/unused-exports-ratchet.json", '{"internalOnlyExports":[]}\n');
  writeRepoFile(root, "tests/smoke.e2e.ts", "export const ok = true;\n");
  writeRepoFile(root, "deploy/Dockerfile.oci", "FROM node:22.23.5@sha256:0000000000000000000000000000000000000000000000000000000000000000\n");
  writeRepoFile(root, ".github/workflows/ci.yml", "name: CI\n");
  writeRepoFile(root, "doc/code-map/routes.csv", "method,path,file,guards\n");
  writeRepoFile(
    root,
    "package.json",
    JSON.stringify(
      {
        name: "temp-repo",
        scripts: {
          "lint:rules": "oxlint --type-aware",
          typecheck: "tsc --noEmit",
        },
      },
      null,
      2,
    ) + "\n",
  );
  writeRepoFile(root, "tsconfig.json", '{"compilerOptions":{"strict":true}}\n');
  writeRepoFile(root, ".oxlintrc.json", '{"rules":{}}\n');
  writeRepoFile(root, ".nvmrc", "22.23.5\n");
  writeRepoFile(root, "AGENTS.md", "# Agents\n");
  writeRepoFile(root, "doc/STATE_MACHINES.md", "# State Machines\n");

  git(root, "add", ".");
  git(root, "commit", "-m", "initial");
  return root;
}

function settleWorkingTreeMtimes(root: string, mtime: Date): void {
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        fs.utimesSync(full, mtime, mtime);
      }
    }
  };
  walk(root);
}

describe("tree-cache (deterministic Merkle tree-digest gate cache)", () => {
  let savedCi: string | undefined;
  let savedNoCache: string | undefined;

  beforeEach(() => {
    savedCi = process.env.CI;
    savedNoCache = process.env.MSE_NO_LINT_CACHE;
    delete process.env.CI;
    delete process.env.MSE_NO_LINT_CACHE;
  });

  afterEach(() => {
    if (savedCi === undefined) delete process.env.CI;
    else process.env.CI = savedCi;
    if (savedNoCache === undefined) delete process.env.MSE_NO_LINT_CACHE;
    else process.env.MSE_NO_LINT_CACHE = savedNoCache;

    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("invariant 1: returns exact cached ok:true summary on a clean warm hit without invoking gate runners or re-reading source files", async () => {
    const repo = createTempGitRepo();
    settleWorkingTreeMtimes(repo, new Date(Date.now() - 5_000));

    const initial = computeTreeDigest(repo);
    expect(initial.fileCount).toBeGreaterThan(0);
    expect(initial.hashedFiles).toBe(initial.fileCount);
    expect(saveTreeCacheGate(repo, "run-lint", initial, { results: ALL_GATE_RESULTS })).toBe(true);
    expect(fs.existsSync(getTreeCachePath(repo))).toBe(true);

    const resolvedRepo = path.resolve(repo);
    const readFileSpy = vi.spyOn(fs, "readFileSync");
    try {
      vi.mocked(spawn).mockClear();
      readFileSpy.mockClear();

      const warmProbe = probeTreeCache<{ results: LintGateResult[] }>(repo, "run-lint");
      expect(warmProbe.hit).toBe(true);
      expect(warmProbe.snapshot?.digest).toBe(initial.digest);
      expect(warmProbe.snapshot?.hashedFiles).toBe(0);

      vi.mocked(spawn).mockClear();
      readFileSpy.mockClear();

      const t0 = performance.now();
      const summary = await runAllLintGates({ rootDir: repo });
      const elapsedMs = performance.now() - t0;

      // (a) Zero gate runners invoked on warm hit.
      expect(spawn).not.toHaveBeenCalled();

      // (b) Zero tracked/watched repo source or config files read via readFileSync on warm hit.
      const readRepoSourceFiles = readFileSpy.mock.calls
        .map((call) => {
          const target = call[0];
          if (typeof target !== "string") return null;
          const abs = path.resolve(target);
          const rel = path.relative(resolvedRepo, abs).replace(/\\/g, "/");
          if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
          if (rel === ".git" || rel.startsWith(".git/") || rel.startsWith("node_modules/")) return null;
          return rel;
        })
        .filter((rel): rel is string => rel !== null);
      expect(readRepoSourceFiles).toEqual([]);

      // (c) Exact cached summary parity (labels preserved, per-gate elapsedMs normalized to 0) + hang guard.
      expect(summary).toEqual({
        ok: true,
        totalElapsedMs: expect.any(Number),
        results: ALL_GATE_RESULTS.map((r) => ({ ...r, elapsedMs: 0 })),
      });
      expect(summary.totalElapsedMs).toBeGreaterThanOrEqual(0);
      expect(summary.totalElapsedMs).toBeLessThan(2000);
      expect(elapsedMs).toBeLessThan(2000);
    } finally {
      readFileSpy.mockRestore();
    }

    // Also verify warm probe across the full real repository hits with exact cached payload and no hang.
    const realCachePath = getTreeCachePath(REPO_ROOT);
    const hadRealCache = fs.existsSync(realCachePath);
    const prevRealCache = hadRealCache ? fs.readFileSync(realCachePath) : null;
    try {
      const realSnap = computeTreeDigest(REPO_ROOT);
      expect(saveTreeCacheGate(REPO_ROOT, "__tree_cache_test_probe__", realSnap, { results: ALL_GATE_RESULTS })).toBe(true);

      const realStart = performance.now();
      const realProbe = probeTreeCache<{ results: LintGateResult[] }>(REPO_ROOT, "__tree_cache_test_probe__");
      const realElapsedMs = performance.now() - realStart;

      expect(realProbe.hit).toBe(true);
      expect(realProbe.snapshot?.digest).toBe(realSnap.digest);
      expect(realProbe.payload).toEqual({ results: ALL_GATE_RESULTS });
      expect(realElapsedMs).toBeLessThan(2000);
    } finally {
      if (hadRealCache && prevRealCache !== null) {
        fs.mkdirSync(path.dirname(realCachePath), { recursive: true });
        fs.writeFileSync(realCachePath, prevRealCache);
      } else if (fs.existsSync(realCachePath)) {
        fs.unlinkSync(realCachePath);
      }
    }
  });

  it("invariant 2: git add and git reset invalidate immediately even with identical bytes and preserved mtime", () => {
    const repo = createTempGitRepo();
    const targetAbs = writeRepoFile(repo, "src/staged-toggle.ts", "export const toggled = true;\n");
    const stat = fs.statSync(targetAbs);

    const untrackedSnap = computeTreeDigest(repo);
    saveTreeCacheGate(repo, "run-lint", untrackedSnap, { results: ALL_GATE_RESULTS });

    git(repo, "add", "src/staged-toggle.ts");
    fs.utimesSync(targetAbs, stat.atime, stat.mtime);

    const stagedProbe = probeTreeCache(repo, "run-lint");
    expect(stagedProbe.hit).toBe(false);
    expect(stagedProbe.snapshot?.digest).not.toBe(untrackedSnap.digest);

    saveTreeCacheGate(repo, "run-lint", stagedProbe.snapshot!, { results: ALL_GATE_RESULTS });

    git(repo, "reset", "HEAD", "src/staged-toggle.ts");
    fs.utimesSync(targetAbs, stat.atime, stat.mtime);

    const resetProbe = probeTreeCache(repo, "run-lint");
    expect(resetProbe.hit).toBe(false);
    expect(resetProbe.snapshot?.digest).toBe(untrackedSnap.digest);
    expect(resetProbe.snapshot?.digest).not.toBe(stagedProbe.snapshot?.digest);
  });

  it("invariant 3: unstaged same-length racy edits and file deletions invalidate immediately", () => {
    const repo = createTempGitRepo();
    const fileAbs = path.join(repo, "src", "index.ts");
    const preStat = fs.statSync(fileAbs);

    const snap0 = computeTreeDigest(repo);
    saveTreeCacheGate(repo, "run-lint", snap0, { results: ALL_GATE_RESULTS });

    // Same byte length edit with mtime explicitly reset inside the 1s racy-git window.
    fs.writeFileSync(fileAbs, "export const value = 2;\n", "utf8");
    fs.utimesSync(fileAbs, preStat.atime, preStat.mtime);

    const editedProbe = probeTreeCache(repo, "run-lint");
    expect(editedProbe.hit).toBe(false);
    expect(editedProbe.snapshot?.digest).not.toBe(snap0.digest);

    saveTreeCacheGate(repo, "run-lint", editedProbe.snapshot!, { results: ALL_GATE_RESULTS });

    // Deleting a tracked file without git rm must invalidate immediately.
    fs.unlinkSync(fileAbs);
    const deletedTrackedProbe = probeTreeCache(repo, "run-lint");
    expect(deletedTrackedProbe.hit).toBe(false);
    expect(deletedTrackedProbe.snapshot?.digest).not.toBe(editedProbe.snapshot?.digest);

    // Deleting an untracked file must also invalidate immediately.
    const untrackedAbs = writeRepoFile(repo, "src/scratch-file.ts", "export const temp = 1;\n");
    const withUntracked = computeTreeDigest(repo);
    saveTreeCacheGate(repo, "run-lint", withUntracked, { results: ALL_GATE_RESULTS });

    fs.unlinkSync(untrackedAbs);
    const deletedUntrackedProbe = probeTreeCache(repo, "run-lint");
    expect(deletedUntrackedProbe.hit).toBe(false);
    expect(deletedUntrackedProbe.snapshot?.digest).not.toBe(withUntracked.digest);
  });

  it("invariant 4: creating untracked .ts, .tsx, or Dockerfile files in watched dirs invalidates immediately", () => {
    const cases = [
      ["src/untracked.ts", "export const a = 1;\n"],
      ["src/Untracked.tsx", "export const A = () => null;\n"],
      ["server/untracked.ts", "export const s = 1;\n"],
      ["scripts/untracked.ts", "export const k = 1;\n"],
      ["tests/untracked.ts", "export const t = 1;\n"],
      ["deploy/Dockerfile.extra", "FROM scratch\n"],
      ["deploy/worker.dockerfile", "FROM scratch\n"],
    ] as const;

    const repo = createTempGitRepo();
    const base = computeTreeDigest(repo);
    expect(saveTreeCacheGate(repo, "run-lint", base, { results: ALL_GATE_RESULTS })).toBe(true);

    for (const [rel, content] of cases) {
      const addedAbs = writeRepoFile(repo, rel, content);
      try {
        const probe = probeTreeCache(repo, "run-lint");
        expect(probe.hit, `expected miss after adding ${rel}`).toBe(false);
        expect(probe.snapshot?.digest, `expected digest change for ${rel}`).not.toBe(base.digest);
      } finally {
        fs.unlinkSync(addedAbs);
      }
      expect(probeTreeCache(repo, "run-lint").hit, `expected warm hit restored after removing ${rel}`).toBe(true);
    }
  });

  it("invariant 5: editing every required non-TS input invalidates immediately", () => {
    const repo = createTempGitRepo();
    const base = computeTreeDigest(repo);
    expect(saveTreeCacheGate(repo, "run-lint", base, { results: ALL_GATE_RESULTS })).toBe(true);

    for (const rel of REQUIRED_NON_TS_INPUTS) {
      const abs = path.join(repo, ...rel.split("/"));
      const prev = fs.readFileSync(abs, "utf8");
      fs.writeFileSync(abs, `${prev}\n`, "utf8");
      try {
        const probe = probeTreeCache(repo, "run-lint");
        expect(probe.hit, `expected miss after editing ${rel}`).toBe(false);
        expect(probe.snapshot?.digest, `expected digest change for ${rel}`).not.toBe(base.digest);
      } finally {
        fs.writeFileSync(abs, prev, "utf8");
      }
      expect(probeTreeCache(repo, "run-lint").hit, `expected warm hit restored after reverting ${rel}`).toBe(true);
    }
  });

  it("invariant 6: failures, CI, MSE_NO_LINT_CACHE=1, custom overrides, --fix, --update-ratchet, and missing node_modules never read or write cache", async () => {
    const repo = createTempGitRepo();
    const base = computeTreeDigest(repo);
    saveTreeCacheGate(repo, "run-lint", base, { results: ALL_GATE_RESULTS });

    // CI=true bypasses reads and writes
    process.env.CI = "true";
    expect(shouldBypassTreeCache({ env: process.env })).toBe(true);
    expect(probeTreeCache(repo, "run-lint").hit).toBe(false);
    expect(saveTreeCacheGate(repo, "other-gate", base, { ok: true })).toBe(false);
    delete process.env.CI;

    // MSE_NO_LINT_CACHE=1 bypasses reads and writes
    process.env.MSE_NO_LINT_CACHE = "1";
    expect(shouldBypassTreeCache({ env: process.env })).toBe(true);
    expect(probeTreeCache(repo, "run-lint").hit).toBe(false);
    expect(saveTreeCacheGate(repo, "other-gate", base, { ok: true })).toBe(false);
    delete process.env.MSE_NO_LINT_CACHE;

    // Bypass predicate flags
    expect(shouldBypassTreeCache({ hasCustomRunners: true })).toBe(true);
    expect(shouldBypassTreeCache({ hasCustomFiles: true })).toBe(true);
    expect(shouldBypassTreeCache({ hasCustomScripts: true })).toBe(true);
    expect(shouldBypassTreeCache({ hasCustomWorkflows: true })).toBe(true);
    expect(shouldBypassTreeCache({ fix: true })).toBe(true);
    expect(shouldBypassTreeCache({ updateRatchet: true })).toBe(true);
    expect(shouldBypassTreeCache({ argv: ["node", "script.ts", "--fix"] })).toBe(true);
    expect(shouldBypassTreeCache({ argv: ["node", "script.ts", "--update-ratchet"] })).toBe(true);

    // customRunners ignores seeded cache and never writes when failing
    const freshRepo = createTempGitRepo();
    const customFail = await runAllLintGates({
      rootDir: freshRepo,
      customRunners: {
        runWorkerTask: async (task) => {
          if (task === "exports") return [{ gate: "exports", label: "exports", ok: false, elapsedMs: 1, issues: ["fail"] }];
          if (task === "boundaries") return [{ gate: "boundaries", label: "boundaries", ok: true, elapsedMs: 1, issues: [] }];
          if (task === "code-map") return [{ gate: "code-map", label: "code-map", ok: true, elapsedMs: 1, issues: [] }];
          return [
            { gate: "format", label: "format", ok: true, elapsedMs: 1, issues: [] },
            { gate: "conventions", label: "conventions", ok: true, elapsedMs: 1, issues: [] },
            { gate: "focus", label: "focus", ok: true, elapsedMs: 1, issues: [] },
            { gate: "parity", label: "parity", ok: true, elapsedMs: 1, issues: [] },
            { gate: "reproducibility", label: "reproducibility", ok: true, elapsedMs: 1, issues: [] },
          ];
        },
        runOxlint: async () => ({ gate: "oxlint", label: "oxlint", ok: true, elapsedMs: 1, issues: [] }),
        runTypecheck: async () => ({ gate: "typecheck", label: "typecheck", ok: true, elapsedMs: 1, issues: [] }),
      },
    });
    expect(customFail.ok).toBe(false);
    expect(fs.existsSync(getTreeCachePath(freshRepo))).toBe(false);

    // customRunners also never writes even when passing
    const customPass = await runAllLintGates({
      rootDir: freshRepo,
      customRunners: {
        runWorkerTask: async (task) => {
          if (task === "exports") return [{ gate: "exports", label: "exports", ok: true, elapsedMs: 1, issues: [] }];
          if (task === "boundaries") return [{ gate: "boundaries", label: "boundaries", ok: true, elapsedMs: 1, issues: [] }];
          if (task === "code-map") return [{ gate: "code-map", label: "code-map", ok: true, elapsedMs: 1, issues: [] }];
          return [
            { gate: "format", label: "format", ok: true, elapsedMs: 1, issues: [] },
            { gate: "conventions", label: "conventions", ok: true, elapsedMs: 1, issues: [] },
            { gate: "focus", label: "focus", ok: true, elapsedMs: 1, issues: [] },
            { gate: "parity", label: "parity", ok: true, elapsedMs: 1, issues: [] },
            { gate: "reproducibility", label: "reproducibility", ok: true, elapsedMs: 1, issues: [] },
          ];
        },
        runOxlint: async () => ({ gate: "oxlint", label: "oxlint", ok: true, elapsedMs: 1, issues: [] }),
        runTypecheck: async () => ({ gate: "typecheck", label: "typecheck", ok: true, elapsedMs: 1, issues: [] }),
      },
    });
    expect(customPass.ok).toBe(true);
    expect(fs.existsSync(getTreeCachePath(freshRepo))).toBe(false);

    // customFiles / customScripts / customWorkflows / fix calls leave no cache
    const noNmRepo = createTempGitRepo({ withNodeModules: false });
    expect(saveTreeCacheGate(noNmRepo, "run-lint", computeTreeDigest(noNmRepo), { results: ALL_GATE_RESULTS })).toBe(false);
    expect(fs.existsSync(path.join(noNmRepo, "node_modules"))).toBe(false);

    checkBoundaries(noNmRepo, new Map([[path.join(noNmRepo, "src", "a.ts"), "export const a = 1;\n"]]));
    analyzeUnusedExports({ customFiles: new Map([["src/a.ts", "export const a = 1;\n"]]) });
    checkFormatting({ customFiles: new Map([["src/a.ts", "export const a = 1;\n"]]), fix: true });
    checkVerifyParity({
      rootDir: noNmRepo,
      customScripts: { verify: "npm run lint", lint: "tsc --noEmit" },
      customWorkflows: new Map([[path.join(noNmRepo, ".github", "workflows", "ci.yml"), "- run: npm run lint\n"]]),
    });
    expect(fs.existsSync(path.join(noNmRepo, "node_modules"))).toBe(false);
  });

  it("C2: checkBoundaries catches wrong-case Windows test imports and traverses symlink/junction dirs", () => {
    const repo = createTempGitRepo();
    const wrongCaseFiles = new Map<string, string>([
      [path.join(repo, "src", "components", "Leaky.tsx"), 'import { helper } from "./__TESTS__/Leaky.TEST.tsx";\nexport const x = helper;\n'],
      [path.join(repo, "src", "components", "__tests__", "Leaky.test.tsx"), "export const helper = 1;\n"],
    ]);
    const wrongCaseViolations = checkBoundaries(repo, wrongCaseFiles);
    expect(wrongCaseViolations.map((v) => v.rule)).toContain("PROD_CANNOT_IMPORT_TESTS");

    const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), "mse-junction-target-"));
    tempDirs.push(externalDir);
    writeRepoFile(externalDir, "LinkedBad.tsx", 'import { CONFIG } from "../../server/config.ts";\nexport const c = CONFIG;\n');
    writeRepoFile(repo, "server/config.ts", "export const CONFIG = 1;\n");
    const linkPath = path.join(repo, "src", "linked");
    fs.symlinkSync(externalDir, linkPath, process.platform === "win32" ? "junction" : "dir");
    try {
      const junctionViolations = checkBoundaries(repo);
      expect(junctionViolations.map((v) => v.rule)).toContain("CLIENT_CANNOT_IMPORT_SERVER");
    } finally {
      fs.unlinkSync(linkPath);
    }
  });

  it("C2: trackedResolver resolves POSIX tracked paths and collectModule counts local refs in one parse", () => {
    const tracked = new Set(["src/shared/a.ts", "src/shared/b.ts", "src/index.ts"]);
    const resolve = trackedResolver(REPO_ROOT, tracked);
    expect(resolve("src/index.ts", "@/src/shared/a.js?raw")).toBe("src/shared/a.ts");
    expect(resolve("src/shared/a.ts", "./b.js")).toBe("src/shared/b.ts");
    expect(resolve("src/shared/a.ts", "../../../outside.ts")).toBeNull();

    const facts = collectModule(
      "src/shared/a.ts",
      "export const usedLocally = 1;\nexport const trulyDead = 2;\nexport const exposed = usedLocally + 1;\n",
      resolve,
    );
    expect(facts.identifierCounts?.get("usedLocally")).toBe(2);
    expect(facts.identifierCounts?.get("trulyDead")).toBe(1);
    expect(facts.identifierCounts?.get("exposed")).toBe(1);
  });

  it("invariant 7: saveTreeCacheGate re-verifies the tree digest and returns false without persisting on TOCTOU mutations", () => {
    const repo = createTempGitRepo();
    const initialSnap = computeTreeDigest(repo);
    writeRepoFile(repo, "src/index.ts", "export const value = 2;\n");

    expect(saveTreeCacheGate(repo, "run-lint", initialSnap, { results: ALL_GATE_RESULTS })).toBe(false);
    expect(fs.existsSync(getTreeCachePath(repo))).toBe(false);

    const v2Snap = computeTreeDigest(repo);
    expect(saveTreeCacheGate(repo, "check-boundaries", v2Snap, { ok: true })).toBe(true);
    const priorRaw = fs.readFileSync(getTreeCachePath(repo), "utf8");

    // Same byte length mutation after snapshot capture must abort save without touching disk cache.
    writeRepoFile(repo, "src/index.ts", "export const value = 3;\n");
    expect(saveTreeCacheGate(repo, "run-lint", v2Snap, { results: ALL_GATE_RESULTS })).toBe(false);
    expect(fs.readFileSync(getTreeCachePath(repo), "utf8")).toBe(priorRaw);

    writeRepoFile(repo, "src/index.ts", "export const value = 2;\n");
    expect(probeTreeCache(repo, "run-lint").hit).toBe(false);
  });

  it("invariant 8: creating, editing, or removing node_modules/.package-lock.json invalidates the tree digest", () => {
    const repo = createTempGitRepo();
    const baseSnap = computeTreeDigest(repo);
    expect(saveTreeCacheGate(repo, "run-lint", baseSnap, { results: ALL_GATE_RESULTS })).toBe(true);

    const hiddenLockAbs = writeRepoFile(
      repo,
      "node_modules/.package-lock.json",
      '{"name":"temp-repo","lockfileVersion":3,"packages":{}}\n',
    );
    const createdProbe = probeTreeCache(repo, "run-lint");
    expect(createdProbe.hit).toBe(false);
    expect(createdProbe.snapshot?.digest).not.toBe(baseSnap.digest);

    expect(saveTreeCacheGate(repo, "run-lint", createdProbe.snapshot!, { results: ALL_GATE_RESULTS })).toBe(true);
    expect(probeTreeCache(repo, "run-lint").hit).toBe(true);

    writeRepoFile(
      repo,
      "node_modules/.package-lock.json",
      '{"name":"temp-repo","lockfileVersion":3,"packages":{"node_modules/pkg":{"version":"1.0.1"}}}\n',
    );
    const modifiedProbe = probeTreeCache(repo, "run-lint");
    expect(modifiedProbe.hit).toBe(false);
    expect(modifiedProbe.snapshot?.digest).not.toBe(createdProbe.snapshot?.digest);

    expect(saveTreeCacheGate(repo, "run-lint", modifiedProbe.snapshot!, { results: ALL_GATE_RESULTS })).toBe(true);
    fs.unlinkSync(hiddenLockAbs);
    const deletedProbe = probeTreeCache(repo, "run-lint");
    expect(deletedProbe.hit).toBe(false);
    expect(deletedProbe.snapshot?.digest).toBe(baseSnap.digest);

    fs.mkdirSync(hiddenLockAbs);
    expect(computeTreeDigest(repo).digest).toBe(baseSnap.digest);
  });
});
