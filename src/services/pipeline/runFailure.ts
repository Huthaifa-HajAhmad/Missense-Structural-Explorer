/**
 * runFailure.ts — what to tell the reader when a run stops, read from the error that stopped it.
 *
 * Null means nothing is known about the cause, and the plain error text is shown instead.
 */
import { REFUSAL_CODES } from "../../shared/contracts";
import { guideSourceFailure, sourceFailureSchema, type RunFailureGuide, type SourceFailure } from "../../shared/sourceFailure";

interface ServerError {
  code?: unknown;
  message?: unknown;
  details?: { sourceFailure?: unknown } | null;
}

export function sourceFailureOf(error: unknown): SourceFailure | null {
  return sourceFailureSchema.safeParse((error as ServerError | null)?.details?.sourceFailure).data ?? null;
}

export function guideRunFailure(error: unknown): RunFailureGuide | null {
  const sourceFailure = sourceFailureOf(error);
  if (sourceFailure) return guideSourceFailure(sourceFailure);

  const { code, message } = (error ?? {}) as ServerError;
  if (code === "NUMBERING_CHECK_FAILED") {
    return { title: "Residue check interrupted", message: String(message), canRetry: true };
  }
  if (code !== REFUSAL_CODES.unverifiedResidueNumbering) return null;
  return { title: "Residue numbering not verified", message: String(message), canRetry: false };
}
