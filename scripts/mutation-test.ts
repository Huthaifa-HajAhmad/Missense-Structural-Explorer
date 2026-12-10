/**
 * In-memory AST mutation testing runner for developers and agents (`npm run test:mutate`).
 *
 * Usage:
 *   npm run test:mutate -- src/shared/acmgClassifier.ts
 *   npm run test:mutate -- server/utils/concurrency.ts --lines 15-99 --threshold 80 --json
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  collectAstMutants,
  discoverTestsFromCodeMap,
  REPO_ROOT,
  type AstMutant,
} from "./mutation-ast.ts";

export { collectAstMutants, discoverTestsFromCodeMap, REPO_ROOT, type AstMutant };

export interface MutationSummary {
  file: string;
  lineRange: [number, number] | null;
  tests: string[];
  total: number;
  killed: number;
  survived: number;
  mutationScorePct: number;
  elapsedMs: number;
  survivors: Array<Pick<AstMutant, "line" | "kind" | "original" | "replacement" | "lineText">>;
}

export interface ParsedCliArgs {
  fileArg: string;
  lineRange: [number, number] | null;
  testsOverride: string[] | null;
  threshold: number;
  asJson: boolean;
}

const VALUE_FLAGS = new Set(["--lines", "--tests", "--threshold"]);

export function parseMutationCliArgs(args: string[]): ParsedCliArgs {
  let fileArg: string | null = null;
  const flagValues = new Map<string, string>();
  let asJson = false;

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === "--json") {
      asJson = true;
    } else if (VALUE_FLAGS.has(token)) {
      const next = args[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error(`Flag ${token} requires a value.`);
      }
      flagValues.set(token, next);
      i++;
    } else if (token.startsWith("--")) {
      throw new Error(`Unknown flag: ${token}`);
    } else if (!fileArg) {
      fileArg = token;
    }
  }

  if (!fileArg) {
    throw new Error("Usage: npm run test:mutate -- <file> [--lines A-B] [--tests f1,f2] [--threshold N] [--json]");
  }

  let lineRange: [number, number] | null = null;
  const linesRaw = flagValues.get("--lines");
  if (linesRaw !== undefined) {
    const m = /^(\d+)-(\d+)$/.exec(linesRaw);
    if (!m || Number(m[1]) < 1 || Number(m[1]) > Number(m[2])) {
      throw new Error(`Invalid --lines "${linesRaw}". Expected start-end with 1 <= start <= end.`);
    }
    lineRange = [Number(m[1]), Number(m[2])];
  }

  const thresholdRaw = flagValues.get("--threshold") ?? "0";
  const threshold = Number(thresholdRaw);
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 100) {
    throw new Error(`Invalid --threshold "${thresholdRaw}". Expected a number in 0..100.`);
  }

  const testsRaw = flagValues.get("--tests");
  const testsOverride = testsRaw
    ? testsRaw.split(",").map((s) => s.trim()).filter(Boolean)
    : null;

  return { fileArg, lineRange, testsOverride, threshold, asJson };
}

class NoTestsExecutedError extends Error {}

function checkVitestStateHasFailure(vitest: any): boolean {
  const files = vitest.state.getFiles();
  if (files.length === 0) throw new NoTestsExecutedError("Vitest executed 0 test files.");
  for (const f of files) {
    if (f.result?.state === "fail") return true;
    const stack = [...(f.tasks ?? [])];
    while (stack.length > 0) {
      const t = stack.pop()!;
      if (t.result?.state === "fail") return true;
      if ("tasks" in t && Array.isArray(t.tasks)) stack.push(...t.tasks);
    }
  }
  return false;
}

function invalidateTargetModule(vitest: any, absTarget: string): void {
  for (const proj of vitest.projects ?? []) {
    const vite = proj.vite ?? proj.server;
    for (const m of vite?.moduleGraph?.getModulesByFile(absTarget) ?? []) {
      vite.moduleGraph.invalidateModule(m);
    }
  }
  vitest.state?.filesMap?.clear?.();
}

async function createMutatorVitest(getActive: () => AstMutant | null) {
  process.env.NODE_ENV = "test";
  const { createVitest } = await import("vitest/node");
  return createVitest(
    "test",
    {
      root: REPO_ROOT,
      watch: true,
      reporters: [{ onInit() {} }],
      silent: true,
      testTimeout: 5000,
      hookTimeout: 5000,
      fileParallelism: false,
    },
    {
      plugins: [
        {
          name: "mse-in-memory-ast-mutator",
          enforce: "pre",
          load(id: string) {
            const active = getActive();
            if (!active) return null;
            return id.split("?")[0].replace(/\\/g, "/") === active.absFile ? active.mutatedSource : null;
          },
        },
      ],
    }
  );
}

async function runWithTimeout<T>(work: () => Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("mutant-timeout")), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function runMutationSuite(
  relFile: string,
  tests: string[],
  lineRange: [number, number] | null
): Promise<MutationSummary> {
  const mutants = collectAstMutants(relFile, undefined, lineRange);
  const absTarget = path.resolve(REPO_ROOT, relFile).replace(/\\/g, "/");
  let active: AstMutant | null = null;
  let vitest = await createMutatorVitest(() => active);

  try {
    await vitest.start(tests);
    let specs = (await Promise.all(tests.map((t) => vitest.globTestSpecifications([t])))).flat();
    if (specs.length === 0) throw new NoTestsExecutedError(`Matched 0 test specs for ${tests.join(", ")}`);
    await vitest.rerunTestSpecifications(specs, true);
    if (checkVitestStateHasFailure(vitest)) throw new Error(`Baseline tests failed for ${relFile}.`);

    let killed = 0;
    const survivors: MutationSummary["survivors"] = [];
    const started = Date.now();

    for (const m of mutants) {
      active = m;
      invalidateTargetModule(vitest, absTarget);
      try {
        await runWithTimeout(() => vitest.rerunTestSpecifications(specs, true), 8000);
        if (checkVitestStateHasFailure(vitest)) killed++;
        else survivors.push({ line: m.line, kind: m.kind, original: m.original, replacement: m.replacement, lineText: m.lineText });
      } catch (err) {
        if (err instanceof NoTestsExecutedError) throw err;
        killed++;
        // Restart Vitest after a timed-out/wedged mutant so stuck background tasks cannot bleed into the next mutant.
        active = null;
        await vitest.close().catch(() => {});
        vitest = await createMutatorVitest(() => active);
        await vitest.start(tests);
        specs = (await Promise.all(tests.map((t) => vitest.globTestSpecifications([t])))).flat();
      } finally {
        active = null;
        invalidateTargetModule(vitest, absTarget);
      }
    }

    const mutationScorePct = mutants.length > 0 ? Number(((killed / mutants.length) * 100).toFixed(1)) : 100;
    return { file: relFile.replace(/\\/g, "/"), lineRange, tests, total: mutants.length, killed, survived: survivors.length, mutationScorePct, elapsedMs: Date.now() - started, survivors };
  } finally {
    await vitest.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const cli = parseMutationCliArgs(process.argv.slice(2));
    const tests = cli.testsOverride ?? discoverTestsFromCodeMap(cli.fileArg);
    if (tests.length === 0) throw new Error(`No tests discovered in doc/code-map for ${cli.fileArg}. Pass --tests <file>.`);
    const summary = await runMutationSuite(cli.fileArg, tests, cli.lineRange);
    if (cli.asJson) console.log(JSON.stringify(summary, null, 2));
    else {
      console.log(`[mutation] ${summary.file}: ${summary.killed}/${summary.total} killed (${summary.mutationScorePct}%), ${summary.survived} survived in ${summary.elapsedMs}ms`);
      for (const s of summary.survivors) console.log(`  SURVIVED L${s.line} [${s.kind}] ${s.original} -> ${s.replacement} | ${s.lineText}`);
    }
    process.exit(summary.mutationScorePct < cli.threshold ? 1 : 0);
  } catch (err: any) {
    console.error(err?.message ?? err);
    process.exit(2);
  }
}
