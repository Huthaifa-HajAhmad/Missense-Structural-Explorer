#!/usr/bin/env node
/**
 * Every suppressed focus outline has a replacement on the same control, or a stated reason why it has none.
 *
 * AST-backed (`oxc-parser`):
 *   - Comments (`//`, `/* *\/`, JSX `{/* *\/}`) can never trigger false-positive outline suppressions.
 *   - Nested quotes inside JSX template literals (`className={`... ${x ? "a" : "b"} focus:outline-none`}`)
 *     and multi-argument `clsx(...)` / `cn(...)` calls are grouped by their enclosing JSX `className`
 *     attribute (or enclosing expression outside JSX), so replacements never leak across elements and
 *     valid `clsx` splits are recognized cleanly.
 *   - Exemption markers (`// focus-guard-allow: <reason >= 24 chars>`) are read strictly from real AST
 *     comments (`parsed.comments`), so markers smuggled inside string literals are ignored by construction.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync, visitorKeys } from "oxc-parser";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SUPERCEDED = "focus:outline-none";
const REPLACEMENT = /focus(?:-visible)?:(?:ring|border|bg|shadow|outline-hidden|outline-0)/;
const SKIP_DIRS = new Set(["node_modules", "dist", "scratch", ".git", ".gemini", "temp_jobs", "graphify-out"]);

export const ALLOW_MARKER = "focus-guard-allow:";
export const MIN_REASON_LENGTH = 24;

const ANNOTATION = /^\s*focus-guard-allow:\s*(.*)$/;

export function collectSourceFiles(dir) {
  const found = [];
  if (!fs.existsSync(dir)) return found;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) found.push(...collectSourceFiles(path.join(dir, entry.name)));
    } else if (entry.name.endsWith(".tsx") || entry.name.endsWith(".ts")) {
      found.push(path.join(dir, entry.name));
    }
  }
  return found;
}

export function readSources(root = ROOT) {
  const sources = new Map();
  for (const file of collectSourceFiles(path.join(root, "src"))) {
    sources.set(path.relative(root, file).replaceAll("\\", "/"), fs.readFileSync(file, "utf8"));
  }
  return sources;
}

function buildLineOf(source) {
  const newlines = [];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) newlines.push(i);
  }
  return (offset) => {
    let lo = 0;
    let hi = newlines.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (newlines[mid] < offset) lo = mid + 1;
      else hi = mid;
    }
    return lo + 1;
  };
}

function childrenOf(node) {
  const out = [];
  for (const key of visitorKeys[node.type] ?? []) {
    const val = node[key];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item === "object" && "type" in item) out.push(item);
      }
    } else if (val && typeof val === "object" && "type" in val) {
      out.push(val);
    }
  }
  return out;
}

function walkAst(root, visit) {
  const ancestors = [];
  const step = (node) => {
    visit(node, ancestors);
    ancestors.push(node);
    for (const child of childrenOf(node)) step(child);
    ancestors.pop();
  };
  step(root);
}

/**
 * Audit a set of sources (`relative-path -> source`).
 */
export function auditFocusIndicators(sources) {
  const allowed = [];
  const violations = [];
  let suppressions = 0;

  for (const [file, source] of sources) {
    if (!source.includes(SUPERCEDED)) continue;

    let parsed = parseSync(file, source);
    let offsetShift = 0;
    if (
      parsed.errors.length > 0 &&
      parsed.errors.every((e) => e.message.includes("Adjacent JSX elements"))
    ) {
      const wrapped = parseSync(file, `<>${source}</>`);
      if (wrapped.errors.length === 0) {
        parsed = wrapped;
        offsetShift = -2;
      }
    }
    if (parsed.errors.length > 0) {
      throw new SyntaxError(`check-focus-indicators: cannot parse ${file}: ${parsed.errors[0].message}`);
    }
    const lineOf = buildLineOf(source);
    const toSourceOffset = (astOffset) => Math.max(0, astOffset + offsetShift);

    // Index real AST comments by line -> reason string
    const commentsByLine = new Map();
    for (const comment of parsed.comments) {
      const match = ANNOTATION.exec(comment.value);
      if (!match) continue;
      const reason = match[1].replace(/\*\/\s*$/, "").replace(/-->\s*$/, "").trim();
      commentsByLine.set(lineOf(toSourceOffset(comment.start)), { reason });
    }

    // Group static string chunks by their enclosing JSXAttribute (or enclosing TemplateLiteral / CallExpression / node itself)
    const scopeMap = new Map();
    walkAst(parsed.program, (node, ancestors) => {
      let text = null;
      let textOffset = toSourceOffset(node.start);
      if (node.type === "Literal" && typeof node.value === "string") {
        text = node.value;
        textOffset = toSourceOffset(node.start + 1);
      } else if (node.type === "TemplateElement" && typeof node.value?.cooked === "string") {
        text = node.value.cooked;
        textOffset = toSourceOffset(node.start);
      }
      if (text === null) return;

      let scopeNode = node;
      for (let i = ancestors.length - 1; i >= 0; i--) {
        const anc = ancestors[i];
        if (anc.type === "JSXAttribute") {
          scopeNode = anc;
          break;
        }
        if (anc.type === "TemplateLiteral" || anc.type === "CallExpression") {
          scopeNode = anc;
        }
      }

      let entry = scopeMap.get(scopeNode);
      if (!entry) {
        entry = { scopeNode, chunks: [] };
        scopeMap.set(scopeNode, entry);
      }
      entry.chunks.push({ text, textOffset });
    });

    for (const { scopeNode, chunks } of scopeMap.values()) {
      const combined = chunks.map((c) => c.text).join(" ");
      if (!combined.includes(SUPERCEDED)) continue;

      const hasReplacement = REPLACEMENT.test(combined);
      const scopeStartLine = lineOf(toSourceOffset(scopeNode.start));

      for (const chunk of chunks) {
        let idx = chunk.text.indexOf(SUPERCEDED);
        while (idx !== -1) {
          suppressions += 1;
          const line = lineOf(chunk.textOffset + idx);

          if (!hasReplacement) {
            const annotation =
              commentsByLine.get(line) ??
              commentsByLine.get(line - 1) ??
              (scopeStartLine === line ? null : commentsByLine.get(scopeStartLine - 1)) ??
              null;

            if (annotation && annotation.reason.length >= MIN_REASON_LENGTH) {
              allowed.push({ file, line, reason: annotation.reason });
            } else {
              violations.push({
                file,
                line,
                excerpt: combined.replace(/\s+/g, " ").trim().slice(0, 90),
                kind: annotation ? "WEAK_REASON" : "NO_REPLACEMENT",
                reason: annotation ? annotation.reason : "",
              });
            }
          }

          idx = chunk.text.indexOf(SUPERCEDED, idx + SUPERCEDED.length);
        }
      }
    }
  }

  return { suppressions, allowed, violations };
}

function main() {
  const sources = readSources(ROOT);

  if (sources.size === 0) {
    console.error("check-focus-indicators: found no source files under src/ — refusing to report success.");
    process.exit(1);
  }

  const { suppressions, allowed, violations } = auditFocusIndicators(sources);

  if (violations.length > 0) {
    const weak = violations.filter((v) => v.kind === "WEAK_REASON");
    const bare = violations.filter((v) => v.kind === "NO_REPLACEMENT");

    if (bare.length > 0) {
      console.error(`check-focus-indicators: ${bare.length} suppressed outline(s) with no replacement:\n`);
      for (const v of bare) {
        console.error(`  ${v.file}:${v.line}`);
        console.error(`    ${v.excerpt}`);
      }
      console.error(
        "\n  Use the house idiom instead: rounded focus-visible:outline-hidden focus-visible:ring-2" +
          " focus-visible:ring-cs-accent-clay/50",
      );
    }

    if (weak.length > 0) {
      console.error(`\ncheck-focus-indicators: ${weak.length} exemption(s) with no usable reason:\n`);
      for (const v of weak) {
        console.error(`  ${v.file}:${v.line}`);
        console.error(`    ${SUPERCEDED} carries "${ALLOW_MARKER} ${v.reason}"`);
      }
      console.error(
        `\n  An exemption has to say why there is no visible ring, in at least ${MIN_REASON_LENGTH} ` +
          "characters — otherwise the marker is a way to switch the check off.",
      );
    }

    process.exit(1);
  }

  const replaced = suppressions - allowed.length;
  console.log(
    `\x1b[32m✔ Focus indicators: ${suppressions} outline suppression(s) — ` +
      `${replaced} with a focus or focus-visible replacement, ${allowed.length} with a stated reason` +
      `${allowed.length > 0 ? ":" : "."}\x1b[0m`,
  );
  for (const a of allowed) {
    console.log(`    ${a.file}:${a.line} — ${a.reason}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
