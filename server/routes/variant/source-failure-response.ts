/**
 * source-failure-response.ts — the HTTP answer for a request stopped because an outside source did not answer.
 *
 * 503 means "ask again". A record the source does not hold is the reader's input to correct (422), and an
 * error in this app's own code is a 500. The cause travels in `details.sourceFailure`, which the browser
 * turns into its banner.
 */
import type { Response } from "express";
import { REFUSAL_CODES } from "../../../src/shared/contracts.ts";
import { guideSourceFailure, type SourceFailure } from "../../../src/shared/sourceFailure.ts";
import { sendError } from "../../utils.ts";

/** Longer than `MAX_IN_REQUEST_RETRY_AFTER_MS`, so the browser shows the answer instead of repeating the request. */
const DEFAULT_RETRY_AFTER_SECONDS = 5;

const STATUS: Partial<Record<SourceFailure["cause"], number>> = { "no-record": 422, internal: 500 };

export function sendSourceFailure(res: Response, failure: SourceFailure): void {
  const { title, message } = guideSourceFailure(failure);
  const status = STATUS[failure.cause] ?? 503;
  if (status === 503) {
    res.setHeader("Retry-After", String(Math.max(DEFAULT_RETRY_AFTER_SECONDS, failure.retryAfterSeconds ?? 0)));
  }
  sendError(res, status, REFUSAL_CODES.sourceNoAnswer, `${title}. ${message}`, { sourceFailure: failure });
}
