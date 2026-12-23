import type { JobStatus } from "../../../../src/shared/jobStatus.ts";
import type { RoutingRecord } from "../../../../src/shared/jobPlacement.ts";
import type { SubmitterLimits } from "../queue-owners.ts";
import type { PlacementPref } from "../../../../src/shared/computeRouting.ts";

export interface QueueJobUpdateEvent {
  jobId: string;
  type: "foldx" | "p2rank";
  status: "running" | "completed" | "failed";
  phase?: string;
  error?: string;
}

export interface QueueJob {
  id: string;
  type: "foldx" | "p2rank";
  data: any;
  status: JobStatus;
  result?: any;
  error?: string;
  createdAt: number;
  /** When the queue started EXECUTING this job; null while it is still queued. */
  startedAt?: number | null;
  /** Who submitted it: a user id, `system` (pre-warm) or `legacy` (rows from before accounts). */
  ownerId?: string;
  priority?: number;
  costEstimateMs?: number | null;
  /** `agent:<id>` while (or after) a paired computer ran it; null when the server did. */
  claimedBy?: string | null;
  residues?: number | null;
  /** `agent:<id>` while a job waits for that computer (live routing); `server` after a hand-back; else null. */
  placement?: string | null;
  /** Where the placement engine put it and why (WP-G2); null when routing did not decide it. */
  routing?: RoutingRecord | null;
}

/** What an agent is handed when it claims a job (`SQLiteQueue.claimForAgent`). */
export interface AgentClaimedJob {
  id: string;
  type: "foldx" | "p2rank";
  data: any;
  ownerId: string;
  residues: number | null;
  repaired: boolean | null;
  leaseExpiresAt: number;
}

/** How an agent's claim ended, for its lease-loss rate (the engine's reliability penalty). */
export type AgentClaimOutcome = "completed" | "failed" | "requeued" | "lease_lost" | "over_cap" | "disconnected" | "invalid_result" | "cancelled";

/** The host an agent ran on, for its telemetry row. */
export interface AgentHostStamp {
  hostId: string;
  hostClass: string;
  wallMs: number | null;
  peakRssBytes: number | null;
  toolVersion: string | null;
}

export interface EnqueueOptions {
  ownerId?: string;
  priority?: number;
  costEstimateMs?: number | null;
  placement?: string | null;
  /** The submitter's own limits; omitted for unowned work, which only meets the host backstop. */
  limits?: SubmitterLimits;
  /** Residues of the structure the job will run on; 0/absent = unknown (admission is then skipped). */
  residues?: number;
  /** @deprecated Accepted from older submitters; repair eligibility is independent of model origin. */
  isAlphaFoldModel?: boolean;
  /** The submitter's placement preference (accounts); the engine weighs it against the owner's computers. */
  placementPref?: PlacementPref;
  /** Set by live routing (WP-G2): the decision behind `placement`, shown to the owner. */
  routing?: RoutingRecord | null;
  /** When true for FoldX jobs, a tool-only admission reject enqueues a server-side companion-only run. */
  allowCompanionFallback?: boolean;
}

export type CancelOutcome =
  | { ok: true; aborted: boolean; remainingWatchers: number }
  | { ok: false; reason: "not_found" | "forbidden" | "finished" };
