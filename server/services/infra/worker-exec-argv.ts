/**
 * Shared token-pair-aware `execArgv` sanitizer and resolver for Piscina Node `worker_threads` pools.
 *
 * Node rejects process-only flags (e.g. `--max-old-space-size`, `--expose-gc`, `--title`, `--prof`,
 * `--eval`, `-e`) with `ERR_WORKER_INVALID_EXEC_ARGV` when forwarded into `new Worker(..., { execArgv })`.
 * Meanwhile loader/resolution flags such as `--import <mod>` or `--require <mod>` arrive as 2-token
 * pairs (for instance under `npx tsx`) and must stay intact as adjacent pairs.
 */

export interface ResolveWorkerExecArgvOptions {
  execArgv?: readonly string[];
  isVitest?: boolean;
}

const ALLOWED_PAIR_FLAGS = new Set([
  "--import",
  "--require",
  "-r",
  "--loader",
  "--experimental-loader",
  "--conditions",
  "-C",
  "--input-type",
  "--redirect-warnings",
  "--diagnostic-dir",
  "--heapsnapshot-signal",
]);

function isAlwaysTwoTokenStrippedFlag(name: string): boolean {
  return name === "-e" || name === "--eval";
}

function isValueTakingStrippedFlag(name: string): boolean {
  return (
    name.startsWith("--max-old-space-size") ||
    name.startsWith("--max-semi-space-size") ||
    name.startsWith("--initial-old-space-size") ||
    name === "--title" ||
    name.startsWith("--title-") ||
    name === "-p" ||
    name === "--print" ||
    name === "--stack-size" ||
    name === "--v8-pool-size" ||
    name === "--icu-data-dir" ||
    name === "--openssl-config" ||
    name === "--tls-cipher-list" ||
    // Node rejects explicit `--disable-proto` in `new Worker(..., { execArgv })` with
    // `ERR_WORKER_INVALID_EXEC_ARGV`, while workers automatically inherit process-level
    // `--disable-proto=delete|throw` from the parent process when omitted from `execArgv`.
    name === "--disable-proto" ||
    name === "--inspect-port" ||
    name === "--debug-port" ||
    name === "--logfile" ||
    name === "--watch-path" ||
    name === "--experimental-sea-config" ||
    name === "--snapshot-blob"
  );
}

function isProcessOnlyStrippedFlag(name: string): boolean {
  return (
    name === "--expose-gc" ||
    name === "--prof" ||
    name.startsWith("--prof-") ||
    name === "--inspect" ||
    name.startsWith("--inspect-") ||
    name === "--debug" ||
    name.startsWith("--debug-") ||
    name === "-c" ||
    name === "--check" ||
    name === "-i" ||
    name === "--interactive" ||
    name === "--v8-options" ||
    name === "--zero-fill-buffers" ||
    name === "--watch" ||
    name === "--watch-preserve-output" ||
    name === "--build-snapshot" ||
    name === "--openssl-legacy-provider" ||
    name === "--openssl-shared-config" ||
    name === "--use-bundled-ca" ||
    name === "--use-openssl-ca" ||
    name === "--force-fips" ||
    name === "--enable-fips"
  );
}

function normalizeLongFlag(rawName: string): string {
  return rawName.startsWith("--") ? "--" + rawName.slice(2).replace(/_/g, "-") : rawName;
}

function extractWorkerSecurityFlags(execArgv: readonly string[]): string[] {
  const sanitized = sanitizeWorkerExecArgv(execArgv);
  const out: string[] = [];
  let i = 0;

  while (i < sanitized.length) {
    const token = sanitized[i];
    const eqIdx = token.indexOf("=");
    const hasInlineValue = eqIdx !== -1;
    const rawName = hasInlineValue ? token.slice(0, eqIdx) : token;
    const normalizedName = normalizeLongFlag(rawName);

    if (ALLOWED_PAIR_FLAGS.has(normalizedName)) {
      i += !hasInlineValue && i + 1 < sanitized.length ? 2 : 1;
      continue;
    }

    if (!hasInlineValue && normalizedName === "--frozen-intrinsics") {
      out.push(token);
    }
    i += 1;
  }

  return out;
}

/**
 * Strips process-only flags that fail or conflict in Node `worker_threads` while preserving
 * worker-allowed flags and 2-token loader/condition pairs intact.
 */
export function sanitizeWorkerExecArgv(execArgv: readonly string[] = process.execArgv): string[] {
  const out: string[] = [];
  let i = 0;

  while (i < execArgv.length) {
    const token = execArgv[i];

    if (token === "--") {
      break;
    }
    if (!token.startsWith("-") || token === "-") {
      i += 1;
      continue;
    }

    // Compact short flags (e.g. `-r./mod.cjs`, `-Ccustom`, `-e1+1`, `-p1+1`).
    if (!token.startsWith("--") && token.length > 2) {
      const short = token.slice(0, 2);
      if (short === "-r" || short === "-C") {
        out.push(token);
      } else if (short === "-e" || short === "-p") {
        i += 1;
        continue;
      } else {
        out.push(token);
      }
      i += 1;
      continue;
    }

    const eqIdx = token.indexOf("=");
    const hasInlineValue = eqIdx !== -1;
    const rawName = hasInlineValue ? token.slice(0, eqIdx) : token;
    const normalizedName = normalizeLongFlag(rawName);

    if (ALLOWED_PAIR_FLAGS.has(normalizedName)) {
      if (hasInlineValue) {
        out.push(token);
        i += 1;
      } else if (i + 1 < execArgv.length) {
        out.push(token, execArgv[i + 1]);
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    if (isAlwaysTwoTokenStrippedFlag(normalizedName)) {
      i += !hasInlineValue && i + 1 < execArgv.length ? 2 : 1;
      continue;
    }

    if (isValueTakingStrippedFlag(normalizedName)) {
      i += !hasInlineValue && i + 1 < execArgv.length && !execArgv[i + 1].startsWith("-") ? 2 : 1;
      continue;
    }

    if (isProcessOnlyStrippedFlag(normalizedName)) {
      i += 1;
      continue;
    }

    out.push(token);
    i += 1;
  }

  return out;
}

/**
 * Resolves safe `execArgv` for a Piscina worker entry file:
 * - bundled `.cjs` workers drop loader flags while preserving worker-allowed security flags (e.g. `--frozen-intrinsics`);
 * - `.ts` workers under Vitest use `["--import", "tsx"]` plus worker-allowed security flags;
 * - otherwise sanitizes `options.execArgv ?? process.execArgv`.
 */
export function resolveWorkerExecArgv(
  workerPath: string,
  options: ResolveWorkerExecArgvOptions = {},
): string[] {
  const source = options.execArgv ?? process.execArgv;
  if (workerPath.toLowerCase().endsWith(".cjs")) {
    return extractWorkerSecurityFlags(source);
  }
  const isVitest = options.isVitest ?? Boolean(process.env.VITEST);
  if (isVitest) {
    return ["--import", "tsx", ...extractWorkerSecurityFlags(source)];
  }
  return sanitizeWorkerExecArgv(source);
}
