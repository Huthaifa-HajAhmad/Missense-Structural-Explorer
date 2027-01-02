import { type RoutingRecord, serverRecordAfter, parseRoutingRecord } from "../../../../src/shared/jobPlacement.ts";
import { resolveFoldxReadiness, type FoldxReadiness } from "../../stability/foldx/readiness.ts";
import type { AgentClaimOutcome } from "./types.ts";
import { foldxUnavailableReasonOf, COMPANION_ONLY_COST_MS } from "./constants.ts";
import { foldxRecoveryGraceMs } from "../admission.ts";
import { QueueSnapshots } from "./snapshots.ts";

/** Taking a job back from a paired computer: ending its claim, holding the job for it, or giving it to the server. */
export abstract class QueueHandback extends QueueSnapshots {
  protected setRouting(jobId: string, record: RoutingRecord): void {
    this.db.prepare("UPDATE biophysical_jobs SET routing = ? WHERE id = ?").run(JSON.stringify(record), jobId);
  }

  /**
   * The record for a job that is now `host`'s, a computer. The name and the run-time prediction in `before`
   * are kept only when it describes the same computer: a prediction made for another machine says nothing here.
   */
  protected recordForComputer(
    host: `agent:${string}`,
    name: string | null,
    before: RoutingRecord | null,
    note: RoutingRecord["note"],
    now: number,
  ): RoutingRecord {
    const same = before?.host === host ? before : null;
    return {
      host, computerName: name ?? same?.computerName ?? null,
      expectedMs: same?.expectedMs ?? null, basis: same?.basis ?? null, samples: same?.samples ?? null,
      reasons: [], decidedAt: now, note,
    };
  }

  protected serverHandbackRecord(
    type: "foldx" | "p2rank" | string,
    note: "released" | "handed_back",
    now: number,
  ): RoutingRecord {
    if (type === "foldx") {
      const readiness = resolveFoldxReadiness({ now });
      if (!readiness.ready) {
        const reason = readiness.buildExpired
          ? "FoldX on the shared server has expired, so the shared server will run the companion energetics engines only."
          : "FoldX is not available on the shared server right now, so the shared server will run the companion energetics engines only.";
        return serverRecordAfter(note, now, [reason]);
      }
    }
    return serverRecordAfter(note, now);
  }

  protected endClaim(jobId: string, agentId: string, outcome: AgentClaimOutcome, now: number): void {
    try {
      this.db.prepare(`
        UPDATE agent_claims SET ended_at = ?, outcome = ?
        WHERE job_id = ? AND agent_id = ? AND outcome IS NULL
      `).run(now, outcome, jobId, agentId);
    } catch (err: any) {
      console.warn(`[Queue] Could not record the end of ${agentId}'s claim on ${jobId}:`, err?.message ?? err);
    }
  }

  /**
   * A job handed back has not been repaired or modelled on its new host yet, and its FoldX will run
   * again, so the previous attempt's "FoldX finished" mark (`foldxUpdate`, R9) goes with its phase.
   */
  protected clearAttemptMarks(jobId: string): void {
    try {
      this.db.prepare(`
        UPDATE biophysical_jobs
        SET data = json_remove(data, '$.phase', '$.phaseAt', '$.foldxUpdate')
        WHERE id = ? AND json_valid(data)
      `).run(jobId);
    } catch { /* an unparseable record keeps its data; the job is still handed back */ }
  }

  /**
   * Records why a job is now the server's. When the server cannot run FoldX, the job is also marked to run
   * the companion engines only, so no FoldX size limit applies to it and its short run time is shown.
   */
  protected recordServerHandback(jobId: string, type: string, note: "released" | "handed_back", now: number): void {
    this.setRouting(jobId, this.serverHandbackRecord(type, note, now));
    if (type !== "foldx") return;
    const readiness = resolveFoldxReadiness({ now });
    if (!readiness.ready) this.markCompanionOnly(jobId, readiness);
  }

  /** The server will run this FoldX job without FoldX, which it cannot run now (`readiness` says why). */
  protected markCompanionOnly(jobId: string, readiness: FoldxReadiness): void {
    this.db.prepare(`
      UPDATE biophysical_jobs
      SET data = json_set(data, '$.companionOnly', json('true'), '$.foldxUnavailableReason', ?), cost_estimate_ms = ?
      WHERE id = ? AND json_valid(data)
    `).run(foldxUnavailableReasonOf(readiness), COMPANION_ONLY_COST_MS, jobId);
  }

  /**
   * Holds a FoldX job that a computer lost, or cannot take just now, for a computer to claim again instead
   * of giving it to the server, which cannot run FoldX (doc/STATE_MACHINES.md §3). False, changing
   * nothing, when the server can run FoldX, the wait is turned off or the job must run on the server.
   *
   * `outcome` ends the computer's open claim on a job it was running. Both are written together: the held
   * job can be claimed again at once, and ending the claim later could close that new one (rule R7).
   */
  protected holdForComputer(jobId: string, agentId: string, now: number, outcome?: AgentClaimOutcome): boolean {
    const graceMs = foldxRecoveryGraceMs();
    const row = this.db.prepare(`SELECT type, placement_pref, routing,
        json_extract(CASE WHEN json_valid(data) THEN data END, '$.companionOnly') AS companionOnly
        FROM biophysical_jobs WHERE id = ?`).get(jobId) as any;
    if (!row || row.type !== "foldx" || graceMs === 0 || row.placement_pref === "server_only" || row.companionOnly) return false;
    if (resolveFoldxReadiness({ now }).ready) return false;
    const claimant = `agent:${agentId}` as const;
    const record = this.recordForComputer(claimant, null, parseRoutingRecord(row.routing), "awaiting_computer", now);
    const hold = [now, now + graceMs, agentId, JSON.stringify(record), jobId, claimant] as const;
    return this.inTransaction(() => {
      // Placed on the computer and waiting: only the hold is written. Running on it: the job also goes back to `queued`.
      const waiting = this.db.prepare(`
        UPDATE biophysical_jobs SET placement = NULL, requeued_at = ?, agent_retry_until = ?, agent_retry_for = ?, routing = ?
        WHERE id = ? AND status = 'queued' AND placement = ?
      `).run(...hold);
      if (Number(waiting.changes ?? 0) === 1) return true;
      const running = this.db.prepare(`
        UPDATE biophysical_jobs
        SET status = 'queued', started_at = NULL, claimed_by = NULL, lease_expires_at = NULL, placement = NULL,
            requeued_at = ?, agent_retry_until = ?, agent_retry_for = ?, routing = ?
        WHERE id = ? AND status = 'running' AND claimed_by = ?
      `).run(...hold);
      if (Number(running.changes ?? 0) === 0) return false;
      if (outcome) {
        this.clearAttemptMarks(jobId);
        this.endClaim(jobId, agentId, outcome, now);
      }
      return true;
    });
  }

  /**
   * Gives a job running on a computer to the server, and ends the computer's claim with `outcome`, in one
   * transaction. False, changing nothing, when the job is no longer running there.
   */
  protected handRunningJobToServer(jobId: string, type: string, agentId: string, outcome: AgentClaimOutcome, now: number): boolean {
    return this.inTransaction(() => {
      const r = this.db.prepare(`
        UPDATE biophysical_jobs
        SET status = 'queued', started_at = NULL, claimed_by = NULL, lease_expires_at = NULL, placement = 'server', requeued_at = ?
        WHERE id = ? AND status = 'running' AND claimed_by = ?
      `).run(now, jobId, `agent:${agentId}`);
      if (Number(r.changes ?? 0) === 0) return false;
      this.clearAttemptMarks(jobId);
      this.recordServerHandback(jobId, type, "handed_back", now);
      this.endClaim(jobId, agentId, outcome, now);
      return true;
    });
  }

  /** Gives held jobs whose wait is over (or whose computer has disconnected, `agentId`) to the server. */
  protected expireAgentGrace(now = Date.now(), agentId: string | null = null): number {
    const rows = this.db.prepare(`
      SELECT id, type, agent_retry_for AS agentId FROM biophysical_jobs
      WHERE status = 'queued' AND agent_retry_until IS NOT NULL AND (agent_retry_until <= ? OR agent_retry_for = ?)
    `).all(now, agentId) as any[];
    for (const row of rows) {
      this.inTransaction(() => {
        const r = this.db.prepare(`
          UPDATE biophysical_jobs SET placement = 'server', requeued_at = ?, agent_retry_until = NULL, agent_retry_for = NULL
          WHERE id = ? AND status = 'queued' AND agent_retry_until IS NOT NULL
        `).run(now, row.id);
        if (Number(r.changes ?? 0) === 0) return;
        // A job the computer never started was released; one it had started was handed back.
        const started = this.db.prepare("SELECT 1 FROM agent_claims WHERE job_id = ? AND agent_id = ?").get(row.id, row.agentId);
        this.recordServerHandback(row.id, row.type, started ? "handed_back" : "released", now);
      });
    }
    return rows.length;
  }

  /** A computer that disconnected on purpose will not come back: its held jobs go to the server now. */
  endAgentGrace(agentId: string, now = Date.now()): void {
    if (this.expireAgentGrace(now, agentId) > 0) this.scheduleNext();
  }
}
