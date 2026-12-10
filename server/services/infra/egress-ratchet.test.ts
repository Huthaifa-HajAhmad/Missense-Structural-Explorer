import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { parseTsModule, walkAst } from "../../../scripts/lib/ast.ts";

/**
 * WP-I1 ratchet: every remote call in `server/services` and `server/routes` goes through the egress
 * governor (`fetchWithRetry`, `withHostLock` or `governedFetch` in `http-client.ts`).
 *
 * AST-backed: inspects actual `CallExpression` nodes calling `fetch(...)` or `globalThis.fetch(...)`
 * rather than line regexes, so strings, comments, and adapter methods named `fetch()` are never miscounted.
 */
const ALLOWED: Record<string, { count: number; why: string }> = {
  "server/services/infra/http-client.ts": { count: 3, why: "the governed implementations themselves" },
  "server/services/external-api/adapters/service-adapters.ts": { count: 1, why: "sidecar /health (loopback)" },
  "server/services/stability/stabilityoracle.ts": { count: 1, why: "model sidecar (loopback)" },
  "server/routes/capabilities.ts": { count: 2, why: "sidecar /health, and the JapanFold reachability probe (a monitor)" },
  "server/routes/health.ts": { count: 1, why: "sidecar /health (loopback)" },
  "server/routes/structure.ts": { count: 1, why: "sidecar /health (loopback)" },
  "server/routes/variant/alphagenome.ts": { count: 1, why: "the user's own AlphaGenome connection test, to their URL" },
};

const GLOBAL_RECEIVERS = new Set(["globalThis", "global", "window"]);

function isRawGlobalFetchCall(node: Record<string, any>): boolean {
  if (node.type !== "CallExpression") return false;
  const callee = node.callee;
  if (!callee) return false;
  if (callee.type === "Identifier" && callee.name === "fetch") return true;
  if (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.property?.type === "Identifier" &&
    callee.property.name === "fetch" &&
    callee.object?.type === "Identifier" &&
    GLOBAL_RECEIVERS.has(callee.object.name)
  ) {
    return true;
  }
  return false;
}

function walkFiles(dir: string, out: string[]): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (/\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)) out.push(full);
  }
}

function rawFetchCounts(): Record<string, number> {
  const root = process.cwd();
  const files: string[] = [];
  for (const dir of ["server/services", "server/routes"]) walkFiles(path.join(root, dir), files);
  const counts: Record<string, number> = {};
  for (const file of files) {
    const rel = path.relative(root, file).split(path.sep).join("/");
    const { program } = parseTsModule(rel, fs.readFileSync(file, "utf8"));
    let n = 0;
    walkAst(program, (node) => {
      if (isRawGlobalFetchCall(node as unknown as Record<string, any>)) n += 1;
    });
    if (n > 0) counts[rel] = n;
  }
  return counts;
}

describe("egress ratchet (WP-I1)", () => {
  it("allows a raw fetch( only where the list says, and the list matches the AST exactly", () => {
    const counts = rawFetchCounts();
    const problems: string[] = [];
    for (const [file, n] of Object.entries(counts)) {
      const allowed = ALLOWED[file];
      if (!allowed) problems.push(`${file}: ${n} raw fetch( call(s); use governedFetch or fetchWithRetry (http-client.ts)`);
      else if (n > allowed.count) problems.push(`${file}: ${n} raw fetch( calls, ${allowed.count} allowed`);
      else if (n < allowed.count) problems.push(`${file}: now ${n}; lower its count in ALLOWED to ${n}`);
    }
    for (const file of Object.keys(ALLOWED)) {
      if (!counts[file]) problems.push(`${file}: no raw fetch( left; remove it from ALLOWED`);
    }
    expect(problems).toEqual([]);
  });
});
