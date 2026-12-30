import { execFileSync } from "node:child_process";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import { closeDbnsfpReaderPool, getDbnsfpReaderPool } from "../prediction/dbnsfp-reader-pool.ts";
import { resolveWorkerExecArgv, sanitizeWorkerExecArgv } from "./worker-exec-argv.ts";

describe("worker-exec-argv", () => {
  const savedVitest = process.env.VITEST;
  const savedExecArgv = [...process.execArgv];

  afterEach(() => {
    if (savedVitest === undefined) delete process.env.VITEST;
    else process.env.VITEST = savedVitest;
    process.execArgv = [...savedExecArgv];
  });

  describe("resolveWorkerExecArgv", () => {
    it("returns [] for .cjs worker bundles even under Vitest when no worker security flags are set", () => {
      process.env.VITEST = "true";
      expect(resolveWorkerExecArgv("/app/dist/structural-diff-worker.cjs")).toEqual([]);
      expect(resolveWorkerExecArgv("C:\\app\\dist\\ANALYSIS-DB-WORKER.CJS", {
        isVitest: true,
        execArgv: ["--import", "tsx", "--max-old-space-size=1536"],
      })).toEqual([]);
    });

    it("preserves --frozen-intrinsics for .cjs workers while stripping --disable-proto and loader flags", () => {
      expect(resolveWorkerExecArgv("/app/dist/structural-diff-worker.cjs", {
        execArgv: [
          "--import",
          "tsx",
          "--disable-proto=delete",
          "--disable-proto",
          "throw",
          "--frozen-intrinsics",
          "--max-old-space-size=1536",
        ],
      })).toEqual(["--frozen-intrinsics"]);

      process.execArgv = ["--frozen_intrinsics", "--disable-proto=throw", "--expose-gc"];
      expect(resolveWorkerExecArgv("C:\\app\\dist\\ANALYSIS-DB-WORKER.CJS")).toEqual([
        "--frozen_intrinsics",
      ]);
    });

    it("returns ['--import', 'tsx'] for .ts workers when running under Vitest", () => {
      process.env.VITEST = "true";
      expect(resolveWorkerExecArgv("server/workers/analysis-db-worker.ts")).toEqual(["--import", "tsx"]);
      delete process.env.VITEST;
      expect(resolveWorkerExecArgv("server/workers/dbnsfp-reader-worker.ts", {
        isVitest: true,
        execArgv: ["--expose-gc"],
      })).toEqual(["--import", "tsx"]);
    });

    it("preserves --frozen-intrinsics under Vitest mode while stripping --disable-proto", () => {
      process.env.VITEST = "true";
      process.execArgv = ["--disable-proto=delete", "--frozen-intrinsics", "--expose-gc"];
      expect(resolveWorkerExecArgv("server/workers/analysis-db-worker.ts")).toEqual([
        "--import",
        "tsx",
        "--frozen-intrinsics",
      ]);

      delete process.env.VITEST;
      expect(resolveWorkerExecArgv("server/workers/dbnsfp-reader-worker.ts", {
        isVitest: true,
        execArgv: ["--disable-proto", "delete", "--frozen_intrinsics"],
      })).toEqual(["--import", "tsx", "--frozen_intrinsics"]);
    });

    it("does not extract --frozen-intrinsics after '--' or as a value of another flag", () => {
      expect(resolveWorkerExecArgv("/app/dist/structural-diff-worker.cjs", {
        execArgv: ["--import", "--frozen-intrinsics", "-e", "--frozen-intrinsics"],
      })).toEqual([]);
      expect(resolveWorkerExecArgv("/app/dist/structural-diff-worker.cjs", {
        execArgv: ["--no-warnings", "--", "--frozen-intrinsics"],
      })).toEqual([]);
    });

    it("delegates to sanitizeWorkerExecArgv outside Vitest for .ts workers", () => {
      delete process.env.VITEST;
      process.execArgv = ["--max-old-space-size=1536", "--expose-gc", "--import", "tsx"];
      expect(resolveWorkerExecArgv("server/workers/structural-diff-worker.ts")).toEqual(["--import", "tsx"]);
      expect(resolveWorkerExecArgv("server/workers/structural-diff-worker.ts", {
        isVitest: false,
        execArgv: [
          "--title=mse",
          "--disable-proto=delete",
          "--frozen-intrinsics",
          "--require",
          "./preflight.cjs",
          "--no-warnings",
        ],
      })).toEqual(["--frozen-intrinsics", "--require", "./preflight.cjs", "--no-warnings"]);
    });
  });

  describe("sanitizeWorkerExecArgv", () => {
    it("strips process-only and worker-invalid flags in single-token and 2-token forms", () => {
      const input = [
        "--max-old-space-size=1536",
        "--max-old-space-size",
        "1536",
        "--max_old_space_size=1536",
        "--max-semi-space-size=64",
        "--stack-size=1024",
        "--v8-pool-size=4",
        "--v8-options",
        "--zero-fill-buffers",
        "--expose-gc",
        "--expose_gc",
        "--title=mse",
        "--title",
        "mse",
        "--prof",
        "--prof-process",
        "--inspect",
        "--inspect=9229",
        "--inspect-brk",
        "--inspect-brk=9229",
        "--inspect-port=9229",
        "--inspect-port",
        "9229",
        "--debug-port=9229",
        "-e",
        "1+1",
        "--eval",
        "console.log(1)",
        "-p",
        "1+1",
        "--print",
        "1+1",
        "-c",
        "--check",
        "-i",
        "--interactive",
        "--icu-data-dir=.",
        "--openssl-config=x",
        "--tls-cipher-list=DEFAULT",
        "--disable-proto=delete",
        "--disable-proto=throw",
        "--disable-proto",
        "delete",
        "--disable-proto",
        "throw",
        "--disable_proto",
        "delete",
      ];
      expect(sanitizeWorkerExecArgv(input)).toEqual([]);
    });

    it("preserves --frozen-intrinsics alongside adjacent stripped --disable-proto flags", () => {
      expect(sanitizeWorkerExecArgv([
        "--disable-proto",
        "--frozen-intrinsics",
        "--disable-proto=delete",
        "--frozen_intrinsics",
      ])).toEqual(["--frozen-intrinsics", "--frozen_intrinsics"]);
    });

    it("preserves worker-allowed single-token flags", () => {
      const input = [
        "--no-warnings",
        "--trace-warnings",
        "--enable-source-maps",
        "--import=tsx",
        "--experimental-loader=tsx",
        "--conditions=development",
        "--preserve-symlinks",
      ];
      expect(sanitizeWorkerExecArgv(input)).toEqual(input);
    });

    it("preserves allowed 2-token flag pairs intact and in order while stripping invalid flags", () => {
      const input = [
        "--max-old-space-size=1536",
        "--import",
        "tsx",
        "--expose-gc",
        "--import",
        "file:///C:/path/to/tsx/loader.mjs",
        "--require",
        "C:\\path\\preflight.cjs",
        "-e",
        "console.log('ignored')",
        "-r",
        "./register.cjs",
        "--loader",
        "./custom-loader.mjs",
        "--experimental-loader",
        "./custom-loader.mjs",
        "--conditions",
        "development",
        "-C",
        "custom",
      ];
      expect(sanitizeWorkerExecArgv(input)).toEqual([
        "--import",
        "tsx",
        "--import",
        "file:///C:/path/to/tsx/loader.mjs",
        "--require",
        "C:\\path\\preflight.cjs",
        "-r",
        "./register.cjs",
        "--loader",
        "./custom-loader.mjs",
        "--experimental-loader",
        "./custom-loader.mjs",
        "--conditions",
        "development",
        "-C",
        "custom",
      ]);
    });

    it("drops dangling allowed 2-token flags and handles compact short flags", () => {
      expect(sanitizeWorkerExecArgv(["-r./register.cjs", "-Ccustom", "-e1+1", "-p1+1", "--import"])).toEqual([
        "-r./register.cjs",
        "-Ccustom",
      ]);
    });

    it("produces execArgv accepted by a real Node Worker without ERR_WORKER_INVALID_EXEC_ARGV", async () => {
      const msg = await new Promise<string>((resolve, reject) => {
        const worker = new Worker(
          "const { parentPort } = require('node:worker_threads'); parentPort.postMessage('ok');",
          {
            eval: true,
            execArgv: sanitizeWorkerExecArgv(["--max-old-space-size=1536", "--expose-gc"]),
          },
        );
        worker.once("message", (value) => resolve(String(value)));
        worker.once("error", reject);
      });
      expect(msg).toBe("ok");
    });

    it("confirms Node rejects explicit --disable-proto in Worker execArgv while workers inherit it from parent", () => {
      for (const badArgv of [
        ["--disable-proto=delete"],
        ["--disable-proto=throw"],
        ["--disable-proto", "delete"],
      ]) {
        let caught: unknown;
        try {
          new Worker("0;", { eval: true, execArgv: badArgv });
        } catch (err) {
          caught = err;
        }
        expect(caught).toMatchObject({ code: "ERR_WORKER_INVALID_EXEC_ARGV" });
      }

      const deleteOutput = execFileSync(
        process.execPath,
        [
          "--disable-proto=delete",
          "-e",
          `
          const { Worker } = require("node:worker_threads");
          const w = new Worker(
            "const { parentPort } = require('node:worker_threads'); parentPort.postMessage({ protoType: typeof ({}).__proto__ });",
            { eval: true, execArgv: [] }
          );
          w.once("message", (m) => console.log(JSON.stringify(m)));
          w.once("error", (e) => { console.error(e); process.exit(1); });
          `,
        ],
        { encoding: "utf8" },
      );
      expect(JSON.parse(deleteOutput.trim())).toEqual({ protoType: "undefined" });

      const throwOutput = execFileSync(
        process.execPath,
        [
          "--disable-proto=throw",
          "-e",
          `
          const { Worker } = require("node:worker_threads");
          const w = new Worker(
            "const { parentPort } = require('node:worker_threads'); let threw = false; try { void ({}).__proto__; } catch { threw = true; } parentPort.postMessage({ threw });",
            { eval: true, execArgv: [] }
          );
          w.once("message", (m) => console.log(JSON.stringify(m)));
          w.once("error", (e) => { console.error(e); process.exit(1); });
          `,
        ],
        { encoding: "utf8" },
      );
      expect(JSON.parse(throwOutput.trim())).toEqual({ threw: true });
    });

    it("freezes intrinsics in a real Node Worker when --frozen-intrinsics is preserved", async () => {
      const frozen = await new Promise<boolean>((resolve, reject) => {
        const worker = new Worker(
          "const { parentPort } = require('node:worker_threads'); parentPort.postMessage(Object.isFrozen(Object.prototype));",
          {
            eval: true,
            execArgv: sanitizeWorkerExecArgv(["--frozen-intrinsics", "--disable-proto=delete"]),
          },
        );
        worker.once("message", (value) => resolve(Boolean(value)));
        worker.once("error", reject);
      });
      expect(frozen).toBe(true);

      const cjsExecArgv = resolveWorkerExecArgv("/app/dist/worker.cjs", {
        execArgv: ["--frozen-intrinsics", "--disable-proto=delete"],
      });
      const cjsFrozen = await new Promise<boolean>((resolve, reject) => {
        const worker = new Worker(
          "const { parentPort } = require('node:worker_threads'); parentPort.postMessage(Object.isFrozen(Object.prototype));",
          {
            eval: true,
            execArgv: cjsExecArgv,
          },
        );
        worker.once("message", (value) => resolve(Boolean(value)));
        worker.once("error", reject);
      });
      expect(cjsFrozen).toBe(true);
    });
  });

  describe("dbnsfp-reader-pool integration", () => {
    const savedDbnsfpWorkers = process.env.DBNSFP_READER_WORKERS;

    afterEach(async () => {
      await closeDbnsfpReaderPool();
      if (savedDbnsfpWorkers === undefined) delete process.env.DBNSFP_READER_WORKERS;
      else process.env.DBNSFP_READER_WORKERS = savedDbnsfpWorkers;
    });

    it("keeps maxThreads default at 2 and sanitizes execArgv via resolveWorkerExecArgv", () => {
      delete process.env.DBNSFP_READER_WORKERS;
      delete process.env.VITEST;
      process.execArgv = ["--max-old-space-size=1536", "--expose-gc", "--import", "tsx"];
      const pool = getDbnsfpReaderPool();
      expect(pool.options.maxThreads).toBe(2);
      expect(pool.options.execArgv).toEqual(["--import", "tsx"]);
    });
  });
});
