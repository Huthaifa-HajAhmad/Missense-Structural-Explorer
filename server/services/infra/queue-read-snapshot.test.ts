import { describe, expect, it } from "vitest";
import { queueReadSnapshot } from "./queue-read-snapshot.ts";

describe("queueReadSnapshot", () => {
  it("computes P2Rank queue positions and ETAs using min(slots, p2rankSlots) and ignores FoldX work", () => {
    const now = 10_000;
    const queued = [
      { id: "f1", type: "foldx" as const, costEstimateMs: 120_000 },
      { id: "p1", type: "p2rank" as const, costEstimateMs: 30_000 },
      { id: "p2", type: "p2rank" as const, costEstimateMs: 20_000 },
      { id: "p3", type: "p2rank" as const, costEstimateMs: 10_000 },
    ];
    const running = [
      // FoldX tail (coreDone=1) and active FoldX should not inflate P2Rank positions or ETAs.
      { type: "foldx" as const, cost: 60_000, started: 9_000, claimedBy: null, routing: null, coreDone: 0 },
      { type: "foldx" as const, cost: 60_000, started: 9_000, claimedBy: null, routing: null, coreDone: 1 },
      // Server P2Rank with 15,000 ms remaining (20,000 - (10,000 - 5,000))
      { type: "p2rank" as const, cost: 20_000, started: 5_000, claimedBy: null, routing: null, coreDone: 0 },
      // Paired-computer P2Rank work never consumes server slots.
      { type: "p2rank" as const, cost: 99_000, started: 9_000, claimedBy: "agent:desk", routing: null, coreDone: 0 },
    ];

    const serialP2Rank = queueReadSnapshot(queued, running, [], 4, 1, 1, now);
    expect(serialP2Rank.get("p1")).toEqual({ queuedAhead: 1, etaMs: 15_000 });
    expect(serialP2Rank.get("p2")).toEqual({ queuedAhead: 2, etaMs: 45_000 });
    expect(serialP2Rank.get("p3")).toEqual({ queuedAhead: 3, etaMs: 65_000 });
    expect(serialP2Rank.get("f1")).toEqual({ queuedAhead: 1, etaMs: 59_000 });

    const twoSlotP2Rank = queueReadSnapshot(queued, running, [], 4, 1, 2, now);
    expect(twoSlotP2Rank.get("p1")).toEqual({ queuedAhead: 1, etaMs: 7_500 });
    expect(twoSlotP2Rank.get("p2")).toEqual({ queuedAhead: 2, etaMs: 22_500 });
    expect(twoSlotP2Rank.get("p3")).toEqual({ queuedAhead: 3, etaMs: 32_500 });

    // p2rankSlots above the queue bound is clamped by slots.
    const clampedP2Rank = queueReadSnapshot(queued, running, [], 2, 1, 8, now);
    expect(clampedP2Rank.get("p3")).toEqual({ queuedAhead: 3, etaMs: 32_500 });
  });

  it("propagates unknown estimates as null ETA and leaves paired-computer lines isolated", () => {
    const now = 20_000;
    const queued = [
      { id: "p1", type: "p2rank" as const, costEstimateMs: null },
      { id: "p2", type: "p2rank" as const, costEstimateMs: 15_000 },
    ];
    const running = [
      { type: "p2rank" as const, cost: 10_000, started: 18_000, claimedBy: null, routing: null, coreDone: 0 },
      {
        type: "p2rank" as const,
        cost: 25_000,
        started: 15_000,
        claimedBy: "agent:laptop",
        routing: JSON.stringify({ host: "agent:laptop", expectedMs: { p50: 25_000, p90: 40_000 } }),
        coreDone: 0,
      },
    ];
    const agentQueued = [
      {
        id: "ap1",
        placement: "agent:laptop",
        routing: JSON.stringify({ host: "agent:laptop", expectedMs: { p50: 12_000, p90: 20_000 } }),
      },
    ];

    const snap = queueReadSnapshot(queued, running, agentQueued, 4, 1, 1, now);
    expect(snap.get("p1")).toEqual({ queuedAhead: 1, etaMs: 8_000 });
    expect(snap.get("p2")).toEqual({ queuedAhead: 2, etaMs: null });
    expect(snap.get("ap1")).toEqual({ queuedAhead: 1, etaMs: 20_000 });
  });
});
