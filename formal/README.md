# Formal models

Machine-checked models of the parts of the app where a rare ordering of events can corrupt data. Each
one is tied to the code it describes, so a proof here is a proof about that code.

| Model | What it checks | Tied to the code by |
| --- | --- | --- |
| `tla/JobQueue.tla` (TLA+, checked by TLC) | The job queue row, computer claims and leases, with two server processes writing between each other's statements: no claim left open, no late result stored, a final row never moves | `Models:` header and `scripts/formal/check-model-sync.mjs` |
| `lean/JobStatus/` (Lean 4) | The job-status table: no move out of a final status, every active job can be ended, every status reachable | `Generated.lean` is written from `src/shared/jobStatus.ts`; `server/tests/job-status-writes.test.ts` checks the queue's SQL makes exactly those moves |

## Run

```
npm run formal         # TLC on every configuration, then the Lean proofs
npm run formal:tlc     # needs Java 11 or later (JAVA_HOME or PATH); downloads the pinned TLC once
npm run formal:lean    # needs Lean 4.35.0 (`formal/lean/lean-toolchain`), for example through elan
npm run formal:export  # rewrite lean/JobStatus/Generated.lean after changing src/shared/jobStatus.ts
```

Each TLA+ model has an `_Fixed.cfg` (the code as it is; TLC must find nothing) and at least one
`_Buggy<Name>.cfg` that brings back a known bug. Its first line, `\* Expect: <Rule>`, names the rule
the bug breaks, and the run passes only when TLC reports exactly that rule.

A change to a file a model describes must change the model too, or carry a commit message line
`Model-unchanged: <reason>`. `.github/workflows/formal.yml` checks this and runs both tools when these
files change.
