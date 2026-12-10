import type { AnalysisPipelineStage, AnalysisStageOutcome } from "../../shared/contracts";

/**
 * What one analysis run knows about itself, and the only place that answers "is this run still current?".
 *
 * The ledger is pure so its rules can be tested without a pipeline. It holds stages that were announced
 * before a result object existed to carry them. Once a stage is written on the result, the result wins.
 *
 * Explicit 4-state lifecycle (`RunLifecycleState`):
 *   - `active`  : normal execution (`hasFailed = false`, `acceptsEvidence = true`)
 *   - `failing` : `core-failed` recorded (`hasFailed = true`); open only for the orchestrator's own
 *                 decorated error-state commit before `stopEvidence()` closes the gate
 *   - `failed`  : `core-failed` + `evidence-stopped` (`hasFailed = true`, `acceptsEvidence = false`)
 *   - `stopped` : `evidence-stopped` without core failure (`hasFailed = false`, `acceptsEvidence = false`)
 */
type StageMap = Partial<Record<AnalysisPipelineStage, AnalysisStageOutcome>>;

export type RunLifecycleState = "active" | "failing" | "failed" | "stopped";

export interface RunLedger {
  stages: StageMap;
  state: RunLifecycleState;
}

export type RunEvent =
  | { type: "stage"; stage: AnalysisPipelineStage; outcome: AnalysisStageOutcome }
  | { type: "core-failed" }
  | { type: "evidence-stopped" };

export const EMPTY_RUN_LEDGER: RunLedger = { stages: {}, state: "active" };

export function applyRunEvent(ledger: RunLedger, event: RunEvent): RunLedger {
  switch (event.type) {
    case "stage":
      return { ...ledger, stages: { ...ledger.stages, [event.stage]: event.outcome } };
    case "core-failed": {
      const stages: StageMap = { ...ledger.stages };
      for (const [stage, outcome] of Object.entries(stages)) {
        if (outcome === "running") stages[stage as AnalysisPipelineStage] = "skipped";
      }
      const nextState: RunLifecycleState =
        ledger.state === "failed" || ledger.state === "stopped" ? "failed" : "failing";
      return { state: nextState, stages: { ...stages, core: "error" } };
    }
    case "evidence-stopped":
      return {
        ...ledger,
        state: ledger.state === "failing" || ledger.state === "failed" ? "failed" : "stopped",
      };
  }
}

export interface PipelineRunIdentity {
  requestId: number;
  signal: AbortSignal;
  getActiveRequestId: () => number;
}

export function createPipelineRun({ requestId, signal, getActiveRequestId }: PipelineRunIdentity) {
  let ledger = EMPTY_RUN_LEDGER;
  const isStale = () => signal.aborted || getActiveRequestId() !== requestId;
  return {
    /** A newer run replaced this one, or it was cancelled. A stale run writes nothing. */
    isStale,
    /** False once `stopEvidence()` closes the gate, or once a newer run / abort makes this run stale. */
    acceptsEvidence: () => (ledger.state === "active" || ledger.state === "failing") && !isStale(),
    hasFailed: () => ledger.state === "failing" || ledger.state === "failed",
    stopEvidence: () => {
      ledger = applyRunEvent(ledger, { type: "evidence-stopped" });
    },
    record: (event: RunEvent) => {
      ledger = applyRunEvent(ledger, event);
    },
    /** The stages to show: everything announced, overlaid by what the result already says. */
    withAnnouncedStages: (resultStages: StageMap | undefined): StageMap => ({ ...ledger.stages, ...resultStages }),
  };
}
