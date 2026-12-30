import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkConventions } from "../check-conventions.ts";
import { checkVerifyParity, expandScripts, extractWorkflowScripts, REPO_ROOT } from "../check-verify-parity.ts";
import { AGENT_DOCUMENTS, findBrokenAgentReferences } from "../lib/agent-text-references.ts";

interface ModelSyncResult {
  staleSpecs: string[];
  logs: string[];
  errors: string[];
}

interface ModelSyncModule {
  evaluateModelSync?: (
    rootDir: string,
    committedChanged: Set<string>,
    commitMessages: string,
    dirtyChanged?: Set<string>,
  ) => ModelSyncResult;
}

describe("agent failure evals (PR-EVAL1)", () => {
  it("EVAL-01: formal:sync is wired into verify parity and catches stale or dirty modelled files", async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    const formalWf = fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/formal.yml"), "utf8");

    expect(
      extractWorkflowScripts(formalWf).map((s) => s.script),
      ".github/workflows/formal.yml must invoke `npm run formal:sync`",
    ).toContain("formal:sync");
    expect(expandScripts(pkg.scripts, "verify").has("formal:sync"), "`npm run verify` must reach `formal:sync`").toBe(
      true,
    );
    expect(checkVerifyParity()).toEqual([]);

    const mod = (await import("../formal/check-model-sync.mjs")) as ModelSyncModule;
    expect(typeof mod.evaluateModelSync, "check-model-sync.mjs must export evaluateModelSync").toBe("function");
    const evaluateModelSync = mod.evaluateModelSync!;

    // Replay #364 / 9fbd7b98: modifying a modelled file without updating JobQueue.tla or giving a reason fails.
    const unexcused = evaluateModelSync(
      REPO_ROOT,
      new Set(["server/services/infra/sqlite-queue/job-data.ts"]),
      "refactor(api): remove seven endpoints (#364)",
    );
    expect(unexcused.staleSpecs).toEqual(["JobQueue.tla"]);

    // Committed edit with a Model-unchanged trailer and clean working tree passes.
    const excused = evaluateModelSync(
      REPO_ROOT,
      new Set(["server/services/infra/sqlite-queue/job-data.ts"]),
      "refactor(api): remove seven endpoints (#364)\n\nModel-unchanged: JSDoc comment only.",
    );
    expect(excused.staleSpecs).toEqual([]);

    // Dirty asymmetry: an older commit's Model-unchanged trailer MUST NOT excuse new uncommitted edits.
    const dirtyAfterOldTrailer = evaluateModelSync(
      REPO_ROOT,
      new Set(),
      "chore: old\n\nModel-unchanged: previous commit.",
      new Set(["server/services/infra/sqlite-queue/job-data.ts"]),
    );
    expect(dirtyAfterOldTrailer.staleSpecs).toEqual(["JobQueue.tla"]);
  });

  it("EVAL-02: NO_VACUOUS_WAITFOR blocks assertion-free RTL and vi.waitFor callbacks without hurting valid callers", () => {
    const badFiles = new Map<string, string>([
      [
        "src/components/settings/__tests__/vacuous-block.test.tsx",
        [
          'import { waitFor } from "@testing-library/react";',
          "export async function run() {",
          "  await waitFor(() => {",
          '    const row = document.querySelector(\'[data-setting-title="JapanFold API key"]\');',
          "  });",
          "}",
        ].join("\n"),
      ],
      [
        "src/components/settings/__tests__/vacuous-expr.test.tsx",
        [
          'import { waitFor } from "@testing-library/react";',
          "export async function run() {",
          '  await waitFor(() => document.querySelector(\'[data-setting-title="JapanFold API key"]\'));',
          "}",
        ].join("\n"),
      ],
      [
        "src/components/settings/__tests__/vacuous-return-reader.test.tsx",
        [
          'import { waitFor } from "@testing-library/dom";',
          "export async function run() {",
          "  await waitFor(() => {",
          '    const row = document.querySelector(\'[data-setting-title="JapanFold API key"]\');',
          "    return row?.textContent?.trim();",
          "  });",
          "}",
        ].join("\n"),
      ],
      [
        "server/services/infra/__tests__/vacuous-vi.test.ts",
        [
          'import { vi } from "vitest";',
          "export async function run() {",
          '  await vi.waitFor(() => document.querySelector(\'[data-setting-title="JapanFold API key"]\'));',
          "}",
        ].join("\n"),
      ],
      [
        "src/components/settings/__tests__/vacuous-dom-readers.test.tsx",
        [
          'import { waitFor } from "@testing-library/react";',
          "export async function run() {",
          '  await waitFor(() => document.getElementById("settings-panel"));',
          '  await waitFor(() => document.getElementsByClassName("setting-row"));',
          '  await waitFor(() => Boolean(document.getElementById("settings-panel")));',
          "}",
        ].join("\n"),
      ],
    ]);

    const badViolations = checkConventions(REPO_ROOT, badFiles);
    expect(badViolations.map((v) => `${v.file}:${v.rule}`)).toEqual([
      "src/components/settings/__tests__/vacuous-block.test.tsx:NO_VACUOUS_WAITFOR",
      "src/components/settings/__tests__/vacuous-expr.test.tsx:NO_VACUOUS_WAITFOR",
      "src/components/settings/__tests__/vacuous-return-reader.test.tsx:NO_VACUOUS_WAITFOR",
      "server/services/infra/__tests__/vacuous-vi.test.ts:NO_VACUOUS_WAITFOR",
      "src/components/settings/__tests__/vacuous-dom-readers.test.tsx:NO_VACUOUS_WAITFOR",
      "src/components/settings/__tests__/vacuous-dom-readers.test.tsx:NO_VACUOUS_WAITFOR",
      "src/components/settings/__tests__/vacuous-dom-readers.test.tsx:NO_VACUOUS_WAITFOR",
    ]);

    const validFiles = new Map<string, string>([
      [
        "src/components/settings/__tests__/asserting.test.tsx",
        [
          'import { waitFor } from "@testing-library/react";',
          'import { expect } from "vitest";',
          "export async function run() {",
          "  await waitFor(() => {",
          '    const row = document.querySelector(\'[data-setting-title="JapanFold API key"]\');',
          "    expect(row).not.toBeNull();",
          '    expect(Boolean(document.getElementById("settings-panel"))).toBe(true);',
          "  });",
          "}",
        ].join("\n"),
      ],
      [
        "server/services/infra/__tests__/custom-waitfor.test.ts",
        [
          "declare function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void>;",
          "declare function dbCount(): number;",
          "export async function run() {",
          "  await waitFor(() => dbCount() >= 2, 1000);",
          "}",
        ].join("\n"),
      ],
    ]);
    expect(checkConventions(REPO_ROOT, validFiles)).toEqual([]);

    const repoViolations = checkConventions(REPO_ROOT).filter((v) => v.rule === "NO_VACUOUS_WAITFOR");
    expect(repoViolations).toEqual([]);
  });

  it("EVAL-03: NO_HARDCODED_USER_PATHS blocks developer checkout paths in TS, .mcp.json, and Python", () => {
    const badFiles = new Map<string, string>([
      [
        "scripts/mcp-check.ts",
        'export const graph = "C:/Users/HSA19/antigravity/Missense-Structural-Explorer/graphify-out/graph.json";\n',
      ],
      [
        ".mcp.json",
        '{\n  "args": ["C:/Users/HSA19/antigravity/Missense-Structural-Explorer"],\n  "home": "C:\\\\users\\\\alice"\n}\n',
      ],
      ["scripts/bench.py", 'ROOT = r"C:\\Users\\HSA19\\antigravity\\Missense-Structural-Explorer"\n'],
      ["scripts/win-eos.ts", 'export const home = "C:\\\\Users\\\\alice";\n'],
      ["scripts/win-lower.py", 'HOME = r"C:\\users\\alice"\n'],
      ["scripts/user-hyphen.ts", 'export const repo = "C:/Users/user-alice/repo";\n'],
      ["scripts/user-dot.ts", 'export const repo = "C:/Users/user.alice/repo";\n'],
      ["scripts/you-hyphen.ts", 'export const repo = "/Users/you-dev/repo";\n'],
      ["scripts/runner-hyphen.ts", 'export const repo = "/home/runner-dev/repo";\n'],
      ["scripts/app-hyphen.ts", 'export const repo = "/home/app-user/repo";\n'],
      ["scripts/punct-paren.ts", 'export const msg = "path (C:/Users/alice)";\n'],
      ["scripts/punct-bracket-quoted.ts", 'export const msg = "[\'C:/Users/alice\']";\n'],
      ["scripts/punct-brace-quoted.ts", 'export const msg = "{ dir: \'/home/alice\' }";\n'],
      ["scripts/punct-bracket.ts", 'export const msg = "[C:/Users/alice]";\n'],
      ["scripts/punct-brace.ts", 'export const msg = "{ dir: /home/alice}";\n'],
      ["scripts/punct-comma-semi.ts", 'export const msg = "a=C:/Users/alice, b=/home/alice;";\n'],
    ]);

    const badViolations = checkConventions(REPO_ROOT, badFiles);
    expect(badViolations.map((v) => `${v.file}:${v.rule}`)).toEqual([
      "scripts/mcp-check.ts:NO_HARDCODED_USER_PATHS",
      ".mcp.json:NO_HARDCODED_USER_PATHS",
      ".mcp.json:NO_HARDCODED_USER_PATHS",
      "scripts/bench.py:NO_HARDCODED_USER_PATHS",
      "scripts/win-eos.ts:NO_HARDCODED_USER_PATHS",
      "scripts/win-lower.py:NO_HARDCODED_USER_PATHS",
      "scripts/user-hyphen.ts:NO_HARDCODED_USER_PATHS",
      "scripts/user-dot.ts:NO_HARDCODED_USER_PATHS",
      "scripts/you-hyphen.ts:NO_HARDCODED_USER_PATHS",
      "scripts/runner-hyphen.ts:NO_HARDCODED_USER_PATHS",
      "scripts/app-hyphen.ts:NO_HARDCODED_USER_PATHS",
      "scripts/punct-paren.ts:NO_HARDCODED_USER_PATHS",
      "scripts/punct-bracket-quoted.ts:NO_HARDCODED_USER_PATHS",
      "scripts/punct-brace-quoted.ts:NO_HARDCODED_USER_PATHS",
      "scripts/punct-bracket.ts:NO_HARDCODED_USER_PATHS",
      "scripts/punct-brace.ts:NO_HARDCODED_USER_PATHS",
      "scripts/punct-comma-semi.ts:NO_HARDCODED_USER_PATHS",
    ]);

    const allowedFiles = new Map<string, string>([
      ["scripts/placeholder.ts", 'export const cert = "C:/Users/<user>/AppData/Roaming/Caddy/root.crt";\n'],
      ["scripts/placeholder-you.ts", 'export const tmp = "C:/Users/you/AppData/Local/Temp/esbuild";\n'],
      ["scripts/placeholder-eos.ts", 'export const tmp = "C:\\\\users\\\\you";\nexport const route = "/users/alice";\n'],
      [
        "scripts/placeholder-home.ts",
        [
          'export const runner = "/home/runner/work";',
          'export const ubuntu = "/home/ubuntu";',
          'export const node = "/home/node/app";',
        ].join("\n"),
      ],
      ["scripts/note.py", "# Example local checkout: C:\\Users\\HSA19\\antigravity\\Missense-Structural-Explorer\n"],
      [
        "scripts/__tests__/paths.test.ts",
        'export const sample = "C:/Users/HSA19/antigravity/Missense-Structural-Explorer";\n',
      ],
    ]);
    expect(checkConventions(REPO_ROOT, allowedFiles)).toEqual([]);

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "conventions-tools-deploy-"));
    try {
      const write = (rel: string, content: string) => {
        const abs = path.join(tmpRoot, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, "utf8");
      };
      fs.mkdirSync(path.join(tmpRoot, "server"), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, "src"), { recursive: true });

      // Must be flagged across tools/ and deploy/ code and .py files
      write("tools/ingest_custom.ts", 'export const dir = "C:\\\\users\\\\alice";\n');
      write("tools/model_server.py", 'HOME = r"C:\\users\\alice"\n');
      write("tools/model_server_app/routers/thermompnn.py", 'HOME = "/Users/alice"\n');
      write("deploy/edge-worker/index.js", 'export const home = "C:/Users/alice";\n');
      write("deploy/rollout.py", 'ROOT = "/home/alice"\n');

      // Must be skipped (IGNORED_PY_DIRS, vendored thermompnn, test files, and fixtures)
      write("tools/.venv/lib/site-packages/pkg.py", 'HOME = r"C:\\users\\alice"\n');
      write("tools/.venv/lib/site-packages/pkg.js", 'export const home = "C:\\\\users\\\\alice";\n');
      write("tools/vendor/dep.py", 'HOME = r"C:\\users\\alice"\n');
      write("tools/thermompnn/preprocessing/download_pdb.py", "data_dir = '/Users/henry/fireprotDB'\n");
      write("tools/test_model_server.py", 'HOME = r"C:\\users\\alice"\n');
      write("deploy/test_rollout.py", 'HOME = r"C:\\users\\alice"\n');
      write("deploy/edge-worker/index.test.js", 'export const home = "C:\\\\users\\\\alice";\n');
      write("tools/fixtures/sample.py", 'HOME = r"C:\\users\\alice"\n');
      write("tools/sample.fixture.ts", 'export const home = "C:\\\\users\\\\alice";\n');

      const tmpViolations = checkConventions(tmpRoot)
        .map((v) => `${v.file}:${v.rule}`)
        .sort();
      expect(tmpViolations).toEqual([
        "deploy/edge-worker/index.js:NO_HARDCODED_USER_PATHS",
        "deploy/rollout.py:NO_HARDCODED_USER_PATHS",
        "tools/ingest_custom.ts:NO_HARDCODED_USER_PATHS",
        "tools/model_server.py:NO_HARDCODED_USER_PATHS",
        "tools/model_server_app/routers/thermompnn.py:NO_HARDCODED_USER_PATHS",
      ]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }

    const repoViolations = checkConventions(REPO_ROOT).filter((v) => v.rule === "NO_HARDCODED_USER_PATHS");
    expect(repoViolations).toEqual([]);
  });

  it("EVAL-03b: vendored ignore applies only to tools/thermompnn/, not first-party thermompnn segments", () => {
    const entries: Array<[string, string]> = [
      [
        "server/services/stability/thermompnn/client.ts",
        'export const endpoint = "/predict/esm2";\n// oxlint-disable no-console\n',
      ],
      ["src/components/thermompnn/Panel.tsx", 'requestInspectorFocus("raw");\n'],
      ["tools/model_server_app/thermompnn/helper.py", 'HOME = "/Users/alice"\n'],
      ["tools/thermompnn/preprocessing/download_pdb.py", "data_dir = '/Users/henry/fireprotDB'\n"],
    ];
    const expected = [
      "server/services/stability/thermompnn/client.ts:NO_RETIRED_PLM_ENDPOINTS",
      "server/services/stability/thermompnn/client.ts:OXLINT_DISABLE_REQUIRES_REASON",
      "src/components/thermompnn/Panel.tsx:INSPECTOR_FOCUS_BUS_OWNERSHIP",
      "tools/model_server_app/thermompnn/helper.py:NO_HARDCODED_USER_PATHS",
    ];

    const customViolations = checkConventions(REPO_ROOT, new Map(entries))
      .map((v) => `${v.file}:${v.rule}`)
      .sort();
    expect(customViolations).toEqual(expected);

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "conventions-thermompnn-scope-"));
    try {
      for (const [rel, content] of entries) {
        const abs = path.join(tmpRoot, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, "utf8");
      }
      const fsViolations = checkConventions(tmpRoot)
        .map((v) => `${v.file}:${v.rule}`)
        .sort();
      expect(fsViolations).toEqual(expected);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("EVAL-06: agent document reference guard covers CLAUDE.md, formal/README.md, dotfiles, @includes, and .tla/.lean/.cjs/.sh", () => {
    expect(AGENT_DOCUMENTS).toContain("CLAUDE.md");
    expect(AGENT_DOCUMENTS).toContain("formal/README.md");

    const syntheticMd = [
      "See `formal/tla/DeletedQueue.tla`, `tools/agent-tooling/missing.cjs`, `deploy/missing.sh`,",
      "and `.github/workflows/missing.yml`.",
      "@MISSING.md",
      "Bare extensions `.ts` and `.tla` are prose, not file paths.",
    ].join("\n");

    const broken = findBrokenAgentReferences("AGENTS.md", syntheticMd);
    expect(broken.missingPaths).toEqual(
      expect.arrayContaining([
        "formal/tla/DeletedQueue.tla",
        "tools/agent-tooling/missing.cjs",
        "deploy/missing.sh",
        ".github/workflows/missing.yml",
        "MISSING.md",
      ]),
    );
    expect(broken.missingPaths).not.toContain(".ts");
    expect(broken.missingPaths).not.toContain(".tla");

    for (const docPath of AGENT_DOCUMENTS) {
      expect(findBrokenAgentReferences(docPath), `${docPath} has broken references`).toEqual({
        missingPaths: [],
        missingCodeNames: [],
        missingScripts: [],
      });
    }
  });
});
