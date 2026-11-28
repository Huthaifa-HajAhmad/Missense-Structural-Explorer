#!/usr/bin/env node
/**
 * Runs the TLC model checker on every TLA+ model in formal/tla.
 *
 * Each model `X.tla` has configurations `X_<name>.cfg`:
 *   - `X_Fixed.cfg` is the code as it is now; TLC must find no error.
 *   - `X_Buggy<Name>.cfg` switches on a known bug; TLC must find it. Its first line says which rule the
 *     bug breaks (`\* Expect: <Rule>`), and the run counts only when TLC reports that rule, so a model
 *     that fails for some other reason (a typo, a different rule) is reported as a failure.
 *
 * TLC is one Java archive, pinned by version and SHA-256 below. It is downloaded once into
 * node_modules/.cache/formal (or read from TLA_TOOLS_JAR). Java 11 or later must be on PATH or in JAVA_HOME.
 *
 *   npm run formal:tlc
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TLA_DIR = path.join(ROOT, "formal/tla");
const JAR_URL = "https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar";
const JAR_SHA256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";

const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

async function toolsJar() {
  const jar = process.env.TLA_TOOLS_JAR || path.join(ROOT, "node_modules/.cache/formal/tla2tools-1.7.4.jar");
  if (!fs.existsSync(jar)) {
    console.log(`Downloading ${JAR_URL}`);
    const res = await fetch(JAR_URL);
    if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
    fs.mkdirSync(path.dirname(jar), { recursive: true });
    fs.writeFileSync(jar, Buffer.from(await res.arrayBuffer()));
  }
  const got = sha256(jar);
  if (got !== JAR_SHA256) throw new Error(`${jar} has SHA-256 ${got}, expected ${JAR_SHA256}. Delete it and run again.`);
  return jar;
}

function javaCommand() {
  const java = process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, "bin", "java") : "java";
  const v = spawnSync(java, ["-version"], { encoding: "utf8" });
  if (v.error) throw new Error(`Cannot run ${java}: ${v.error.message}. Install Java 11 or later.`);
  if (/version "1\.[0-8]\./.test(v.stderr)) throw new Error(`${java} is older than Java 11 (TLC needs 11+). Set JAVA_HOME.`);
  return java;
}

/** Runs one configuration; returns what happened and whether that is what was expected. */
function check(java, jar, spec, cfg) {
  const text = fs.readFileSync(path.join(TLA_DIR, cfg), "utf8");
  const expect = /^\\\* Expect: (\w+)/m.exec(text)?.[1] ?? null;
  const buggy = /_Buggy/.test(cfg);
  const metadir = fs.mkdtempSync(path.join(os.tmpdir(), "tlc-"));
  const started = Date.now();
  const run = spawnSync(java, ["-XX:+UseParallelGC", "-cp", jar, "tlc2.TLC", "-workers", "auto", "-metadir", metadir, "-config", cfg, spec], {
    cwd: TLA_DIR, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  });
  fs.rmSync(metadir, { recursive: true, force: true });
  const out = `${run.stdout}\n${run.stderr}`;
  const states = /([\d,]+) distinct states found/.exec(out)?.[1] ?? "?";
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const violated = /(?:Invariant|Action property|Temporal property) (\w+) is violated/.exec(out)?.[1] ?? null;
  let ok;
  let result;
  if (!buggy) {
    ok = run.status === 0 && out.includes("No error has been found");
    result = ok ? "no error" : violated ? `broke ${violated}` : "TLC did not finish cleanly";
  } else if (!expect) {
    ok = false;
    result = "has no `\\* Expect: <Rule>` line";
  } else {
    ok = violated === expect;
    result = violated ? `broke ${violated}${ok ? "" : ` (expected ${expect})`}` : `did not break ${expect}`;
  }
  return { cfg, ok, result, states, seconds, out };
}

const specs = fs.readdirSync(TLA_DIR).filter((f) => f.endsWith(".tla"));
const java = javaCommand();
const jar = await toolsJar();
let failed = 0;
for (const spec of specs) {
  const base = spec.slice(0, -4);
  const cfgs = fs.readdirSync(TLA_DIR).filter((f) => f.startsWith(`${base}_`) && f.endsWith(".cfg")).sort();
  for (const cfg of cfgs) {
    const r = check(java, jar, spec, cfg);
    console.log(`${r.ok ? "PASS" : "FAIL"}  ${cfg.padEnd(44)} ${r.result.padEnd(34)} ${r.states.padStart(9)} states  ${r.seconds}s`);
    if (!r.ok) {
      failed++;
      console.log(r.out.split("\n").slice(-40).join("\n"));
    }
  }
}
if (failed > 0) {
  console.error(`${failed} TLC configuration(s) did not give the expected result.`);
  process.exit(1);
}
