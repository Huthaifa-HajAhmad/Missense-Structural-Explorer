import JobStatus.Generated

/-!
Properties of the job-status table in `src/shared/jobStatus.ts`, proved for every status and every
move rather than for sampled cases. `Generated.lean` is written from that file, and
`server/tests/job-status-writes.test.ts` checks that the queue's SQL makes exactly these moves, so these
theorems are about the code's own table. `decide` checks each one by evaluating it over the whole
(finite) table.
-/

namespace JobStatus

/-- The statuses reachable from `start` in at most `n` moves. -/
def reach : Nat → List Status → List Status
  | 0, start => start
  | n + 1, start =>
      reach n (start ++ (moves.filter (fun m => start.contains m.1)).map (·.2))

/-- `all` lists every status the type has. -/
theorem all_is_every_status : ∀ s : Status, s ∈ all := by
  intro s; cases s <;> decide

/-- Rule R5: no move leaves a final status. -/
theorem final_has_no_moves : ∀ m ∈ moves, m.1 ∉ final := by decide

/-- No move goes from a status to itself. -/
theorem no_move_stays : ∀ m ∈ moves, m.1 ≠ m.2 := by decide

/-- A row never starts as `running`: something must claim it first. -/
theorem never_starts_running : Status.running ∉ initial := by decide

/-- Every status not final can be ended in one move (a cancel), so no job can be stuck unfinished. -/
theorem every_active_status_can_end :
    ∀ s ∈ all, s ∉ final → ∃ f ∈ final, (s, f) ∈ moves := by decide

/-- Every status can be reached from a starting status, so no status in the table is dead. -/
theorem every_status_is_reachable : ∀ s ∈ all, s ∈ reach all.length initial := by decide

/-- A finished job reached `completed` only through `running`: the one move into it starts there. -/
theorem completed_only_after_running : ∀ m ∈ moves, m.2 = .completed → m.1 = .running := by decide

end JobStatus
