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

## Lint

`npm run lint` also runs Oxlint with type information; `.oxlintrc.json` gives each rule's reason. For a false
alarm, write `// oxlint-disable-next-line <rule> -- <reason>` above the line; do not turn a rule off in the
config without a stated reason.

`server/tests/agent-text-references.test.ts` fails when this file, `.agents/rules/` or the project skills name a
file, function or npm script that no longer exists.

The other rules for this repository are in `.agents/rules/`.
