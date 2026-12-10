/**
 * codemod-imports.ts — AST-based module specifier & named-import rewriting codemod toolkit.
 *
 * Uses `oxc-parser` AST spans (`scripts/lib/ast.ts`) instead of regex/string search-and-replace:
 *   - Comments, JSDoc blocks, prose strings, and URLs are never touched.
 *   - Handles static `import`, `export ... from`, dynamic `import(...)` (including static template
 *     literals), CommonJS `require(...)`, `TSImportType` (`import("./foo").Bar`), and Vitest
 *     `vi.mock` / `vi.doMock` / `vi.unmock`.
 *   - Supports both whole-module target redirection (`moduleMoves`) and per-symbol import splitting
 *     (`symbolMoves`: splits `import { Kept, Moved } from "./old"` into two clean imports when only
 *     specific named bindings moved to a new module).
 */
import path from "path";
import {
  applySpanEdits,
  extractAstModuleSpecifiers,
  parseTsModule,
  resolveModuleTarget,
  type SpanEdit,
} from "./ast.ts";

export interface SymbolMoveRule {
  /** Absolute path of the old source module. */
  fromModule: string;
  /** Absolute path of the new canonical module for the moved symbol(s). */
  toModule: string;
  /** Exported symbol names that moved from `fromModule` to `toModule`. */
  symbols: ReadonlySet<string>;
}

export interface RewriteImportsOptions {
  rootDir: string;
  /** Map of `oldResolvedAbsPath -> newResolvedAbsPath` (normalized via `path.resolve`). */
  moduleMoves?: ReadonlyMap<string, string>;
  /** Rules that move specific named bindings out of a module that still exports other bindings. */
  symbolMoves?: readonly SymbolMoveRule[];
  /** Optional custom `fileExists` predicate for virtual/in-memory testing. */
  fileExists?: (candidate: string) => boolean;
}

const KNOWN_CODE_EXT_RE = /\.(?:[cm]?tsx?|[cm]?jsx?)$/;

function normKey(p: string): string {
  return path.resolve(p).toLowerCase();
}

/**
 * Formats a relative module specifier from `fromFile` to `targetFile`, preserving the caller's
 * extension convention (`.ts` required in `server/` and `scripts/`; extensionless in `src/`).
 */
export function formatRelativeSpecifier(
  fromFile: string,
  targetFile: string,
  originalSpecifier: string,
  rootDir: string,
): string {
  const fromDir = path.dirname(path.resolve(fromFile));
  const absTarget = path.resolve(targetFile);
  let rel = path.relative(fromDir, absTarget).replace(/\\/g, "/");
  if (!rel.startsWith(".")) {
    rel = `./${rel}`;
  }

  const originalHasExt = KNOWN_CODE_EXT_RE.test(originalSpecifier);
  const relFromRoot = path.relative(path.resolve(rootDir), path.resolve(fromFile)).replace(/\\/g, "/");
  const mustKeepTsExt =
    originalHasExt || relFromRoot.startsWith("server/") || relFromRoot.startsWith("scripts/") || relFromRoot === "server.ts";

  if (!mustKeepTsExt) {
    rel = rel.replace(/\.(?:tsx?|jsx?)$/, "");
    if (rel.endsWith("/index") && rel !== "./index") {
      rel = rel.slice(0, -"/index".length);
    }
  }

  return rel;
}

/**
 * Rewrites module specifiers and split named imports in `code` for `filePath` using exact AST spans.
 */
export function rewriteFileImportsAst(
  filePath: string,
  code: string,
  options: RewriteImportsOptions,
): { code: string; editCount: number } {
  const absFile = path.resolve(filePath);
  const absFileKey = normKey(absFile);

  const normalizedModuleMoves = new Map<string, string>();
  if (options.moduleMoves) {
    for (const [oldAbs, newAbs] of options.moduleMoves.entries()) {
      normalizedModuleMoves.set(normKey(oldAbs), path.resolve(newAbs));
    }
  }

  const symbolMovesBySource = new Map<string, SymbolMoveRule[]>();
  if (options.symbolMoves) {
    for (const rule of options.symbolMoves) {
      const k = normKey(rule.fromModule);
      const list = symbolMovesBySource.get(k) ?? [];
      list.push({
        fromModule: path.resolve(rule.fromModule),
        toModule: path.resolve(rule.toModule),
        symbols: rule.symbols,
      });
      symbolMovesBySource.set(k, list);
    }
  }

  const edits: SpanEdit[] = [];
  const handledSourceSpans = new Set<string>();

  // 1. Symbol-level import splitting on static `ImportDeclaration` nodes (if symbolMoves configured).
  if (symbolMovesBySource.size > 0) {
    const parsed = parseTsModule(absFile, code);
    for (const stmt of parsed.program.body as Array<Record<string, any>>) {
      if (stmt?.type !== "ImportDeclaration" || !stmt.source?.value) continue;
      const spec = String(stmt.source.value);
      const resolved = resolveModuleTarget(spec, absFile, options.rootDir, options.fileExists);
      if (!resolved) continue;
      const rules = symbolMovesBySource.get(normKey(resolved));
      if (!rules || rules.length === 0) continue;

      const specifiers: Array<Record<string, any>> = Array.isArray(stmt.specifiers) ? stmt.specifiers : [];
      // Only handle named ImportSpecifier lists without default/namespace bindings, or where default stays
      const hasNamespace = specifiers.some((s) => s.type === "ImportNamespaceSpecifier");
      if (hasNamespace || specifiers.length === 0) continue;

      const defaultSpec = specifiers.find((s) => s.type === "ImportDefaultSpecifier");
      const namedSpecs = specifiers.filter((s) => s.type === "ImportSpecifier");
      if (namedSpecs.length === 0) continue;

      const movedByTarget = new Map<string, { targetAbs: string; items: Array<Record<string, any>> }>();
      const keptNamed: Array<Record<string, any>> = [];

      for (const ns of namedSpecs) {
        const importedName = ns.imported?.name ?? ns.imported?.value ?? ns.local?.name;
        const matchedRule = rules.find(
          (r) => r.symbols.has(importedName) && normKey(r.toModule) !== absFileKey,
        );
        if (matchedRule) {
          const tKey = normKey(matchedRule.toModule);
          const bucket = movedByTarget.get(tKey) ?? { targetAbs: matchedRule.toModule, items: [] };
          bucket.items.push(ns);
          movedByTarget.set(tKey, bucket);
        } else {
          keptNamed.push(ns);
        }
      }

      if (movedByTarget.size === 0) continue;

      const quoteRaw = code.slice(stmt.source.start, stmt.source.end);
      const quote = quoteRaw[0] === "'" ? "'" : '"';
      const semi = code.slice(stmt.start, stmt.end).trimEnd().endsWith(";") ? ";" : "";
      const declIsType = stmt.importKind === "type";

      // Case A: ALL bindings in the statement moved to a single target module -> rewrite literal span only!
      if (!defaultSpec && keptNamed.length === 0 && movedByTarget.size === 1) {
        const [{ targetAbs }] = [...movedByTarget.values()];
        const nextSpec = formatRelativeSpecifier(absFile, targetAbs, spec, options.rootDir);
        if (nextSpec !== spec) {
          edits.push({
            start: stmt.source.start,
            end: stmt.source.end,
            replacement: `${quote}${nextSpec}${quote}`,
          });
        }
        handledSourceSpans.add(`${stmt.source.start + 1}:${stmt.source.end - 1}`);
        continue;
      }

      // Case B: Split into kept import + moved import(s) preserving exact specifier text (aliases & inline `type`).
      const formatSpecList = (items: Array<Record<string, any>>) =>
        items.map((item) => code.slice(item.start, item.end)).join(", ");

      const lines: string[] = [];
      if (defaultSpec || keptNamed.length > 0) {
        const parts: string[] = [];
        if (defaultSpec) parts.push(code.slice(defaultSpec.start, defaultSpec.end));
        if (keptNamed.length > 0) parts.push(`{ ${formatSpecList(keptNamed)} }`);
        const prefix = declIsType ? "import type " : "import ";
        lines.push(`${prefix}${parts.join(", ")} from ${quote}${spec}${quote}${semi}`);
      }

      for (const { targetAbs, items } of movedByTarget.values()) {
        const nextSpec = formatRelativeSpecifier(absFile, targetAbs, spec, options.rootDir);
        const allItemsInlineType = items.every((i) => i.importKind === "type");
        if (declIsType) {
          lines.push(`import type { ${formatSpecList(items)} } from ${quote}${nextSpec}${quote}${semi}`);
        } else if (allItemsInlineType) {
          const stripped = items
            .map((i) => code.slice(i.start, i.end).replace(/^type\s+/, ""))
            .join(", ");
          lines.push(`import type { ${stripped} } from ${quote}${nextSpec}${quote}${semi}`);
        } else {
          lines.push(`import { ${formatSpecList(items)} } from ${quote}${nextSpec}${quote}${semi}`);
        }
      }

      edits.push({
        start: stmt.start,
        end: stmt.end,
        replacement: lines.join("\n"),
      });
      handledSourceSpans.add(`${stmt.source.start}:${stmt.source.end}`);
    }
  }

  // 2. Whole-module target redirection across all AST module specifier forms (including vi.mock!).
  if (normalizedModuleMoves.size > 0) {
    const specs = extractAstModuleSpecifiers(absFile, code, { includeViMock: true });
    for (const entry of specs) {
      const spanKey = `${entry.literalSpan[0]}:${entry.literalSpan[1]}`;
      if (handledSourceSpans.has(spanKey)) continue;

      const resolved = resolveModuleTarget(entry.specifier, absFile, options.rootDir, options.fileExists);
      if (!resolved) continue;

      // Follow transitive chains (e.g. server/services/pocket.ts -> structure/pocket.ts -> structure/pocket/index.ts)
      let finalTarget: string | undefined = normalizedModuleMoves.get(normKey(resolved));
      const seen = new Set<string>([normKey(resolved)]);
      while (finalTarget && normalizedModuleMoves.has(normKey(finalTarget)) && !seen.has(normKey(finalTarget))) {
        seen.add(normKey(finalTarget));
        finalTarget = normalizedModuleMoves.get(normKey(finalTarget));
      }
      if (!finalTarget) continue;
      if (normKey(finalTarget) === absFileKey) continue;

      const nextSpec = formatRelativeSpecifier(absFile, finalTarget, entry.specifier, options.rootDir);
      if (nextSpec === entry.specifier) continue;

      // `entry.literalSpan` is strictly inside the surrounding quote/backtick delimiters.
      edits.push({
        start: entry.literalSpan[0],
        end: entry.literalSpan[1],
        replacement: nextSpec,
      });
    }
  }

  if (edits.length === 0) {
    return { code, editCount: 0 };
  }

  return {
    code: applySpanEdits(code, edits),
    editCount: edits.length,
  };
}
