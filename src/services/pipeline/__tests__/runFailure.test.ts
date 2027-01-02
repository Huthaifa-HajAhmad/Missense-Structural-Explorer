import { describe, expect, it, vi } from "vitest";
import { guideRunFailure } from "../runFailure";
import { requestNumberingProof } from "../numberingIntake";
import { createBiophysicalErrorAnalysisState, createTopLevelErrorAnalysisState } from "../pipelineStateFactory";
import { getWorkflowStageStatus } from "../../../shared/workflowStatus";

const params = { gene: "KIF1A", variant: "p.Ser252Asn", uniprotId: "Q12756", residueIndex: 252 } as any;
const sourceFailure = { source: "UniProt", step: "numbering", subject: "p.Ser252Asn", cause: "timeout", elapsedMs: 8001 };
const noAnswer = Object.assign(new Error("UniProt did not answer in time."), { status: 503, code: "SOURCE_NO_ANSWER", details: { sourceFailure } });
const conflict = Object.assign(new Error("Numbering not verified for KIF1A p.Ser252Asn: two readings."), { status: 422, code: "UNVERIFIED_RESIDUE_NUMBERING" });

describe("guideRunFailure", () => {
  it("names the source that did not answer and offers a retry", () => {
    expect(guideRunFailure(noAnswer)).toMatchObject({ title: "UniProt did not answer in time", canRetry: true });
  });

  it("does not offer a retry for a numbering conflict, which would be refused again", () => {
    expect(guideRunFailure(conflict)).toMatchObject({ title: "Residue numbering not verified", message: conflict.message, canRetry: false });
  });

  it("does not trust a failure record it cannot read", () => {
    const odd = Object.assign(new Error("odd"), { status: 503, details: { sourceFailure: { source: "UniProt", cause: "sleepy" } } });
    expect(guideRunFailure(odd)).toBeNull();
  });
});

describe("a run that stops before the analysis", () => {
  const stage = (view: string, result: any) => getWorkflowStageStatus({ view, result } as any).desc;

  it("is stopped by a source failure, because the analysis would stop for the same reason", async () => {
    const client = { getNumberingProof: vi.fn().mockRejectedValue(noAnswer) };
    await expect(requestNumberingProof(client, params, new AbortController().signal)).rejects.toBe(noAnswer);
  });

  it("marks every stage as not started, and says why", () => {
    const state = createTopLevelErrorAnalysisState(noAnswer.message, params, { runFailure: guideRunFailure(noAnswer)! }, false) as any;

    for (const view of ["evidence", "structure", "energetics", "landscape", "insights", "report"]) {
      expect(stage(view, state.result)).toBe("Not started · UniProt did not answer in time");
    }
    expect(state.error).toMatch(/^UniProt did not answer in time\. /);
  });

  it("does not claim that a stage was not started once the analysis was requested", () => {
    const state = createBiophysicalErrorAnalysisState(noAnswer.message, params, { runFailure: guideRunFailure(noAnswer)! }) as any;

    expect(stage("structure", state.result)).not.toContain("Not started");
    expect(state.error).toMatch(/^UniProt did not answer in time\. /);
    expect(state.result.metadata.runFailure.canRetry).toBe(true);
  });
});
