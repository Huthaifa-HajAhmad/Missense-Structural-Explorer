import path from "path";
import { describe, expect, it } from "vitest";
import { rewriteFileImportsAst } from "../lib/codemod-imports.ts";

describe("scripts/lib/codemod-imports AST import rewriter", () => {
  const rootDir = path.resolve("/repo");
  const virtualFiles = new Set(
    [
      "/repo/server/services/foldx.ts",
      "/repo/server/services/pocket.ts",
      "/repo/server/services/structure/pocket.ts",
      "/repo/server/services/structure/pocket/index.ts",
      "/repo/server/services/stability/foldx/index.ts",
      "/repo/src/context/VariantAnalysisContext.tsx",
      "/repo/src/stores/useVariantAnalysisStore.ts",
    ].map((p) => path.resolve(p).toLowerCase()),
  );
  const fileExists = (p: string) => virtualFiles.has(path.resolve(p).toLowerCase());

  it("rewrites static, dynamic, TSImportType, and vi.mock specifiers transitively without touching comments or prose strings", () => {
    const moduleMoves = new Map<string, string>([
      [path.resolve("/repo/server/services/pocket.ts"), path.resolve("/repo/server/services/structure/pocket.ts")],
      [
        path.resolve("/repo/server/services/structure/pocket.ts"),
        path.resolve("/repo/server/services/structure/pocket/index.ts"),
      ],
      [path.resolve("/repo/server/services/foldx.ts"), path.resolve("/repo/server/services/stability/foldx/index.ts")],
    ]);

    const source = [
      `// Comment mentioning "../services/pocket.ts" must stay untouched`,
      `import { findBindingPocket } from "../services/pocket.ts";`,
      `type FoldxMod = typeof import('../services/foldx.ts');`,
      `vi.mock("../services/pocket.ts", () => ({}));`,
      `const msg = "prose mentioning ../services/pocket.ts";`,
      `const lazy = () => import(\`../services/foldx.ts\`);`,
    ].join("\n");

    const result = rewriteFileImportsAst(path.resolve("/repo/server/routes/biophysics.test.ts"), source, {
      rootDir,
      moduleMoves,
      fileExists,
    });

    expect(result.editCount).toBe(4);
    expect(result.code).toContain(`// Comment mentioning "../services/pocket.ts" must stay untouched`);
    expect(result.code).toContain(`const msg = "prose mentioning ../services/pocket.ts";`);
    expect(result.code).toContain(`import { findBindingPocket } from "../services/structure/pocket/index.ts";`);
    expect(result.code).toContain(`type FoldxMod = typeof import('../services/stability/foldx/index.ts');`);
    expect(result.code).toContain(`vi.mock("../services/structure/pocket/index.ts", () => ({}));`);
    expect(result.code).toContain("const lazy = () => import(`../services/stability/foldx/index.ts`);");
  });

  it("splits named imports when only a subset of bindings moved and rewrites whole specifier when all moved", () => {
    const symbolMoves = [
      {
        fromModule: path.resolve("/repo/src/context/VariantAnalysisContext.tsx"),
        toModule: path.resolve("/repo/src/stores/useVariantAnalysisStore.ts"),
        symbols: new Set(["useVariantAnalysisStore", "useVariantAnalysisActions", "VariantAnalysisStore"]),
      },
    ];

    const mixedSource = `import { VariantAnalysisProvider, useVariantAnalysisStore } from "./context/VariantAnalysisContext";\n`;
    const mixedResult = rewriteFileImportsAst(path.resolve("/repo/src/App.tsx"), mixedSource, {
      rootDir,
      symbolMoves,
      fileExists,
    });
    expect(mixedResult.editCount).toBe(1);
    expect(mixedResult.code).toBe(
      [
        `import { VariantAnalysisProvider } from "./context/VariantAnalysisContext";`,
        `import { useVariantAnalysisStore } from "./stores/useVariantAnalysisStore";`,
        "",
      ].join("\n"),
    );

    const allMovedSource = `import { useVariantAnalysisStore, type VariantAnalysisStore } from "../context/VariantAnalysisContext";\n`;
    const allMovedResult = rewriteFileImportsAst(path.resolve("/repo/src/components/HeaderBar.tsx"), allMovedSource, {
      rootDir,
      symbolMoves,
      fileExists,
    });
    expect(allMovedResult.editCount).toBe(1);
    expect(allMovedResult.code).toBe(
      `import { useVariantAnalysisStore, type VariantAnalysisStore } from "../stores/useVariantAnalysisStore";\n`,
    );
  });
});
