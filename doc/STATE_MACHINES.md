# State machines

This file lists the state machines in the app: what states they have, the rules that must always hold,
the allowed moves between states, and the bugs found in them. A "state machine" here means anything with
a status field or a flag that changes over time, such as a job, a lock, a session or a retry counter.
Some are written down as a type or an enum. Others are only implied by several variables or by SQL.

Last reviewed: 2026-11-06, from `main` at `a7a844f`, plus the fixes in the same change as this file.
Sections 1 and 2 reviewed again on 2026-11-28 (issues 12 and 13, and the formal checks in section 1).
Sections 1, 3, 6d and 12 updated on 2026-12-17 (P2Rank slots, the wait for an interrupted computer, staged FoldX installs).
`server/tests/agent-text-references.test.ts` fails when a file or function named here no longer exists.

## How each machine was checked

| Mark | Meaning |
| --- | --- |
| **Tested** | A test in the repository drives the machine and checks its rules. |
| **Probed** | A one-off script was run to prove or rule out a finding. It is not kept. |
| **Read** | The code was read closely. Nothing was run against it. |
| **Listed** | The machine exists. Its states are listed from the types only. |

## Findings, ordered by impact

Every fix has a test that failed before the fix and passes after it.

| Issue | What a person saw | Machine | Status |
| --- | --- | --- | --- |
| [1](#issue-1-the-browser-gave-up-on-a-foldx-job-that-went-back-to-the-queue) | "FoldX timed out" while the server was still running the job | Client FoldX poller (14) | Fixed |
| [2](#issue-2-a-cancel-that-reached-the-other-process-did-not-stop-the-work) | A cancelled job kept running; a deploy stalled for up to 15 min | Job queue across two processes (1, 10) | Fixed |
| [3](#issue-3-the-circuit-breaker-let-every-caller-through-after-the-cooldown) | Every request to a host that was still down waited for its own timeout | Circuit breaker (8) | Fixed |
| ~~4~~ | *"FoldX job not found" instead of the result (removed BullMQ backend)* | *Retired* | *Retired* |
| [5](#issue-5-the-computer-lifecycle-lost-a-code-kept-a-job-and-took-one-after-disconnect) | A pairing code that stopped working; a job stuck for up to 90 s | Pairing code, computer token, claim (2, 11) | Fixed |
| [6](#issue-6-a-computers-finished-result-was-lost-on-one-network-failure) | Minutes of a computer's work redone by the server | Agent loop, result delivery (2, 12) | Fixed |
| [7](#issue-7-a-stage-that-never-reported-was-shown-as-complete) | An Evidence section marked done with nothing in it, and no retry | Client pipeline stages (15) | Fixed |
| [8](#issue-8-one-stray-failed-promise-could-stop-the-server-and-shutdown-took-requests-it-could-not-serve) | Every request and job ended at once; errors during shutdown | Process lifecycle (10) | Fixed |
| [9](#issue-9-callers-who-could-not-join-a-running-job-each-started-their-own) | A duplicate FoldX run (rare) | Single-flight registry (4) | Fixed |
| [10](#issue-10-a-pre-warm-lock-taken-while-redis-failed-was-never-released) | A variant not pre-warmed for 47 min (rare) | Pre-warm claim (7) | Fixed |
| [11](#issue-11-a-cancelled-computer-job-kept-its-lease) | Nothing visible; untidy final rows | Job queue row (1) | Fixed |
| [12](#issue-12-a-cancel-or-a-claim-split-over-two-statements-left-a-claim-open) | A computer's claim left open on a cancelled job (deploy window only) | Job queue row, claim (1, 2) | Fixed |
| [13](#issue-13-a-cached-result-could-overwrite-any-row) | Nothing today (ids are new); a reused id would have turned a failed job into a completed one | Job queue row (1) | Fixed |

Checked and left unchanged: [section 17](#17-checked-and-left-unchanged).

---

## 1. Job queue row (`biophysical_jobs.status`)

Code: class `SQLiteQueue`, imported through `server/services/infra/biophysical-queue.ts` and written as one
class per task in `server/services/infra/sqlite-queue/`: the table (`sqlite-queue/schema.ts`), picking and
running a job (`sqlite-queue/scheduler.ts`, `sqlite-queue/execution.ts`), restart recovery and reapers
(`sqlite-queue/leases.ts`), cancel (`sqlite-queue/cancellation.ts`) and submit limits and placement
(`sqlite-queue/submission.ts`). **Tested** by
`biophysical-queue.invariants.test.ts` (one process, random operations, every rule checked after every
step) and `biophysical-queue.handover.invariants.test.ts` (two processes following the deploy's rules).
Both run 5 seeds; set `QUEUE_INVARIANT_SEEDS=60` for a long run. The rules live in
`queue-invariants.fixture.ts`.

Job labels are stored separately from worker inputs. SQLite triggers (`job_label_insert`, `job_label_update`) keep labels current when inputs change, including writes during deployment handover. `migrateJobLabels` backfills only rows where `label IS NULL` in batches of 100 by updating `label` directly (without touching `data` or firing `AFTER UPDATE OF data` triggers), and skips row backfills on a paused standby boot.

Small polling/progress metadata (`phase`, `phaseAt`, `mutation`, `remoteJobs`, `structureProvenance`, `foldxUpdate`) is projected into `poll_meta` and maintained identically via SQLite triggers (`job_poll_meta_insert`, `job_poll_meta_update`). `ensureTriggerSql` reconciles drifted trigger SQL atomically in a write transaction on active boot (`migrateOwnership`, `migrateJobLabels`) while leaving existing triggers untouched on paused standby boot so a standby never drops live triggers mid-write. `BiophysicalJobQueue.updateJobPhase` writes only `$.phase`/`$.phaseAt` via SQLite JSON1 serialized on `jobWriteChains` against `mutateJobData`, and `BiophysicalJobQueue.onJobUpdate` emits phase changes while running as well as normal execution completions and explicit/cancelled failures; since 2026-12-27 (#364) removed `GET /jobs/events`, nothing subscribes to those events. Readers poll: `GET /foldx-job/:jobId` through `getJobPollSnapshot`, which is what reads `poll_meta`, and `GET /pocket-job/:jobId` through `getPocketPollSnapshot`, which reads the row itself.

`mutateJobData` reads `data`, lets the caller change it, and writes it back through `updateJobData`. That write changes only a `queued` or `running` row, so it cannot put the removed structure back into a finished one; it then returns null. A phase reported or cleared between the read and the write is kept, unless the caller changed the phase itself. **Tested** (`biophysical-queue.test.ts`).

A job's `cost_estimate_ms` is the median run time the placement engine (`decidePlacement`) predicts for this server, for FoldX and P2Rank alike (`placeSubmission`), so waiting times agree with the time shown for the placement. The submitter's own estimate is used only when the engine is not asked (`COMPUTE_ROUTING=off`, or an unknown structure size), has no prediction (P2Rank before enough runs are measured) or cannot run the job on the server. A companion-only job has the fixed `COMPANION_ONLY_COST_MS`. **Tested** (`admission.test.ts`). A P2Rank job stores the protein's accession (or the structure's id) as `uniprotId`, which the label triggers read.

States: `queued`, `running`, `completed`, `failed`. `completed` and `failed` are final. When a row enters a final state, `wtPdb`, `pdbText` and `validatedAgentFinish` (section 2) are removed from valid JSON `data` in the same statement via `json_remove`, preserving all other fields and leaving invalid JSON intact; rows returned to `queued` keep their input.

### Rules that must always hold

| # | Rule |
| --- | --- |
| R1 | A `queued` row has no start time, no claim and no lease. |
| R2 | A `running` row has a start time. |
| R3 | A `running` row held by a paired computer (`claimed_by = agent:<id>`) has a lease. A `running` server row has none. |
| R4 | A final row has an end time and no lease. A `completed` row has a result (if a stored `completed` row's `result` JSON is missing or corrupt, every read reports it as `failed` with the reason, rather than returning `{ status: "completed", result: undefined }`: `getJob`, `getJobStatusRecord`, `getJobPollSnapshot`, `getPocketPollSnapshot` and `listFor` share `effectiveJobStatus`. **Tested**, `biophysical-queue-r4.test.ts`). |
| R5 | A final row never changes state again. Only `pruneHistory` may delete it, after `JOB_RETENTION_DAYS` (14). |
| R6 | In each process, `runningCount` equals the size of `activeJobs` and never goes above the concurrency limit. Across all processes, the running server rows equal the jobs the processes are executing. |
| R7 | A row has an open claim in `agent_claims` exactly when it is `running` on that computer. At most one claim is open per job. |
| R8 | No job runs in two processes at once. A job a process runs whose row was ended elsewhere is stopped within `ENDED_ELSEWHERE_CHECK_MS` (5 s). |
| R9 | The server starts a P2Rank job only while fewer server P2Rank jobs are running than P2Rank has slots (`resolveP2RankConcurrency`, `serverP2RankCoresRunning`; 1 on the 2-core server), so a P2Rank job waiting for a slot stays `queued` and the wait is not counted against its run limit (the gate in `server/services/structure/pocket/p2rank.ts` stays as a second guard); a queued P2Rank job's position and wait estimate count only P2Rank work ahead of it against those P2Rank slots. **Tested** (`queue-fairness.test.ts`, `queue-read-snapshot.test.ts`). The server starts a FoldX job only while fewer server FoldX jobs hold a FoldX slot than FoldX has slots (`resolveFoldxConcurrency`, 1 on the 2-core server); other job types may still take the queue's spare slots. A `running` FoldX row stops holding the slot once it has published `foldxUpdate` (FoldX itself finished; companion engines may run up to 180 s more). A queued FoldX job's position counts only FoldX work ahead of it, and its wait estimate likewise. Before this, a FoldX job past the slot count waited on the FoldX semaphore while shown as `running`, and failed after `foldxSemaphoreWaitMs` (120 s) with "Concurrency limit reached". **Tested** (`queue-fairness.test.ts`). |

### Moves

| From | To | Trigger | Function |
| --- | --- | --- | --- |
| (none) | `queued` | submit; the person's limits (`enforceSubmitterLimits`) are checked again in the same transaction as the insert, so two processes cannot pass a limit together | `addJob` |
| `queued` | `running` | the server picks the job (id first, then row load; a FoldX job only when a FoldX slot is free, R9) | `processQueue` → `pickNext` |
| `queued` | `queued` | no job starts while available memory (`freeRamBytes`, `services/infra/available-memory.ts`: the kernel's available memory, leaving out reclaimable file cache) is below `MIN_FREE_MEMORY_MB` (500); memory is checked before loading the row's data, the queue checks again every 2 s, logs once when the hold starts and once when it ends, and reports `getHold()` = `"memory"` (poll `queueHold`, jobs list `hold`, both via `holdFor`, which leaves jobs placed on a paired computer out), so no start time is promised. The hold is the scheduling process's own: during a handover the standby reports none. Memory is checked only when a job would start, so an idle queue is never reported held | `processQueue` |
| `queued` | `running` | a paired computer claims it | `claimForAgent` |
| `queued` | `failed` | corrupt job payload JSON | `processQueue`, `claimForAgent` |
| `queued` | `failed` | a learned memory ceiling refuses it; not a FoldX job that will run without FoldX (marked `companionOnly`, or the server cannot run FoldX now) | `processQueue` |
| `queued` | `failed` | waited longer than `foldxQueuedLeaseMs` (30 min) | `reapStaleJobs` |
| `queued`, `running` | `failed` | a person or an admin cancels | `cancelFor` → `stopJob` |
| `running` | `completed` | the worker returns | `processQueue` |
| `running` | `completed` | a computer sends a valid result | `completeAgentJob` |
| `running` | `failed` | the worker throws or times out | `processQueue` |
| `running` | `failed` | no end within `foldxReaperLeaseMs` (16 min) | `reapStaleJobs` |
| `running` | `completed` | the process restarted while it was finishing a computer's stored result (section 2) | `settleFinishingAgentJobs` → `completeAgentJob` |
| `running` | `queued` | the process restarted | `recoverInterruptedJobs` |
| `running` | `queued` | the process restarted while it was finishing a computer's result, and no usable result is stored | `settleFinishingAgentJobs` → `handRunningJobToServer` |
| `running` | `queued` | the computer gave the job back | `requeueAgentJobToServer` |
| `running` | `queued` | lease ran out, job cap passed, or computer disconnected | `reapAgentLeases` |
| `running` | `queued` | lease ran out, or the computer paused or lost its connection, while the server cannot run FoldX: the job is held for a computer (section 3) | `reapAgentLeases`, `requeueAgentJobToServer`, `holdForComputer` |
| final | deleted | older than the retention period | `pruneHistory` |

Every update names the state it expects, so a move that lost a race changes nothing and is reported as
"not yours". A change that needs several statements (submitting with the first watcher, joining, cancelling,
claiming, a computer's result, a hand-back, the end of a wait, restart recovery) is one write transaction
(`inTransaction`), so the other process never sees it half done; listeners are told, and workers aborted,
after it is saved. `addWatcher` adds a watcher only to a `queued` or `running` job, so a person who joins
while another cancels either keeps the job going or finds it ended. **Tested** (`queue-cancel-race.test.ts`).
A cancelled or timed-out server job aborts its worker (`abortJob`) and waits briefly (up to
2 s on timeout) for the child process to unwind before releasing the concurrency slot.
`abortJobsEndedElsewhere` delivers that abort when the cancel arrived through another process.

`listFor` reads queue positions and wait estimates once per response through `queueReadSnapshot`
(`server/services/infra/queue-read-snapshot.ts`). The snapshot preserves the poll methods' fair order,
FoldX and P2Rank slot counting, unknown estimates, and separate lines for paired computers. It changes no job
state. `queue-list-snapshot.test.ts` and `queue-read-snapshot.test.ts` check agreement with individual polls and a fixed query count.

The four states and the moves above are defined once, in `src/shared/jobStatus.ts` (`JOB_STATUS_MOVES`);
the server, the browser and the proofs read them from there. Three checks keep that table and the code
in step:

- `server/tests/job-status-writes.test.ts` reads every SQL statement in the server that writes a job's
  status. Only this file may write one; every UPDATE must name the status it replaces; every move must be
  in the table and every move in the table must be made by some statement. A new row starts `queued`, or
  `completed` for a cached result (`addCompletedJob`, a plain insert: an id that exists makes it throw).
- The Lean proofs in `formal/lean/JobStatus/Proofs.lean`, about the table written from that file by
  `npm run formal:export`: a final status has no move out (R5), every status that is not final can be
  ended in one move, every status is reachable, and `completed` is entered only from `running`.
- The TLA+ model `formal/tla/JobQueue.tla`, checked by TLC (`npm run formal:tlc`). It takes each SQL
  statement as one step and lets the other process write between any two, and checks R1, R3/R4, R5, R7,
  that a stored result is always its holder's own, and that a held job (section 3) waits unplaced and is
  never started by the server. Each of its four Buggy configurations brings back one known bug and must
  fail on the rule that bug breaks. Restart recovery is left out: it runs
  only while no other process writes (see the model's header). `.github/workflows/formal.yml` runs TLC and
  Lean when these files change; `scripts/__tests__/formal-models.test.ts` checks on every run that the
  Lean file is current and each model names the files it describes.

### 1b. Retired Redis (BullMQ) job-queue backend

`BiophysicalJobQueue` (`server/services/infra/biophysical-queue.ts`) now uses `SQLiteQueue` exclusively. The former BullMQ job-queue backend and Redis `task_abort` pub/sub channel have been retired; when `REDIS_URL` is set, it is used solely for optional cross-worker pre-warm claim coordination.

## 2. Paired-computer claim and lease (`agent_claims`, `lease_expires_at`)

Code: `sqlite-queue/agent-claims.ts` (`claimForAgent`, `renewAgentLease`), `sqlite-queue/handback.ts`
(`endClaim`, `holdForComputer`), `sqlite-queue/leases.ts` (`reapAgentLeases`, `beginAgentFinish`,
`settleFinishingAgentJobs`), `services/infra/agent-jobs.ts`, `routes/agent.ts`. **Tested** (R7, plus
`routes/agent.test.ts` and `biophysical-queue.test.ts`).

Protocol version: `POST /agent/register` and `POST /agent/claim` both accept an agent only when its version is in
`[MIN_AGENT_PROTOCOL_VERSION, AGENT_PROTOCOL_VERSION]` (`isSupportedAgentProtocol`, `src/shared/agentProtocol.ts`).
Any other version in a valid report gets `426 AGENT_OUTDATED`, before its report is stored and before a job is
looked for. A version that is not a whole number from 1 to 100 makes the report itself invalid (`400 BAD_REPORT`,
`parseHostReport`). Heartbeat, result and fail carry no version, so a job already claimed can still be delivered.

On a paused server (a deploy handover, section 10) only `POST /agent/claim` and the two disconnect routes
answer `503 STANDBY`. Register, heartbeat, result and fail still work there (`allowPaused` in `agentQueue`):
both processes share the queue database, so a computer keeps its lease and delivers its result to whichever
process answers.

A claim is open until it gets one outcome:

| Outcome | Trigger |
| --- | --- |
| `completed` | a valid result is accepted |
| `invalid_result` | the result failed validation; the job goes to the server once |
| `requeued`, `cancelled` | the computer reports a failure or an abort |
| `requeued` | the server restarted while finishing the computer's result, and no usable result was stored |
| `lease_lost` | the lease ran out |
| `over_cap` | the computer held the job past the cap |
| `disconnected` | the owner or the computer disconnected it, or its owner's account was disabled |
| `cancelled` | a person cancelled the job |

A claim takes the row and opens its `agent_claims` record in one write transaction
(`inWriteTransaction`), and a cancel reads the holder and fails the row in one statement, so neither can
fall between the other's two writes (issue 12).

Lease: renewed by each heartbeat (about every 20 s, lease 60 s), never shortened. While the server
finishes a delivered FoldX result it holds the lease for 15 minutes, and `reapAgentLeases` spares the
job from both the job cap and disconnect hand-backs then. A heartbeat or result for a job that is no
longer the computer's gets 410 or 409.

That 15-minute "finish" lease (`FINISH_LEASE_MS`) and the validated result (`validatedAgentFinish` in the job's
`data`: `foldxResult`, `host`, `cacheKey`) are written by one statement, `beginAgentFinish`, so a stop at any
moment leaves either both or neither. When the process starts again, `settleFinishingAgentJobs` takes each
`running` row of a computer whose lease has more than `FINISHING_LEASE_FLOOR_MS` (10 min) left:

- With a usable stored result it completes the job at once, using the companion engines' values saved so far. An
  engine that had not answered keeps its `pending` status in the result.
- Without one it hands the job to the server (claim outcome `requeued`, placement `server`).

A paused standby does neither, because the serving process may still be finishing that job. `resumeProcessing` does
not run this step either: a handover resumes the new process only after the old one has drained. A finish lease with
10 minutes or less left cannot be told from a heartbeat lease, so the row waits for its lease to run out and then
goes back as any lost lease does.

Disconnecting hands the computer's running, placed and held jobs to the server at once (`handBackJobsOf`).
A process that could not do that (it was paused, or stopped in between) leaves it to the serving process:
every 15 s `runAgentHousekeeping` does it for each revoked computer it has not handled yet. It does so once
per computer, because a repeat could take a job away while the server is still finishing its result.

Result delivery is safe to repeat: the same computer delivering an accepted result again is told
"accepted" and nothing is applied twice (`completedBy`), and two deliveries in flight at once share one run.

## 3. Placement (`biophysical_jobs.placement`)

Only meaningful while the row is `queued`. Values: empty, `agent:<id>`, `server`.

| From | To | Trigger |
| --- | --- | --- |
| empty | `agent:<id>` | the placement engine chooses the person's computer at submit |
| `agent:<id>` | empty | `releasePlacementsOf`: the computer cannot take it (offline, paused, lost/expired tool, disconnected via `handBackJobsOf`, or immediately on `/agent/claim`), or sat idle for 2 minutes. When the server cannot run FoldX, a released FoldX job is also marked `companionOnly`, as a hand-back is, but stays unplaced |
| any | `server` | the computer handed the job back |
| `agent:<id>` | empty | restart recovery (a `server` placement stays) |
| `agent:<id>` or running on it | empty, held | the computer lost its lease, paused, went offline or aborted the job, the job is FoldX, the server cannot run FoldX (`resolveFoldxReadiness`), the person did not choose "server only", and `AGENT_FOLDX_RECOVERY_GRACE_MS` (default 120000; 0 turns the wait off) is not 0: `holdForComputer` sets `agent_retry_until` and `agent_retry_for` |
| empty, held | `agent:<id>` running | any of the owner's computers claims it (`claimForAgent`): the hold ends |
| empty, held | `server` | the wait ended, or the computer disconnected on purpose (`endAgentGrace`, `DELETE /agent/self`): `expireAgentGrace`, at the top of every scheduler pass and every claim; the job then runs the companion engines only |

`server` is one-way: `claimForAgent` offers only jobs whose placement is empty or its own, so a job is
handed back at most once. A released job stays empty, so another of the person's computers may still claim it;
that computer runs FoldX, so the claim removes the `companionOnly` mark. The routing record's run-time prediction
(`expectedMs`) belongs to one computer: it is kept while the job waits for that computer and when the same one
claims it again, and dropped when another host takes the job (`recordForComputer`). **Tested**
(`queue-list-snapshot.test.ts`). A held job has no placement, but the server does not start it (`pickNext` and
`SERVER_CLAIMABLE` leave it out), it is in no queue position or wait estimate, and `mayJoin` treats it like
a job waiting for a computer. A hold applies only to recoverable endings: a lost lease, a pause, an offline
computer and a job it aborted. A failed tool, an invalid result, a size refusal, an idle computer, a
disconnect and a FoldX build that expired at midnight all give the job to the server at once. The hold and
the end of the computer's claim are one transaction (`inWriteTransaction`), because the held job can be
claimed again immediately; `JobQueue_BuggyHoldTwoStatements.cfg` shows the open claim an untied second
statement would close.

## 4. Single-flight registry (`JobRegistry`)

Code: `services/infra/foldx-job-registry.ts`; used for FoldX and P2Rank. **Tested**
(`foldx-job-registry.test.ts`; a 300-seed random-schedule probe found nothing more).

For one cache key: `idle` → `reserving` (a leader is creating the job, in `pending`) → `registered`
(`activeMap` holds the job id privately) → `released`. A registered entry is checked against the queue on every read,
so a finished or missing job clears itself, and `FoldxSubmitOrJoinResult` is discriminated on `joined` so a joined job always reports a real queue status.

| From | To | Trigger |
| --- | --- | --- |
| `idle` | `reserving` | the first caller becomes the leader; the reservation is written before the first `await` |
| `reserving` | `registered` | the leader's job is created |
| `reserving` | `idle` | the leader was refused; each waiting caller tries again, one becomes the new leader |
| `registered` | joined | later callers get the job id (`joined: true`) |
| `registered` | `idle` | `release(key, jobId)` for that job, or a read finds the job finished |
| leader's job not joinable | `reserving` again | a caller may not see that job's result; it goes through the single-flight again |

Rule: one job per key and per group of callers that may share a result. The registry is per process.

## 5. Background repair (`BackgroundRepairEntry.state`)

Code: `services/stability/foldx/background-repair.ts`. **Read**; covered by `runner-background-repair.test.ts`.

| From | To | Trigger |
| --- | --- | --- |
| (none) | `waiting` | a job skipped repair and the structure is eligible |
| `waiting` | `running` | a spare core exists, or the FoldX slot was idle for two polls |
| `waiting` | `done` | another job already cached the repaired template |
| `running` | `done` | the repair completed or was reused |
| `running` | `waiting` | preempted fewer than 3 times, or the slot was busy |
| `running`, `waiting` | `gave-up` | failure, 3 preemptions, switched off, expired FoldX build (`foldxExpired`), or no idle window within 6 h |
| `gave-up` | new entry | a request after the 6-hour cooldown |

Rules: one repair runs at a time; `waiting` and `running` entries are never evicted; a request is decided
under a `deciding` lock taken before the first `await`.

## 6. FoldX job progress

**6a. Phase** (`FOLDX_PHASES`, `src/shared/foldxPhase.ts`): `queued` → `repairing` → `modelling` →
`finalizing`, written by the worker or by the computer's heartbeat. An unknown phase is shown as unknown.
A job that goes back to the queue (restart recovery in `recoverInterruptedJobs`, or a hand-back from a paired
computer through `clearAttemptMarks`) loses its phase and its `foldxUpdate` mark: the next attempt runs FoldX
again, so it holds the FoldX slot again (R9) and shows no FoldX value until it has one. **Tested**
(`queue-requeue-foldx-mark.test.ts`).

**6b. Companion engines** (RaSP, ProtVar, StabilityOracle; `foldx-queue-job.ts`): each goes absent →
`pending` → `done`, `error` or `unavailable`. On a second run RaSP and ProtVar skip themselves when `done`
or `unavailable`, StabilityOracle when `done`. `startFoldxCompanions` is single-flight per job, and
`mutateJobData` runs the writes for one job one after another. StabilityOracle waits up to 180 s here
(`STABILITY_ORACLE_BACKGROUND_BUDGET_MS`); a wait that runs out ends as `error`, not `unavailable`, because
the model service may be there but busy. The job finishes only after the companions do
(`finishFoldxQueueJob`), so a FoldX failure can report its final status up to 180 s late; the FoldX value
itself is published early, so this is a wait and not a hang. StabilityOracle `unavailable` (the model
service could not be reached) keeps the connection error in `stabilityoracleError`; the screen says the
service could not be reached and shows that error in the detail. **Read**; covered by `foldx-queue-job.test.ts`.

**6c. ThermoMPNN** (`routes/biophysics/generate-mutant/thermompnn.ts`, `services/stability/energy-models.ts`): runs synchronously in-process against the local Python sidecar (`127.0.0.1:8000`) and settles inline with the FoldX job (or during `/remote-submissions/:token` when a cached FoldX result still refreshes ThermoMPNN). To prevent fast or companion-only jobs from finalizing before ThermoMPNN writes `remoteJobs`, the `/generate-mutant` handler (`routes/biophysics/generate-mutant/enqueue.ts` and `routes/biophysics/generate-mutant/shared-job.ts`) arms a per-job deferred gate (`createDeferredThermoGate` / `registerJobThermoSettlement` in `services/infra/foldx-job-registry.ts`) on enqueue and on pre-warm adoption, resolving it only after the ThermoMPNN promise settles; `finishFoldxQueueJob` awaits `awaitJobThermoSettlement` alongside the worker companions before reading `latestJob` and calling `enrichBiophysicalResult`. Legacy DynaMut2 and DDMut BioSig polling and their poll audit events were retired in Phase 6 (`doc/IN_SILICO_PRUNING_PLAN.md`). The verdict stored in the job row (`energetics.consensusVerdict`, `pendingTools`) is a snapshot from commit time; the screen recomputes it from engine values and uses the stored one only as a fallback.

**6d. FoldX expiry & companion-only fallback** (`services/stability/foldx/expiry.ts`, `services/stability/foldx/readiness.ts`, `services/infra/biophysical-queue.ts`, `services/infra/sqlite-queue/submission.ts`, `services/stability/foldx-queue-job.ts`): `resolveFoldxReadiness` classifies host readiness into `installed`, `expiring` (within `FOLDX_EXPIRY_WARN_DAYS`), `expired`, `available-via-agent` (via `hasOnlineFoldxAgent` in `services/infra/agent-registry.ts`), or `unavailable`. `routingMode` (`services/infra/admission.ts`) defaults to `on` outside tests (and `off` under `NODE_ENV=test`). Under `COMPUTE_ROUTING=on`, a `POST /generate-mutant` submission (`allowCompanionFallback: true`) whose placement rejection is purely tool unavailability (`isToolUnavailableReject` in `services/infra/admission.ts`, never an OOM ceiling or RAM refusal) is queued onto `server` with `companionOnly: true` rather than failing with HTTP 422. On the agent side, `offeredJobTypes` (`services/infra/agent-registry.ts`) and `jobTypesFor` (`routes/agent.ts`) exclude `"foldx"` once an agent's reported FoldX build expiry or team bundle expiry has passed at UTC midnight, releasing stranded placements immediately on `/agent/claim` or `releaseStrandedPlacements`. At execution time, `runFoldxQueueJobOnServer` re-checks `resolveFoldxReadiness()` before invoking `generateMutantPdb`: if `companionOnly` is set or `!readiness.ready` (including midnight rollover after queuing or an agent hand-back before claim, mid-run, or at delivery), it skips spawning FoldX, skips `requestBackgroundRepair` and mutant cache writes, emits `foldxUnavailableResult` (`status: "unavailable"`), and still runs and awaits all companion engines (RaSP, ProtVar, StabilityOracle, and ThermoMPNN). Speculative pre-warming (`decidePrewarm` in `services/infra/prewarm-manager.ts`) skips with `"foldx-expired"` when `buildExpired` is true. A computer that is only interrupted (lease lost, paused, offline, job aborted) does not lose its FoldX job to the companion-only fallback at once: the job is held for it for `AGENT_FOLDX_RECOVERY_GRACE_MS` (section 3). A job the server then takes while it cannot run FoldX, or that is released to it from a computer that never started it (`releasePlacementsOf`), is marked `companionOnly`, so the FoldX size limit does not apply to it (the scheduler also skips that limit for an unmarked FoldX job while the server cannot run FoldX) and a person whose own computer can run FoldX does not join it (`mayJoin`). When a paired computer is too small for the job and the server cannot run FoldX, the job still runs the companion engines on the server (`companionOnlyCanStandIn`) unless the person chose "My computer". `hasOnlineFoldxAgent` answers only for a signed-in person's own computers. **Tested** (`foldx-expiry-bridge.test.ts`, `agent-rollover-handback.test.ts`).

## 7. Pre-warm claim

Code: `server/services/infra/prewarm-claims.ts` (`inFlightPrewarms`, re-exported by `routes/state.ts`, with lazy SQLite and Redis initialization so module import never opens files or sockets), `services/infra/prewarm-manager.ts`. **Tested**
(`state-prewarm-registry.test.ts`, `state-prewarm-redis-fallback.test.ts`). Off unless
`PREWARM_FOLDX_ENABLED=true`.

absent → `claimed` (token, 47 min) → `released` (by the holder's token only) or `expired`. With Redis
configured, a claim made in SQLite during a failed Redis command still keeps others out and is released
from both stores by its owner. A claim made in memory while SQLite cannot be used works the same way once
SQLite is back.

Connections: SQLite and Redis each go `closed` → `open` on the first call that needs them. A failure to
open, a Redis client error, or a Redis connection the server closed returns that store to `closed` (the
failed connection is closed too), and the next call tries again. The same failure message is logged once
until the store opens again. SQLite sets its 5 s wait for a lock (`busy_timeout`) before it switches to
write-ahead logging (`journal_mode = WAL`), because that switch can itself meet a lock.

## 8. Circuit breaker and provider pause

Code: `server/utils/concurrency.ts` (`CircuitBreaker`), `services/infra/http-client.ts`,
`services/infra/provider-pause.ts`. **Tested** (`server/utils/circuit-breaker.test.ts`, `provider-pause.test.ts`).

**8a. Circuit breaker**, one per host. 5 failures open it; cooldown 60 s with ±20 % random spread.

| From | To | Trigger |
| --- | --- | --- |
| `CLOSED` | `OPEN` | 5 failures in a row |
| `OPEN` | `HALF-OPEN` | a caller asks after the cooldown; that caller gets the one trial |
| `HALF-OPEN` | `CLOSED` | the trial succeeds |
| `HALF-OPEN` | `OPEN` | the trial fails |
| `HALF-OPEN` | `HALF-OPEN` | the trial never reported (its caller was aborted); a new trial after one cooldown |

Rules: one trial at a time; other callers fail at once with "temporarily unavailable" while it runs.
`isAvailable()` only looks; `canExecute()` takes the trial. Health probes, caller aborts and timeouts the
caller imposed are not counted as failures.

The breaker is shared by every caller of a host. A caller whose timeout is shorter than the provider's
usual answer time passes `cappedByCaller: true`, so running out of its own time is not counted. The
predictor's Ensembl VEP lookups (8 s against 10-30 s measured) do this: before, a few analyses opened the
`rest.ensembl.org` breaker and coordinate translation skipped Ensembl VEP for the whole cooldown.

**8b. Provider pause**, one per host: `ok` ⇄ `paused until T`. A 429, or a 503 with `Retry-After`, sets it
(5 s by default, at most 10 s); a later answer can lengthen it, never shorten it.

## 9. Egress governor and cache fills

**Read**; covered by `egress-governor.test.ts`, `cache-registry.test.ts`.

**Governor** (`services/infra/egress-governor.ts`), per provider and lane: a call is `sent` at once,
or `waiting` → `granted` / `refused` (its deadline or 120 s passed) / `aborted`. Rules: at most
`maxConcurrent` in flight; among waiting people, whoever was served least recently goes next; pre-warm
(`system`) waits until no person waits or 30 s passed; the rate halves on a rate-limit answer (once per
5 s) and rises 5 % after 20 successes; a learned rate is forgotten after an hour. A provider with waiters,
calls in flight or a refill timer is never evicted.

**Cache fill** (`services/infra/cache-registry.ts`): memory hit → database hit → one fill per key for all
callers (`inFlightFills`) → stored, or an expired entry served when a provider limited the fill. A result
built from an expired entry is returned but not stored.

**Literature search** (`searchGeneLiterature` in `server/services/llm/literature-rag.ts`): a fresh cached set is served; otherwise one live Europe PMC search runs per cache key (`inFlightSearches`) and every caller waits on it with its own abort signal. The search stops after 25 s, retries once (250 ms later, only if 4 s remain) on a 5xx answer, an HTML error page or a dropped connection, and ends `degraded` (the gene's cached rows, with no hit count) if it fails. A caller that leaves does not stop the search while another caller waits; the last caller to leave aborts it. A forced search (`force`) always runs its own request. The AI summary's selection (`selectSummaryCitations`) reads page one of its searches within 12 s, then pages deeper only while 2.5 s remain; a scope that stopped early is `error`, and a scope that stopped on the time floor stays `complete` with `truncated`. Each cached search has two times: `synced_at` is its last browse sweep, and `embedded_at` is its last sweep that also tried to embed the papers, so a browse sweep never counts as an embedding sweep.

**Europe PMC breaker** (`pmcCircuit` in the same file): one `CircuitBreaker` (states and triggers in section 8a) shared by the search, the deeper pages, the curated PMID lookup and the embedding sync. A refused call sends nothing and is not counted as a failure, so it neither extends the cooldown nor ends the running trial. An answer that lacks a requested PMID still counts as a success, because the service answered. **Tested** (`literature-rag.test.ts`).

**Analysis row** (`executeSaveVariantAnalysis` in `services/infra/analysis-db-core.ts`): absent → `core` → `core + structural`, or straight to `core + structural` when the structural save lands first. Neither save is awaited, so a core save can land second. It then replaces the evidence but keeps `_internal.structuralIdentity`, and keeps the stored burial reading when it has none of its own. This holds only when both saves record the same identity and the structural save is no older than `coreAnalysisMs` + `structuralTailMs`; otherwise the core save replaces the whole row. **Tested** (`analysis-db.test.ts`).

## 10. Deployment role and process lifecycle

Code: `deployment-role.ts`, `deployment-control.ts`, `graceful-shutdown.ts`, `deploy/rollout.py`.
**Tested** (`biophysical-handover.test.ts`, the two-process queue test, `graceful-shutdown.test.ts`).

**ThermoMPNN refresh after a cache hit** (`routes/biophysics/remote-submissions.ts`, `services/infra/remote-submission-store.ts`; **tested** in
`biophysics.test.ts`):
a cached FoldX result is answered after at most 1.5 s of waiting for ThermoMPNN, so the call can outlive its request.
`trackThermoRefresh` lists it in `activeBackgroundTasks` until its outcome is stored, whether it succeeded or failed,
so the handover drain below waits for it. Aborting the task at shutdown ends the wait with an `error` outcome. The client
collects the answer with a token, whose row in `remote_submissions` (`shared_state.sqlite`) both processes can read:
`pending` → `settled` (the outcome is written) → deleted after `REMOTE_SUBMISSION_TTL_MS` (10 min).
`GET /remote-submissions/:token` uses its own memory first. For a token it did not hand out, it reads the row every
250 ms until the row is settled, the client leaves, or `REMOTE_SUBMISSION_WAIT_MS` passes (`settled: false`). No live
row means 404.

| Machine | States | Moves |
| --- | --- | --- |
| Role (file `.deployment-role`) | `active`, `paused` | `/internal/deployment/pause` and `/resume`; the file is written first, then the queue changes. A bad file stops start-up. |
| Queue processing | running, paused | `pauseProcessing` stops the timers and reapers; running jobs finish. The pause closes no connection of its own: the rollout waits for in-flight requests to end. No route caps its own whole response, so the only bound covering every route is `drain_timeout` (1800 s) in `deploy/rollout.py`. The longest single waits are `POST /thermompnn-submit` at `THERMOMPNN_SIDECAR_TIMEOUT_MS` (150 s), `POST /analyze-variant-narrative` at `NARRATIVE_REQUEST_DEADLINE_MS` (130 s), `GET /remote-submissions/:token` at `REMOTE_SUBMISSION_WAIT_MS` (75 s) and `POST /agent/claim` (25 s); the NDJSON analysis streams run on per-stage budgets with no timer on the response as a whole, and the agent and FoldX bundle downloads stream files with no server timer at all. Until 2026-12-27 (#364) it also called `closeJobEventStreams` to end open `GET /jobs/events` streams, which could each hold a socket for five minutes; the browser's last subscriber went with the job-poller hook on 2026-11-24 (`a9cc9342`) and the endpoint itself was removed. `resumeProcessing` restarts the queue timers and reapers. A closed queue cannot resume. |
| Process | serving → closing → exited | `SIGTERM` or `SIGINT`: stop accepting connections, run the hooks (sidecar, background tasks, queue awaiting a bounded worker drain before closing SQLite, pools, temp files), close the connections still open, exit 0. A `gracefulShutdownWatchdogMs` (default 10 s) watchdog forces exit 1. |

Handover (`rollout.py`): start the new generation paused (`SQLiteQueue` skips interrupted-job recovery, row backfills in `migrateJobLabels`, and dropping/recreating existing triggers in `ensureTriggerSql` while keeping additive schema columns/tables/indexes safe) → wait until ready (`server/deployment-control.ts`:
the sidecar's `/health` says `healthy`, `ready`, and `model_loaded: true`, which since 2026-11-18 means at
least one local model, StabilityOracle or ThermoMPNN, passed its start-up check; it meant "VESM is loaded"
before the language models were retired) → pause the old one → wait
until it has no requests, jobs or background tasks → resume the new one → stop the old one. Rollback is
the same the other way and never force-stops a busy process. Both processes answer requests during the
drain, which is why R8 matters.

The deploy gate (`production/deploy`) is its own machine: pending → success / failure. `cd.yml` marks
the commit pending when it dispatches and success once the public `/api/v1/version` serves it; the
drift watch finalises whatever the runner left open. It fails the gate when production provably will
not serve the commit — a CD run that concluded non-success, a tip whose CI push run finished without
success, or a green CI that produced no CD run — and succeeds when the two revisions match. A commit
whose CI is still queued or in progress, or that is younger than ten minutes (CD_TRIGGER_MINUTES), is a
notice: a deploy can still arrive.

A promise that fails with nobody listening is logged and the process keeps running
(`keepRunningOnUnhandledRejection`). A thrown error still stops it.

## 11. Accounts and credentials

Code: `server/auth/*`, `routes/auth.ts`, `routes/admin.ts`, `routes/agent.ts`. **Tested** for pairing and
computers (`agent.test.ts`, `auth.test.ts`); the rest **Read**.

| Machine | States and moves |
| --- | --- |
| User | `active` ⇄ `disabled`. Disabling removes sessions, revokes computer tokens and cancels the user's jobs. The last active admin cannot be disabled or demoted. |
| Session | valid → deleted (sign-out) / expired (14 days) / idle (24 h) / user disabled. Sign-in commits the last-login timestamp, throttle clearance, and session insert in one post-scrypt CAS transaction (`completePasswordLogin`); `/auth/change-password` checks the live session and prior password hash before updating the hash and revoking other sessions in one CAS transaction (`rotatePasswordForSession`). |
| Sign-in throttle | `fresh` → `counting` → `locked` (5 failures for an email or setup secret, 20 for an address, 15 min) → `fresh`. Sign-in, `/auth/change-password`, `/setup`, and pairing redeem call `reserveAttempt` synchronously before async hashing/checking so parallel guesses cannot pass the limit; the Nth attempt runs and locks attempt N+1. A success calls `recordReservationSuccess` (clears non-`ip:` counters and decrements `ip:` back to its prior count in the same window) or `releaseAttempt` (pairing redeem / non-credential refusal). When `EDGE_SHARED_SECRET` is configured, `edgeClientIpMiddleware` validates `X-Edge-Auth` + `X-Edge-Client-IP` and strips both headers so `req.ip` is the visitor address rather than the edge proxy. |
| Invite | `unused` → `used` / `expired` / `replaced` / withdrawn. Checked before password hashing and again before it is used, in one transaction. |
| Password reset link | `unused` → `used` / `expired` / `replaced`. Checked read-only via `getPasswordReset` before password hashing; consuming the link, setting the password hash, and deleting sessions run in one transaction. |
| Live telemetry reads | `GET /diagnostics`, `/capabilities` and `/sidecar-health` need a signed-in user or the `APP_API_TOKEN` service principal (`401 SIGN_IN_REQUIRED`) when `AUTH_MODE=accounts`. `legacy` and `hybrid` keep them open to anyone, because both promise "reading: anyone" in `doc/ACCOUNTS.md` and a signed-out browser draws its service rail from them without sending a token. `/health` and `/version` are never gated. The guard is `requireSignInWhenAccountsOn` in `server/auth/middleware.ts`, applied at each of the three routes; `auth.test.ts` pins all three modes. |
| Pairing code | `unused` → `used` / `expired` (10 min) / `replaced`. Checked (owner active, fewer than 10 computers) before it is used (`pairingCodeOwner`, then `consumePairingCode`). The checks, using the code, the throttle release and storing the computer token are one transaction (`inTransaction`), so a failure leaves the code unused. |
| Computer token | `active` → `revoked` (by the owner, the computer, or the user being disabled). Revoking hands its running jobs back at once (`handBackJobsOf`), or within 15 s by the serving process when the revoking one could not (`runAgentHousekeeping`). A paused server answers the two disconnect routes `503 STANDBY` and revokes nothing; disabling a user still revokes there. A claim long poll already waiting checks `isAgentTokenRevoked` every second and answers 401 instead of taking a job. |

## 12. The agent's own loop (on the paired computer)

`deleteExpiredPairingCodes` removes expired codes and used codes with two indexed deletes in one
transaction. A code that matches both conditions is removed once; an unused, unexpired code stays.
A paused server (a deploy handover) answers `POST /agent/claim`, `DELETE /me/agents/{id}` and
`DELETE /agent/self` with `503 STANDBY`. A refused claim goes through the `offline` backoff below. A refused
`disconnect` is tried again twice, 10 s apart; if it is still refused, the computer keeps its token, stays
connected, and the setup page says so. Any other failed disconnect still forgets the token.

Code: `server/agent/worker.ts`, `client.ts`, `deliver.ts`, `tools.ts`. **Tested** (`server/agent/agent.test.ts`,
`deliver.test.ts`).

Connection: `unpaired` → `connected` ⇄ `offline` (backoff 2 s doubling to 60 s); `revoked` on a 401 or
unusable saved address; `outdated` on a 426. Manual disconnect, a 401 revocation, and an invalid saved
address all run `clearWorkspaceCredentials`, which clears the token, agent id and team bundle metadata,
erases a `team` FoldX copy and FoldX staging dirs via `eraseFoldxArtifacts` (leaving a `guided` copy
intact), and refreshes tool status. Job: `claiming` → `running` (heartbeats) → `delivering` → back to
`claiming`; a 410 or 401 heartbeat aborts the tool. Heartbeats continue while the outcome is delivered. A
delivery that fails on the network or with 429/5xx is tried again after 5 s and 20 s while the job is
still the computer's; any other answer is final, and the lease then returns the job to the server. Before
registering, claiming, or rendering the setup page, `needsExpiryRefresh` re-probes FoldX once its reported
build expiry crosses UTC midnight so a live agent stops offering an expired copy immediately; a
guided-FoldX agent whose workspace shares a newer team bundle can switch via `switchToTeamFoldx`.

A new FoldX copy (team bundle, switch, or a dropped zip) is unpacked beside the live folder and run through
the self-test there (`foldx-install.ts`, `installIfItPasses`); only a pass replaces the live copy, leaving
a `guided` copy untouched on failure. When `syncTeamFoldx` sees a superseded team bundle version, it erases
the old team copy and clears `foldxBundleVersion` before attempting the replacement so a failed replacement
never leaves a stale binary reporting `ready`; a failed team bundle is not downloaded again until the
workspace shares a new version. With `AGENT_FOLDX_SOURCE=guided` the computer never installs or switches to
the team bundle (`switchToTeamFoldx` answers 409 on the setup page), but it still erases a team copy the
workspace revoked or replaced. A bundle that expired is reported by the server as `foldxBundleExpiredOn`,
so the agent says "Team FoldX bundle expired on <date>" and not that the workspace removed it. JRE and
P2Rank archives unpack atomically via `unpack` into a `.staging-*` folder before renaming into place; on
startup `enterAgentHome` restores a single `foldx.replaced-*` backup when FoldX is missing and still
expected, then sweeps leftover tool staging/backup dirs, `scratch/*` job folders, and `downloads/*.part`.

## 13. Sidecar supervisor

Code: `server/sidecar-supervisor.ts`. **Tested** (`sidecar-supervisor.test.ts`).

| State | Entered | Left when |
| --- | --- | --- |
| `stopped` | start, or after `stop()` | `start()` |
| `external` | `start()` while `SIDECAR_URL` names another host: no process and no health loop | never; that host runs its own sidecar |
| `running` | spawned; a 180 s start-up grace begins | the process exits or emits a spawn error |
| `backoff` | exit or spawn error (`scheduleRestart`) while not shutting down | after 2 s × 2^(n−1), at most 60 s |
| `offline` | 10 restarts in a row | the health loop sees 3 failed probes with no process and no timer, and respawns |

The restart counter resets after 30 s of stable running or one healthy probe. An unresponsive process
(3 failed probes, one per minute after the grace) is killed and restarted. A probe may take 10 s, so its
answer counts only when the supervisor is not stopping and `spawnGeneration`, which goes up at each process
start, has not changed since the probe was sent: a late answer about an old process never stops the new one.

A running process is not a usable one. The sidecar's `/health` says `state: "ready"` once nothing is loading,
which is also true after every model failed, so `/diagnostics` and the `SidecarAdapter` check report it ready
only with `model_loaded: true` as well. `/capabilities` reports each engine from its own model:

| Model status from the sidecar | Engine status |
| --- | --- |
| `ready` | `ready` |
| `loading`, `downloading` | `warming_up` |
| `failed` | `unavailable` |
| `standby`, not reported, or sidecar unreachable | `standby` |

## 14. Client FoldX poller (`executeFoldxPipeline`)

Code: `src/services/pipeline/foldxService.ts`. **Tested** (`foldxService.test.ts`).

`submitted` → `queued` ⇄ `running` → `completed` / `failed` / given up. Poll spacing ramps progressively through `INITIAL_POLL_DELAYS_MS` (`250`, `500`, `1000`, `2000`, `3500` ms) and then `5000` ms steady-state (scaled by `pollDelayScale` in tests). Two budgets: queue wait (`CLIENT_FOLDX_QUEUE_BUDGET_MS`, 30 min) and execution (`CLIENT_FOLDX_POLL_BUDGET_MS`, 1000 s, longer
than the server's job cap). A return to `queued` starts both again. Three HTTP error answers in a row end
the run (lost contact is handled below). Every write checks that the run is still the active one.

Losing contact is not a failure: a network error or a 502/503/504 answer keeps the loop polling, and
only `CLIENT_FOLDX_LOST_CONTACT_MS` (5 min) without reaching the server ends the run, with
`LOST_CONTACT_MESSAGE` (the job may still finish on the server). A queue or execution deadline that
passes while contact is lost, and a body cut off after the headers, also count as lost contact; contact
counts as restored only once a usable body arrives. Other HTTP errors still end it after 3
in a row. A run that ends by losing contact returns `"lost-contact"` and does not start the 15-min re-run
cooldown (`recordBiophysicsAttempt`), so the next load can read the server's result. **Tested**
(`foldxService.test.ts`, `workflowOrchestrator.test.ts`).

### P2Rank pocket poller (`waitForPocketJob`)

Code: `src/api/structureApi.ts`, `src/hooks/useBiophysicalModeling.ts`. **Tested**
(`structureRefTransport.test.ts`, `useBiophysicalModeling.test.tsx`).

It follows the FoldX rules above with the same constants: 30 min in the queue, 1000 s of execution, both
started again by a return to `queued`, 5 min of lost contact (a network error, a 502/503/504 answer, or a
body cut off after the headers), and an end after three other HTTP errors in a row. It differs in three ways:
it polls every 2 s from the start, it reports no progress, and lost contact ends as an ordinary pocket error
that asks the reader to try again. (It used to stop after 60 polls, about 2 min, queue time included, and on
the first 502: F-08, S9-06.)

A manual retry (`fetchPocketInfo`) belongs to the variant it was started for. A viewer reset, a new analysis
run, a change of gene or variant, a newer retry, or unmounting the hook aborts it (`abortWhenOvertaken`). An
aborted retry writes no pocket and no error, and leaves the newer run's spinner alone.

## 15. Client analysis pipeline stages

Code: `src/services/pipeline/workflowOrchestrator.ts`, `pipelineRun.ts`, `resultMerge.ts`, `storedAnalysis.ts`, `biophysicalService.ts`.
**Tested** (`resultMerge.test.ts`, `pipelineRun.test.ts`, `runOwnership.test.ts`, `staleRunWrites.test.ts`, `restoredRun.test.ts`).

Stages: `core`, `coordinates`, `landscape`, `structural`, `multimer`, `ppi`, `narrative`, `literature`.
Outcomes: `running`, `complete`, `degraded`, `error`, `skipped`.

Rules: a stage's patch may not overwrite another stage's evidence (`mergeResultPatch`). When core fails,
stages still `running` become `skipped` and core becomes `error`. At the end of a run,
`settleUnreportedStages` settles any stage still `running` (except `coordinates`): `complete` when its
evidence arrived, `error` when it did not, and `complete` for a stage with no evidence field of its own
(narrative, literature have their own writers). The `structural` stage is the exception: it owns no field
of its own (it refines the core's burial reading and rule insights), so a `structural` stage still
`running` becomes `error`, and the interrupted refresh is re-run. A result saved in the middle of a run
records no outcome for a narrative or literature search still running. A cached result with a `running` or
`error` stage, or with no `structural` outcome at all, is re-run when opened (`stagesToResume`), and each
resumed stage is marked `running`. Fields a result saved before 2026-11-18 may still carry from the retired
protein language models (`esm2Eval: { loading: true }` and the like) play no part in this.
Responses for an old request are ignored.

`createPipelineRun` (`RunLedger` `state`: `active` | `failing` | `failed` | `stopped`) is the only answer to "is this run still current?" (`isStale`) and "may evidence still
land?" (`acceptsEvidence`, closed once `stopEvidence` transitions `failing` to `failed` after the error state is committed). Ownership rule for activity flags: **only the
current run writes them, and a new run starts by lowering them** (`executeAnalysis`). A replaced run writes
nothing. Once core has landed, nothing can turn the run into a core failure: a failed narrative refresh is
logged and the evidence stays. A stage with no outcome after core finished shows as `unavailable`, never
`pending`, so a finished run always reaches its full count.

Run monitor rows (`src/shared/workflowStatus.ts`, Evidence row in `evidenceStageStatus.ts`): a stage that
finished with part of its work missing is `degraded` ("partial"), never `complete`, and the row names every
missing part. Evidence is `degraded` when ClinVar's lookup failed or timed out, when gnomAD failed or timed out,
or when gnomAD was read from the local stand-in (combined frequency only: no ancestry groups, no FAF95); an
answered ClinVar query with no record reads "No record". Structure is `degraded` when coordinates loaded but
the `multimer` or `ppi` stage ended in `error` (a `skipped` one is still `complete`). Landscape is `degraded`
when the residue window loaded but the whole-protein overview failed. Energetics hides the median ΔΔG while
counting engines are still running (`provisional`) and adds the AlphaFold pLDDT to its row below 70 without
changing the status, because low confidence is context, not a failed engine. Insights and Report read the shared
three-state run status (`runStatusOf` in `insightsEvidence.ts`): `running` → `progress`, `gaps` → `degraded`,
and `complete` → `complete` (appending `· Optional AI running` while optional narrative synthesis is still in
flight). Tested in `workflowStatus.partialOutcomes.test.ts`, `workflowStatus.hardening.test.ts`, and
`pipelineReadiness.test.ts`.

Saved analysis row (`variant_analyses`, `isStaleCachedPayload` in `analysis-orchestrator.ts`): a row that is missing
criterion evidence a new run could still get (`hasRetryableSourceFailure`: a source timed out or failed, or gnomAD
was read from the local stand-in) is fetched again on the next visit, after a 5-minute back-off. The browser's saved
copy uses the same rule (`getCachedVariant`). `updated_at` is the date of the EVIDENCE: a write that only refines a
saved row (the structural stage, the self-healer) passes `refinesRowAt`, keeps that date, and is dropped when a newer
analysis replaced the row. A row is served for 30 days and deleted 30 days after that. "Re-run" sends
`maxEvidenceAgeMs`, the time since the reader asked, so the server does not answer with an older row.

Restoring a saved result (`storedAnalysis.ts`): every route asks `isServableStoredResult`. A saved result that still
counts a `PM2` today's rule withholds (`recordsHeldPm2`) is not servable, and the server cache treats such a row as
stale, so both recompute it once. `restoreStoredArtifacts`
replaces all viewer data as one step, writing empty for anything not saved, so one variant's structure or ΔΔG
cannot stay beside another. A page reload paints without a run only when `reloadMayPaint` says a run would have
nothing to do and the cached allele matches any exact allele carried by the URL. Address-bar synchronization
waits for a result, so it preserves the incoming allele until reload restoration reads it. Otherwise the reload
replays the URL's exact coordinate when present, or the original submission from Recents. Directions and
numbering answers remain part of the saved context.

Evidence written by both core and structural (`ruleBasedInsights`, `disruptionPredictor`): once structural has
written, core may not replace it, so the order of the two responses does not matter. The narrative flag is
lowered by a run only when no request to rewrite the summary is in flight (`narrativeActivityOutstanding`).

FoldX cooldown (`recordBiophysicsAttempt`): written when a run **finishes** (success or failure), keyed by
variant and conditions. An abandoned or reloaded run records nothing, because sending it again joins the
running server job (section 4) or reads the server's cache.

`shouldRunBiophysics` allows a re-run 15 min
after an attempt, unless FoldX cannot run here and no companion engine failed. A failed companion engine here
includes a StabilityOracle timeout or busy answer (the server then reruns StabilityOracle beside the
cached FoldX value), or a synchronous ThermoMPNN error/busy failure, but not a StabilityOracle rejection
of the structure, which would only repeat. StabilityOracle has no retry control of its own.

ThermoMPNN can be retried on its own (`src/components/energetics/RetryThermompnn.tsx`) through
`POST /api/v1/thermompnn-submit`, sending the wild-type template FoldX started from. ThermoMPNN's local
sidecar answers synchronously with a value, so its control writes `done` plus the value and clears
`thermompnnError` itself. Its control appears only after a terminal `error`/`unavailable`/`busy` status,
and stays disabled while FoldX is still running, because every request it sends would queue behind the
same CPU work it failed on. A 15 s cooldown (`RETRY_COOLDOWN_MS`) follows every attempt, so a busy CPU
sidecar is not flooded. ThermoMPNN's sidecar budget (`THERMOMPNN_SIDECAR_BUDGET_MS`, 120 s, sent as
`X-Budget-Ms`) is shorter than its own wait (`THERMOMPNN_SIDECAR_TIMEOUT_MS`, 150 s), so the model server
can refuse a pass it cannot start (`503 busy`) and that refusal reaches the reader instead of being cut off
by the client's own timer. Both stay below `BACKGROUND_REMOTE_TIMEOUT_MS` (180 s), the signal that wraps
companion submissions in `routes/biophysics/generate-mutant/thermompnn.ts`; `server/tests/sidecar-budget.test.ts` fails if the nesting breaks.
Two concurrent analyses of one variant share a single ThermoMPNN submission (`thermompnnPromise`); because
that promise carries a value or a refusal rather than a pollable job id, it is released the moment it settles —
`releaseThermoSubmission` — so a second analysis re-submits instead of inheriting an old busy answer.
Legacy BioSig client polling, DynaMut2/DDMut routes, and DynaMut2 retry controls were retired
in Phase 6 (`doc/IN_SILICO_PRUNING_PLAN.md`).

The structural stage (`fetchProgressiveStructuralAssessments`) is one streamed request for the burial
refresh and the rule insights: heartbeats keep it alive, its bounded silence is
`CLIENT_STRUCTURAL_REQUEST_BUDGET_MS`, and the server bounds the refresh itself with
`CONFIG.timeouts.structuralTailMs`. It ran four protein language models with their own budgets, remote
tiers, VESM fallbacks and a remote failure memory until 2026-11-18; those were removed with the models
(`doc/PROTEIN_LANGUAGE_MODELS_DECISION.md`).

## 16. Machines listed only

| Machine | Where | States |
| --- | --- | --- |
| Trace run | `src/types/devConsole.ts` | `running`, `completed`, `failed`, `cancelled` |
| Service fetch | `server/services/orchestration/payload-assembler.ts`, `src/shared/serviceStatus.ts` | `ok`, `not_found`, `timeout`, `error`, `unsupported-build`, `stand-in`. `timeout` and `error` mean the source gave NO ANSWER: `isUnansweredSource` is true, so `hasRetryableSourceFailure` reports the saved analysis as unfinished and the run is asked again. `not_found` means the source ANSWERED and holds no record, so the run is finished and kept (14 to 30 days). `fetchCoreVariantData` separates the two by whether the reader's promise rejects, so a reader called through it must throw when its provider does not answer. Two kinds of reader cannot: `fetchStringInteractionsWithStatus` carries `status: "failed"` in its answer instead, because the stage needs the partner list as well, and the dbNSFP readers (`queryDbnsfpOrg`, `queryMyVariantDbnsfp`) return the sentinel `"unreachable"`, because they are asked as a ladder and a throw would stop the next source being tried; `firstDbnsfpAnswer` gathers that into `DbnsfpOutcome.unreachable` and the composite then marks its base models `timeout`. The ladder's FIRST rung, the local store, does throw: `queryLocalDbnsfpVariant` and `resolveStoredGeneSymbols` no longer swallow a SQLite failure, and `localAnswer` turns the rejection into the same `"unreachable"` sentinel. A store that cannot be OPENED never reaches a query, so the throw cannot report it: the probe decides that case, and `isLocalDbnsfpStoreUnreadable` separates the two facts `isLocalDbnsfpAvailable` had shared — this machine has no store (absent file, placeholder under `MIN_USABLE_BYTES`, or `ENABLE_LOCAL_DBNSFP=false`), versus this machine's store is present, past the placeholder size, and could not be read (half-copied file, corrupt page, disk error). Only the second is an outage; a database that OPENS and reports no `variant_scores` table or no rows has answered, so an empty development store does not report an outage on every run. `localAnswer` and `fetchLocalPopulationFrequencies` each read that flag before their availability gate, and `queryLocalDbnsfpVariant` throws for the callers that ask it with no gate of their own (the VEP enrichment). Before 2026-12-26 both returned the "no such row" answer instead, so a store that was installed and could not be read (file replaced under a running container, disk read error, corrupt page) was recorded as a measured absence whenever the two thinner remotes also held no record — and the local build is the richest of the three. That left `modelStatus.base` unset, so `hasInterruptedPredictorReadings` was false and the analysis was saved as finished with REVEL, BayesDel and ESM1b all null, which is what PP3 and BP4 are drawn from. That throw reaches `core-data-fetcher`, which catches it around `fetchLocalPopulationFrequencies` (the reader itself has no catch) and marks the local table failed, and the VEP enrichment catches its own; the gene-numbering and landscape readers keep their own catch and degrade to "nothing known" exactly as before. Which answer counts as a real absence is decided per provider, and by the BODY rather than the status code alone: UniProt answers 200 with `entryType: "Inactive"` for an entry it no longer carries and 404 for an accession never issued, but a 200 with no `primaryAccession` is no answer at all; PDBe answers 404 or an empty row array, but a 200 that does not name the accession is no answer; STRING answers 404 carrying its own `{"Error": "not found"}` envelope, and a 404 carrying anything else (a proxy's HTML page) is no answer; PDBe's SIFTS mapping, its residue listing and RCSB's legacy PDB file answer 404 for a mapping, chain or entry they do not hold — for RCSB that is an entry too large for the legacy format, which exists only as mmCIF. `pdb/entry/experiment/{id}` does NOT: for an id it does not hold it answers HTTP 200 with `{}` (checked against the live API on 2026-12-27). So `pdbe-entries.ts` reads 404, and a 200 that does not name the entry, as absences, and throws for any other status; RCSB's file also throws on a 200 carrying no ATOM records, which is a proxy or error page rather than coordinates. That one mattered because `ppi.ts` collapsed "PDBe has no solved complex of this protein" and "PDBe did not answer" into the same `kind: "none"`, and `analyzeBindingShift` answers `none` by MODELLING the complex with Boltz-2 — the one case its own documentation reserves for a protein with no solved complex. A PDBe or RCSB outage therefore produced a ΔΔG_bind measured on a predicted structure, labelled `source: "boltz-2-model"`, with nothing saying a solved complex existed and was merely unreachable. `experimentalWildType` now has a fourth outcome, `kind: "failed"`, which `analyzeBindingShift` reports as `status: "failed"` and never models over. Three more readings answer with it as of 2026-12-27, each one a check that did not answer rather than a check that answered and did not verify: RCSB's entry reading (`entryKinds: "failed"`), without which no entry carries a `context` and the filter that excludes amyloid fibrils and crystal-packing contacts silently excludes nothing — an RCSB outage was putting DDMut-PPI on whatever the entry really is and labelling the result `experimental`; PDBe's residue coverage when it did not answer at all (`coverage === null`), which was reported as `unverified`, i.e. "Not measured" with no retry offered, the same words used when coverage DID answer and did not verify the span; and the per-entry method reading, whose failure escaped the function entirely and reached the route's own catch, which answered the client HTTP 400 BAD_REQUEST — "your request was malformed" for a provider outage. Note that `fetchWithRetry` retries 429 and 5xx and THROWS when they run out, so a reader's own status rule decides only the statuses handed back to it — the 4xx family; both halves are tested. NCBI's ClinVar esearch answers 200 carrying an `idlist` (empty for a genuine zero-hit search), and a 200 carrying an `ERROR` string or no `idlist` at all is no answer. That last one mattered because `fetchClinVarData` turns an empty id list into the classification string "Not found in ClinVar", which `fetchCoreVariantData` reads back as `not_found` — so until 2026-12-26 an esearch outage ("Can't run executor", its own wording under index load) was saved as a finished analysis stating that ClinVar holds no submission for the variant, which PS1, PP5 and BP6 all read. The esummary step reads a PER-ENTRY `error` ("cannot get document summary" for an id ClinVar does not hold), which is an answer about one record; it did NOT read a whole-reply failure, and its schema left `result` optional while `summaryData.result || {}` turned a missing payload into an empty one, so a summary outage reached the same "Not found in ClinVar". Since 2026-12-27 both steps refuse a reply with no result payload. The rule does not depend on which wording NCBI sends, because that varies and was not measured: a reply with no payload has not answered. The same rule applies to the same endpoint in `identifier-intake.ts`, where a `VCV…` lookup was answering 404 `IDENTIFIER_NOT_FOUND` for an outage. `server/tests/outage-is-not-absence.test.ts` holds all three readers to both halves, `conservation-dbnsfp-outage.test.ts` holds the dbNSFP ladder to it for the two remote rungs and `dbnsfp-local-outage.test.ts` for the local one, `clinvar-outage.test.ts` holds both ClinVar steps to it, `identifier-intake.test.ts` holds the identifier step's three providers to their shared deadline and its ClinVar and Ensembl lookups to the same outage rule, `ppi.test.ts` holds the binding-shift readings to it, and `core-data-fetcher.test.ts` follows a rejection through to the retry decision for UniProt and PDBe — STRING's test checks only that the status is recorded, because STRING does not reject and is not retryable. Besides the criterion sources, `pdbMapping` is retryable, because the structure it chooses is what the stability engines measure; `stringInteractions` is not, being context beside the evidence |
| Multimer | `src/shared/contracts.ts` | `success`, `monomeric`, `not-modelled`, `failed`, `not-requested`, `running` |
| Engine and provider state | `src/shared/engineStatus.ts`, `src/shared/providerStatus.ts` | engine vocabulary; provider `connected`, `configured`, `degraded`, `unreachable`, `not-configured`, `checking`, `stale`. A health record may carry `state: "slow"` (today only Europe PMC, `server/services/external-api/adapters/service-adapters.ts`: its check ran out of time, `EUROPE_PMC_PROBE_TIMEOUT_MS` in `src/shared/europePmcBudgets.ts`, rather than being refused); `src/components/telemetry/dataSourceCards.tsx` shows that row as `degraded` with "Slow to answer", not `unreachable` |
| Health reading | `src/stores/diagnosticsStore.ts` | one reading shared by all readers; `lastCheckFailed`, `coveragePending`; polled every 60 s only while a live reader is mounted and the tab is visible; rows go `stale` (`Out of date`) after a failed check — including one that failed before any reading arrived — or three missed polls; a caller waiting for the first reading gives up after `FIRST_READING_DEADLINE_MS` (15 s) rather than waiting on a request that never answers |
| Locus resolution outcome | `src/shared/locusResolution.ts` (`locusRecoveryAction`), `server/services/prediction/predictors/vep-orchestrator.ts` (`fetchPredictorsFallback`) | resolved, or `failureKind` `ambiguous-allele`, `multiple-candidates`, `transient-provider`, `incomplete-evidence`, `not-found`, `invalid-notation`, `unknown`. `multiple-candidates` holds every candidate allele of a protein-only input, named on GRCh38 by ProtVar, and queried in gnomAD on its own (the Evidence status in `src/shared/workflowStatus.ts` therefore does not call population evidence unassessed when those per-candidate readings exist); when MyVariant.info names an allele ProtVar does not list, the outcome is `incomplete-evidence`; it is retryable (and not cached) only while a candidate's lift failed temporarily, and asks for the allele when a lift failed for good. `LOCUS_POLICY_VERSION` 4 retires cached fallback results from before this state. The coordinate route marks its own result retryable when the answer came only from the reference-base confirmation rung (`UCSC_COORDINATE_SOURCE`): that rung never carries a score, so reaching it means the local dbNSFP file, Ensembl VEP and MyVariant all failed to answer, and the empty score set describes the providers rather than the variant. Before 2026-12-26 that result was stored for 14 days, so one Ensembl outage told every later reader the variant has no AlphaMissense and no CADD score — which is what PP3 and BP4 read. The locus is still returned to the caller, so gnomAD and the population evidence are unaffected; only the storing is refused. A protein-only missense input first takes a fast path (`protein-locus-fast-path.ts`): ProtVar, waited for at most `PROTVAR_WAIT_MS` (2,500 ms, not counted against its circuit breaker), and the local dbNSFP store are read together. When every stored allele is one ProtVar lists, one allele is resolved by its coordinate and several become `multiple-candidates`, with no Ensembl VEP protein-notation or MyVariant.info lookup. Otherwise (no store, no stored row, a different allele, ProtVar unreachable or partial, or one allele where the genetic code proves two) the VEP lookups and the fallback run; there ProtVar is asked again, a MyVariant.info list that is only part of ProtVar's codon list is completed from it, and MyVariant.info and its lift stand when ProtVar cannot answer |
| Numbering | `server/services/translation/isoform-numbering.ts` | `canonical`, `remapped`, `unverified`, `unsupported`. When the provider states no isoform (UniProt entries with one isoform), `server/services/translation/sequence-isoform-proof.ts` states the canonical isoform only if the versioned Ensembl protein is identical to the canonical UniProt sequence; any failed lookup leaves `unverified`, which is never cached |
| Numbering proof | `server/services/translation/numbering-proof.ts` (`verifyNumberingProof`), `server/routes/variant/residue-of-request.ts` | a signed proof names one residue and how it was proven (`genomic`, `declared-protein`, `canonical-vs-mane`, `user-confirmed`; never `unverified`). It lives `NUMBERING_PROOF_LIFETIME_MS` (30 days) and a proof dated more than 5 minutes ahead is refused. A check answers `valid`, `absent`, `invalid`, `expired`, `stale-schema` (the cache schema version changed) or `other-residue`; anything but `valid` falls back to the route's own numbering check, and the audit entry records why in `numberingProofCheck` |
| Source failure at intake | `server/services/infra/source-failure.ts` (`askSource`), `server/routes/variant/source-failure-response.ts`, `src/shared/sourceFailure.ts`, `src/services/pipeline/runFailure.ts` | one cause: `timeout`, `unreachable`, `server-error`, `rate-limited`, `unusable-answer`, `no-record` or `internal`. It covers the gene lookup, the protein sequence and the numbering check, which a run cannot do without. `no-record` is never used for the numbering check, because the accession has answered by then. The gene lookup has `GENE_RESOLVE_BUDGET_MS` (10 s), the sequence `SEQUENCE_LOOKUP_BUDGET_MS` (20 s) and the numbering check `NUMBERING_CHECK_BUDGET_MS` (8 s); the isoform request inside it gets two attempts of `NUMBERING_CHECK_ATTEMPT_MS` (3 s), and the reader sees nothing when the second succeeds. Running out of time ends the wait, not the shared request, so a late answer is still saved and another reader's check goes on. The server answers 503 `SOURCE_NO_ANSWER` (422 for `no-record`, 500 for `internal`) and logs the source, cause and elapsed time. The browser waits `NUMBERING_PROOF_FAN_OUT_WAIT_MS` (30 s) when the accession is known and `CLIENT_NUMBERING_PROOF_BUDGET_MS` (43 s) otherwise, allowing the server time to report the cause. After 3 s the browser shows a numbering progress message until the check settles. Gene evidence loads independently. Once the accession is known the server starts AlphaFold, STRING, UniProt features and IntAct reads alongside sequence verification. Their caches survive a refusal. A missing response or unverified residue stops new residue-specific work, including follow-ups to a saved report. The saved report stays visible. It keeps the cause in `metadata.runFailure`; `analysisStarted: false` shows every automatic stage as `pending` with "Not started". A retry happens only when the reader asks for it |
| Canvas secondary structure | `src/stores/slices/biophysicalSlice.ts` (`canvasSecondaryState`), written by `src/components/molstar/useMolstarStructure.ts` | `idle`, `reading`, `ready`, `unavailable` |
| Gene lookup deadline | `server/routes/variant/gene.ts`, `src/shared/structureLookupBudgets.ts` (`GENE_RESOLVE_BUDGET_MS`) | `answered`, `not-found`, `timed-out`; the shared cache fill is not cancelled by one caller's deadline |
| Translate request allowance | `server/routes/variant/translation.ts`, `server/services/translation/intake-assembly.ts` (`TRANSLATE_TOTAL_BUDGET_MS`, `INTAKE_IDENTIFIER_BUDGET_MS`, `INTAKE_LIFT_BUDGET_MS`) | ONE allowance of 52 s for the whole call, inside the client's 60 s (`src/api/structureApi.ts`). It is split, in order, between the identifier step (10 s: rewriting `rs…`, `VCV…` or `GENE:c.…` into a plain notation), the canonical-build lift (12 s) and the coordinate ladder, which is handed `max(10 s, min(40 s, what is left))`. Each step is given a deadline rather than a timeout, so `fetchWithRetry` will not START an attempt that cannot finish inside it. Before 2026-12-26 the clock started AFTER the identifier step, and that step passed no deadline at all, so its two 12 s attempts per provider request were added to the 52 s instead of taken out of it — a slow dbSNP or ClinVar lookup could leave a request the client had already abandoned still working. A step that runs out degrades honestly: the lift falls back to the submitted build, and the identifier step refuses the identifier rather than spending the ladder's time. `intake-assembly.test.ts` asserts the arithmetic (the identifier step, the lift and the ladder's 10 s floor all fit inside the ceiling) and `translation-deadline.test.ts` asserts the route starts the clock first and hands the ladder what is left. The route's FAILURE path is inside the allowance too: when the ladder gives up, the route asks Ensembl whether the submitted transcript version is retired (`currentEnsemblTranscriptNotation`) so it can explain the failure, and until 2026-12-27 that lookup carried no deadline — two 12 s attempts added after the 52 s was already spent, past the client's 60 s. Two steps are still unbounded by this allowance, and noted rather than fixed: the post-ladder numbering verification (`verifyDeclaredNumbering`, which runs only for an `unverified` verdict and degrades on failure), and `fetchWithRetry`'s own wait for a per-host slot, which takes a signal but not a deadline |
| Predictor ladder allowance | `server/services/prediction/predictors/vep-orchestrator.ts` (`VEP_LADDER_BUDGET_MS`) | 30 s for the WHOLE Ensembl VEP protein-notation ladder, inside the 45 s core analysis budget (`CONFIG.timeouts.coreAnalysisMs`), leaving the MyVariant/UniProt fallback the rest. The clock starts once per run, BEFORE the protein-allele fast path (a coordinate query of up to 15 s plus `PROTVAR_WAIT_MS`), so 30 s is a CEILING for the loop and not a guarantee: a protein-only input that falls through the fast path reaches the loop with part of it already spent and asks fewer targets. What it guarantees is that the ladder cannot be what overruns the 45 s. The ladder BUILDS up to seven targets — the MANE RefSeq, MANE Ensembl and canonical Ensembl transcripts, each with and without its version, then the bare gene symbol — and asks four of them when the replies are HTTP answers, because an answer for a versioned target retires its unversioned twin (`skipUnversionedRoots`). Only a success, a transient failure or an ambiguity retires a twin, so a run whose every reply is an HTTP 400 asks all seven (measured). Each is one request of up to 8 s plus the shared rate-limit pause and a per-host slot — which is why the loop records 15-30 s per target in production. Before 2026-12-26 nothing bounded the sum, and the core fetch only RACES the predictor promise, so once the race was lost the ladder carried on holding an Ensembl slot while the run was filed as timed out anyway. A target is now not STARTED once the allowance is gone, and one that starts is given the deadline so its own attempt is shortened to fit. The refusal is worded as a timeout, which `isTransientLookupFailure` reads, so the result is retryable and is not cached: running out of time has not shown that the variant has no scores. That needed a second change on 2026-12-27. `fetchPredictorsFallback` decided retryable from `canonicalBy === null` alone — "no route bound the locus" — and the fallback can bind the locus from MyVariant's GRCh37 `_id` while carrying no scores, because the scores are what the cut-short ladder was being asked for. A cut-short run was therefore stored for 14 days as a scoreless answer whenever the locus was recovered. A transient failure now leaves the run retryable when EITHER the locus was never bound or no source carried a score; `isUsablePredictorResult` refuses a retryable result on both write and read, so that flag is the whole gate. `vep-orchestrator-ladder-budget.test.ts` holds every half, including that the deadline is ONE value shared by the whole ladder rather than one computed per target (which would hand the fourth target another 30 s and cut nothing short) |
| Fast coordinate rungs | `server/services/translation/fast-rungs.ts` (`abandonOnAbort`, `scheduleVepBackfill`) | `local-dbnsfp` (3,000 ms) → `protvar` (2,500 ms); `abandonOnAbort` stops waiting at the rung's timer without cancelling shared UniProt fills; `scheduleVepBackfill` runs at most 2 background Ensembl VEP enrichments at once and updates the cache only when the protein change matches |
| DDMut-PPI job poll | `server/services/stability/ddmut-ppi.ts` (`evaluateDdmutPpi`), `server/services/stability/ddmut-ppi.test.ts` | `done`, `running`, `failed`; `ppiResultCache` holds finished shifts (24 h), `pendingPpiJobs` keeps active upstream job ids with `lastPolledAt` (15 min) so resumed calls past `pollIntervalMs` poll immediately while sub-interval retries wait the remaining floor and break before overshooting `maxWaitMs`, and `inFlightPpiRequests` reference-counts active callers so one caller's abort detaches with `running` without cancelling another caller's flight or leaving background polls running once the last waiter leaves (`clearDdmutPpiCache`) |

---

## Issues

### Issue 1: The browser gave up on a FoldX job that went back to the queue

**Seen:** "FoldX simulation timed out" while the server was still running the job; the result arrived
later, unseen. **Cause:** the execution clock started at the first `running` and never restarted. A job
goes back to the queue whenever a paired computer gives it back, loses its lease, or the server restarts.
A computer may hold a job up to the cap (960 s), so the second run always started with the 1000 s budget
nearly spent. **Fix:** a return to `queued` restarts both budgets. **Test:** `foldxService.test.ts`,
"restarts its clocks when a job goes back to the queue".

### Issue 2: A cancel that reached the other process did not stop the work

**Seen:** during a deploy both processes answer requests. A cancel that reached the process not running
the job ended the row, but the other process kept running FoldX (up to 15 min). The drain waited for it,
and with one FoldX slot the new process could not start anyone's job. **Found by** the two-process random
test. **Fix:** each process checks every 5 s, paused or not, and stops any job whose row was ended
elsewhere (`abortJobsEndedElsewhere`). **Tests:** `biophysical-handover.test.ts`, "stops a running
calculation that was cancelled through the other process"; rule R8 in the two-process test.

### Issue 3: The circuit breaker let every caller through after the cooldown

**Cause:** `canExecute()` returned `true` in every state but `OPEN`, so after the cooldown every caller
went to a host that might still be down, and each waited for its own timeout and retries. `isHostAvailable()`
also changed the state just by asking. **Fix:** one trial in `HALF-OPEN`, replaced after a cooldown if it
never reports; `isAvailable()` answers without taking it. **Test:** `circuit-breaker.test.ts` (4 tests).
**Trade-off:** while the trial runs (up to about 50 s), other callers to that host fail at once. Callers
already treat this error as "provider unavailable" and use their fallback.

### Issue 4: The Redis backend deleted a finished job before the reader saw it

**Cause:** BullMQ's former `removeOnComplete: true` deleted completed jobs immediately. **Resolution:** The incomplete BullMQ job-queue backend has been retired; `BiophysicalJobQueue` now runs exclusively on `SQLiteQueue`, which retains finished rows for `JOB_RETENTION_DAYS` (`jobRetentionMs`) and enforces ownership, leases, cancellation, abort signals, and standby handovers consistently.

### Issue 5: The computer lifecycle lost a code, kept a job, and took one after disconnect

* A pairing code was used up before the 10-computer limit was checked, so after "disconnect one first"
  the same code answered "not valid". Now checked first, like invites.
* Disconnecting from the app only revoked the token; a running job waited for its lease (up to 90 s) and
  counted as a lease loss. Both disconnect routes now call `handBackJobsOf`.
* A claim long poll already waiting when the computer was disconnected could still take a job for up to
  25 s. The loop now checks the token each second and answers 401.

**Tests:** three in `routes/agent.test.ts` ("a code refused for too many computers…", "disconnecting a
computer from the app…", "a long poll that is waiting…").

### Issue 6: A computer's finished result was lost on one network failure

**Cause:** the agent sent its result once and stopped heartbeats before sending. A dropped connection
meant the lease ran out and the server ran the whole job again. Retrying was unsafe: the server answered a
repeat with 409 and would have finished the result twice if both arrived together. **Fix:** the server
answers a repeat "accepted" and shares one run between deliveries in flight; the agent keeps heartbeats
and retries network and temporary errors twice. **Tests:** `deliver.test.ts`; `agent.test.ts` (a repeat
is accepted and changes nothing).

### Issue 7: A stage that never reported was shown as complete

**Cause:** at the end of a run every stage still `running` became `complete`, even with no evidence.
**Fix:** `settleUnreportedStages` uses `error` when the evidence never arrived, so the screen offers a
retry and an opened cached result re-runs it. The two copies of the old loop became one function.
**Test:** `resultMerge.test.ts`.

### Issue 8: One stray failed promise could stop the server, and shutdown took requests it could not serve

**Cause:** there was no `unhandledRejection` handler, so Node's default ended the process on any
unhandled failure (`startFoldxCompanions` had one such promise). Shutdown ran its hooks before it stopped
accepting connections, so requests could reach a closed queue, and open event streams held the exit until
the watchdog (exit 1). **Fix:** `keepRunningOnUnhandledRejection` logs and continues; the stray promise is
handled; shutdown stops accepting first, closes open connections after the hooks, and exits 0.
**Tests:** `graceful-shutdown.test.ts`.

### Issue 9: Callers who could not join a running job each started their own

**Cause:** in `JobRegistry.submitOrJoin`, a caller not allowed to see the leader's job (it runs on
someone else's computer) created a job without a reservation; two such callers made two. **Fix:** it goes
through the single-flight again (fewer lines). **Test:** `foldx-job-registry.test.ts`, "callers who may
not join the job that is starting".

### Issue 10: A pre-warm lock taken while Redis failed was never released

**Cause:** a claim fell back to SQLite during one failed Redis command; later Redis calls neither saw it
nor released it. **Fix:** `add` respects a live SQLite claim and `delete` releases both stores.
**Test:** `state-prewarm-redis-fallback.test.ts`.

### Issue 11: A cancelled computer job kept its lease

**Cause:** `stopJob` did not clear `lease_expires_at`. Nothing read it, but a final row should be clean.
**Fix and test:** cleared; rule R4.

### Issue 12: A cancel or a claim split over two statements left a claim open

**Cause:** during a deploy both processes write the same file, and SQLite keeps only each statement
atomic. `stopJob` read the holder, then failed the row: a computer's claim made by the other process in
between was never closed. `claimForAgent` took the row, then opened the claim: a cancel in between found
no claim to close, and the claim then opened on a failed job (rule R7). **Fix:** `stopJob` is one `UPDATE ... RETURNING claimed_by`; the claim's two writes are one
transaction. **Test:** `queue-cancel-race.test.ts` puts the other process's write before each statement in
turn; the model's two Buggy configurations for this fail without the fix.

### Issue 13: A cached result could overwrite any row

**Cause:** `addCompletedJob` was an upsert (`ON CONFLICT DO UPDATE SET status = 'completed'`), so a job id
that already existed would have become `completed` whatever its state, breaking R5. Its only caller passes
a new UUID, so this never happened. **Fix:** a plain insert. **Test:** `queue-cancel-race.test.ts`, and
`job-status-writes.test.ts` refuses an upsert of a status.

### Issue 14: An unreachable provider was recorded as a provider holding no record

**Cause:** three readers handled their own outage and resolved empty instead of throwing, which made the
`.catch` that `fetchCoreVariantData` hangs on each source unreachable, so its status fell through to
`not_found` — "the source answered, and it holds nothing". `fetchUniprotFeatures` returned null for every
non-200 answer and for every transport failure; because `uniprotFeatures` is a criterion source, PM1 and the
PVS1 critical-domain check were then dropped without being withheld, and `hasRetryableSourceFailure` called
the analysis finished for 30 days. `fetchBestPdbStructure` returned null on an unanswered PDBe query, so the
run silently modelled the AlphaFold prediction in place of an experimental chain. STRING's own answer already
carried `status: "failed"`, but the pipeline read it through a rows-only wrapper that dropped the status.
**Fix:** each reader now throws when its provider does not answer, and resolves empty only for the answer
that provider actually gives for a real absence — for UniProt a 200 carrying `entryType: "Inactive"`, for
PDBe a 404 or an empty row list, for STRING a 404 naming an unknown symbol. The STRING rows-only wrapper is
gone and `fetchCoreVariantData` reads `fetchStringInteractionsWithStatus` directly. `hasRetryableSourceFailure`
gained a `pdbMapping` clause, since the structure chosen is what the stability engines measure. Three
further readers in the same family were changed with them: the dbNSFP ladder gained the `"unreachable"`
sentinel described in the Service fetch row, `planMultimer` stopped discarding a PDBe interface answer
that had already arrived when the UniProt read failed, and the three routes that resolve a gene symbol
(`gene.ts`, `narrative.ts`, `variant-parser.ts`) answer 503 for an unreachable UniProt instead of telling
the reader their gene symbol was wrong.

The rule engine then had to read the status too. `evaluateAcmgCriteria` had no reference to
`serviceStatus.uniprotFeatures`: with no feature table it simply found no domain, which is the same shape as
a protein that genuinely has none. PM1 was dropped in silence, and a C-terminal null variant was downgraded
to `PVS1_Moderate` with the reason "no critical domain overlap is confirmed" — a claim about a table nobody
read. Both now take the route gnomAD already takes for PM2: when `isUnansweredSource(serviceStatus
.uniprotFeatures)` holds, no code is emitted and `partialEvidence.unavailable` names the criterion and the
reason ("UniProtKB could not be reached"). The plain `PVS1` for an NMD-predicted null is untouched, because
it reads no feature table. Nothing is lost by withholding: the same status makes `hasRetryableSourceFailure`
ask for the whole analysis again. `pending` — how a streamed frame marks a source still in flight —
withholds the same two, because nothing has arrived there either.

**Reviewed and corrected before merge.** Two independent reviews of the first version found five places
where the new line was drawn too wide or not carried far enough, all fixed here: `handleNarrativeResponse`
re-derived the verdict without `serviceStatus`, so the report path emitted the criteria the analysis path
withheld (its fifteen positional parameters are now one named object, which is what let the omission hide);
`conservationSnapshot` recomputed `modelStatus.base` from "did this part settle?" and wrote `settled` over
the `timeout` the base reading carried; an inconclusive chain examination threw, although an entry RCSB
serves only as mmCIF answers 404 for its `.pdb` file every time, so the analysis would never have become
final; and `hasInterruptedPredictorReadings` re-read both dbNSFP providers on every visit, without the
five-minute back-off every other unanswered source gets.

A sixth finding needed the owner's decision, because the repository held two deliberate and opposite
policies: a fallback chosen while PDBe was RATE-LIMITING was re-chosen on the next run, while one chosen
during a PDBe TIMEOUT was memoised for six hours to save a FoldX repair leg (roughly 205 s), as two tests
in `structure-resolver.test.ts` stated in their own words. Both failures say the same thing, which is
nothing, and the saving bought up to six hours of stability numbers measured on the predicted model after
the solved structure was available again. **Decided 2026-12-26: treat them the same and re-choose.** The
FoldX cache is keyed by a hash of the structure's own text, so re-choosing costs a cache miss and can
never produce a number measured on the wrong structure. `probeStructure` reports `tier1Unanswered` and
`probeDegraded` reads it; the two tests keep their property (a choice PDBe ANSWERED is reused, not
re-chosen) with a scenario that is still memoised, and a new test covers the outage.

**RCSB coordinate download & homolog discovery (#361, #363):** `loadRcsbPdb` returns `null` only on HTTP `404`; non-404 HTTP errors (`403`, `5xx`, `429`) and HTTP `200` bodies without `^ATOM  ` records throw and propagate through `fetchFullPdbEntry` / `fetchPdbFromRcsb`. `GET /pdb/entry/:pdbId` maps `null` to `404 NOT_FOUND` and throws to `502 BAD_GATEWAY`. `rankByLocalQuality` distinguishes `"unreachable-sequence"` (UniProt gave no sequence), `"unreachable-rcsb"` (RCSB download failed and no chain qualified, i.e., `outcome.best === null`), and `partialOutage` (a chain qualified while another chain failed to download, marking `incompleteSelections` and skipping `bestPdbCache.set`). On Tier-1 catch, `probeStructure` marks `tier1Unanswered = true` and, when `attemptedMapping` is non-null, sets `excludedExperimental: { ..., unverified: true, downloadFailed: true }`; Tier-3 homolog downloads catch per-entry throws, mark `tier1Unanswered = true`, and continue to the next candidate. When `materialise()` throws on a memoised choice, `resolveStructure` keeps the existing memo and never overwrites L1+L2 with a degraded re-probe fallback (also guarding `selectionWasIncomplete` and `reProbed.tier1Unanswered`). `fetchRawHomologCandidates` returns `{ candidates, degraded }`, caching `[]` only on HTTP `204` or a valid empty `200` `result_set`, while refusing to cache UniProt outages/empty bodies, malformed `200` payloads, unparseable hits, or GraphQL `errors`/empty responses for non-empty hit sets.

**Test:** `server/tests/outage-is-not-absence.test.ts` asserts both halves for each reader, including a
chain examination that could not start and one that ran and settled nothing;
`conservation-dbnsfp-outage.test.ts` covers the dbNSFP ladder and the snapshot;
`core-data-fetcher.test.ts` follows a rejection through to the retry decision for UniProt and PDBe;
`acmg.test.ts` ("A UniProtKB outage withholds PM1 and the PVS1 domain check") asserts each criterion is
withheld for an unanswered status and still decided for an answered one;
`narrativeResponseProvenance.test.ts` asserts the report path withholds what the analysis path withholds;
`multimer.test.ts` asserts a failed UniProt read keeps the PDBe answer; and `gene.test.ts` asserts the
503. Every one of these was mutation-tested: the fix was reverted and the named test observed to fail.

---

### Issue 15: PS1 counted an unreviewed opinion as established pathogenic evidence

**Cause:** the rule asked only whether another record at the residue was "pathogenic-leaning", through
`classifyClinvar`, which is a substring test that puts "Pathogenic" and "Likely pathogenic" in one bucket
and never reads the review status. ACMG's PS1 asks for a variant already ESTABLISHED as pathogenic, and
neither half of that was checked. A single "Likely pathogenic" submission at another allele of the same
residue, carrying ClinVar's zero-star review status "no assertion criteria provided" — nobody stated how
they decided — therefore awarded PS1, which is Strong pathogenic evidence. Proven with a stubbed fetch.

**Fix (owner's decision):** PS1 requires a record that asserts **Pathogenic** (`assertsPathogenic`, which
accepts the aggregate "Pathogenic/Likely pathogenic" because it carries a Pathogenic assertion), is **not
qualified as low penetrance**, and carries **at least one ClinVar review star** (`clinvarReviewStars`,
matching ClinVar's own tiers). The proof that the allele differs is unchanged: a shared versioned
transcript, or canonical GRCh38 SPDIs that settle it. The selection moved to
`server/services/external-api/clinvar-ps1-record.ts`, which returns the STRONGEST other record at the
residue whether or not it qualifies, so a near miss is reported as context with its reason instead of the
criterion silently not appearing. The criterion's own text now names the ClinVar record and its star
count, so a reader can check it.

**Low penetrance (owner's decision, review round 2):** every ClinVar classification that contains the
phrase "low penetrance" alongside a Pathogenic assertion passed the gate above. An earlier version of
this note said "88 GRCh38 records", which counted only the two exact strings "Pathogenic, low
penetrance" and "Likely pathogenic/Pathogenic, low penetrance". Counting every spelling, two reviewers
independently arrived at 106 and 110 GRCh38 records against different ClinVar snapshots; the aggregates
"Pathogenic/Pathogenic, low penetrance" and "Pathogenic/Likely pathogenic/Pathogenic, low penetrance"
make up most of the difference, and are refused too. Such an allele does cause disease, but many carriers
never develop it, and the variant being analysed does not inherit the other variant's penetrance. That is
a materially different clinical claim from the one PS1's Strong weight was written for, so these records
are shown as context and do not count.

**Ranking (review round 2):** the strongest-record choice ranked by review stars alone, so a two-star
"Likely pathogenic" outranked a one-star "Pathogenic" and PS1 was withheld although a qualifying record
sat in the same list. At least five real queries lost PS1 this way: ATP7B `c.3282C>A`, BRCA1
`c.5523T>A`, MFN2 `c.720C>A` (all three verified against live ClinVar by a reviewer), and SLC7A7
`c.1370dup` and DYSF `c.3127_3134dup`, found by a second reviewer replaying the selector. Three was the
count from the first replay, not the total. `strength()` now puts every qualifying record above every non-qualifying one, and keeps the
stars-then-assertion order only for choosing which near miss to name.

**Showing the reason (review round 2):** the engine writes its refusals into
`partialEvidence.unavailable` — for PS1 only since the gate above was added — but the Evidence criteria
table read that list for no code at all, so a PS1 the engine deliberately refused displayed as "The
engine recorded no criterion for this code.", the opposite of what happened. `insightsEvidence.ts` now
reads the engine's note for the codes that have no evidence lane of their own and shows it as the row's
reason, marking the row `withheld` or `not met` according to the note's own wording. That set is PVS1,
PS1, PM4, PP2 and BP3, but in practice only PVS1 and PS1 change: the engine writes no `unavailable` note
for PM4, PP2 or BP3 anywhere, so those rows read as they always did.

`not met` is the right state for a "not applied" note, and `withheld` for a "withheld" one, because
`runStatusOf` puts every withheld criterion into the run's evidence gaps and reports "Finished with
gaps." A "not applied" note means the engine read the evidence and it fell short; `withheld` is reserved
for a check that could not run at all, such as PVS1 during a UniProtKB outage. Originally only
codes with no evidence lane read these notes; [issue #341](https://github.com/Huthaifa-HajAhmad/Missense-Structural-Explorer/issues/341)
(below) extended 4-tier precedence across all 12 engine-owned codes, including
`BS2 (homozygote count not applied: …)`.

**Missense gate, novel alleles, combination records, and withheld criteria (#353, #342, #354, #341):**
- **#353 (`clinvarPs1.ts`, `clinvar.ts`, `criteria.ts`)**: Protein-based PS1 requires a confirmed non-initiator missense substitution (`pos > 1`, `wt !== mut`, both in the 20 standard amino acids `ACDEFGHIKLMNPQRSTVWY`). Stop-gain, frameshift, indel, stop-loss extension, synonymous, initiator-codon (`p.Met1?`, `p.Met1Val`), and non-standard/ambiguous variants are refused in `fetchClinVarData`, as a defense-in-depth gate in `criteria.ts` (emitting `PS1 (not applied: ...)` when `otherSameAaRecord` exists), and retired by `recordsUnverifiedPs1` when previously saved.
- **#342 (`clinvar-ps1-record.ts`, `clinvar.ts`)**: Unmatched/novel alleles (`alleleEntries.length === 0`) still run `selectPs1Record` with `matchedId: null` using either a normalized multi-base GRCh38 SPDI (shared trailing/leading padding trimmed) or an explicitly versioned transcript with `areTranscriptChangesUnambiguouslyDistinct` (refusing ambiguous blind `delins` replacements that cannot be proven distinct without the reference codon or SPDI). Returned `uid: null` rows never copy comparator metadata, bypass SQLite (`shouldCache` false), and are held in L1 for 5 minutes.
- **#354 (`clinvar-ps1-record.ts`, `clinvar.ts`, `cache-keys.ts`, `variantCache.ts`)**: ClinVar ESummary `obj_type` is preserved in the Zod schema; `isSingleAlleleClinvarEntry` rejects combination records (`haplotype`, `genotype`, `compound heterozygote`, `diplotype`, `phase unknown`, `distinct chromosomes`), unknown non-empty `obj_type` values, multi-element `variation_set` entries, and compound titles symmetrically before `alleleEntries` binding and before `judge` (while direct Variation ID lookups continue to display the record without PS1). Cache keys bumped to `ps1stars3` and `CACHE_VERSION = "v4.17"`.
- **#341 (`insightsEvidence.ts`, `InsightsInspector.tsx`)**: Criterion rows apply 4-tier precedence across all 12 engine-owned codes: (1) recorded `met` criterion, (2) explicit criterion-specific `unavailable` note (including `BS2 (homozygote count not applied: ...)` with nested parentheses), (3) recognized source-level notes (`GNOMAD_FREQUENCY`, `DBNSFP_SCORES`) and structured `pe.primary.spliceGate` status (never substring-matching `"withheld"` so measured SpliceAI blocks stay `not met`), and (4) existing lane fallback. `InsightsInspector` Step 4 lists withheld criteria and their reasons; DOCX and PPTX exports carry the same table rows unchanged.

**Retiring the old answers.** Two caches held PS1 as the old rule scored it. The ClinVar row key gained
`ps1stars1`, then `ps1stars2`, then `ps1stars3` (`cache-keys.ts`) once the low-penetrance, ranking, missense, novel-allele, and `obj_type` corrections landed —
a row scored under the first gate can still hold a PS1 the current rule refuses, so the first segment was
not enough on its own. Each bump retires the affected rows for their whole 7-day life. A saved ANALYSIS is caught by
`recordsUnverifiedPs1`: one that records PS1 but names no `otherSameAaRecord` was scored by the old rule,
and nothing saved says whether the record it used would still qualify, so ClinVar is read again once. Both
the server's row check (`analysis-orchestrator.ts`) and the browser's saved copy (`storedAnalysis.ts`)
already ask that function, so neither route can miss the rule.

**Risk alleles (owner's decision, review round 3):** "Pathogenic/Likely risk allele" also carries a
plain Pathogenic assertion and so passed the gate. A risk allele raises susceptibility rather than
establishing the change as causative — the same kind of weaker claim as low penetrance — so it is shown
as context and does not count. "Established risk allele" and "Likely risk allele" on their own were
already excluded earlier, by `classifyClinvar`. A trailing "; risk factor" is NOT refused: it is a
secondary assertion about a different condition and leaves the Pathogenic assertion standing.

**Haplotypes (review round 3, consulted).** A ClinVar haplotype lists the coordinates of every variant
it contains, so GJB2 `c.[101T>C;550C>T]` lists the queried `c.101T>C` among its own. It does not replace
that allele, it contains it, alongside a second change on the same chromosome — and a combination's
classification cannot be attributed to one of its components. Its coding text nevertheless differs, and
the two proofs of "a different nucleotide change" were combined with "or", so the differing text won an
argument the coordinates had already settled. Canonical GRCh38 SPDIs now DECIDE when both records carry
them, and only the transcript comparison remains as a fallback when they do not.

It is an IDENTICAL coordinate that disqualifies, never an overlapping one: RET `c.1900T>C` and
`c.1899_1900delinsTC` touch the same nucleotide but spell out different reference and alternate
sequences, and are genuinely different alleles. A consulted reviewer re-ran the selector in both
directions over live records and confirmed FGFR3 p.Gly380Arg, TP53 p.Lys132Asn and RET p.Cys634Arg all
still qualify, while the GJB2 haplotype is refused.

Exposure today is near zero, and this is worth stating plainly because an earlier version of this note
implied otherwise: the caller in `clinvar.ts` matches candidates on a `p.` protein change in the summary
TITLE, and a haplotype's title carries none, so it is dropped before selection. Of 640 haplotype
Variation IDs in ClinVar's December 2026 variation-to-allele mapping, only three carry `p.` in their own
title, and existing checks already refuse those. But that shield is incidental rather than deliberate,
and [issue #342](https://github.com/Huthaifa-HajAhmad/Missense-Structural-Explorer/issues/342) broadened candidate evaluation to novel ClinVar-absent alleles, which would remove it — hence the fix in the selector itself.
Excluding structured haplotypes outright using ClinVar's `obj_type` field is now implemented under
[issue #354](https://github.com/Huthaifa-HajAhmad/Missense-Structural-Explorer/issues/354) (above), catching
even haplotypes that carry ordinary single-substitution titles.

**Test:** `clinvar-ps1-record.test.ts` (31+ cases: the star gate, the Pathogenic gate, the low-penetrance
gate, the risk-allele gate, qualifying-record ranking, near-miss ordering at equal stars, the haplotype
and `obj_type` refusal, novel-allele SPDI/transcript distinctness, and every way "a different nucleotide change" can fail to be proven),
`insightsEvidence.test.ts` (the refused criterion reaches the table with its reason), `cache-keys.test.ts`
(the `ps1stars3` segment), `clinvar-allele.test.ts`
(the same against ClinVar's real response shape, FGFR3 p.Gly380Arg), `acmg.test.ts` ("PS1 requires an
established Pathogenic record with stated criteria"), `clinvarReviewStars.test.ts` and
`clinvarPs1.test.ts`. Each gate was mutation-tested. The worked example in
`clinvar-ps1-record.test.ts` moved from PAH p.Arg408Trp to FGFR3 p.Gly380Arg, because tryptophan is
encoded only by TGG and so p.Arg408Trp cannot be reached by a second single-nucleotide change — it
cannot be a PS1 pair at all. `acmg.test.ts` and `clinvarPs1.test.ts` still name PAH p.Arg408Trp, which
is correct there: it is only the variant being queried, and those tests inject the comparator record
directly rather than claiming ClinVar holds one. Two fixture sets were corrected rather than their
assertions: `clinvar-allele.test.ts` used `review_status: "x"`, which is not a phrase ClinVar sends and
scores zero stars, and the canary benchmarks stated their record in a `records` array the engine does not
read — both now describe what a real run produces.

---

## 17. Checked and left unchanged

| Item | Finding | Why it stays |
| --- | --- | --- |
| Queued-wait clock after a restart | `recoverInterruptedJobs` does not set `requeued_at`, unlike a hand-back. | **Probed**: an interrupted job is served first and starts within 50 ms, so the stale-queued reaper never sees it. Only a 30 s memory stall could reach it. |
| Breaker trial length | A trial that never reports blocks the host for one more cooldown (60 s). | A shorter lease could let a second trial start beside a slow first one (up to about 50 s). |
| FoldX result cached before the job completes | If a job is cancelled while the server finishes a computer's result, the validated result stays cached. | The entry is keyed by the exact request and carries its provenance, so it is correct to reuse. |
| Registry across processes | The single-flight registry is per process. | Two processes run jobs only during a deploy drain, when the new one is paused. |

---

## Keeping this file current

When you change a status field, a lock, a retry rule, a timer or a lease: update the section here in the
same change, add the rule to a test, and name functions rather than line numbers.
`server/tests/agent-text-references.test.ts` checks that every file path and every camelCase name in
backticks still exists.
