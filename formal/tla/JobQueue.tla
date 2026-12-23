------------------------------ MODULE JobQueue ------------------------------
\* Models: server/services/infra/biophysical-queue.ts, server/services/infra/sqlite-queue/, server/utils/sqlite-transaction.ts
(***************************************************************************)
(* One row of the compute queue (`biophysical_jobs`), the paired           *)
(* computers that claim rows under a lease, and the open-claim records     *)
(* (`agent_claims`). Section 1 and 2 of doc/STATE_MACHINES.md describe     *)
(* them.                                                                   *)
(*                                                                         *)
(* HOW CLOSE THE MODEL IS TO THE CODE                                      *)
(* SQLite runs each SQL statement atomically, and during a deploy two      *)
(* server processes share the file. Inside one process a synchronous       *)
(* function cannot be interrupted by that process's own other work, but    *)
(* the other process may write between any two of its statements. So      *)
(* every step below is ONE statement (or one transaction), and a function  *)
(* of several statements is several steps, remembered in `pending`         *)
(* between them. Any pending step may run next, even one from the same     *)
(* process; that allows more orderings than the code can produce, so a     *)
(* rule proved here holds for the code too.                                *)
(*                                                                         *)
(* LEFT OUT, ON PURPOSE                                                    *)
(*  - Restart recovery (`recoverInterruptedJobs`) runs only when a process *)
(*    starts as the active one, and the deploy starts a new process        *)
(*    paused (deploy/rollout.py), so no other process writes then.         *)
(*  - Time. A lease is live or has run out; the reaper may run whenever    *)
(*    one has run out. Owners, priorities and costs do not change which    *)
(*    rows a statement matches, so they are left out.                     *)
(*  - The server's own stale-job reaper reads, then writes `failed` where  *)
(*    the row is still `running`. It is one step here: a row the server    *)
(*    runs can only become final (no step moves it anywhere else), so      *)
(*    nothing can change between the read and the write that matters.     *)
(*  - A statement that fails (for example after waiting 5 s for the       *)
(*    file lock). Every started function runs to its end here. `endClaim` *)
(*    swallows its own errors, so a failed one leaves a claim open; that  *)
(*    is not checked.                                                     *)
(*  - `addCompletedJob`: it only inserts a new id, so it never touches a  *)
(*    row this model follows. Telemetry and routing writes change no      *)
(*    column a rule reads.                                                *)
(*  - The lease reaper also hands back a job held past its cap or by a    *)
(*    computer that disconnected, with a live lease. ReapRead therefore   *)
(*    may pick any row running on a computer, which covers those cases.   *)
(*                                                                         *)
(* SWITCHES (each TRUE is the code as it is now)                           *)
(*  CancelAtomic: `stopJob` reads the holder and fails the row in one      *)
(*    statement. FALSE: a read, then a write in a second statement.        *)
(*  ClaimAtomic: `claimForAgent` takes the row and opens the claim in one  *)
(*    transaction. FALSE: two separate statements.                        *)
(*  CompleteChecksHolder: a computer's result is accepted only while the  *)
(*    row is still claimed by that computer (`claimed_by = ?`).            *)
(*  HoldAtomic: `holdForComputer` queues the job again and ends the claim  *)
(*    in one transaction. FALSE: the claim is ended by a later statement.  *)
(***************************************************************************)
EXTENDS FiniteSets

CONSTANTS Jobs, Agents, CancelAtomic, ClaimAtomic, CompleteChecksHolder, HoldAtomic

Srv == "srv"                 \* the server runs or ran it (claimed_by is NULL or not an agent)
None == "none"
ToServer == "server"         \* placement after a hand-back: no computer may claim it again
Final == {"completed", "failed"}

VARIABLES
  status,     \* biophysical_jobs.status, or "absent" before the row exists
  holder,     \* claimed_by: an agent, Srv, or None
  placement,  \* placement: an agent, ToServer, or None
  leaseLive,  \* lease_expires_at is set and has not passed
  claims,     \* agents with an open agent_claims record for the job
  resultBy,   \* who produced the result stored on the row
  agentHas,   \* jobs each computer believes it is running
  srvHas,     \* jobs a server worker is running
  pending,    \* statements still to run of functions already started
  held        \* agent_retry_until is set: the job waits for an interrupted computer, not for the server

vars == <<status, holder, placement, leaseLive, claims, resultBy, agentHas, srvHas, pending, held>>

TypeOK ==
  /\ status \in [Jobs -> {"absent", "queued", "running", "completed", "failed"}]
  /\ holder \in [Jobs -> Agents \cup {Srv, None}]
  /\ placement \in [Jobs -> Agents \cup {ToServer, None}]
  /\ leaseLive \in [Jobs -> BOOLEAN]
  /\ claims \in [Jobs -> SUBSET Agents]
  /\ resultBy \in [Jobs -> Agents \cup {Srv, None}]
  /\ agentHas \in [Agents -> SUBSET Jobs]
  /\ srvHas \subseteq Jobs
  /\ held \in [Jobs -> BOOLEAN]

Init ==
  /\ status = [j \in Jobs |-> "absent"]
  /\ holder = [j \in Jobs |-> None]
  /\ placement = [j \in Jobs |-> None]
  /\ leaseLive = [j \in Jobs |-> FALSE]
  /\ claims = [j \in Jobs |-> {}]
  /\ resultBy = [j \in Jobs |-> None]
  /\ agentHas = [a \in Agents |-> {}]
  /\ srvHas = {}
  /\ pending = {}
  /\ held = [j \in Jobs |-> FALSE]

\* endClaim: UPDATE agent_claims SET outcome = ... WHERE job_id = ? AND agent_id = ? AND outcome IS NULL
EndClaimLater(j, a) == pending' = pending \cup {[op |-> "endClaim", j |-> j, a |-> a]}

(* addJob. A computer may be chosen at submit (live routing). *)
Submit(j, p) ==
  /\ status[j] = "absent"
  /\ status' = [status EXCEPT ![j] = "queued"]
  /\ placement' = [placement EXCEPT ![j] = p]
  /\ UNCHANGED <<holder, leaseLive, claims, resultBy, agentHas, srvHas, pending, held>>

(* releasePlacementsOf: the chosen computer went away. When the server cannot run FoldX and the computer
   may come back, the job is held for it instead. *)
ReleasePlacement(j) ==
  /\ status[j] = "queued" /\ placement[j] \in Agents
  /\ placement' = [placement EXCEPT ![j] = None]
  /\ \E h \in BOOLEAN : held' = [held EXCEPT ![j] = h]
  /\ UNCHANGED <<status, holder, leaseLive, claims, resultBy, agentHas, srvHas, pending>>

(* expireAgentGrace: the wait is over, or the computer disconnected on purpose.
   UPDATE ... SET placement = 'server', agent_retry_until = NULL WHERE status = 'queued' AND it is set. *)
ExpireGrace(j) ==
  /\ status[j] = "queued" /\ held[j]
  /\ placement' = [placement EXCEPT ![j] = ToServer]
  /\ held' = [held EXCEPT ![j] = FALSE]
  /\ UNCHANGED <<status, holder, leaseLive, claims, resultBy, agentHas, srvHas, pending>>

(* processQueue: UPDATE ... SET status = 'running' WHERE id = ? AND status = 'queued' *)
ServerStart(j) ==
  /\ status[j] = "queued" /\ placement[j] \notin Agents /\ ~held[j]
  /\ status' = [status EXCEPT ![j] = "running"]
  /\ holder' = [holder EXCEPT ![j] = Srv]
  /\ srvHas' = srvHas \cup {j}
  /\ UNCHANGED <<placement, leaseLive, claims, resultBy, agentHas, pending, held>>

(* The worker returns or throws: UPDATE ... WHERE id = ? AND status = 'running'. A worker whose row
   ended elsewhere writes nothing (and `abortJobsEndedElsewhere` stops it). *)
ServerEnd(j, outcome) ==
  /\ j \in srvHas
  /\ srvHas' = srvHas \ {j}
  /\ IF status[j] = "running"
       THEN /\ status' = [status EXCEPT ![j] = outcome]
            /\ resultBy' = IF outcome = "completed" THEN [resultBy EXCEPT ![j] = Srv] ELSE resultBy
       ELSE UNCHANGED <<status, resultBy>>
  /\ UNCHANGED <<holder, placement, leaseLive, claims, agentHas, pending, held>>

(* reapStaleJobs, server rows: ran past the reaper lease. *)
ServerReap(j) ==
  /\ status[j] = "running" /\ holder[j] = Srv
  /\ status' = [status EXCEPT ![j] = "failed"]
  /\ UNCHANGED <<holder, placement, leaseLive, claims, resultBy, agentHas, srvHas, pending, held>>

(* Corrupt payload, memory ceiling, or waited too long: UPDATE ... WHERE id = ? AND status = 'queued' *)
FailQueued(j) ==
  /\ status[j] = "queued"
  /\ status' = [status EXCEPT ![j] = "failed"]
  /\ UNCHANGED <<holder, placement, leaseLive, claims, resultBy, agentHas, srvHas, pending, held>>

(* stopJob, called by cancelFor only while the row is queued or running. *)
CancelStart(j) ==
  /\ status[j] \in {"queued", "running"}
  /\ IF CancelAtomic
       THEN \* UPDATE ... SET status = 'failed' WHERE status IN ('queued','running') RETURNING claimed_by
            /\ status' = [status EXCEPT ![j] = "failed"]
            /\ leaseLive' = [leaseLive EXCEPT ![j] = FALSE]
            /\ IF holder[j] \in Agents THEN EndClaimLater(j, holder[j]) ELSE UNCHANGED pending
       ELSE \* SELECT claimed_by ... WHERE status = 'running'; the write comes later
            /\ pending' = pending \cup {[op |-> "cancelWrite", j |-> j,
                                         a |-> IF status[j] = "running" THEN holder[j] ELSE None]}
            /\ UNCHANGED <<status, leaseLive>>
  /\ UNCHANGED <<holder, placement, claims, resultBy, agentHas, srvHas, held>>

(* The old stopJob's second half: close the claim it read, then fail the row if still active. *)
CancelWrite(p) ==
  /\ p.op = "cancelWrite"
  /\ pending' = pending \ {p}
  /\ claims' = IF p.a \in Agents THEN [claims EXCEPT ![p.j] = @ \ {p.a}] ELSE claims
  /\ IF status[p.j] \in {"queued", "running"}
       THEN /\ status' = [status EXCEPT ![p.j] = "failed"]
            /\ leaseLive' = [leaseLive EXCEPT ![p.j] = FALSE]
       ELSE UNCHANGED <<status, leaseLive>>
  /\ UNCHANGED <<holder, placement, resultBy, agentHas, srvHas, held>>

(* claimForAgent: UPDATE ... SET status = 'running', claimed_by = ? WHERE id = ? AND status = 'queued',
   then INSERT INTO agent_claims. Only rows not placed elsewhere. *)
Claim(a, j) ==
  /\ status[j] = "queued" /\ placement[j] \in {None, a}
  /\ status' = [status EXCEPT ![j] = "running"]
  /\ holder' = [holder EXCEPT ![j] = a]
  /\ leaseLive' = [leaseLive EXCEPT ![j] = TRUE]
  /\ held' = [held EXCEPT ![j] = FALSE]
  /\ IF ClaimAtomic
       THEN /\ claims' = [claims EXCEPT ![j] = @ \cup {a}]
            /\ agentHas' = [agentHas EXCEPT ![a] = @ \cup {j}]
            /\ UNCHANGED pending
       ELSE /\ pending' = pending \cup {[op |-> "claimInsert", j |-> j, a |-> a]}
            /\ UNCHANGED <<claims, agentHas>>
  /\ UNCHANGED <<placement, resultBy, srvHas>>

ClaimInsert(p) ==
  /\ p.op = "claimInsert"
  /\ pending' = pending \ {p}
  /\ claims' = [claims EXCEPT ![p.j] = @ \cup {p.a}]
  /\ agentHas' = [agentHas EXCEPT ![p.a] = @ \cup {p.j}]
  /\ UNCHANGED <<status, holder, placement, leaseLive, resultBy, srvHas, held>>

(* renewAgentLease. A refused renewal is a 410: the computer stops the tool. *)
Heartbeat(a, j) ==
  /\ j \in agentHas[a]
  /\ IF status[j] = "running" /\ holder[j] = a
       THEN /\ leaseLive' = [leaseLive EXCEPT ![j] = TRUE]
            /\ UNCHANGED agentHas
       ELSE /\ agentHas' = [agentHas EXCEPT ![a] = @ \ {j}]
            /\ UNCHANGED leaseLive
  /\ UNCHANGED <<status, holder, placement, claims, resultBy, srvHas, pending, held>>

LeaseRunsOut(j) ==
  /\ status[j] = "running" /\ holder[j] \in Agents /\ leaseLive[j]
  /\ leaseLive' = [leaseLive EXCEPT ![j] = FALSE]
  /\ UNCHANGED <<status, holder, placement, claims, resultBy, agentHas, srvHas, pending, held>>

(* reapAgentLeases: a SELECT finds rows whose lease ran out, held past the cap, or whose computer
   disconnected. The last two keep a live lease, so any row running on a computer may be picked. *)
ReapRead(j) ==
  /\ status[j] = "running" /\ holder[j] \in Agents
  /\ pending' = pending \cup {[op |-> "reapWrite", j |-> j, a |-> holder[j]]}
  /\ UNCHANGED <<status, holder, placement, leaseLive, claims, resultBy, agentHas, srvHas, held>>

(* ... then hands each back: UPDATE ... WHERE status = 'running' AND claimed_by = ? (not the lease). The
   job goes to the server, or (lease lost, server without FoldX) is held for a computer to claim again. *)
ReapWrite(p) ==
  /\ p.op = "reapWrite"
  /\ IF status[p.j] = "running" /\ holder[p.j] = p.a
       THEN /\ status' = [status EXCEPT ![p.j] = "queued"]
            /\ holder' = [holder EXCEPT ![p.j] = None]
            /\ leaseLive' = [leaseLive EXCEPT ![p.j] = FALSE]
            /\ \E nextP \in {ToServer, None} :
                 /\ placement' = [placement EXCEPT ![p.j] = nextP]
                 /\ held' = [held EXCEPT ![p.j] = (nextP = None)]
                 /\ IF nextP = None /\ HoldAtomic
                      THEN /\ claims' = [claims EXCEPT ![p.j] = @ \ {p.a}]
                           /\ pending' = pending \ {p}
                      ELSE /\ pending' = (pending \ {p}) \cup {[op |-> "endClaim", j |-> p.j, a |-> p.a]}
                           /\ UNCHANGED claims
       ELSE /\ pending' = pending \ {p}
            /\ UNCHANGED <<status, holder, placement, leaseLive, claims, held>>
  /\ UNCHANGED <<resultBy, agentHas, srvHas>>

(* completeAgentJob: UPDATE ... SET status = 'completed' WHERE status = 'running' AND claimed_by = ? *)
Deliver(a, j) ==
  /\ j \in agentHas[a]
  /\ agentHas' = [agentHas EXCEPT ![a] = @ \ {j}]
  /\ IF status[j] = "running" /\ (holder[j] = a \/ ~CompleteChecksHolder)
       THEN /\ status' = [status EXCEPT ![j] = "completed"]
            /\ resultBy' = [resultBy EXCEPT ![j] = a]
            /\ leaseLive' = [leaseLive EXCEPT ![j] = FALSE]
            /\ EndClaimLater(j, a)
       ELSE UNCHANGED <<status, resultBy, leaseLive, pending>>
  /\ UNCHANGED <<holder, placement, claims, srvHas, held>>

(* requeueAgentJobToServer: the computer could not finish. *)
GiveBack(a, j) ==
  /\ j \in agentHas[a]
  /\ agentHas' = [agentHas EXCEPT ![a] = @ \ {j}]
  /\ IF status[j] = "running" /\ holder[j] = a
       THEN /\ status' = [status EXCEPT ![j] = "queued"]
            /\ holder' = [holder EXCEPT ![j] = None]
            /\ leaseLive' = [leaseLive EXCEPT ![j] = FALSE]
            /\ \E nextP \in {ToServer, None} :
                 /\ placement' = [placement EXCEPT ![j] = nextP]
                 /\ held' = [held EXCEPT ![j] = (nextP = None)]
                 /\ IF nextP = None /\ HoldAtomic
                      THEN /\ claims' = [claims EXCEPT ![j] = @ \ {a}]
                           /\ UNCHANGED pending
                      ELSE /\ EndClaimLater(j, a)
                           /\ UNCHANGED claims
       ELSE UNCHANGED <<status, holder, placement, leaseLive, pending, claims, held>>
  /\ UNCHANGED <<resultBy, srvHas>>

EndClaim(p) ==
  /\ p.op = "endClaim"
  /\ pending' = pending \ {p}
  /\ claims' = [claims EXCEPT ![p.j] = @ \ {p.a}]
  /\ UNCHANGED <<status, holder, placement, leaseLive, resultBy, agentHas, srvHas, held>>

Next ==
  \/ \E j \in Jobs, p \in Agents \cup {None} : Submit(j, p)
  \/ \E j \in Jobs : ReleasePlacement(j) \/ ServerStart(j) \/ ServerReap(j) \/ FailQueued(j)
                     \/ CancelStart(j) \/ LeaseRunsOut(j) \/ ReapRead(j) \/ ExpireGrace(j)
  \/ \E j \in Jobs, o \in Final : ServerEnd(j, o)
  \/ \E a \in Agents, j \in Jobs : Claim(a, j) \/ Heartbeat(a, j) \/ Deliver(a, j) \/ GiveBack(a, j)
  \/ \E p \in pending : CancelWrite(p) \/ ClaimInsert(p) \/ ReapWrite(p) \/ EndClaim(p)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* Rules from doc/STATE_MACHINES.md, section 1. *)

\* R1: a queued row has no claim and no lease.
QueuedRowIsBare == \A j \in Jobs : status[j] = "queued" => holder[j] = None /\ ~leaseLive[j]

\* R3/R4: only a row running on a computer has a lease.
LeaseOnlyWhileOnComputer == \A j \in Jobs : leaseLive[j] => status[j] = "running" /\ holder[j] \in Agents

\* R7: an open claim exactly when the row runs on that computer. Between two statements of one
\* function the tables may disagree for a moment, so this is checked once every started function
\* has finished.
ClaimsMatchRows ==
  pending = {} =>
    \A j \in Jobs, a \in Agents : (a \in claims[j]) <=> (status[j] = "running" /\ holder[j] = a)

\* A computer's late result never lands on a job someone else now runs: a stored result is the
\* holder's own.
ResultIsHolders == \A j \in Jobs : status[j] = "completed" => resultBy[j] = holder[j]

\* A held job waits unplaced, and the server does not start it while it is held.
HeldRowsWait ==
  \A j \in Jobs : held[j] => status[j] # "running" /\ (status[j] = "queued" => placement[j] = None)

\* R5: a final row never changes state again.
FinalStaysFinal == [][\A j \in Jobs : status[j] \in Final => status'[j] = status[j]]_vars
=============================================================================
