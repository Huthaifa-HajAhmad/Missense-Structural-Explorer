import { createHash } from "node:crypto";
import { LRUCache } from "lru-cache";
import { AMINO_ACID_3_TO_1 } from "../../../src/shared/aminoAcids.ts";
import { CONFIG } from "../../config.ts";
import { defaultCacheRegistry } from "../infra/cache.ts";
import { SIDECAR_BUDGET_HEADER, sidecarFailure } from "../infra/sidecar-budget.ts";

/** How long a caller that holds up a reader waits for one prediction. The model server is told, so it does not start work nobody will read. */
const STABILITY_ORACLE_BUDGET_MS = 60000;

/**
 * How long a background job waits. Nobody is held up by it (FoldX runs for minutes beside it), and the
 * model server needs time: adding hydrogens to a large chain took 21 s on an idle server, and the call
 * also queues behind the ESM-2 passes of the same analysis. This matches the server's own 180 s limit
 * for that step.
 */
export const STABILITY_ORACLE_BACKGROUND_BUDGET_MS = 180000;

export interface StabilityOracleEvalResult {
  ddG: number;
  isStabilizing: boolean;
  contactsAnalyzed: number;
  provenance: string;
}

const AA_SINGLE = ["A", "R", "N", "D", "C", "Q", "E", "G", "H", "I", "L", "K", "M", "F", "P", "S", "T", "W", "Y", "V"];

function normalizeThreeLetterToSingle(three: string): string | null {
  return AMINO_ACID_3_TO_1[three.toUpperCase()] || null;
}

/**
 * What one StabilityOracle call resolved to, told apart at the source.
 *
 * An unreachable sidecar and a live sidecar REJECTING this query (shape, wild-type mismatch, inference
 * failure) are different answers. Collapsed into one, a variant the engine refused carries the same
 * caption as an engine this deployment lacks, and the real message (e.g. "wild-type residue mismatch")
 * is lost.
 */
export type StabilityOracleOutcome =
  | { kind: "value"; result: StabilityOracleEvalResult }
  | { kind: "unavailable"; reason: string }
  | { kind: "error"; message: string };

interface InFlightEntry {
  budgetMs: number;
  deadlineAt: number;
  promise: Promise<StabilityOracleOutcome>;
}

const stabilityOracleCache = new LRUCache<string, StabilityOracleEvalResult>({
  max: 500,
  ttl: 24 * 60 * 60 * 1000,
});
let clearEpoch = 0;
const inFlight = new Map<string, InFlightEntry>();

export function clearStabilityOracleCache(): void {
  clearEpoch += 1;
  stabilityOracleCache.clear();
  inFlight.clear();
}

defaultCacheRegistry.registerCache("stabilityOracleCache", stabilityOracleCache, { ttlDesc: "24h" });
defaultCacheRegistry.onClear(clearStabilityOracleCache);

const MIN_LATE_JOINER_RETRY_BUDGET_MS = 5000;

function cloneOutcome(outcome: StabilityOracleOutcome): StabilityOracleOutcome {
  return outcome.kind === "value" ? { kind: "value", result: { ...outcome.result } } : outcome;
}

function timeoutOutcome(waitMs: number): StabilityOracleOutcome {
  return {
    kind: "error",
    message: `StabilityOracle did not answer within ${waitMs / 1000} s. The model service may be busy. Please run the analysis again.`,
  };
}

function isRetryableBusyOrTimeout(outcome: StabilityOracleOutcome): boolean {
  if (outcome.kind === "value") return false;
  const text = outcome.kind === "error" ? outcome.message : outcome.reason;
  return text.includes("still busy") || text.includes("did not answer within");
}

async function executeSidecarCall(
  payload: Record<string, unknown>,
  sidecarSecret: string,
  effectiveBudgetMs: number
): Promise<StabilityOracleOutcome> {
  try {
    const sidecarRes = await fetch(`${CONFIG.services.sidecarBaseUrl}/predict/stabilityoracle`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Sidecar-Secret": sidecarSecret,
        [SIDECAR_BUDGET_HEADER]: String(effectiveBudgetMs)
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(effectiveBudgetMs)
    });

    if (sidecarRes.ok) {
      const data = await sidecarRes.json() as any;
      if (data && data.status === "success" && typeof data.ddG === "number") {
        return {
          kind: "value",
          result: {
            ddG: data.ddG,
            isStabilizing: !!data.isStabilizing,
            contactsAnalyzed: typeof data.contactsAnalyzed === "number" ? data.contactsAnalyzed : 0,
            provenance: typeof data.provenance === "string" ? data.provenance : "StabilityOracle (PyTorch 3D Graph-Transformer)"
          }
        };
      }
      return {
        kind: "error",
        message: `StabilityOracle sidecar did not return a usable result: ${JSON.stringify(data)?.slice(0, 200) || "empty body"}`
      };
    } else {
      let detail = "";
      try {
        const errJson = await sidecarRes.json();
        detail = errJson?.detail ?? "";
      } catch {}
      console.warn(`[StabilityOracle Warning] Sidecar rejected the request with status: ${sidecarRes.status}${detail ? ` (${typeof detail === "string" ? detail : ""})` : ""}`);
      // Only a 4xx answer is about THIS input, and only that may be called a rejection: the panel tells
      // the reader that retrying will not help. A 5xx is the service failing, even when it explains why.
      const inputRejected = sidecarRes.status >= 400 && sidecarRes.status < 500 && sidecarRes.status !== 401 && sidecarRes.status !== 403 && sidecarRes.status !== 429;
      const text = typeof detail === "string" && detail ? detail : "";
      return {
        kind: "error",
        message: inputRejected && text
          ? `StabilityOracle rejected this query: ${text}`
          : `${sidecarFailure("StabilityOracle", sidecarRes.status).error}${text ? ` (${text})` : ""}`
      };
    }
  } catch (err: any) {
    if (err?.name === "TimeoutError") {
      // No answer in time does not mean the engine is missing here, and the code cannot see why it was slow.
      console.warn(`[StabilityOracle Warning] No answer within ${effectiveBudgetMs / 1000} s.`);
      return timeoutOutcome(effectiveBudgetMs);
    }
    console.warn("[StabilityOracle Warning] Sidecar connection not available. In accordance with No-Heuristics Policy, no synthetic fallbacks are used:", err.message);
    return { kind: "unavailable", reason: err?.message ?? "StabilityOracle sidecar is not reachable" };
  }
}

function launchFlight(
  cacheKey: string,
  payload: Record<string, unknown>,
  sidecarSecret: string,
  effectiveBudgetMs: number,
  callerEpoch: number
): InFlightEntry {
  let flight!: InFlightEntry;
  const promise = executeSidecarCall(payload, sidecarSecret, effectiveBudgetMs)
    .then((outcome) => {
      if (outcome.kind === "value" && Number.isFinite(outcome.result.ddG) && callerEpoch === clearEpoch) {
        stabilityOracleCache.set(cacheKey, { ...outcome.result });
      }
      return outcome;
    })
    .finally(() => {
      if (inFlight.get(cacheKey) === flight) {
        inFlight.delete(cacheKey);
      }
    });
  flight = {
    budgetMs: effectiveBudgetMs,
    deadlineAt: Date.now() + effectiveBudgetMs,
    promise,
  };
  if (callerEpoch === clearEpoch) {
    inFlight.set(cacheKey, flight);
  }
  return flight;
}

async function awaitFlightWithBudget(
  flightPromise: Promise<StabilityOracleOutcome>,
  waitMs: number
): Promise<{ timedOut: true } | { timedOut: false; outcome: StabilityOracleOutcome }> {
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<{ timedOut: true }>((resolve) => {
    timerId = setTimeout(() => resolve({ timedOut: true }), waitMs);
  });
  try {
    return await Promise.race([
      flightPromise.then((outcome) => ({ timedOut: false as const, outcome })),
      timeoutPromise,
    ]);
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
  }
}

export async function runStabilityOracleAnalysisDetailed(
  gene: string,
  variant: string,
  uniprotId: string,
  sequence: string,
  wtPdb?: string | null,
  chain?: string | null,
  budgetMs: number = STABILITY_ORACLE_BUDGET_MS
): Promise<StabilityOracleOutcome> {
  const callerEpoch = clearEpoch;
  const cleanVariant = variant.replace(/^p\./i, "").trim();
  const foldxMatch = cleanVariant.match(/^([a-zA-Z])([a-zA-Z])(\d+)([a-zA-Z])$/);
  let rawWt: string;
  let pos: number;
  let rawMut: string;
  let resolvedChain: string | undefined = chain?.trim() || undefined;

  if (foldxMatch) {
    rawWt = foldxMatch[1];
    if (!resolvedChain) resolvedChain = foldxMatch[2].toUpperCase();
    pos = parseInt(foldxMatch[3], 10);
    rawMut = foldxMatch[4];
  } else {
    const mutMatch = cleanVariant.match(/^([a-zA-Z]{3}|[a-zA-Z])\s*(\d+)\s*([a-zA-Z]{3}|[a-zA-Z])$/) ||
      variant.match(/([a-zA-Z]{3}|[a-zA-Z])\s*(\d+)\s*([a-zA-Z]{3}|[a-zA-Z])/);
    if (!mutMatch) {
      return { kind: "error", message: `Variant code format not recognised by StabilityOracle: '${variant}'` };
    }
    rawWt = mutMatch[1];
    pos = parseInt(mutMatch[2], 10);
    rawMut = mutMatch[3];
  }

  const wtRes = rawWt.length === 3
    ? normalizeThreeLetterToSingle(rawWt)
    : (AA_SINGLE.includes(rawWt.toUpperCase()) ? rawWt.toUpperCase() : null);

  const mutRes = rawMut.length === 3
    ? normalizeThreeLetterToSingle(rawMut)
    : (AA_SINGLE.includes(rawMut.toUpperCase()) ? rawMut.toUpperCase() : null);

  if (!wtRes || !mutRes) {
    return { kind: "error", message: `Amino-acid letters not recognised by StabilityOracle in variant: '${variant}'` };
  }

  const sidecarSecret = process.env.SIDECAR_SECRET || "";
  const payload: Record<string, unknown> = {
    sequence,
    position: pos,
    wt: wtRes,
    mut: mutRes,
    wtPdb: wtPdb || null,
  };
  if (resolvedChain) {
    payload.chain = resolvedChain;
  }

  if (!wtPdb) {
    return cloneOutcome(await executeSidecarCall(payload, sidecarSecret, budgetMs));
  }

  const chainKey = resolvedChain ? resolvedChain.toUpperCase() : "";
  const pdbSha = createHash("sha256").update(wtPdb).digest("hex");
  const cacheKey = `${pdbSha}:${chainKey}:${pos}:${wtRes}>${mutRes}`;

  const hit = stabilityOracleCache.get(cacheKey);
  if (hit !== undefined) {
    return { kind: "value", result: { ...hit } };
  }

  const callerDeadlineAt = Date.now() + budgetMs;
  const existing = inFlight.get(cacheKey);
  if (existing && existing.budgetMs >= budgetMs) {
    const raced = await awaitFlightWithBudget(existing.promise, budgetMs);
    if (raced.timedOut) {
      return timeoutOutcome(budgetMs);
    }
    if (isRetryableBusyOrTimeout(raced.outcome)) {
      const remainingMs = callerDeadlineAt - Date.now();
      if (remainingMs >= MIN_LATE_JOINER_RETRY_BUDGET_MS) {
        const cachedAfterWait = stabilityOracleCache.get(cacheKey);
        if (cachedAfterWait !== undefined) {
          return { kind: "value", result: { ...cachedAfterWait } };
        }
        const activeAfterWait = inFlight.get(cacheKey);
        if (activeAfterWait && activeAfterWait.budgetMs >= remainingMs) {
          const retryRaced = await awaitFlightWithBudget(activeAfterWait.promise, remainingMs);
          return retryRaced.timedOut ? timeoutOutcome(remainingMs) : cloneOutcome(retryRaced.outcome);
        }
        const retryFlight = launchFlight(cacheKey, payload, sidecarSecret, remainingMs, callerEpoch);
        return cloneOutcome(await retryFlight.promise);
      }
    }
    return cloneOutcome(raced.outcome);
  }

  const flight = launchFlight(cacheKey, payload, sidecarSecret, budgetMs, callerEpoch);
  return cloneOutcome(await flight.promise);
}
