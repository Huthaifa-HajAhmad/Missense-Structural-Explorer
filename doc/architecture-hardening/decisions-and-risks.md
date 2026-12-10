# Architecture hardening: decisions and risks

Started 2026-11-28 from `main` at `418ed080`. One wave so far: the compute job queue.

## Map

Where the risk is, ranked by what a person would notice:

| Subsystem | Live? | Why it matters |
| --- | --- | --- |
| Compute job queue (`biophysical_jobs`, `agent_claims`) | Live: every FoldX and pocket run | The only stored status written by two server processes at once (during a deploy) and by paired computers over the network. Already one owner file with compare-and-swap writes. |
| Accounts (`users`, `sessions`, invites, pairing codes) | Live | One owner (`server/auth/store.ts`), writes already in transactions. Not changed. |
| Client analysis pipeline (section 15 of `doc/STATE_MACHINES.md`) | Live | Run ownership and stale-response guards already exist and are tested. Not changed. |
| Circuit breaker (`server/utils/concurrency.ts`) | Live, one per outside host | A wrong answer either floods a host that is down or locks every reader out of it. Now property-tested. |
| Redis queue backend, pre-warm, protein language models | Retired or off by default | Skipped. |

The queue was chosen first because a lost or stuck job is the most visible failure and it is the one
place where statements from different processes interleave.

## 1. Bugs fixed

| Bug | Cause | Proof it is fixed |
| --- | --- | --- |
| A cancel could leave a computer's claim open on a failed job (issue 12 in `doc/STATE_MACHINES.md`) | `stopJob` read the holder, then wrote; the other process could claim in between | `queue-cancel-race.test.ts` (fails at statement 2 without the fix); TLA+ `JobQueue_BuggyCancelReadThenWrite.cfg` breaks the claims rule |
| A claim could open its record on a job cancelled a moment earlier (issue 12) | `claimForAgent` took the row and opened the claim in two statements | `queue-cancel-race.test.ts` (fails at statement 4); TLA+ `JobQueue_BuggyClaimTwoStatements.cfg`. Found by the model, not seen in production |
| A cached result could turn any existing row into `completed` (issue 13; never triggered, the only caller passes a new UUID) | `addCompletedJob` was an upsert of the status | `queue-cancel-race.test.ts`; `job-status-writes.test.ts` refuses any status upsert |

Both race windows are open only during a deploy, when the paused process still answers requests. They
are rare, but the result (an open claim on a finished job) never cleaned itself up.

## 2. Cleanups that keep behavior

- The four job statuses were typed by hand in 7 places (server and browser). They now come from
  `src/shared/jobStatus.ts`, with the allowed moves next to them.
- The "run these statements in one write transaction" code existed twice (`server/auth/store.ts`,
  `server/services/llm/literature-rag.ts`). It is now `server/utils/sqlite-transaction.ts`, used by both
  and by the claim fix. `store.ts` keeps `inTransaction` as a one-line wrapper because 8 callers use it
  without passing a database.
- New checks: `server/tests/job-status-writes.test.ts` (only the queue writes a status; every write
  names the status it replaces; the code and the table make the same moves), Lean proofs over the
  generated table, the TLA+ model (19,881 states, four configurations), and a property test of the
  circuit breaker that catches three deliberate bugs (letting everyone through after the cooldown, an
  off-by-one at the cooldown edge, and never recording the trial).

The status table in `jobStatus.ts` is written by hand. What ties it, and therefore the Lean proofs, to
the code is `job-status-writes.test.ts`, which reads only SQL written as one template or double-quoted
string per statement (the queue's style) and fails on a status it cannot read.

An independent read-only review of this change found no deadlock, nested transaction or behavior change
for the four statuses. Fixed from it: the SQL check now fails on a status passed as a parameter; the
model also lets the reaper hand back a job with a live lease (job cap, disconnect) and lists what it
leaves out; `sqlite-transaction.ts` is now in the model's `Models:` header and the workflow's paths; the
jobs panel's cancel button and its count use the same test of "active"; comments corrected.

Production code: about +125 / −65 lines. The rest of the diff is tests, models and docs.

## 3. For a person to decide

1. **New CI workflow** `.github/workflows/formal.yml`. It runs only when the queue, the status table or
   the models change, and caches the TLC jar (pinned by SHA-256) and Lean 4.35.0 (about 600 MB, pinned
   by SHA-256). Billed minutes are this account's limit, so it is not part of `ci.yml`. Approve before
   merging; CI changes are not merged without review.
2. **`npm run verify` now runs `npm run formal`**, so a local verify needs Java 11 or later and Lean
   4.35.0. This follows `test:sidecar`, which already needs Python and uv, and `check-verify-parity.ts`
   requires it. The alternative is to list `formal` as an environment-only gate in that script.
3. **What the TLA+ model leaves out**, stated in its header: restart recovery (it runs only while no
   other process writes), time (a lease is live or has run out), and liveness (the model checks that bad
   states never happen, not that every job eventually finishes). If a restart could ever run while the
   other process executes jobs, `recoverInterruptedJobs` would re-queue that process's running jobs; the
   deploy's rules prevent this today.
4. **`server/services/infra/biophysical-queue.ts` is 2,120 lines** (the repository's limit is 300) and
   uses `any` 94 times. Splitting it (row writes, agent claims, scheduling, telemetry) changes a widely
   imported class, so it is proposed here, not done.
5. **Not done this round**: a JSON read-spread-write check, an `any` count ratchet, and test-speed work.
   The suite is already tuned for this runner (see the top of `ci.yml`).
6. **A follow-up write that fails after a status change.** `stopJob`, `completeAgentJob`,
   `requeueAgentJobToServer` and `reapAgentLeases` change the row, then close the claim in a second
   statement (`endClaim`), which swallows its own errors. If that second statement failed (for example
   after waiting 5 s for the file lock, straight after the first one got it), the claim would stay open
   and nothing would close it later. Very unlikely; the fix would be one write transaction around each
   pair, four small changes. Not done without your agreement. The TLA+ model says it does not check this.
7. **Statuses outside the four.** The browser now treats a value it does not know as active
   (`isFinalJobStatus` is false), where some older checks treated it as finished. Only a hand-edited
   database or a newer build sharing the file could produce one. Checking the value once where the row
   is read (`getJobStatus`) would settle it.
8. **A test that is sensitive to load**: `server/services/infra/admission.test.ts` ("records the peak
   memory of the tool a job ran") failed once in a full run on a busy machine and passed 3 of 3 runs on
   its own. It samples a real child process's memory, which this change does not touch.
