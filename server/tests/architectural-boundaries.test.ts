import { describe, it, expect } from "vitest";
import path from "path";
import { checkBoundaries, isInsideDir } from "../../scripts/check-boundaries.ts";

describe("Architectural Boundary Rules & Layer Isolation", () => {
  it("enforces strict layer isolation across the real repository with 0 violations", () => {
    const violations = checkBoundaries();

    if (violations.length > 0) {
      const summary = violations
        .map((v) => `  ${v.file}:${v.line} [${v.rule}] -> ${v.message}`)
        .join("\n");
      expect.fail(
        `Found ${violations.length} architectural boundary violation(s):\n${summary}`,
      );
    }

    expect(violations).toHaveLength(0);
  });

  describe("Adversarial Boundary Scanner Robustness (Negative Testing)", () => {
    const rootDir = process.cwd();

    it("detects multiline imports from server into non-shared client code", () => {
      const mockFiles = new Map<string, string>();
      mockFiles.set(
        path.join(rootDir, "server", "services", "rogue-service.ts"),
        [
          "import {",
          "  SomeComponent,",
          "  AnotherThing",
          '} from "../../src/components/AppViews.tsx";',
        ].join("\n"),
      );

      const violations = checkBoundaries(rootDir, mockFiles);
      expect(violations).toHaveLength(1);
      expect(violations[0].rule).toBe("SERVER_CANNOT_IMPORT_NON_SHARED_CLIENT");
      expect(violations[0].importPath).toBe("../../src/components/AppViews.tsx");
      expect(violations[0].line).toBe(1);
    });

    it("detects path-aliased (@/src) imports from server into non-shared client", () => {
      const mockFiles = new Map<string, string>();
      mockFiles.set(
        path.join(rootDir, "server", "routes", "rogue-route.ts"),
        ["import", ' { useSettings } from "@/src/hooks/useSettings.ts";'].join(""),
      );

      const violations = checkBoundaries(rootDir, mockFiles);
      expect(violations).toHaveLength(1);
      expect(violations[0].rule).toBe("SERVER_CANNOT_IMPORT_NON_SHARED_CLIENT");
      expect(violations[0].importPath).toBe("@/src/hooks/useSettings.ts");
    });

    it("detects boundary violations inside root server.ts", () => {
      const mockFiles = new Map<string, string>();
      mockFiles.set(
        path.join(rootDir, "server.ts"),
        ["import", ' { App } from "./src/App.tsx";'].join(""),
      );

      const violations = checkBoundaries(rootDir, mockFiles);
      expect(violations).toHaveLength(1);
      expect(violations[0].rule).toBe("SERVER_CANNOT_IMPORT_NON_SHARED_CLIENT");
    });

    it("detects path-aliased (@/server) imports from client into server code", () => {
      const mockFiles = new Map<string, string>();
      mockFiles.set(
        path.join(rootDir, "src", "components", "RogueCard.tsx"),
        ["import", ' { CONFIG } from "@/server/config.ts";'].join(""),
      );

      const violations = checkBoundaries(rootDir, mockFiles);
      expect(violations).toHaveLength(1);
      expect(violations[0].rule).toBe("CLIENT_CANNOT_IMPORT_SERVER");
      expect(violations[0].importPath).toBe("@/server/config.ts");
    });

    it("detects dynamic import() calls violating boundaries across multiple lines", () => {
      const mockFiles = new Map<string, string>();
      mockFiles.set(
        path.join(rootDir, "src", "hooks", "rogueHook.ts"),
        [
          "export async function loadServer() {",
          "  const s = await import(",
          '    "../../server/utils.ts"',
          "  );",
          "  return s;",
          "}",
        ].join("\n"),
      );

      const violations = checkBoundaries(rootDir, mockFiles);
      expect(violations).toHaveLength(1);
      expect(violations[0].rule).toBe("CLIENT_CANNOT_IMPORT_SERVER");
      expect(violations[0].importPath).toBe("../../server/utils.ts");
      expect(violations[0].line).toBe(2);
    });

    it("detects shared modules reaching out to non-shared client code or server", () => {
      const mockFiles = new Map<string, string>();
      mockFiles.set(
        path.join(rootDir, "src", "shared", "leaky-helper.ts"),
        [
          ["import", ' { App } from "../App.tsx";'].join(""),
          ["import", ' { generateMutantPdb } from "@/server/services/stability/foldx/index.ts";'].join(""),
        ].join("\n"),
      );

      const violations = checkBoundaries(rootDir, mockFiles);
      expect(violations).toHaveLength(2);
      expect(violations.map((v) => v.rule)).toEqual([
        "SHARED_CANNOT_IMPORT_OUTSIDE",
        "SHARED_CANNOT_IMPORT_OUTSIDE",
      ]);
    });

    it("allows legal inward imports from server and client to src/shared", () => {
      const mockFiles = new Map<string, string>();
      mockFiles.set(
        path.join(rootDir, "server", "services", "legal.ts"),
        [
          ["import", ' { AMINO_ACID_3_TO_1 } from "../../src/shared/aminoAcids.ts";'].join(""),
          ["import", ' type { AnalysisResult } from "@/src/shared/contracts.ts";'].join(""),
        ].join("\n"),
      );
      mockFiles.set(
        path.join(rootDir, "src", "components", "LegalCard.tsx"),
        [
          ["import", ' { THRESHOLDS } from "@/src/shared/thresholds.ts";'].join(""),
          ["import", ' { getVariantStyles } from "../shared/variantStyles.ts";'].join(""),
        ].join("\n"),
      );
      mockFiles.set(
        path.join(rootDir, "src", "shared", "pure.ts"),
        [
          ["import", ' { AMINO_ACID_1_TO_3 } from "./aminoAcids.ts";'].join(""),
          ["import", ' type { PdbHomolog } from "./contracts.ts";'].join(""),
        ].join("\n"),
      );

      const violations = checkBoundaries(rootDir, mockFiles);
      expect(violations).toHaveLength(0);
    });

    it("prevents sibling directory prefix bypasses (e.g. src/shared-fake/)", () => {
      const parent = path.join(rootDir, "src", "shared");
      const sibling = path.join(rootDir, "src", "shared-fake", "index.ts");
      expect(isInsideDir(sibling, parent)).toBe(false);

      const subfile = path.join(rootDir, "src", "shared", "sub", "index.ts");
      expect(isInsideDir(subfile, parent)).toBe(true);
    });

    it("detects a server file importing from scripts/ (the rule's positive self-test)", () => {
      const mockFiles = new Map<string, string>();
      mockFiles.set(
        path.join(rootDir, "server", "services", "rogue-tooling-user.ts"),
        'import { buildRaspSqliteDatabase } from "../../scripts/build-rasp-sqlite.ts";',
      );

      const violations = checkBoundaries(rootDir, mockFiles);

      expect(violations).toHaveLength(1);
      expect(violations[0].rule).toBe("SERVER_CANNOT_IMPORT_SCRIPTS");
      expect(violations[0].importPath).toBe("../../scripts/build-rasp-sqlite.ts");
    });

    it("exempts TEST files, which legitimately exercise tooling", () => {
      const mockFiles = new Map<string, string>();
      mockFiles.set(
        path.join(rootDir, "server", "tests", "some-scan.test.ts"),
        'import { checkBoundaries } from "../../scripts/check-boundaries.ts";',
      );

      const violations = checkBoundaries(rootDir, mockFiles);

      expect(violations).toHaveLength(0);
    });

    it("unconditionally rejects any store module importing from src/components (no component allowlist)", () => {
      const mockFiles = new Map<string, string>();
      mockFiles.set(
        path.join(rootDir, "src", "stores", "slices", "rogue.ts"),
        'import { ReportSection } from "../../components/report/ReportBlocks.tsx";',
      );

      const violations = checkBoundaries(rootDir, mockFiles);

      expect(violations).toHaveLength(1);
      expect(violations[0].rule).toBe("STORES_CANNOT_IMPORT_COMPONENTS");
      expect(violations[0].importPath).toBe("../../components/report/ReportBlocks.tsx");
    });

    it("allows stores to import pure status helpers once relocated to src/shared", () => {
      const mockFiles = new Map<string, string>();
      mockFiles.set(
        path.join(rootDir, "src", "stores", "slices", "searchSlice.ts"),
        'import { deriveAiStatus } from "../../shared/reportStatus";',
      );

      const violations = checkBoundaries(rootDir, mockFiles);
      expect(violations).toHaveLength(0);
    });

    it("detects server/services importing upward from server/routes (SERVICES_CANNOT_IMPORT_ROUTES)", () => {
      const mockFiles = new Map<string, string>();
      mockFiles.set(
        path.join(rootDir, "server", "services", "orchestration", "rogue-upward.ts"),
        'import type { ParsedVariantContext } from "../../routes/variant/variant-parser.ts";',
      );

      const violations = checkBoundaries(rootDir, mockFiles);
      expect(violations).toHaveLength(1);
      expect(violations[0].rule).toBe("SERVICES_CANNOT_IMPORT_ROUTES");
    });

    it("detects server/routes directly importing node:sqlite or ioredis (ROUTES_CANNOT_IMPORT_SQLITE)", () => {
      const mockFiles = new Map<string, string>();
      mockFiles.set(
        path.join(rootDir, "server", "routes", "rogue-db-route.ts"),
        [
          'import { DatabaseSync } from "node:sqlite";',
          'import Redis from "ioredis";',
        ].join("\n"),
      );

      const violations = checkBoundaries(rootDir, mockFiles);
      expect(violations.map((v) => v.rule)).toEqual([
        "ROUTES_CANNOT_IMPORT_SQLITE",
        "ROUTES_CANNOT_IMPORT_SQLITE",
      ]);
    });

    it("detects production modules importing test files (PROD_CANNOT_IMPORT_TESTS)", () => {
      const mockFiles = new Map<string, string>();
      mockFiles.set(
        path.join(rootDir, "src", "components", "LeakyProd.tsx"),
        'import { helper } from "./__tests__/LeakyProd.test.tsx";',
      );
      mockFiles.set(
        path.join(rootDir, "src", "components", "__tests__", "LeakyProd.test.tsx"),
        "export const helper = 1;",
      );

      const violations = checkBoundaries(rootDir, mockFiles);
      expect(violations).toHaveLength(1);
      expect(violations[0].rule).toBe("PROD_CANNOT_IMPORT_TESTS");
    });

    it("detects runtime circular imports across server modules while allowing type-only cycles (NO_SERVER_RUNTIME_CYCLES)", () => {
      const runtimeCycle = new Map<string, string>([
        [path.join(rootDir, "server", "services", "a.ts"), 'import { b } from "./b.ts"; export const a = () => b();'],
        [path.join(rootDir, "server", "services", "b.ts"), 'import { a } from "./a.ts"; export const b = () => a();'],
      ]);
      const runtimeViolations = checkBoundaries(rootDir, runtimeCycle);
      expect(runtimeViolations).toHaveLength(1);
      expect(runtimeViolations[0].rule).toBe("NO_SERVER_RUNTIME_CYCLES");

      const typeOnlyCycle = new Map<string, string>([
        [path.join(rootDir, "server", "services", "a.ts"), 'import type { B } from "./b.ts"; export type A = B;'],
        [path.join(rootDir, "server", "services", "b.ts"), 'import { type A } from "./a.ts"; export type B = A;'],
      ]);
      expect(checkBoundaries(rootDir, typeOnlyCycle)).toHaveLength(0);
    });

    it("detects imports sharing a line with a URL comment-like //, block-commented import/*...*/\"...\", template import(`...`), require(), and .js->server.ts specifiers", () => {
      const mockFiles = new Map<string, string>();
      mockFiles.set(
        path.join(rootDir, "src", "components", "SneakyClient.tsx"),
        [
          'const docs = "https://example.com/docs"; const a = await import("../../server/config.ts");',
          'import/*no-space*/"../../server/utils.ts";',
          "const b = await import(`../../server/middleware.ts`);",
          'const c = require("../../server/config.ts");',
          'import "../../server.js";',
          'const harmlessLiteral = \'import { x } from "../../server/not-an-import.ts"\';',
        ].join("\n"),
      );

      const violations = checkBoundaries(rootDir, mockFiles);
      expect(violations.map((v) => v.importPath)).toEqual([
        "../../server/config.ts",
        "../../server/utils.ts",
        "../../server/middleware.ts",
        "../../server/config.ts",
        "../../server.js",
      ]);
      expect(violations.every((v) => v.rule === "CLIENT_CANNOT_IMPORT_SERVER")).toBe(true);
    });
  });
});
