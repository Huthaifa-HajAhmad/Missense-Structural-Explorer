/**
 * source-failure.ts — the one place that decides why an outside source gave no usable answer.
 *
 * `askSource` runs a question, with a time limit when the caller has one, and returns either the answer or
 * a `SourceFailure` that says which source, which step and which cause. It logs every failure, so an
 * outage is visible in the server log. The reader's wording is in `src/shared/sourceFailure.ts`.
 */
import type { SourceFailure } from "../../../src/shared/sourceFailure.ts";
import { isEgressWaitExceeded } from "./egress-governor.ts";
import { isCircuitOpen } from "./http-client.ts";
import { isProviderRateLimited } from "./provider-pause.ts";

/** The source replied, but not with an answer. `statusCode` is absent when the HTTP status was a success. */
export class SourceAnswerError extends Error {
  readonly statusCode?: number;
  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = "SourceAnswerError";
    this.statusCode = statusCode;
  }
}

export interface SourceQuestion extends Pick<SourceFailure, "source" | "step" | "subject"> {
  /** Stop waiting after this long. Omit it when the question already limits itself. */
  budgetMs?: number;
}

export type SourceAnswer<T> = { ok: true; value: T } | { ok: false; failure: SourceFailure };

type Diagnosis = Pick<SourceFailure, "cause" | "httpStatus" | "retryAfterSeconds">;

function diagnoseStatus(status: number, step: SourceFailure["step"]): Diagnosis {
  if (status === 429) return { cause: "rate-limited", httpStatus: status };
  // The numbering check asks about an accession whose sequence was already read, so the record exists.
  if (step !== "numbering" && (status === 400 || status === 404)) return { cause: "no-record", httpStatus: status };
  return { cause: "server-error", httpStatus: status };
}

function diagnose(error: unknown, step: SourceFailure["step"]): Diagnosis {
  if (isProviderRateLimited(error)) return { cause: "rate-limited", retryAfterSeconds: error.retryAfterSec };
  if (isEgressWaitExceeded(error)) return { cause: "rate-limited" };
  if (isCircuitOpen(error)) return { cause: "unreachable" };

  const { name, statusCode, cause } = (error ?? {}) as { name?: string; statusCode?: unknown; cause?: { code?: unknown } };
  if (name === "TimeoutError") return { cause: "timeout" };
  if (typeof statusCode === "number" && statusCode >= 400) return diagnoseStatus(statusCode, step);
  if (error instanceof SourceAnswerError || error instanceof SyntaxError) return { cause: "unusable-answer" };
  // `fetchWithRetry` puts a status on every error it throws, and a success status means that no HTTP error
  // arrived: the connection itself failed. Node gives a connection lost during the reply a `cause.code`.
  if (typeof statusCode === "number" || cause?.code !== undefined) return { cause: "unreachable" };
  return { cause: "internal" };
}

export async function askSource<T>(question: SourceQuestion, ask: () => Promise<T>): Promise<SourceAnswer<T>> {
  const { budgetMs, ...asked } = question;
  const startedAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = budgetMs === undefined ? [] : [new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new DOMException(`no answer within ${budgetMs} ms`, "TimeoutError")), budgetMs);
  })];
  try {
    return { ok: true, value: await Promise.race([ask(), ...limit]) };
  } catch (error) {
    const failure: SourceFailure = { ...asked, ...diagnose(error, asked.step), elapsedMs: Date.now() - startedAt };
    console.warn(
      `[SourceFailure] ${failure.source} (${failure.step}, ${failure.subject}): ${failure.cause} after ${failure.elapsedMs} ms. ` +
        String((error as Error)?.message ?? error)
    );
    return { ok: false, failure };
  } finally {
    clearTimeout(timer);
  }
}
