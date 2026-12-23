/**
 * Re-run requests the reader has made, so the server is told not to answer with an older saved analysis.
 *
 * The request carries an AGE (ms since the reader asked), not a clock time, so a computer with a wrong
 * clock still works. A run sends several requests: the first makes the server ask its sources again, and
 * the later ones accept the row that the first one saved.
 */
const RERUN_WINDOW_MS = 10 * 60 * 1000;
const requestedAt = new Map<string, number>();

const keyOf = (gene: string, variant: string) => `${gene} ${variant}`.trim().toUpperCase();

export function noteRerun(gene: string, variant: string, now = Date.now()): void {
  requestedAt.set(keyOf(gene, variant), now);
}

/** The request fields for this variant: the age limit after a recent re-run request, otherwise nothing. */
export function rerunFields(gene: string, variant: string, now = Date.now()): { maxEvidenceAgeMs?: number } {
  const at = requestedAt.get(keyOf(gene, variant));
  if (at === undefined) return {};
  if (now - at > RERUN_WINDOW_MS) {
    requestedAt.delete(keyOf(gene, variant));
    return {};
  }
  return { maxEvidenceAgeMs: Math.max(0, now - at) };
}
