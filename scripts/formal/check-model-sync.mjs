#!/usr/bin/env node
/**
 * Fails when a change edits a file that a TLA+ model describes but leaves the model alone.
 *
 * Each model in formal/tla names the files it describes in its header (`Models: a.ts, b/`). An entry
 * ending in `/` stands for every file in that folder. When a change since `<base>` touches one of them
 * and no file of that model (`X.tla`, `X_*.cfg`), the model may no longer match the code. If the change
 * does not affect what the model describes, say so in a commit message with a line
 * `Model-unchanged: <reason>`, and this check passes.
 *
 *   node scripts/formal/check-model-sync.mjs [base]     (default base: origin/main)
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TLA_DIR = "formal/tla";
const base = process.argv[2] || "origin/main";
const git = (...args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" });

const changed = new Set(git("diff", "--name-only", `${base}...HEAD`).split("\n").filter(Boolean));
const messages = git("log", `${base}..HEAD`, "--format=%B");
const excused = /^Model-unchanged: \S.*$/m.exec(messages)?.[0] ?? null;

let stale = 0;
for (const spec of fs.readdirSync(path.join(ROOT, TLA_DIR)).filter((f) => f.endsWith(".tla"))) {
  const header = fs.readFileSync(path.join(ROOT, TLA_DIR, spec), "utf8");
  const models = (/Models:\s*([^*\n]+)/.exec(header)?.[1] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const touched = [...changed].filter((f) => models.some((m) => (m.endsWith("/") ? f.startsWith(m) : f === m)));
  if (touched.length === 0) continue;
  const stem = `${TLA_DIR}/${spec.slice(0, -4)}`;
  const modelChanged = [...changed].some((f) => f === `${stem}.tla` || (f.startsWith(`${stem}_`) && f.endsWith(".cfg")));
  if (modelChanged) {
    console.log(`${spec}: modelled file(s) changed and the model changed with them.`);
  } else if (excused) {
    console.log(`${spec}: modelled file(s) changed; the model did not, because "${excused}".`);
  } else {
    stale++;
    console.error(`${spec} describes ${touched.join(", ")}, which this change edits, but the model is unchanged.`);
    console.error(`  Update ${stem}.tla, or add a commit message line "Model-unchanged: <reason>".`);
  }
}
if (stale > 0) process.exit(1);
console.log("Models are in step with the files they describe.");
