import { expect, it } from "vitest";
import { toJobSummary, type JobListRow } from "./queue-job-summary.ts";

const row: JobListRow = {
  id: "j", type: "p2rank", status: "queued", label: null, owner_id: "u",
  created_at: 1, started_at: null, completed_at: null, error: null, claimed_by: null, placement: null, routing: null,
};

it("reports null queue figures for a queued job with no snapshot estimate", () => {
  const summary = toJobSummary(row, "u", undefined, null, 0, 10);
  expect(summary.queuedAhead).toBe(null);
  expect(summary.etaMs).toBe(null);
});
