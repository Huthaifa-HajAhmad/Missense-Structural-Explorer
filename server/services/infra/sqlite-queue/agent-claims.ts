import type { AgentClaimedJob, AgentHostStamp, AgentClaimOutcome } from "./types.ts";
import { parseRoutingRecord } from "../../../../src/shared/jobPlacement.ts";
import { STRIP_INPUT_DATA_SQL, RECOVERABLE_AGENT_ERRORS } from "./constants.ts";
import { hasOnlineFoldxAgent } from "../agent-registry.ts";
import { getUserById } from "../../../auth/store.ts";
import type { classifyJobFailure } from "../failure-class.ts";
import { stmtFor } from "../sqlite-statements.ts";
import { QueueCancellation } from "./cancellation.ts";

function candidateScanSql(arity: number): string {
  const placeholders = Array.from({ length: arity }, () => "?").join(", ");
  return `
    SELECT id, type, owner_id, residues, repaired,
      json_valid(data) AS data_valid,
      EXISTS (SELECT 1 FROM job_watchers w WHERE w.job_id = biophysical_jobs.id AND w.user_id != ?) AS others_watching
    FROM biophysical_jobs
    WHERE status = 'queued' AND owner_id = ? AND type IN (${placeholders})
      AND (placement IS NULL OR placement = ?)
    ORDER BY (placement IS ?) DESC, priority DESC, created_at ASC, rowid ASC
    LIMIT 25
  `;
}

const CANDIDATE_SCAN_1_SQL = candidateScanSql(1);
const CANDIDATE_SCAN_2_SQL = candidateScanSql(2);

const POINT_PAYLOAD_SQL = `
  SELECT data,
    EXISTS (SELECT 1 FROM job_watchers w WHERE w.job_id = biophysical_jobs.id AND w.user_id != ?) AS others_watching
  FROM biophysical_jobs
  WHERE id = ? AND status = 'queued'
`;

const FAIL_CORRUPT_PAYLOAD_SQL = `
  UPDATE biophysical_jobs SET status = 'failed', error = ?, completed_at = ?, data = ${STRIP_INPUT_DATA_SQL}
  WHERE id = ? AND status = 'queued'
`;

const CLAIM_JOB_SQL = `
  UPDATE biophysical_jobs SET status = 'running', started_at = ?, claimed_by = ?, lease_expires_at = ?,
    agent_retry_until = NULL, agent_retry_for = NULL
  WHERE id = ? AND status = 'queued'
`;

const CLEAR_COMPANION_ONLY_SQL = `
  UPDATE biophysical_jobs SET data = json_remove(data, '$.companionOnly', '$.foldxUnavailableReason') WHERE id = ? AND json_valid(data)
`;

const INSERT_AGENT_CLAIM_SQL = "INSERT OR REPLACE INTO agent_claims (job_id, agent_id, claimed_at) VALUES (?, ?, ?)";

const ROUTING_BEFORE_CLAIM_SQL = "SELECT placement, routing, agent_retry_until FROM biophysical_jobs WHERE id = ?";

/** Paired computers claiming, renewing, finishing and returning jobs. */
export abstract class QueueAgentClaims extends QueueCancellation {
  // ── Paired computers (WP-F) ─────────────────────────────────────────────────────────────────────────
  //
  // An agent claims only its OWNER's queued jobs that are not placed elsewhere, under a lease it renews by
  // heartbeat. Every write below is guarded by `claimed_by`, so a computer whose lease was lost (reaped,
  // cancelled, handed back) can never write over what happened since: its late result is a 409.

  /**
   * Hand `agentId` the first of its owner's queued jobs that `accept` (the engine's hard filters for
   * this computer) allows, or null. Atomic: two computers racing for one job get it once.
   */
  claimForAgent(
    agent: { agentId: string; userId: string; name?: string | null },
    types: readonly ("foldx" | "p2rank")[],
    accept: (row: { id: string; type: "foldx" | "p2rank"; residues: number | null; repaired: boolean | null; othersWatching: boolean }) => boolean,
    leaseMs: number,
    now = Date.now(),
  ): AgentClaimedJob | null {
    if (this.isShutdown || this.processingPaused || types.length === 0) return null;
    const claimant = `agent:${agent.agentId}` as const;
    this.expireAgentGrace(now);
    const distinctTypes =
      types.length === 1
        ? types
        : types.length === 2 && types[0] !== types[1]
          ? types
          : Array.from(new Set(types));
    const scanSql =
      distinctTypes.length === 1
        ? CANDIDATE_SCAN_1_SQL
        : distinctTypes.length === 2
          ? CANDIDATE_SCAN_2_SQL
          : candidateScanSql(distinctTypes.length);
    const scanStmt = stmtFor(this.db, scanSql);
    for (let sweep = 0; sweep < 4; sweep++) {
      const candidates = scanStmt.all(
        agent.userId,
        agent.userId,
        ...distinctTypes,
        claimant,
        claimant,
      ) as any[];
      let corruptFailedInBatch = 0;
      for (const row of candidates) {
        if (!row.data_valid) {
          console.error(`[Queue] Corrupt JSON payload for queued job ${row.id}: invalid JSON`);
          const failed = stmtFor(this.db, FAIL_CORRUPT_PAYLOAD_SQL).run("Corrupt job payload JSON", now, row.id);
          if (Number(failed.changes ?? 0) > 0) {
            this.recordEnding(row.id, "failed", "corrupt-payload");
          }
          corruptFailedInBatch++;
          continue;
        }
        const repaired = row.repaired == null ? null : row.repaired === 1;
        const othersWatching = Boolean(row.others_watching);
        if (!accept({ id: row.id, type: row.type, residues: row.residues ?? null, repaired, othersWatching })) continue;
        const payloadRow = stmtFor(this.db, POINT_PAYLOAD_SQL).get(agent.userId, row.id) as any;
        if (!payloadRow) continue;
        const latestOthersWatching = Boolean(payloadRow.others_watching);
        if (
          latestOthersWatching !== othersWatching &&
          !accept({ id: row.id, type: row.type, residues: row.residues ?? null, repaired, othersWatching: latestOthersWatching })
        ) {
          continue;
        }
        let data: any;
        try {
          data = JSON.parse(payloadRow.data);
        } catch (parseErr: any) {
          console.error(`[Queue] Corrupt JSON payload for queued job ${row.id}:`, parseErr?.message ?? parseErr);
          const failed = stmtFor(this.db, FAIL_CORRUPT_PAYLOAD_SQL).run("Corrupt job payload JSON", now, row.id);
          if (Number(failed.changes ?? 0) > 0) {
            this.recordEnding(row.id, "failed", "corrupt-payload");
          }
          corruptFailedInBatch++;
          continue;
        }
        const leaseExpiresAt = now + leaseMs;
        if (!this.takeForComputer(row.id, agent, data, leaseExpiresAt, now)) continue;
        return { id: row.id, type: row.type, data, ownerId: row.owner_id, residues: row.residues ?? null, repaired, leaseExpiresAt };
      }
      if (corruptFailedInBatch === 0 || candidates.length < 25) break;
    }
    return null;
  }

  /**
   * Writes one claim: the row, its open claim and the record of where it runs, together, so a cancel from the
   * other process during a deploy cannot fail the row in between and leave the claim open (rule R7). False when
   * the server or another computer took the job first.
   */
  private takeForComputer(jobId: string, agent: { agentId: string; name?: string | null }, data: any, leaseExpiresAt: number, now: number): boolean {
    const claimant = `agent:${agent.agentId}` as const;
    return this.inTransaction(() => {
      // Read before the claim, which ends the job's wait for an interrupted computer.
      const before = stmtFor(this.db, ROUTING_BEFORE_CLAIM_SQL).get(jobId) as any;
      const taken = stmtFor(this.db, CLAIM_JOB_SQL).run(now, claimant, leaseExpiresAt, jobId);
      if (Number(taken.changes ?? 0) === 0) return false;
      stmtFor(this.db, INSERT_AGENT_CLAIM_SQL).run(jobId, agent.agentId, now);
      // A job released to a server without FoldX was marked to run without it. This computer runs FoldX.
      if (data?.companionOnly === true) {
        delete data.companionOnly;
        delete data.foldxUnavailableReason;
        stmtFor(this.db, CLEAR_COMPANION_ONLY_SQL).run(jobId);
      }
      // A job placed here keeps the engine's decision; one taken from the backlog says so.
      const record = parseRoutingRecord(before?.routing);
      if (before?.placement !== claimant || record?.host !== claimant) {
        const note = before?.agent_retry_until == null ? "taken_from_backlog" : null;
        this.setRouting(jobId, this.recordForComputer(claimant, agent.name ?? null, record, note, now));
      }
      return true;
    });
  }

  /** Renew the lease. False when the job is no longer this computer's (cancelled, reaped, finished). */
  renewAgentLease(jobId: string, agentId: string, leaseMs: number, now = Date.now()): number | null {
    const leaseExpiresAt = now + leaseMs;
    const r = this.db.prepare(`
      UPDATE biophysical_jobs SET lease_expires_at = max(coalesce(lease_expires_at, 0), ?)
      WHERE id = ? AND status = 'running' AND claimed_by = ?
    `).run(leaseExpiresAt, jobId, `agent:${agentId}`);
    if (Number(r.changes ?? 0) !== 1) return null;
    // Never shortened: a heartbeat still in flight when the server took a long "finish" lease must not cut it.
    return (this.db.prepare("SELECT lease_expires_at AS l FROM biophysical_jobs WHERE id = ?").get(jobId) as any)?.l ?? leaseExpiresAt;
  }

  /**
   * May `requesterId` (null = no account) JOIN this in-flight job and so receive its result? Always for a
   * job the server runs. For a job a paired computer is running, only its owner, or anyone when that
   * owner's agent results may be shared (`ownerShares`). Review 3's finding S2: the de-duplication join
   * was owner-blind, so joining would have handed a private agent result to someone else.
   */
  mayJoin(jobId: string, requesterId: string | null, ownerShares: (ownerId: string) => boolean): boolean {
    const row = this.db.prepare(`SELECT owner_id, claimed_by, placement, status, agent_retry_until,
        json_extract(CASE WHEN json_valid(data) THEN data END, '$.companionOnly') AS companionOnly
        FROM biophysical_jobs WHERE id = ?`).get(jobId) as any;
    // A companion-only run has no FoldX value: a person whose own computer can run FoldX starts their own job.
    if (row?.companionOnly && requesterId && hasOnlineFoldxAgent(requesterId) && getUserById(requesterId)?.placementPref !== "server_only") return false;
    // Running on a computer, or waiting for one (live routing): the result will be that computer's.
    const onAgent = (v: unknown) => typeof v === "string" && v.startsWith("agent:");
    const waitsForAgent = row?.status === "queued" && (onAgent(row.placement) || row.agent_retry_until != null);
    if (!row || !(onAgent(row.claimed_by) || waitsForAgent)) return true;
    if (requesterId && requesterId === row.owner_id) return true;
    return ownerShares(row.owner_id);
  }

  jobExists(jobId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM biophysical_jobs WHERE id = ?").get(jobId));
  }

  /** Did this computer's result complete this job? (`claimed_by` stays set on a finished job.) */
  completedBy(jobId: string, agentId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM biophysical_jobs WHERE id = ? AND status = 'completed' AND claimed_by = ?").get(jobId, `agent:${agentId}`));
  }

  /** Is this job running on this computer right now? */
  isClaimedBy(jobId: string, agentId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM biophysical_jobs WHERE id = ? AND status = 'running' AND claimed_by = ?").get(jobId, `agent:${agentId}`));
  }

  /**
   * The computer's validated result ends the job. False (409 to the agent) when the job is no longer
   * its own: the result is then discarded, whatever it says.
   */
  completeAgentJob(jobId: string, agentId: string, result: unknown, host: AgentHostStamp, now = Date.now()): boolean {
    const done = this.inTransaction(() => {
      const row = this.db.prepare(`
        UPDATE biophysical_jobs SET status = 'completed', result = ?, completed_at = ?, lease_expires_at = NULL, data = ${STRIP_INPUT_DATA_SQL}
        WHERE id = ? AND status = 'running' AND claimed_by = ?
        RETURNING type
      `).get(JSON.stringify(result), now, jobId, `agent:${agentId}`) as { type: "foldx" | "p2rank" } | undefined;
      if (row) this.endClaim(jobId, agentId, "completed", now);
      return row;
    });
    if (!done) return false;
    this.recordEnding(jobId, "completed", null, host.peakRssBytes, host.toolVersion, host);
    this.emitJobUpdate({ jobId, type: done.type, status: "completed" });
    return true;
  }

  /**
   * The computer could not finish (or its result failed validation): give the job back to the SERVER.
   * `placement = 'server'` keeps any computer from claiming it again, so the hand-back happens once. The
   * computer's attempt is recorded under its own host. False when the job was no longer its own.
   */
  requeueAgentJobToServer(
    jobId: string,
    agentId: string,
    ending: { outcome: AgentClaimOutcome; telemetry: ReturnType<typeof classifyJobFailure>; errorClass: string; host: AgentHostStamp },
    now = Date.now(),
  ): boolean {
    const handedBack = this.inTransaction(() => {
      const row = this.db.prepare("SELECT type FROM biophysical_jobs WHERE id = ? AND status = 'running' AND claimed_by = ?").get(jobId, `agent:${agentId}`) as { type: string } | undefined;
      if (!row) return false;
      // Telemetry first, while the row still carries this attempt's start time.
      this.recordEnding(jobId, ending.telemetry, ending.errorClass, ending.host.peakRssBytes, ending.host.toolVersion, ending.host);
      if (RECOVERABLE_AGENT_ERRORS.has(ending.errorClass) && this.holdForComputer(jobId, agentId, now, ending.outcome)) return true;
      return this.handRunningJobToServer(jobId, row.type, agentId, ending.outcome, now);
    });
    if (handedBack) this.scheduleNext();
    return handedBack;
  }
}
