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
    it("returns [] for .cjs worker bundles even under Vitest", () => {
      process.env.VITEST = "true";
      expect(resolveWorkerExecArgv("/app/dist/structural-diff-worker.cjs")).toEqual([]);
      expect(resolveWorkerExecArgv("C:\\app\\dist\\ANALYSIS-DB-WORKER.CJS", {
        isVitest: true,
        execArgv: ["--import", "tsx", "--max-old-space-size=1536"],
      })).toEqual([]);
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

    it("delegates to sanitizeWorkerExecArgv outside Vitest for .ts workers", () => {
      delete process.env.VITEST;
      process.execArgv = ["--max-old-space-size=1536", "--expose-gc", "--import", "tsx"];
      expect(resolveWorkerExecArgv("server/workers/structural-diff-worker.ts")).toEqual(["--import", "tsx"]);
      expect(resolveWorkerExecArgv("server/workers/structural-diff-worker.ts", {
        isVitest: false,
        execArgv: ["--title=mse", "--require", "./preflight.cjs", "--no-warnings"],
      })).toEqual(["--require", "./preflight.cjs", "--no-warnings"]);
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
      ];
      expect(sanitizeWorkerExecArgv(input)).toEqual([]);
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
