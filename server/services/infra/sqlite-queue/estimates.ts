import type { JobType } from "../../../../src/shared/computeRouting.ts";
import { SERVER_CLAIMABLE, ON_SERVER } from "./constants.ts";
import { type QueueHold, parseRoutingRecord } from "../../../../src/shared/jobPlacement.ts";
import { resolveFoldxConcurrency, resolveP2RankConcurrency } from "../../../config.ts";
import { queueReadSnapshot, type RunningJob } from "../queue-read-snapshot.ts";
import { QueueUsage } from "./usage.ts";

interface QueuedOrderRow {
  id: string;
  owner_id: string;
  type: JobType;
  priority: number;
  cost_estimate_ms: number | null;
  created_at: number;
  rid: number;
}

interface OrderNode {
  row: QueuedOrderRow;
  picked: boolean;
}

interface OwnerOrderState {
  ownerId: string;
  running: number;
  served: number;
  byPick: OrderNode[];
  byAge: OrderNode[];
  pickIdx: number;
  ageIdx: number;
}

function cmpOwnerOrder(a: OwnerOrderState, b: OwnerOrderState): number {
  const ja = a.byPick[a.pickIdx].row;
  const jb = b.byPick[b.pickIdx].row;
  return (
    (jb.priority - ja.priority) ||
    (a.running - b.running) ||
    (a.served - b.served) ||
    (a.byAge[a.ageIdx].row.created_at - b.byAge[b.ageIdx].row.created_at) ||
    (ja.created_at - jb.created_at) ||
    (ja.rid - jb.rid)
  );
}

function pushOwnerHeap(heap: OwnerOrderState[], item: OwnerOrderState): void {
  let i = heap.length;
  heap.push(item);
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (cmpOwnerOrder(heap[i], heap[p]) >= 0) break;
    const tmp = heap[i];
    heap[i] = heap[p];
    heap[p] = tmp;
    i = p;
  }
}

function siftDownOwnerHeap(heap: OwnerOrderState[], start: number): void {
  let i = start;
  const n = heap.length;
  while (true) {
    let best = i;
    const l = (i << 1) + 1;
    const r = l + 1;
    if (l < n && cmpOwnerOrder(heap[l], heap[best]) < 0) best = l;
    if (r < n && cmpOwnerOrder(heap[r], heap[best]) < 0) best = r;
    if (best === i) break;
    const tmp = heap[i];
    heap[i] = heap[best];
    heap[best] = tmp;
    i = best;
  }
}

function popOwnerHeap(heap: OwnerOrderState[]): OwnerOrderState {
  const top = heap[0];
  const last = heap.pop()!;
  if (heap.length > 0) {
    heap[0] = last;
    siftDownOwnerHeap(heap, 0);
  }
  return top;
}

/** Where a waiting job stands: start order, position, hold and expected wait. */
export abstract class QueueEstimates extends QueueUsage {
  /**
   * Queued jobs in the order the scheduler will start them, given nothing finishes in between.
   *
   * This is the same rule `pickNext` applies in SQL, applied repeatedly in memory: highest priority,
   * then the owner with the fewest running jobs, then the owner served least recently, then the owner
   * whose oldest queued job is oldest, then that owner's oldest job. Picking a job makes its owner
   * "running" and "just served", exactly as claiming it would. A test drains the real scheduler and
   * compares, so the two cannot drift apart.
   */
  protected queuedInStartOrder(): { id: string; ownerId: string; type: JobType; costEstimateMs: number | null }[] {
    const rows = this.db.prepare(`
      SELECT id, owner_id, type, priority, cost_estimate_ms, created_at, rowid AS rid
      FROM biophysical_jobs WHERE status = 'queued' AND ${SERVER_CLAIMABLE} LIMIT 1000
    `).all() as unknown as QueuedOrderRow[];
    if (rows.length === 0) return [];
    const running = new Map<string, number>();
    for (const r of this.db.prepare(`SELECT owner_id, count(*) AS c FROM biophysical_jobs WHERE status = 'running' AND ${ON_SERVER} GROUP BY owner_id`).all() as any[]) {
      running.set(r.owner_id, r.c);
    }
    // Look up latest start time per queued owner instead of grouping the full job history.
    // Prepare once per call so callers spying on statement prepares see a constant count.
    const lastServedStmt = this.db.prepare(`
      SELECT started_at FROM biophysical_jobs
      WHERE owner_id = ? AND started_at IS NOT NULL AND ${ON_SERVER}
      ORDER BY started_at DESC LIMIT 1
    `);
    const byOwner = new Map<string, OrderNode[]>();
    for (const row of rows) {
      const node: OrderNode = { row, picked: false };
      const list = byOwner.get(row.owner_id);
      if (list) list.push(node);
      else byOwner.set(row.owner_id, [node]);
    }
    const heap: OwnerOrderState[] = [];
    for (const [ownerId, nodes] of byOwner) {
      const servedRow = lastServedStmt.get(ownerId) as { started_at: number } | undefined;
      const byPick = nodes.slice().sort(
        (a, b) =>
          (b.row.priority - a.row.priority) ||
          (a.row.created_at - b.row.created_at) ||
          (a.row.rid - b.row.rid)
      );
      const byAge = nodes.slice().sort(
        (a, b) => (a.row.created_at - b.row.created_at) || (a.row.rid - b.row.rid)
      );
      pushOwnerHeap(heap, {
        ownerId,
        running: running.get(ownerId) ?? 0,
        served: servedRow?.started_at ?? 0,
        byPick,
        byAge,
        pickIdx: 0,
        ageIdx: 0,
      });
    }
    let tick = Number.MAX_SAFE_INTEGER - rows.length - 1; // after every real timestamp, increasing
    const order: { id: string; ownerId: string; type: JobType; costEstimateMs: number | null }[] = new Array(rows.length);
    let outIdx = 0;
    while (heap.length > 0) {
      const owner = heap[0];
      const node = owner.byPick[owner.pickIdx++];
      node.picked = true;
      order[outIdx++] = {
        id: node.row.id,
        ownerId: node.row.owner_id,
        type: node.row.type,
        costEstimateMs: node.row.cost_estimate_ms ?? null,
      };
      if (owner.pickIdx >= owner.byPick.length) {
        popOwnerHeap(heap);
      } else {
        while (owner.byAge[owner.ageIdx].picked) owner.ageIdx++;
        owner.running++;
        owner.served = ++tick;
        siftDownOwnerHeap(heap, 0);
      }
    }
    return order;
  }

  /**
   * Single-pass queue position and wait estimate for `/foldx-job/:jobId`, reusing
   * `queuedInStartOrder()` and `queueReadSnapshot()` instead of calling both separately.
   */
  getQueuedPollSummary(id: string): { queuedAhead: number | null; queuedEtaMs: number | null } {
    try {
      const row = this.db.prepare("SELECT status, placement, agent_retry_until FROM biophysical_jobs WHERE id = ?").get(id) as
        | { status: string; placement: string | null; agent_retry_until: number | null }
        | undefined;
      if (!row) return { queuedAhead: null, queuedEtaMs: null };
      if (row.status !== "queued") return { queuedAhead: 0, queuedEtaMs: null };
      if (typeof row.placement === "string" && row.placement.startsWith("agent:")) {
        const ahead = this.agentQueueAhead(row.placement, id);
        return { queuedAhead: ahead.ahead, queuedEtaMs: ahead.waitMs };
      }
      if (row.agent_retry_until != null) {
        return { queuedAhead: null, queuedEtaMs: null };
      }
      const queued = this.queuedInStartOrder();
      const running = this.db.prepare(`SELECT type, cost_estimate_ms AS cost, started_at AS started, claimed_by AS claimedBy, routing,
          json_extract(CASE WHEN json_valid(poll_meta) THEN poll_meta WHEN json_valid(data) THEN data END, '$.foldxUpdate') IS NOT NULL AS coreDone
          FROM biophysical_jobs WHERE status = 'running'`).all() as unknown as RunningJob[];
      const estimate = queueReadSnapshot(
        queued, running, [],
        this.concurrency, resolveFoldxConcurrency(), resolveP2RankConcurrency(), Date.now(),
      ).get(id);
      if (!estimate) return { queuedAhead: null, queuedEtaMs: null };
      return { queuedAhead: estimate.queuedAhead, queuedEtaMs: estimate.etaMs };
    } catch {
      return { queuedAhead: null, queuedEtaMs: null };
    }
  }

  /**
   * Jobs ahead of this one in the queue, or `null` when the store cannot answer.
   *
   * A queued job's place follows the scheduler's real order (`queuedInStartOrder`), not arrival
   * time: with several people waiting, a later job can start first, and a number computed from
   * `created_at` would then be a claim about the queue that was false. Running jobs count as ahead,
   * as they always have. A job that is no longer queued keeps the arrival-order answer.
   */
  getQueuePosition(id: string): number | null {
    try {
      const row = this.db.prepare("SELECT created_at, rowid, status, placement FROM biophysical_jobs WHERE id = ?").get(id) as any;
      if (!row) return null;
      if (row.status === "queued" && typeof row.placement === "string" && row.placement.startsWith("agent:")) {
        return this.agentQueueAhead(row.placement, id).ahead;
      }
      if (row.status === "queued") {
        const order = this.queuedInStartOrder();
        const idx = order.findIndex(j => j.id === id);
        if (idx < 0) return null;
        if (order[idx].type === "foldx") {
          // A FoldX job waits for the FoldX slot (R9), so only FoldX work is ahead of it.
          return this.serverFoldxCoresRunning() + order.slice(0, idx).filter(j => j.type === "foldx").length;
        }
        if (order[idx].type === "p2rank") {
          // A P2Rank job waits for a P2Rank slot (R9), so only P2Rank work is ahead of it.
          return this.serverP2RankCoresRunning() + order.slice(0, idx).filter(j => j.type === "p2rank").length;
        }
        const running = (this.db.prepare(`SELECT count(*) AS c FROM biophysical_jobs WHERE status = 'running' AND ${ON_SERVER}`).get() as any).c as number;
        return running + idx;
      }
      const ahead = this.db.prepare(`
        SELECT count(*) AS count FROM biophysical_jobs
        WHERE status IN ('queued', 'running')
          AND (created_at < ? OR (created_at = ? AND rowid <= ?)) AND ${ON_SERVER} AND ${SERVER_CLAIMABLE}
      `).get(row.created_at, row.created_at, row.rowid) as any;
      return ahead ? Math.max(0, ahead.count - 1) : 0;
    } catch {
      return null;
    }
  }

  /**
   * Estimated wait before a queued job starts, from the cost estimates of what is ahead of it.
   * `waitMs` is `null` when any job ahead has no estimate: a partial sum would read as a promise.
   *
   * The divisor is the number of slots the job's OWN tool can use, not the queue's bound. FoldX takes
   * a semaphore of its own (`resolveFoldxConcurrency`: 1 on the 2-core server, because FoldX is
   * CPU-bound and two Box64 processes only slow each other), and P2Rank takes its own slot bound
   * (`resolveP2RankConcurrency`: `P2RANK_CONCURRENCY`, 1 by default on a 2-core host so ~520 MiB JVMs
   * cannot thrash RAM). The queue still claims up to `concurrency` jobs, so multiple jobs of one tool
   * cannot be divided by `concurrency` without under-reporting the real wait ("starts in about 4 min").
   *
   * Work of the other tool is not counted as ahead for this reason: it never holds the slot this job
   * is waiting for. (It does share the CPU, which this model deliberately does not attempt to price.)
   */
  /** Why no job can start right now, or null when the scheduler can start one. A held queue has no honest start time. */
  getHold(): QueueHold | null {
    return this.hold;
  }

  /**
   * The hold as it applies to one job: a job placed on a paired computer does not wait for this
   * server's memory. The hold is this process's own; during a deploy handover the standby (which
   * schedules nothing) reports none.
   */
  holdFor(id: string): QueueHold | null {
    if (!this.hold) return null;
    const row = this.db.prepare("SELECT placement, agent_retry_until AS held FROM biophysical_jobs WHERE id = ?").get(id) as { placement?: string | null; held?: number | null } | undefined;
    if (row?.held != null) return null;
    return typeof row?.placement === "string" && row.placement.startsWith("agent:") ? null : this.hold;
  }

  getEta(id: string): { waitMs: number | null; runMs: number | null } | null {
    try {
      const row = this.db.prepare("SELECT status, type, cost_estimate_ms, placement, routing, agent_retry_until FROM biophysical_jobs WHERE id = ?").get(id) as any;
      if (!row) return null;
      if (typeof row.placement === "string" && row.placement.startsWith("agent:")) {
        // Waiting for the owner's computer: what is ahead of it THERE, priced by the engine's own predictions.
        const runMs = parseRoutingRecord(row.routing)?.expectedMs?.p50 ?? null;
        return { waitMs: row.status === "queued" ? this.agentQueueAhead(row.placement, id).waitMs : 0, runMs };
      }
      const runMs = row.cost_estimate_ms ?? null;
      if (row.status !== "queued") return { waitMs: 0, runMs };
      if (row.agent_retry_until != null) return { waitMs: null, runMs }; // nobody knows when the computer returns
      const isFoldx = row.type === "foldx";
      const isP2rank = row.type === "p2rank";
      // Each tool can only use as many processes as BOTH the queue bound and its own semaphore allow.
      const toolSlots = isFoldx ? resolveFoldxConcurrency() : isP2rank ? resolveP2RankConcurrency() : this.concurrency;
      const slots = Math.max(1, Math.min(this.concurrency, toolSlots));
      const now = Date.now();
      let total = 0;
      let known = true;
      for (const r of this.db.prepare(`SELECT type, cost_estimate_ms AS c, started_at AS s,
          json_extract(CASE WHEN json_valid(poll_meta) THEN poll_meta WHEN json_valid(data) THEN data END, '$.foldxUpdate') IS NOT NULL AS coreDone
          FROM biophysical_jobs WHERE status = 'running' AND ${ON_SERVER}`).all() as any[]) {
        // A FoldX job only finishing its companion engines no longer holds the FoldX slot (R9).
        if (isFoldx && (r.type !== "foldx" || r.coreDone)) continue;
        if (isP2rank && r.type !== "p2rank") continue;
        if (r.c == null) known = false;
        else total += Math.max(0, r.c - (now - (r.s ?? now)));
      }
      let found = false;
      for (const j of this.queuedInStartOrder()) {
        if (j.id === id) { found = true; break; }
        if (isFoldx && j.type !== "foldx") continue;
        if (isP2rank && j.type !== "p2rank") continue;
        if (j.costEstimateMs == null) known = false;
        else total += j.costEstimateMs;
      }
      if (!found) return { waitMs: 0, runMs }; // claimed between the two reads
      return { waitMs: known ? Math.round(total / slots) : null, runMs };
    } catch {
      return null;
    }
  }

  /**
   * Jobs ahead of `jobId` on the computer it is placed on (`placement` = "agent:<id>"), and the predicted
   * wait: what the computer is running now plus the jobs placed on it before this one. `waitMs` is null
   * when any of them has no prediction, as `getEta` does for the server.
   */
  protected agentQueueAhead(placement: string, jobId: string, now = Date.now()): { ahead: number; waitMs: number | null } {
    let ahead = 0;
    let total = 0;
    let known = true;
    for (const r of this.db.prepare("SELECT started_at AS s, routing FROM biophysical_jobs WHERE status = 'running' AND claimed_by = ?").all(placement) as any[]) {
      ahead++;
      const p50 = parseRoutingRecord(r.routing)?.expectedMs?.p50;
      if (p50 == null) known = false;
      else total += Math.max(0, p50 - (now - (r.s ?? now)));
    }
    // The computer claims its placed jobs first, in this order (`claimForAgent`), then its owner's backlog.
    for (const r of this.db.prepare(`
      SELECT id, routing FROM biophysical_jobs WHERE status = 'queued' AND placement = ?
      ORDER BY priority DESC, created_at ASC, rowid ASC
    `).all(placement) as any[]) {
      if (r.id === jobId) break;
      ahead++;
      const p50 = parseRoutingRecord(r.routing)?.expectedMs?.p50;
      if (p50 == null) known = false;
      else total += p50;
    }
    return { ahead, waitMs: known ? Math.round(total) : null };
  }
}
