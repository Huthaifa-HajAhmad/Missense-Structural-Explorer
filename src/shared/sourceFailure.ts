/**
 * sourceFailure.ts — why an outside source gave no usable answer, and what the reader should do about it.
 *
 * The server decides the cause once (`server/services/infra/source-failure.ts`) and sends this record in
 * the error's `details.sourceFailure`. Both sides take their wording from `guideSourceFailure`, so the
 * API message and the banner cannot disagree.
 */
import { z } from "zod";

/**
 * `no-record`: the source answered, and holds nothing for this request (HTTP 400 or 404).
 * `unusable-answer`: it answered with something that is not an answer, such as an empty body.
 * `internal`: the error came from this app's own code, so the source must not be blamed.
 */
const sourceFailureCauseSchema = z.enum([
  "timeout", "unreachable", "server-error", "rate-limited", "unusable-answer", "no-record", "internal",
]);

export const sourceFailureSchema = z.object({
  /** The source's name as the reader knows it. */
  source: z.string().max(60),
  /** What the source was asked for. */
  step: z.enum(["gene-lookup", "sequence", "numbering"]),
  /** The gene, accession or variant the question was about. */
  subject: z.string().max(200),
  cause: sourceFailureCauseSchema,
  elapsedMs: z.number(),
  httpStatus: z.number().optional(),
  retryAfterSeconds: z.number().optional(),
});
export type SourceFailure = z.infer<typeof sourceFailureSchema>;

/** What the reader sees when a run stops. */
export interface RunFailureGuide {
  title: string;
  message: string;
  /** True when running the same query again can succeed. */
  canRetry: boolean;
}

/** The guide as kept with the stopped run. */
export interface RunFailure extends RunFailureGuide {
  /** False when the run stopped before the analysis was requested, so no stage has started. */
  analysisStarted: boolean;
  /** The texts an unedited form can hold for this run: as submitted, and as the run rewrote it. */
  formNotations: string[];
}

const TITLES: Record<SourceFailure["cause"], (failure: SourceFailure) => string> = {
  timeout: ({ source }) => `${source} did not answer in time`,
  unreachable: ({ source }) => `${source} could not be reached`,
  "server-error": ({ source, httpStatus }) => `${source} reported an error${httpStatus ? ` (HTTP ${httpStatus})` : ""}`,
  "rate-limited": ({ source }) => `${source} is limiting requests`,
  "unusable-answer": ({ source }) => `${source} sent an incomplete answer`,
  "no-record": ({ source, subject }) => `${source} has no record for ${subject}`,
  internal: () => "An error inside this app stopped the check",
};

const CONSEQUENCES: Record<SourceFailure["step"], (subject: string) => string> = {
  "gene-lookup": subject => `The protein for ${subject} could not be looked up, so the analysis was not run.`,
  sequence: subject => `The protein sequence of ${subject} could not be read, so the analysis was not run.`,
  numbering: subject => `The app could not confirm which residue ${subject} names, so the analysis was not run.`,
};

function adviceFor({ cause, retryAfterSeconds }: SourceFailure): string {
  if (cause === "no-record") return "Check the gene symbol or UniProt accession.";
  if (cause === "internal") return "This is not a problem with your variant. Try again, and report it if it happens again.";
  const when = cause === "timeout" ? "now" : retryAfterSeconds ? `in ${retryAfterSeconds} seconds` : "in a few minutes";
  return `This is not a problem with your variant. Try again ${when}.`;
}

export function guideSourceFailure(failure: SourceFailure): RunFailureGuide {
  return {
    title: TITLES[failure.cause](failure),
    message: `${CONSEQUENCES[failure.step](failure.subject)} ${adviceFor(failure)}`,
    canRetry: failure.cause !== "no-record",
  };
}
