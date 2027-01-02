/**
 * The per-source status of a result. Results carry it twice (`serviceStatus` and
 * `metadata.serviceStatus`), so every reader goes through here and cannot miss a key held only in one.
 *
 * The top level wins on a shared key, matching how `mergeResultPatch` writes them. When nothing needs
 * merging the top-level object is returned as it is, so a hash built from it stays the same.
 */
export function serviceStatusOf(result: any): Record<string, any> | null {
  const top = result?.serviceStatus;
  const nested = result?.metadata?.serviceStatus;
  if (!top) return nested ?? null;
  if (!nested) return top;
  return Object.keys(nested).every(key => key in top) ? top : { ...nested, ...top };
}

/**
 * How one source ended in a run.
 *
 * `timeout` and `error`: the source gave no answer, so nothing is known. `not_found`: it answered, and it
 * holds no record. `unsupported-build`: it was never asked, because the coordinate's build is not served.
 * `stand-in` (gnomAD frequency only): gnomAD did not answer and the local dbNSFP figure was used. That
 * figure is real, but it has no ancestry groups, so it can miss a frequency that is high in one group.
 */
export type ServiceFetchStatus = "ok" | "not_found" | "timeout" | "error" | "unsupported-build" | "stand-in";

/** True when the source gave no answer. No criterion may be read from it, and a later run may succeed. */
export function isUnansweredSource(status: unknown): boolean {
  return status === "timeout" || status === "error";
}

/** The sources whose missing answer changes which ACMG criteria the rule engine can record. */
const CRITERION_SOURCES = ["clinvar", "predictorData", "gnomadFrequency", "gnomadConstraint", "uniprotFeatures"] as const;

/**
 * True when a saved result is missing criterion evidence that a new run could still get, so it is not a
 * finished analysis. The server's row check and the browser's saved copy both ask here.
 *
 * Conservation keeps the scores that did arrive when it runs out of time, and `predictorRecovery.ts`
 * judges those one by one. Here it counts only when nothing arrived at all.
 */
export function hasRetryableSourceFailure(result: any): boolean {
  if (!result) return false;
  const status = serviceStatusOf(result) ?? {};
  return CRITERION_SOURCES.some(source => isUnansweredSource(status[source]))
    // Not a criterion source, but it decides whether the run measured an experimental chain or the
    // predicted model, and the stability engines measure whichever it chose. Unanswered, that choice
    // was made without knowing, so the run is not finished. `stringInteractions` is deliberately NOT
    // here: its partner list is context beside the evidence and changes no reading.
    || isUnansweredSource(status.pdbMapping)
    // An installed GenCC or G2P file that could not be read. The run then used no curated inheritance or
    // loss-of-function mechanism, so a run after the file is repaired can record other criteria.
    || isUnansweredSource(status.curatedSnapshots)
    || status.gnomadFrequency === "stand-in"
    || (isUnansweredSource(status.conservationData) && !result.conservationData)
    || Boolean(result.gnomadFrequency?.candidates?.some((c: { outcome?: string }) => c.outcome === "failed"));
}
