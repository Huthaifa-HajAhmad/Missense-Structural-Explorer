import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { localTmpEnv } from "./with-local-tmp.mjs";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST_NAME = ".build-manifest.json";

export interface BuildFileEntry {
  bytes: number;
  sha256: string;
}

export interface BuildManifest {
  schemaVersion: 1;
  treeSha256: string;
  fileCount: number;
  totalBytes: number;
  files: Record<string, BuildFileEntry>;
}

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function collectDistFiles(dir: string, baseDir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectDistFiles(full, baseDir));
    } else if (entry.isFile()) {
      const rel = path.relative(baseDir, full).replace(/\\/g, "/");
      if (rel !== MANIFEST_NAME) out.push(rel);
    }
  }
  return out;
}

export function computeBuildManifest(distDir: string): BuildManifest {
  const relFiles = collectDistFiles(distDir, distDir).sort(byCodeUnit);
  const files: Record<string, BuildFileEntry> = {};
  const treeHasher = crypto.createHash("sha256");
  let totalBytes = 0;

  for (const rel of relFiles) {
    const buf = fs.readFileSync(path.join(distDir, rel));
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    files[rel] = { bytes: buf.byteLength, sha256 };
    totalBytes += buf.byteLength;
    treeHasher.update(`${rel}:${buf.byteLength}:${sha256}\n`);
  }

  return {
    schemaVersion: 1,
    treeSha256: treeHasher.digest("hex"),
    fileCount: relFiles.length,
    totalBytes,
    files,
  };
}

function runViteClientBuild(rootDir: string, verbose: boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const viteBin = path.join(rootDir, "node_modules", "vite", "bin", "vite.js");
    const child = spawn(process.execPath, [viteBin, "build", "--emptyOutDir", "false"], {
      cwd: rootDir,
      env: localTmpEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      const out = Buffer.concat(stdout).toString("utf8");
      const err = Buffer.concat(stderr).toString("utf8");
      if (code !== 0) {
        if (out.trim()) process.stdout.write(out);
        if (err.trim()) process.stderr.write(err);
        reject(new Error(`Vite client build failed with exit code ${code ?? 1}`));
        return;
      }
      if (verbose) {
        if (out.trim()) process.stdout.write(out);
        if (err.trim()) process.stderr.write(err);
      }
      resolve();
    });
  });
}

/**
 * Chunks that exist so the first visit does NOT pay for them, and must never be preloaded by the
 * entry page. The Mol* chunk is 3.34 MB raw / 938 kB gzipped.
 */
export const LAZY_ONLY_CHUNKS = ["vendor-molstar", "pptxgen"] as const;

/**
 * The lazy-only chunks that `index.html` asks the browser to FETCH up front, if any.
 *
 * Only `href` and `src` are read, because those are the two ways the entry page tells a browser to
 * fetch a file. A chunk name can also appear inside an inline script — Vite names each lazy chunk's
 * dependencies there so `__vite__mapDeps`/`__vitePreload` can fetch them when the dynamic import runs
 * — and that list is the lazy mechanism working rather than a leak.
 *
 * This is a build-output property with no application code behind it, which is why it is checked here
 * and not in lint. It broke once with no visible symptom: `rxjs` (a Mol* dependency) and Radix's
 * `react-remove-scroll`/`use-sidecar` (which the app shell loads eagerly) both import tslib, Rollup put
 * the one shared tslib copy inside the forced `vendor-molstar` chunk, and the entry then imported that
 * chunk STATICALLY for three helpers. Vite therefore preloaded the whole viewer on every first visit:
 * 1,869.6 kB gzipped, of which 940.5 kB was a viewer nobody had opened. A dependency bump can re-trap
 * the helpers in any heavy chunk, so the build refuses to ship that.
 *
 * Every size in this file is gzip -9 and bytes / 1000, the same decimal unit Vite prints.
 */
export function entryPreloadLeaks(entryHtml: string): string[] {
  const fetched = [...entryHtml.matchAll(/(?:href|src)="\/assets\/([^"]+)"/g)].map((m) => m[1]);
  return fetched.filter((name) => LAZY_ONLY_CHUNKS.some((chunk) => name.startsWith(chunk)));
}

export function assertEntryPreloadsNothingLazy(distDir: string): void {
  const entryHtml = path.join(distDir, "index.html");
  if (!fs.existsSync(entryHtml)) throw new Error("build FAILED: dist/index.html was not written.");
  // A name in LAZY_ONLY_CHUNKS that matches nothing in the build is a guard watching an empty space:
  // renaming a chunk in `manualChunks` would otherwise switch this check off in silence.
  const assetsDir = path.join(distDir, "assets");
  const built = fs.existsSync(assetsDir) ? fs.readdirSync(assetsDir) : [];
  const absent = LAZY_ONLY_CHUNKS.filter((chunk) => !built.some((name) => name.startsWith(chunk)));
  if (absent.length > 0) {
    throw new Error(
      `build FAILED: this build emits no chunk named ${absent.join(", ")}, so the preload rule is ` +
        "watching a name that no longer exists. Update LAZY_ONLY_CHUNKS in scripts/build-production.ts " +
        "to the chunk names `manualChunks` now produces.",
    );
  }
  const leaks = entryPreloadLeaks(fs.readFileSync(entryHtml, "utf8"));
  if (leaks.length > 0) {
    throw new Error(
      `build FAILED: dist/index.html preloads ${leaks.join(", ")}, which exist to load lazily. ` +
        "Something in the entry's static graph now reaches them — most likely a helper module shared " +
        "with a heavy dependency has been grouped into that chunk again. See `manualChunks` in " +
        "vite.config.ts, where tslib is split out for exactly this reason.",
    );
  }
}

async function copyStaticAssets(rootDir: string, distDir: string): Promise<void> {
  const perSrc = path.join(rootDir, "server", "data", "per");
  if (!fs.existsSync(perSrc)) {
    throw new Error(
      "build:per FAILED: server/data/per is absent. The file is committed; a checkout that lacks it is broken and /hotspots would report the published-region table as unavailable.",
    );
  }
  await Promise.all([
    fs.promises.cp(path.join(rootDir, "server", "services", "alphagenome", "protos"), path.join(distDir, "alphagenome", "protos"), { recursive: true }),
    fs.promises.cp(path.join(rootDir, "server", "data", "constraint"), path.join(distDir, "constraint"), { recursive: true }),
    fs.promises.cp(perSrc, path.join(distDir, "per"), { recursive: true }),
  ]);
}

async function buildAndWriteWithNode(options: esbuild.BuildOptions): Promise<void> {
  const result = await esbuild.build({ ...options, write: false });
  await Promise.all(
    (result.outputFiles ?? []).map(async (out) => {
      await fs.promises.mkdir(path.dirname(out.path), { recursive: true });
      await fs.promises.writeFile(out.path, out.contents);
    }),
  );
}

async function runEsbuildBundles(rootDir: string, distDir: string): Promise<void> {
  await Promise.all([
    buildAndWriteWithNode({
      absWorkingDir: rootDir,
      entryPoints: ["server.ts"],
      bundle: true,
      platform: "node",
      format: "cjs",
      packages: "external",
      sourcemap: true,
      logLevel: "warning",
      outfile: path.join(distDir, "server.cjs"),
    }),
    buildAndWriteWithNode({
      absWorkingDir: rootDir,
      entryPoints: [
        "server/workers/structural-diff-worker.ts",
        "server/workers/analysis-db-worker.ts",
        "server/workers/dbnsfp-reader-worker.ts",
      ],
      bundle: true,
      platform: "node",
      format: "cjs",
      packages: "external",
      sourcemap: true,
      logLevel: "warning",
      outdir: distDir,
      outExtension: { ".js": ".cjs" },
    }),
    buildAndWriteWithNode({
      absWorkingDir: rootDir,
      entryPoints: ["scripts/user-admin.ts"],
      bundle: true,
      platform: "node",
      format: "cjs",
      packages: "external",
      logLevel: "warning",
      outfile: path.join(distDir, "user-admin.cjs"),
    }),
    buildAndWriteWithNode({
      absWorkingDir: rootDir,
      entryPoints: ["scripts/compute-benchmark.ts"],
      bundle: true,
      platform: "node",
      format: "cjs",
      packages: "external",
      logLevel: "warning",
      outfile: path.join(distDir, "compute-benchmark.cjs"),
    }),
  ]);
}

export async function runProductionBuild(options: { rootDir?: string; verbose?: boolean } = {}): Promise<BuildManifest> {
  const rootDir = options.rootDir ?? REPO_ROOT;
  const verbose = options.verbose ?? false;
  const distDir = path.join(rootDir, "dist");

  fs.rmSync(distDir, { recursive: true, force: true });
  fs.mkdirSync(distDir, { recursive: true });

  const settled = await Promise.allSettled([
    runViteClientBuild(rootDir, verbose),
    runEsbuildBundles(rootDir, distDir),
    copyStaticAssets(rootDir, distDir),
  ]);
  const failures = settled
    .filter((item): item is PromiseRejectedResult => item.status === "rejected")
    .map((item) => (item.reason instanceof Error ? item.reason.message : String(item.reason)));
  if (failures.length > 0) {
    throw new Error(failures.join("; "));
  }

  assertEntryPreloadsNothingLazy(distDir);

  const manifest = computeBuildManifest(distDir);
  fs.writeFileSync(path.join(distDir, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return manifest;
}

export function diffBuildManifests(first: BuildManifest, second: BuildManifest): string[] {
  const keys = [...new Set([...Object.keys(first.files), ...Object.keys(second.files)])].sort(byCodeUnit);
  const diffs: string[] = [];
  for (const key of keys) {
    const a = first.files[key];
    const b = second.files[key];
    if (!a || !b) {
      diffs.push(`${key}: ${a ? "missing in second build" : "missing in first build"}`);
    } else if (a.sha256 !== b.sha256 || a.bytes !== b.bytes) {
      diffs.push(`${key}: sha256 ${a.sha256.slice(0, 12)} (${a.bytes} B) !== ${b.sha256.slice(0, 12)} (${b.bytes} B)`);
    }
  }
  return diffs;
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFile)) {
  const verbose = process.argv.includes("--verbose");
  const verifyReproducible = process.argv.includes("--verify-reproducible");
  const started = performance.now();

  runProductionBuild({ verbose })
    .then(async (first) => {
      if (!verifyReproducible) {
        const secs = ((performance.now() - started) / 1000).toFixed(2);
        const mb = (first.totalBytes / (1024 * 1024)).toFixed(2);
        console.log(
          `\x1b[32m✔ build:\x1b[0m ${first.fileCount} files (${mb} MB) in ${secs}s [tree sha256: ${first.treeSha256.slice(0, 12)}]`,
        );
        return;
      }

      const second = await runProductionBuild({ verbose });
      const diffs = diffBuildManifests(first, second);
      const secs = ((performance.now() - started) / 1000).toFixed(2);
      if (first.treeSha256 !== second.treeSha256 || diffs.length > 0) {
        console.error(`\x1b[31m✖ build:reproducible failed:\x1b[0m ${diffs.length} non-deterministic file(s) across 2 clean builds:`);
        for (const d of diffs) console.error(`  ${d}`);
        process.exitCode = 1;
        return;
      }
      const mb = (second.totalBytes / (1024 * 1024)).toFixed(2);
      console.log(
        `\x1b[32m✔ build:reproducible:\x1b[0m ${second.fileCount} files (${mb} MB) deterministic across 2 builds in ${secs}s [tree sha256: ${second.treeSha256.slice(0, 12)}]`,
      );
    })
    .catch((err) => {
      console.error(`\x1b[31m✖ build failed:\x1b[0m ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}
