import path from "node:path";
import { parseTsModule, walkAst } from "../lib/ast.ts";

/**
 * Reads one module's exports and the names it imports from other repository modules.
 *
 * Names are what matter: `import { a } from "./x"` uses `a` of `x`; a namespace import, a dynamic
 * `import()`, `require()`, `vi.mock()` or a `<script src>` uses every export of its target ("*").
 */

type Loose = Record<string, any>;

export interface ExportRecord {
  kind: "value" | "type";
  line: number;
  /** The local binding behind the export, used to count references inside the file. */
  localName: string | null;
  isReexport: boolean;
}

export interface ModuleFacts {
  exports: Map<string, ExportRecord>;
  /** `export { local as exported } from "target"`. */
  namedReexports: Array<{ exported: string; local: string; target: string }>;
  /** `export * from "target"`. */
  starReexports: string[];
  /** Names this module imports, per target module. */
  uses: Map<string, Set<string>>;
  /** Local identifier counts for value exports declared in this module (collected in the single parse). */
  identifierCounts?: Map<string, number>;
}

/** Repository-relative POSIX path of the tracked module a specifier points at, or null for a package. */
export type ResolveSpecifier = (fromRel: string, specifier: string) => string | null;

export function trackedResolver(_rootDir: string, tracked: ReadonlySet<string>): ResolveSpecifier {
  const posixTracked = new Set<string>();
  for (const entry of tracked) {
    posixTracked.add(entry.replace(/\\/g, "/"));
  }
  return (fromRel, specifier) => {
    const withoutQuery = specifier.split("?")[0];
    let rawRel: string | null = null;
    if (withoutQuery.startsWith(".")) {
      const fromPosix = fromRel.replace(/\\/g, "/");
      const dir = path.posix.dirname(fromPosix);
      rawRel = path.posix.normalize(dir === "." ? withoutQuery : `${dir}/${withoutQuery}`);
    } else if (withoutQuery.startsWith("@/")) {
      rawRel = path.posix.normalize(withoutQuery.slice(2));
    } else {
      return null;
    }
    if (!rawRel || rawRel === ".." || rawRel.startsWith("../") || path.posix.isAbsolute(rawRel)) {
      return null;
    }
    if (rawRel.startsWith("./")) rawRel = rawRel.slice(2);
    const stripped = rawRel.replace(/\.(?:[cm]?tsx?|[cm]?jsx?)$/i, "");
    const candidates = [
      rawRel,
      `${rawRel}.ts`,
      `${rawRel}.tsx`,
      `${stripped}.ts`,
      `${stripped}.tsx`,
      `${stripped}.mts`,
      `${stripped}.cts`,
      `${stripped}.js`,
      `${stripped}.mjs`,
      `${stripped}.cjs`,
      `${rawRel}/index.ts`,
      `${rawRel}/index.tsx`,
    ];
    for (const candidate of candidates) {
      if (posixTracked.has(candidate)) return candidate;
    }
    return null;
  };
}

function nameOf(node: Loose): string {
  return node.name ?? node.value;
}

function addUse(facts: ModuleFacts, target: string, name: string): void {
  const names = facts.uses.get(target) ?? new Set<string>();
  names.add(name);
  facts.uses.set(target, names);
}

function bindingNames(pattern: Loose | null | undefined, out: Loose[]): void {
  if (!pattern) return;
  if (pattern.type === "Identifier") out.push(pattern);
  else if (pattern.type === "ObjectPattern") {
    for (const p of pattern.properties ?? []) bindingNames(p.type === "RestElement" ? p.argument : p.value, out);
  } else if (pattern.type === "ArrayPattern") {
    for (const el of pattern.elements ?? []) bindingNames(el?.type === "RestElement" ? el.argument : el, out);
  } else if (pattern.type === "AssignmentPattern") bindingNames(pattern.left, out);
}

const VALUE_DECLARATIONS = new Set(["FunctionDeclaration", "ClassDeclaration", "TSEnumDeclaration", "TSModuleDeclaration"]);
const TYPE_DECLARATIONS = new Set(["TSTypeAliasDeclaration", "TSInterfaceDeclaration"]);

function recordDeclaration(facts: ModuleFacts, decl: Loose, line: number, lineOf: (offset: number) => number): void {
  const record = (name: string, kind: "value" | "type", at: number) =>
    facts.exports.set(name, { kind, line: at, localName: name, isReexport: false });
  if (VALUE_DECLARATIONS.has(decl.type) && decl.id?.name) record(decl.id.name, "value", line);
  else if (TYPE_DECLARATIONS.has(decl.type) && decl.id?.name) record(decl.id.name, "type", line);
  else if (decl.type === "VariableDeclaration") {
    const ids: Loose[] = [];
    for (const d of decl.declarations ?? []) bindingNames(d.id, ids);
    for (const id of ids) record(id.name, "value", lineOf(id.start));
  }
}

function recordImport(facts: ModuleFacts, stmt: Loose, target: string): void {
  for (const s of stmt.specifiers as Loose[]) {
    if (s.type === "ImportSpecifier") addUse(facts, target, nameOf(s.imported));
    else addUse(facts, target, s.type === "ImportDefaultSpecifier" ? "default" : "*");
  }
}

function recordNamedExport(facts: ModuleFacts, stmt: Loose, target: string | null, lineOf: (offset: number) => number): void {
  for (const s of (stmt.specifiers ?? []) as Loose[]) {
    const exported = nameOf(s.exported);
    const local = nameOf(s.local);
    const kind = stmt.exportKind === "type" || s.exportKind === "type" ? "type" : "value";
    const fromSource = Boolean(stmt.source);
    facts.exports.set(exported, { kind, line: lineOf(s.start), localName: fromSource ? null : local, isReexport: fromSource });
    if (target) facts.namedReexports.push({ exported, local, target });
  }
}

function recordStatement(facts: ModuleFacts, stmt: Loose, resolve: (spec: string) => string | null, lineOf: (offset: number) => number): void {
  const target = stmt.source ? resolve(stmt.source.value as string) : null;
  if (stmt.type === "ImportDeclaration") {
    if (target) recordImport(facts, stmt, target);
  } else if (stmt.type === "ExportAllDeclaration") {
    if (stmt.exported) {
      const kind = stmt.exportKind === "type" ? "type" : "value";
      facts.exports.set(nameOf(stmt.exported), { kind, line: lineOf(stmt.start), localName: null, isReexport: true });
      if (target) addUse(facts, target, "*");
    } else if (target) facts.starReexports.push(target);
  } else if (stmt.type === "ExportNamedDeclaration") {
    if (stmt.declaration) recordDeclaration(facts, stmt.declaration, lineOf(stmt.start), lineOf);
    else recordNamedExport(facts, stmt, target, lineOf);
  } else if (stmt.type === "ExportDefaultDeclaration") {
    const kind = stmt.declaration?.type === "TSInterfaceDeclaration" ? "type" : "value";
    facts.exports.set("default", { kind, line: lineOf(stmt.start), localName: stmt.declaration?.id?.name ?? null, isReexport: false });
  }
}

function staticStringValue(node: Loose | null | undefined): string | null {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && Array.isArray(node.expressions) && node.expressions.length === 0) {
    const cooked = node.quasis?.[0]?.value?.cooked;
    if (typeof cooked === "string") return cooked;
  }
  return null;
}

export function collectModule(rel: string, source: string, resolve: ResolveSpecifier): ModuleFacts {
  const { program, lineOf } = parseTsModule(rel, source);
  const facts: ModuleFacts = { exports: new Map(), namedReexports: [], starReexports: [], uses: new Map() };
  const resolveHere = (spec: string) => resolve(rel, spec);

  for (const stmt of (program as unknown as Loose).body as Loose[]) recordStatement(facts, stmt, resolveHere, lineOf);

  const localExportCounts = new Map<string, number>();
  for (const [name, info] of facts.exports) {
    if (info.kind === "value" && name !== "default" && !info.isReexport && info.localName) {
      localExportCounts.set(info.localName, 0);
    }
  }
  const trackCounts = localExportCounts.size > 0;

  walkAst(program, (node) => {
    const n = node as unknown as Loose;
    if (trackCounts && (n.type === "Identifier" || n.type === "JSXIdentifier") && typeof n.name === "string") {
      const prev = localExportCounts.get(n.name);
      if (prev !== undefined) localExportCounts.set(n.name, prev + 1);
      return;
    }
    if (n.type === "ImportExpression" && n.source) {
      const spec = staticStringValue(n.source);
      const target = spec ? resolveHere(spec) : null;
      if (target) addUse(facts, target, "*");
      return;
    }
    if (n.type === "TSImportType" && n.source) {
      const spec = staticStringValue(n.source);
      const target = spec ? resolveHere(spec) : null;
      if (target) addUse(facts, target, "*");
      return;
    }
    if (n.type === "TSExternalModuleReference" && n.expression) {
      const spec = staticStringValue(n.expression);
      const target = spec ? resolveHere(spec) : null;
      if (target) addUse(facts, target, "*");
      return;
    }
    if (n.type === "CallExpression" && Array.isArray(n.arguments) && n.arguments.length >= 1) {
      const isRequire = n.callee?.type === "Identifier" && n.callee.name === "require";
      const isViMock =
        n.callee?.type === "MemberExpression" &&
        !n.callee.computed &&
        n.callee.object?.type === "Identifier" &&
        n.callee.object.name === "vi" &&
        (n.callee.property?.name === "mock" ||
          n.callee.property?.name === "doMock" ||
          n.callee.property?.name === "unmock");
      if (isRequire || isViMock) {
        const spec = staticStringValue(n.arguments[0]);
        const target = spec ? resolveHere(spec) : null;
        if (target) addUse(facts, target, "*");
      }
    }
  });

  facts.identifierCounts = localExportCounts;
  return facts;
}

/** How often each identifier appears in a module: a name seen once is only its own declaration. */
export function countIdentifiers(rel: string, source: string): Map<string, number> {
  const counts = new Map<string, number>();
  walkAst(parseTsModule(rel, source).program, (node) => {
    const n = node as unknown as Loose;
    if ((n.type === "Identifier" || n.type === "JSXIdentifier") && typeof n.name === "string") {
      counts.set(n.name, (counts.get(n.name) ?? 0) + 1);
    }
  });
  return counts;
}

/** `<script src="...">` in an HTML page uses every export of that module. */
export function collectHtmlUses(htmlRel: string, html: string, resolve: ResolveSpecifier): string[] {
  const targets: string[] = [];
  for (const match of html.matchAll(/src=["']([^"']+)["']/g)) {
    const spec = match[1].startsWith("/") ? `.${match[1]}` : match[1];
    const target = resolve(htmlRel, spec);
    if (target) targets.push(target);
  }
  return targets;
}
