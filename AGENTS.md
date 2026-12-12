# Agent instructions

## Look facts up before you search or read source files

`doc/code-map/` holds tables that a program writes from the code. Grep them; never read a whole table.

| Question | Table |
| --- | --- |
| Which file serves a route, and which guards run before it? | `routes.csv`, `middleware.csv` |
| Which test files import a module? | `test-map-server.csv`, `test-map-src.csv` |
| Which server file calls an outside host? | `external-apis.csv` |
| Which file reads an environment variable? | `env-keys.csv` |
| Which file creates a database table? | `db-tables.csv` |

The map reads `git ls-files`: stage a new file (`git add`) before `npm run map`, then commit `doc/code-map/`
with your change. `npm run lint` fails when the tables are stale.

## State machines

Before you change a status, a lock, a lease, a retry or a timer, read its section in `doc/STATE_MACHINES.md`
and update that section in the same change.

## Hard stops

- A Windows worktree folder can hold junctions (folder links) to the main checkout's `node_modules`,
  `tools/.venv` or model weights. A recursive delete follows them and wipes the real files. Remove each link
  on its own first (`[System.IO.Directory]::Delete($link.FullName, $false)`), then the folder.
- Changing what the rule engine classifies (an ACMG criterion, its strength, or which tools vote) is the
  owner's decision. Stop and ask once, with the finding and your recommended option.
- A review reports findings and does not edit. Never delete or skip a test to make a check pass.

## Lint

`npm run lint` runs every static check parallelized via `scripts/run-lint.ts`, and CI runs the same ones through `npm run verify`: file format
(`format:check`; `npm run format` fixes it), layer boundaries (`lint:boundaries`), repository conventions
(`lint:conventions`), unused exports (`lint:exports`), build reproducibility (`lint:reproducibility`), code-map freshness (`map:check`), Oxlint with type information, which also catches import
cycles (`lint:rules`), and `typecheck`. Fast local loops: `npm run verify:fast` (`lint` + `test:changed`), `npm run test:related`, `npm run test:quiet`, `npm run build:reproducible`, and `npm run pipeline:doctor`. `.oxlintrc.json` gives each rule's reason. For a false
alarm, write `// oxlint-disable-next-line <rule> -- <reason>` above the line; do not turn a rule off in the
config without a stated reason.

`server/tests/agent-text-references.test.ts` fails when this file, `doc/STATE_MACHINES.md` or a skill in
`.agents/skills/` names a file, function or npm script that no longer exists.
