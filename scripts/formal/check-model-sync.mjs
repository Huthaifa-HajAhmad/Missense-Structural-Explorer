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
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function readModelEntries(rootDir, spec) {
  const header = fs.readFileSync(path.join(rootDir, TLA_DIR, spec), "utf8");
  return (/Models:\s*([^*\n]+)/.exec(header)?.[1] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function matchesModels(file, models) {
  return models.some((m) => (m.endsWith("/") ? file.startsWith(m) : file === m));
}

export function evaluateModelSync(rootDir, committedChanged, commitMessages, dirtyChanged = new Set()) {
  const committedSet = new Set(committedChanged);
  const dirtySet = new Set(dirtyChanged);
  const allChanged = new Set([...committedSet, ...dirtySet]);
  const excused = /^Model-unchanged: \S.*$/m.exec(commitMessages)?.[0] ?? null;

  const staleSpecs = [];
  const logs = [];
  const errors = [];
  const specs = fs
    .readdirSync(path.join(rootDir, TLA_DIR))
    .filter((f) => f.endsWith(".tla"))
    .sort(byCodeUnit);

  for (const spec of specs) {
    const models = readModelEntries(rootDir, spec);
    const committedTouched = [...committedSet].filter((f) => matchesModels(f, models));
    const dirtyTouched = [...dirtySet].filter((f) => matchesModels(f, models));
    if (committedTouched.length === 0 && dirtyTouched.length === 0) continue;

    const stem = `${TLA_DIR}/${spec.slice(0, -4)}`;
    const modelChanged = [...allChanged].some((f) => f === `${stem}.tla` || (f.startsWith(`${stem}_`) && f.endsWith(".cfg")));
    if (modelChanged) {
      logs.push(`${spec}: modelled file(s) changed and the model changed with them.`);
    } else if (dirtyTouched.length > 0) {
      staleSpecs.push(spec);
      errors.push(`${spec} describes ${dirtyTouched.join(", ")}, which has uncommitted edits, while the model is unchanged.`);
      errors.push(
        `  Update ${stem}.tla, or commit with a message line "Model-unchanged: <reason>" (read from commit messages, so older trailers do not excuse uncommitted edits).`,
      );
    } else if (excused) {
      logs.push(`${spec}: modelled file(s) changed; the model did not, because "${excused}".`);
    } else {
      staleSpecs.push(spec);
      errors.push(`${spec} describes ${committedTouched.join(", ")}, which this change edits, but the model is unchanged.`);
      errors.push(`  Update ${stem}.tla, or add a commit message line "Model-unchanged: <reason>".`);
    }
  }

  if (staleSpecs.length === 0) logs.push("Models are in step with the files they describe.");
  return { staleSpecs, logs, errors };
}

const currentFilePath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFilePath)) {
  const base = process.argv[2] || "origin/main";
  const git = (...args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" });

  const committedChanged = new Set(git("diff", "--name-only", `${base}...HEAD`).split("\n").filter(Boolean));
  const commitMessages = git("log", `${base}..HEAD`, "--format=%B");
  const dirtyDiff = git("diff", "--name-only", "HEAD").split("\n").filter(Boolean);

  const watchPaths = new Set([TLA_DIR]);
  for (const spec of fs.readdirSync(path.join(ROOT, TLA_DIR)).filter((f) => f.endsWith(".tla"))) {
    for (const entry of readModelEntries(ROOT, spec)) watchPaths.add(entry);
  }
  const existingWatchPaths = [...watchPaths].filter((p) => fs.existsSync(path.join(ROOT, p)));
  const untracked =
    existingWatchPaths.length > 0
      ? git("ls-files", "--others", "--exclude-standard", "--", ...existingWatchPaths).split("\n").filter(Boolean)
      : [];
  const dirtyChanged = new Set([...dirtyDiff, ...untracked]);

  const { staleSpecs, logs, errors } = evaluateModelSync(ROOT, committedChanged, commitMessages, dirtyChanged);
  for (const line of logs) console.log(line);
  for (const line of errors) console.error(line);
  if (staleSpecs.length > 0) process.exit(1);
}
