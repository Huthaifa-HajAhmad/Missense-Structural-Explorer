import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkConventions } from "../../scripts/check-conventions.ts";
import { checkFormatting, listFormattedFiles } from "../../scripts/check-formatting.ts";
import { analyzeUnusedExports } from "../../scripts/check-unused-exports.ts";
import { expandScripts, REPO_ROOT } from "../../scripts/check-verify-parity.ts";
import { inspectSingleFile } from "../../scripts/formatting-rules.ts";
import { LINT_GATE_MODULES } from "../../scripts/run-lint.ts";

function initTempGitRepo(files: Record<string, string | Buffer>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fmt-gate-"));
  fs.mkdirSync(path.join(dir, "server"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  const init = spawnSync("git", ["init"], { cwd: dir, encoding: "utf-8" });
  if (init.status !== 0) throw new Error(`git init failed: ${init.stderr}`);
  const add = spawnSync("git", ["add", "."], { cwd: dir, encoding: "utf-8" });
  if (add.status !== 0) throw new Error(`git add failed: ${add.stderr}`);
  return dir;
}

describe("formatting gate (scripts/check-formatting.ts)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("passes on every tracked file it covers", () => {
    const result = checkFormatting();
    expect(result.scannedFiles).toBeGreaterThan(1000);
    expect(result.violations).toEqual([]);
  });

  it("avoids per-file fs.existsSync calls and decodes UTF-8 only for JSON files", () => {
    const dir = initTempGitRepo({
      "server/a.ts": "export const a = 1;\n",
      "src/b.ts": "export const b = 2;\n",
      "AGENTS.md": "# Notes\n",
      "package.json": '{\n  "name": "fixture"\n}\n',
    });
    try {
      const existsSpy = vi.spyOn(fs, "existsSync");
      const tempResult = checkFormatting({ rootDir: dir });
      expect(tempResult.scannedFiles).toBe(4);
      expect(tempResult.violations).toEqual([]);
      expect(existsSpy).toHaveBeenCalledTimes(2);

      existsSpy.mockClear();
      const repoResult = checkFormatting();
      expect(repoResult.scannedFiles).toBeGreaterThan(1000);
      expect(repoResult.violations).toEqual([]);
      expect(existsSpy).toHaveBeenCalledTimes(2);

      const toStringSpy = vi.spyOn(Buffer.prototype, "toString");
      expect(inspectSingleFile("src/b.ts", Buffer.from("export const b = 2;\n", "utf-8"))).toEqual([]);
      expect(inspectSingleFile("AGENTS.md", Buffer.from("# Notes  \n", "utf-8"))).toEqual([]);
      expect(inspectSingleFile("package.json", Buffer.from('{"name":"fixture"}\n', "utf-8"))).toEqual([]);
      expect(toStringSpy).toHaveBeenCalledTimes(1);

      toStringSpy.mockClear();
      const customFiles = new Map<string, Buffer | string>([
        ["src/one.ts", Buffer.from("export const one = 1;\n", "utf-8")],
        ["src/two.ts", Buffer.from("export const two = 2;\n", "utf-8")],
        [".agents/note.md", Buffer.from("line  \n", "utf-8")],
        ["config/one.json", Buffer.from('{"ok":true}\n', "utf-8")],
        ["config/two.json", Buffer.from('{"ok":false}\n', "utf-8")],
      ]);
      expect(checkFormatting({ customFiles }).violations).toEqual([]);
      expect(toStringSpy).toHaveBeenCalledTimes(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips ENOENT unstaged deletions, rethrows non-ENOENT errors, refuses all-ENOENT vacuous pass, and preserves --fix parity", () => {
    const dir = initTempGitRepo({
      "src/keep.ts": "export const keep = 1;\n",
      "src/deleted.ts": "export const gone = 1;\n",
    });
    try {
      const deletedPath = path.join(dir, "src/deleted.ts");
      const keepPath = path.join(dir, "src/keep.ts");
      fs.unlinkSync(deletedPath);

      const existsSpy = vi.spyOn(fs, "existsSync");
      expect(checkFormatting({ rootDir: dir })).toEqual({ scannedFiles: 1, fixedFiles: [], violations: [] });
      expect(existsSpy).toHaveBeenCalledTimes(2);
      expect(listFormattedFiles(dir)).toEqual(["src/keep.ts"]);

      fs.mkdirSync(deletedPath);
      expect(() => checkFormatting({ rootDir: dir })).toThrow(/EISDIR/);

      const origReadFileSync = fs.readFileSync.bind(fs);
      vi.spyOn(fs, "readFileSync").mockImplementationOnce((...args) => {
        if (String(args[0]) === keepPath || String(args[0]) === deletedPath) {
          throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        }
        return origReadFileSync(...(args as Parameters<typeof fs.readFileSync>));
      });
      expect(() => checkFormatting({ rootDir: dir })).toThrow(/EACCES|permission denied/);

      fs.rmdirSync(deletedPath);
      fs.unlinkSync(keepPath);
      expect(() => checkFormatting({ rootDir: dir })).toThrow(
        "formatting check: found 0 tracked files to check; refusing to report success",
      );

      const fixPath = path.join(dir, "src/fixme.ts");
      fs.writeFileSync(
        fixPath,
        Buffer.concat([
          Buffer.from([0xef, 0xbb, 0xbf]),
          Buffer.from("<<<<<<< HEAD\r\n\texport const a = 1;   \r\n>>>>>>> branch"),
        ]),
      );
      const add = spawnSync("git", ["add", "src/fixme.ts"], { cwd: dir, encoding: "utf-8" });
      if (add.status !== 0) throw new Error(`git add fixme failed: ${add.stderr}`);

      const fixResult = checkFormatting({ rootDir: dir, fix: true });
      expect(fixResult.scannedFiles).toBe(1);
      expect(fixResult.fixedFiles).toEqual(["src/fixme.ts"]);
      expect(fixResult.violations.map((v) => `${v.file}:${v.line}:${v.rule}`)).toEqual([
        "src/fixme.ts:1:NO_MERGE_CONFLICT_MARKERS",
        "src/fixme.ts:3:NO_MERGE_CONFLICT_MARKERS",
      ]);
      expect(fs.readFileSync(fixPath)).toEqual(
        Buffer.from("<<<<<<< HEAD\n  export const a = 1;\n>>>>>>> branch\n", "utf-8"),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles BOM-only, BOM line-1 checks, CRLF trailing space, bare CR line numbers, deduplication, Markdown and JSONC edge cases", () => {
    expect(inspectSingleFile("src/empty.ts", Buffer.alloc(0))).toEqual([]);

    const bomOnly = Buffer.from([0xef, 0xbb, 0xbf]);
    expect(inspectSingleFile("src/bom-only.ts", bomOnly)).toEqual([
      {
        file: "src/bom-only.ts",
        line: 1,
        rule: "NO_UTF8_BOM",
        fixable: true,
        message: "File begins with a UTF-8 byte-order mark (0xEFBBBF). Save as UTF-8 without BOM (or run `npm run format`).",
      },
    ]);
    expect(inspectSingleFile("config/bom-only.json", bomOnly).map((v) => `${v.line}:${v.rule}`)).toEqual([
      "1:NO_UTF8_BOM",
    ]);

    expect(
      inspectSingleFile("src/bom-tab.ts", Buffer.from("\uFEFF\tconst x = 1;\n", "utf-8")).map((v) => `${v.line}:${v.rule}`),
    ).toEqual(["1:NO_UTF8_BOM", "1:NO_TAB_INDENTATION"]);

    expect(
      inspectSingleFile("src/bom-conflict.ts", Buffer.from("\uFEFF<<<<<<< HEAD\n", "utf-8")).map((v) => `${v.line}:${v.rule}`),
    ).toEqual(["1:NO_UTF8_BOM", "1:NO_MERGE_CONFLICT_MARKERS"]);

    expect(
      inspectSingleFile("src/crlf-trailing.ts", Buffer.from("export const a = 1;   \r\n", "utf-8")).map(
        (v) => `${v.line}:${v.rule}`,
      ),
    ).toEqual(["1:LF_LINE_ENDINGS", "1:NO_TRAILING_WHITESPACE"]);

    expect(
      inspectSingleFile(
        "src/bare-cr.ts",
        Buffer.from("export const a = 1;\n<<<<<<< HEAD\r\texport const b = 2;  \r", "utf-8"),
      ).map((v) => `${v.line}:${v.rule}`),
    ).toEqual([
      "2:LF_LINE_ENDINGS",
      "2:FINAL_NEWLINE",
      "2:NO_MERGE_CONFLICT_MARKERS",
      "3:NO_TAB_INDENTATION",
      "3:NO_TRAILING_WHITESPACE",
    ]);

    expect(
      inspectSingleFile(
        "src/markers-and-dedupe.ts",
        Buffer.from("<<<<<<< one\n=======\n<<<<<<<nospace\n>>>>>>> two\n\tfirst\n\tsecond\nend  \nend2\t\n", "utf-8"),
      ).map((v) => `${v.line}:${v.rule}`),
    ).toEqual([
      "1:NO_MERGE_CONFLICT_MARKERS",
      "4:NO_MERGE_CONFLICT_MARKERS",
      "5:NO_TAB_INDENTATION",
      "7:NO_TRAILING_WHITESPACE",
    ]);

    expect(
      inspectSingleFile(".agents/notes.md", Buffer.from("Heading\n=======\nLine  \nTab\t\n\tIndented\n", "utf-8")),
    ).toEqual([]);

    expect(
      inspectSingleFile("tsconfig.bad.json", Buffer.from('{\n  // comment\n  "compilerOptions": {,}\n}\n', "utf-8")).map(
        (v) => `${v.line}:${v.rule}`,
      ),
    ).toEqual(["1:VALID_JSON"]);

    expect(
      inspectSingleFile("tsconfig.app.json", Buffer.from('{\n  // comment\n  "compilerOptions": {}\n}\n', "utf-8")),
    ).toEqual([]);

    expect(
      inspectSingleFile("config/bad.json", Buffer.from('{"ok": true,}\n', "utf-8")).map((v) => `${v.line}:${v.rule}`),
    ).toEqual(["1:VALID_JSON"]);
  });

  it("reports a byte-order mark, CRLF, tab indents, trailing spaces, a missing final newline, conflict markers and bad JSON", () => {
    const customFiles = new Map<string, Buffer | string>([
      ["src/bom.ts", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("export const a = 1;\n")])],
      ["src/crlf.ts", "export const a = 1;\r\n"],
      ["src/tabs.ts", "export function f() {\n\treturn 1;\n}\n"],
      ["src/trailing.ts", "export const a = 1;   \n"],
      ["src/no-eof.ts", "export const a = 1;"],
      ["src/conflict.ts", "<<<<<<< HEAD\nexport const a = 1;\n=======\nexport const a = 2;\n>>>>>>> branch\n"],
      ["config/broken.json", '{\n  "ok": true,\n}\n'],
    ]);

    const { violations } = checkFormatting({ customFiles });
    expect(violations.map((v) => `${v.file}:${v.rule}`)).toEqual([
      "src/bom.ts:NO_UTF8_BOM",
      "src/crlf.ts:LF_LINE_ENDINGS",
      "src/tabs.ts:NO_TAB_INDENTATION",
      "src/trailing.ts:NO_TRAILING_WHITESPACE",
      "src/no-eof.ts:FINAL_NEWLINE",
      "src/conflict.ts:NO_MERGE_CONFLICT_MARKERS",
      "src/conflict.ts:NO_MERGE_CONFLICT_MARKERS",
      "config/broken.json:VALID_JSON",
    ]);
  });

  it("accepts comments in tsconfig.json and .oxlintrc.json, Markdown line breaks and Markdown heading underlines", () => {
    const customFiles = new Map<string, Buffer | string>([
      [".oxlintrc.json", '{\n  // Pinned rule comment\n  "rules": {}\n}\n'],
      ["tsconfig.json", '{\n  /* Block comment */\n  "compilerOptions": { "strict": true }\n}\n'],
      [".agents/skills/note.md", "Heading\n=======\n\nLine with Markdown break  \nNext line\n"],
    ]);

    expect(checkFormatting({ customFiles }).violations).toEqual([]);
  });
});

describe("conventions gate (scripts/check-conventions.ts)", () => {
  it("passes on the repository", () => {
    expect(checkConventions()).toEqual([]);
  });

  it("requires every oxlint-disable to cover one line, name the rule and give a reason", () => {
    const files = new Map<string, string>([
      ["src/wholeFile.ts", "/* oxlint-disable */\nexport const x = 1;\n"],
      ["src/noReason.ts", "// oxlint-disable-next-line eqeqeq\nexport const x = 1 == 1;\n"],
      ["src/noRule.ts", "// oxlint-disable-next-line -- reason without a rule name\nexport const x = 1;\n"],
      ["src/shortReason.ts", "// oxlint-disable-next-line eqeqeq -- ok\nexport const x = 1;\n"],
      // An apostrophe earlier on the line must not hide the directive.
      ["src/afterApostrophe.ts", "export const s = \"it's\" == \"x\"; // oxlint-disable-line eqeqeq\n"],
      ["src/valid.ts", "// oxlint-disable-next-line typescript/unbound-method -- bound explicitly on the next line\nexport const x = 1;\n"],
      // Text in a string is not a directive.
      ["src/inString.ts", 'export const doc = "// oxlint-disable-next-line eqeqeq";\n'],
    ]);

    expect(checkConventions(REPO_ROOT, files).map((v) => v.file)).toEqual([
      "src/wholeFile.ts",
      "src/noReason.ts",
      "src/noRule.ts",
      "src/shortReason.ts",
      "src/afterApostrophe.ts",
    ]);
  });

  it("blocks retired protein-language-model endpoints and raw inspector-focus requests", () => {
    const files = new Map<string, string>([
      ["server/services/stability/revivedPlm.ts", 'export const endpoint = "/predict/vesm";\n'],
      [
        "src/components/RogueFocusButton.tsx",
        [
          'import { requestInspectorFocus } from "../lib/inspectorFocus";',
          "export function jump() {",
          '  requestInspectorFocus("inspector-typo" as never);',
          '  window.dispatchEvent(new CustomEvent("cs:inspector-focus"));',
          "}",
        ].join("\n"),
      ],
      [
        "src/components/LegalFocusButton.tsx",
        'import { INSPECTOR_SECTIONS, requestInspectorFocus } from "../lib/inspectorFocus";\nrequestInspectorFocus(INSPECTOR_SECTIONS.thresholdKey);\n',
      ],
      ["src/components/__tests__/focus.test.tsx", 'window.dispatchEvent(new CustomEvent("cs:inspector-focus"));\n'],
    ]);

    expect(checkConventions(REPO_ROOT, files).map((v) => `${v.file}:${v.rule}`)).toEqual([
      "server/services/stability/revivedPlm.ts:NO_RETIRED_PLM_ENDPOINTS",
      "src/components/RogueFocusButton.tsx:INSPECTOR_FOCUS_BUS_OWNERSHIP",
      "src/components/RogueFocusButton.tsx:INSPECTOR_FOCUS_BUS_OWNERSHIP",
    ]);
  });
});

/** Runs the repository's Oxlint config over sample files laid out like the repository. */
function oxlintFindings(files: Record<string, string>): string[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oxlint-gate-"));
  fs.copyFileSync(path.join(REPO_ROOT, ".oxlintrc.json"), path.join(dir, ".oxlintrc.json"));
  for (const [rel, code] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), code);
  }
  const bin = path.join(REPO_ROOT, "node_modules", "oxlint", "bin", "oxlint");
  const run = spawnSync(process.execPath, [bin, "-c", ".oxlintrc.json", "--format", "unix", "."], { cwd: dir, encoding: "utf-8" });
  fs.rmSync(dir, { recursive: true, force: true });
  return run.stdout
    .split("\n")
    .map((line) => /^(.+?):\d+:\d+: .*?\((no-cycle|no-restricted-globals)\)/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => `${m[1].replace(/\\/g, "/").replace(/^\.\//, "")}:${m[2]}`)
    .sort();
}

describe("Oxlint rules that replace hand-written checks (.oxlintrc.json)", () => {
  it("fails on a runtime import cycle but not on a type-only one", () => {
    expect(oxlintFindings({
      "src/a.ts": 'import { b } from "./b.ts";\nexport const a = () => b();\n',
      "src/b.ts": 'import { a } from "./a.ts";\nexport const b = () => 1;\nexport const c = () => a();\n',
      "src/x.ts": 'import type { Y } from "./y.ts";\nexport interface X { y?: Y }\n',
      "src/y.ts": 'import type { X } from "./x.ts";\nexport interface Y { x?: X }\n',
    })).toEqual(["src/a.ts:no-cycle", "src/b.ts:no-cycle"]);
  });

  it("fails on raw fetch in server services and routes, except the governed client and a reasoned line", () => {
    expect(oxlintFindings({
      "server/services/external-api/rogue.ts": 'export const load = () => fetch("https://rest.ensembl.org/vep");\n',
      "server/routes/rogue-route.ts": 'export const ping = () => fetch("https://example.org");\n',
      "server/services/infra/http-client.ts": "export const governedFetch = (u: string) => fetch(u);\n",
      "server/routes/probe.ts":
        "// oxlint-disable-next-line no-restricted-globals -- health probe: must see the host's real state\nexport const probe = () => fetch(\"http://127.0.0.1:8000/health\");\n",
    })).toEqual(["server/routes/rogue-route.ts:no-restricted-globals", "server/services/external-api/rogue.ts:no-restricted-globals"]);
  });

  it("fails on browser or Node globals in src/shared, but not on a local variable with the same name", () => {
    expect(oxlintFindings({
      "src/shared/impure.ts": "export const read = () => [document.title, process.env.NODE_ENV];\n",
      "src/shared/shadowed.ts": "export const read = (document: { title: string }) => document.title;\n",
      "src/shared/__tests__/impure.test.ts": "export const t = () => document.title;\n",
    })).toEqual(["src/shared/impure.ts:no-restricted-globals", "src/shared/impure.ts:no-restricted-globals"]);
  });
});

describe("unused-export gate (scripts/check-unused-exports.ts)", () => {
  it("passes on the repository", () => {
    expect(analyzeUnusedExports().violations).toEqual([]);
  });

  it("follows barrels and reports dead exports, an unused default and new internal-only exports", () => {
    const customFiles = new Map<string, string>([
      [
        "src/main.tsx",
        'import { usedViaBarrel } from "./shared/barrel.ts";\nimport { UsedComponent } from "./components/Widget.tsx";\nconsole.log(usedViaBarrel, UsedComponent);\n',
      ],
      ["src/shared/barrel.ts", 'export { usedViaBarrel, deadReexport } from "./leaf.ts";\n'],
      [
        "src/shared/leaf.ts",
        [
          "export const internalOnlyExport = 1;",
          "export const usedViaBarrel = internalOnlyExport * 2;",
          "export const deadReexport = 99;",
          "export function completelyDeadFn() { return 0; }",
          "export type OnlyAType = string;",
        ].join("\n"),
      ],
      ["src/components/Widget.tsx", "export function UsedComponent() { return null; }\nexport default UsedComponent;\n"],
    ]);

    const { violations } = analyzeUnusedExports({ customFiles });
    expect(violations.map((v) => `${v.file}:${v.rule}:${v.symbol}`).sort()).toEqual([
      "src/components/Widget.tsx:DEAD_EXPORT:default",
      "src/shared/barrel.ts:DEAD_EXPORT:deadReexport",
      "src/shared/leaf.ts:DEAD_EXPORT:completelyDeadFn",
      "src/shared/leaf.ts:DEAD_EXPORT:deadReexport",
      "src/shared/leaf.ts:UNUSED_EXPORT:internalOnlyExport",
    ]);
  });

  it("lets a listed internal-only export pass and fails on a listed entry that is fixed", () => {
    const customFiles = new Map<string, string>([
      ["src/main.tsx", 'import { b } from "./shared/leaf.ts";\nconsole.log(b);\n'],
      ["src/shared/leaf.ts", "export const a = 1;\nexport const b = a + 1;\n"],
    ]);
    const ratchet = new Set(["src/shared/leaf.ts::a", "src/shared/leaf.ts::b"]);

    const { violations } = analyzeUnusedExports({ customFiles, ratchet });
    expect(violations.map((v) => `${v.rule}:${v.symbol}`)).toEqual(["STALE_RATCHET_ENTRY:b"]);
  });

  it("counts a namespace import, a dynamic import and vi.mock as using every export", () => {
    const customFiles = new Map<string, string>([
      ["src/main.tsx", 'import * as all from "./shared/a.ts";\nconst lazy = () => import("./shared/b.ts");\nconsole.log(all, lazy);\n'],
      ["src/shared/a.ts", "export const a1 = 1;\nexport const a2 = 2;\n"],
      ["src/shared/b.ts", "export const b1 = 1;\n"],
      ["src/shared/c.ts", "export const c1 = 1;\n"],
      ["src/shared/__tests__/c.test.ts", 'vi.mock("../c.ts");\n'],
    ]);

    expect(analyzeUnusedExports({ customFiles }).violations).toEqual([]);
  });
});

describe("every gate runs in CI", () => {
  it("reaches each gate from `npm run lint` and `npm run verify`", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf-8"));
    const lintReach = expandScripts(pkg.scripts, "lint");
    const verifyReach = expandScripts(pkg.scripts, "verify");

    for (const gate of [
      "format:check",
      "lint:boundaries",
      "lint:conventions",
      "lint:exports",
      "lint:reproducibility",
      "map:check",
      "lint:rules",
      "typecheck",
    ]) {
      expect(lintReach.has(gate), `lint must reach ${gate}`).toBe(true);
      expect(verifyReach.has(gate), `verify must reach ${gate}`).toBe(true);
    }

    expect(pkg.scripts.lint).toContain("scripts/run-lint.ts");
    expect(LINT_GATE_MODULES).toContain("scripts/check-focus-indicators.mjs");
    expect(LINT_GATE_MODULES).toContain("scripts/check-verify-parity.ts");
  });
});
