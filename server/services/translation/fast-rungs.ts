/**
 * fast-rungs.ts — what is particular to the two GRCh38 SNV rungs that answer without Ensembl VEP
 * (`local-dbnsfp`, `protvar`): the switches, what their answers lack, the time limit on them, and
 * the later VEP lookup that fills the gap.
 */
import type { MissingAnnotation } from "../../../src/shared/contracts.ts";
import { EGRESS_SYSTEM_OWNER, runWithEgressOwner } from "../infra/egress-context.ts";
import { isHostAvailable } from "../infra/http-client.ts";
import type { TranslationProvider } from "./types.ts";

/** An `on` / `off` switch from the environment; unset means on, except under tests. */
function switchedOn(value: string | undefined): boolean {
  const flag = value?.trim().toLowerCase();
  if (flag === "off" || flag === "false" || flag === "0") return false;
  if (flag === "on" || flag === "true" || flag === "1") return true;
  return process.env.NODE_ENV !== "test" && !process.env.VITEST;
}

/** `COORDINATE_LOCAL_LADDER`: whether the fast rungs run ahead of `ensembl-vep -> variant-validator`. */
export function coordinateLocalLadderEnabled(): boolean {
  return switchedOn(process.env.COORDINATE_LOCAL_LADDER);
}

/** `COORDINATE_FAST_VEP_BACKFILL`: whether a fast-rung answer is completed from VEP afterwards. */
export function fastVepBackfillEnabled(): boolean {
  return switchedOn(process.env.COORDINATE_FAST_VEP_BACKFILL);
}

export function isFastRungProvider(provider: TranslationProvider): boolean {
  return provider === "local-dbnsfp" || provider === "protvar";
}

/** A fast rung reports no cDNA name, and only `missense_variant`: VEP's splice-region terms are absent. */
export function missingAnnotationsOf(provider: TranslationProvider): MissingAnnotation[] | undefined {
  return isFastRungProvider(provider) ? ["hgvsc", "splice_consequence"] : undefined;
}

/**
 * Stops waiting for `work` when `signal` aborts. The work itself is not cancelled here: a UniProt
 * lookup it is waiting on is shared with other requests and finishes for them.
 */
export function abandonOnAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason as Error);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** Background lookups at once, so they do not crowd out the VEP calls people are waiting on. */
const MAX_BACKFILLS = 2;
const runningBackfills = new Set<string>();

/**
 * Runs `job` with nobody waiting for it. It is dropped, not queued, when switched off, when the
 * host's circuit breaker is open, or when enough lookups are running: the fast answer is correct
 * without it. The egress governor (which shares each provider between users) serves it last.
 */
export function scheduleVepBackfill(key: string, host: string, job: () => Promise<void>): void {
  if (!fastVepBackfillEnabled() || !isHostAvailable(host)) return;
  if (runningBackfills.has(key) || runningBackfills.size >= MAX_BACKFILLS) return;
  runningBackfills.add(key);
  void runWithEgressOwner(EGRESS_SYSTEM_OWNER, job)
    // The message can quote the variant, so only the failure's kind is logged.
    .catch((err: any) => console.warn(`[Coord Translator] Background VEP lookup failed (${err?.kind ?? "error"}).`))
    .finally(() => runningBackfills.delete(key));
}
