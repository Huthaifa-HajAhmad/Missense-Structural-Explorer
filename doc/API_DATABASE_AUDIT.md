# API database query audit

The API uses SQLite, with optional Redis for shared prewarm claims and events. This change adds
16 indexes for existing queries and removes the repeated queue reads in `GET /api/v1/my-jobs`.
Plans and data preservation are checked on temporary SQLite databases. Production database sizes,
traffic, and endpoint latency were not measured; these are query-plan improvements, not a production
speedup estimate.

## Query and route inventory

- [API_ROUTE_DATABASE_TRACE.csv](API_ROUTE_DATABASE_TRACE.csv) lists all 99 `/api/v1` route entries,
  their authentication lookups, and direct handler calls. Array routes appear separately; evidence
  context routes created in a loop share a handler. Named callback registrations point to their source.
  Its `line` column records where each handler sat when the audit was written, and is not kept current;
  find a handler by its path, not by that number. The route set itself is maintained: eight rows were
  removed on 2026-12-27 (#364) when those registrations were deleted, which is why the count reads 99
  rather than the original 107. `doc/code-map/routes.csv`, which a program writes from the code on every
  `npm run map`, is the live list.
- [API_DATABASE_QUERIES.csv](API_DATABASE_QUERIES.csv) lists 217 production `prepare()` call sites,
  with their owning function, source line, and SQL expression. It includes startup checks, workers,
  maintenance, and the offline RaSP builder so these can be distinguished from request work. Template
  expressions remain expressions; they are not fabricated SQL or a record of executed requests.
- The literature migration also executes its membership backfill through `exec()`, after creating the
  new paper lookup index. Schema creation, transaction commands, and connection pragmas are outside
  the prepared-statement inventory.

The inventories are a snapshot of this change. They complement the generated [route map](code-map/routes.csv);
they are not maintained by `npm run map`. Conditional calls depend on authentication, cache hits,
configured providers, local datasets, and job status. No live request trace is implied.

## Routes to database functions

Authentication runs before handlers. A session cookie calls `resolvePrincipal` → `resolveSession` →
`getSession(id_hash)` → `getUserById(id)`, with a primary-key session delete when invalid or an occasional
primary-key `touchSession`. Agent-only paths use `getAgentByTokenHash` and `getUserById`; their token
hash has a unique index. Anonymous requests without credentials skip those lookups. Calls that use
a person's saved provider key can also read `user_secrets` by `(user_id, kind)` through the credential
resolver. All of these point lookups already have indexes.

| Route family | Handler and service path | Tables and query shapes |
| --- | --- | --- |
| `/setup`, `/auth/*` | `routes/auth.ts` → password provider, throttle, sessions, account store | `users`: count, email/id lookup, insert/update; `login_attempts`: key get/upsert/delete; `sessions`: insert, touch, revoke; `invites`: hash lookup/consume; `password_resets`: hash lookup/join/consume. |
| `/me/preferences`, `/me/secrets/*` | auth routes → `updateUser`, `user-secrets.ts` | `users` by id; `user_secrets` by user and kind or all secrets for one user. |
| `/admin/users/*`, `/admin/invites/*` | admin routes → account store; disabling → `cancelAllFor` | All users ordered by creation; active-admin count; pending invites by expiry/email; pending resets by user; sessions and agent tokens revoked by user. Disabling additionally reads and cancels owned/watched active jobs. |
| `/agent/pair`, `/agent/pair/redeem` | agent routes → pairing/account store | Pending pairing codes by user, code hash lookup/consume, user lookup, agent list by user, token insert. Pairing cleanup also runs from the agent timer. |
| `/me/agents`, agent register, claim, heartbeat, result, fail, self revoke | agent routes → account store, agent registry, `SQLiteQueue` | `agent_tokens` point reads/updates/list; `biophysical_jobs` point reads/updates, owner/status candidate reads, placement and claimant subsets; `job_watchers` per-job interest; `agent_claims` history/update/insert; `job_telemetry` finished jobs and per-host recent work. |
| Agent downloads and FoldX bundles | agent routes → filesystem bundle store | Bundle bytes and metadata are files. Admin bundle listing additionally looks up each uploader in `users`. |
| `/my-jobs`, `/foldx-job/:jobId`, `/pocket-job/:jobId`, job cancel | polling/pocket routes → queue façade → `SQLiteQueue` | Owned or watched jobs, watcher counts, fair queue order, running jobs, agent placement, point lookups/updates. The list now shares one queue snapshot; individual polls retain their existing calculations. |
| `/generate-mutant`, `/pocket-finder` | biophysics routes → queue/cache/prewarm services | Job, watcher, claim and telemetry operations; cached external results; prewarm claims. RaSP lookup uses the reference store. Remote model submission and polling also use memory and files. |
| `/analyze-variant`, stream and structural analysis | analysis routes → orchestration and external services | `variant_analyses` lookup/upsert by `(gene, variant, acmg_weighting)`; `external_cache` point lookup/upsert; local predictor/reference lookups; optional prewarm jobs and claims. Cache hits bypass later work. |
| Landscape and overview | analysis routes → `fetchLandscape` → local predictor worker or remote fallback | `landscape_data` point read/upsert and expiry sweep; `variant_scores` gene/position range or rowid range; `gene_numbering` and `build_meta` metadata. External fallback responses may use `external_cache`. |
| Landscape context, gene resolution, translation, numbering proof, SpliceAI and AlphaGenome | corresponding variant routes → prediction/translation/external services | Conditional external-cache and credential point lookups. Translation/prediction can read local `variant_scores`, numbering and metadata. Many provider results have an in-memory cache before persistent storage. |
| Literature and narrative | literature/narrative routes → literature service and summary citation selection | `literature_syncs` by cache key; membership by `(cache_key,paper_id)`; joined abstract reads by id; abstract and membership writes; membership replacement and orphan deletion. Semantic ranking loads only the query's papers, then ranks embeddings in memory. Narrative also uses external cache. |
| Sequence, homologs, PDB/AlphaFold, multimer and PPI | structure routes → external/structure/stability services | Conditional `external_cache` and saved-credential reads. Precomputed RaSP uses the exact variant index. Structures and references also live in files/memory. |
| Evidence context | evidence routes → dataset loaders | Developmental expression opens dGTEx read-only: metadata id, gene count, and gene-symbol lookup. Other context snapshots are files or provider data, rather than additional SQLite tables. |
| Capabilities and diagnostics | capability/health routes → dataset inspection | SQLite schema/presence checks for dbNSFP and RaSP; RaSP counts when its metadata needs verification. These are reference-store checks rather than variant lookups. |
| Health, version, API docs, session-key encryption, structural diff/alignment, nearest residues, remote-submission status, sidecar health | corresponding route handlers | No direct handler SQL; common authentication and any explicitly invoked credential resolution still apply. File, memory, worker, or remote-service work remains. |

## Added indexes

Each statement uses `CREATE INDEX IF NOT EXISTS` in the store's existing initialization or additive
migration path. Existing files gain the indexes the next time that store opens; fresh files receive
the same schema. Existing rows and uniqueness rules are preserved.

| Table | New index columns or expression | Query it supports |
| --- | --- | --- |
| `invites` | `email WHERE used_at IS NULL` | Replace an address's pending invite without reading all invites. The email column retains its existing case-insensitive collation. |
| `invites` | `expires_at WHERE used_at IS NULL` | Select and order unexpired pending invites without a separate sort. |
| `password_resets` | `user_id WHERE used_at IS NULL` | Remove an account's older unused reset links. |
| `agent_pairing_codes` | `user_id WHERE used_at IS NULL` | Replace an account's unused pairing code. |
| `agent_pairing_codes` | `expires_at`; `used_at` | Remove expired and consumed codes. |
| `sessions` | `expires_at`; `last_seen` | Cleanup's expiry-or-idle predicate can combine both indexes. |
| `biophysical_jobs` | `(status, claimed_by)` | Read/count the running jobs for one paired computer. |
| `biophysical_jobs` | `(status, placement, priority DESC, created_at)` | Read one computer's waiting jobs in claim order; rowid supplies the final tie-break. |
| `biophysical_jobs` | `(status, coalesce(completed_at, created_at))` | Select finished rows older than the retention cutoff, including legacy rows without completion time. |
| `agent_claims` | `claimed_at` | Delete expired claim history across computers. The existing agent-first index cannot seek by time alone. |
| `job_telemetry` | `created_at` | Read newest samples in order and select old telemetry for deletion. Host/class-first indexes did not support global time ordering. |
| `literature_query_members` | `paper_id` | Seek the reverse membership lookup during startup backfill and orphan cleanup. The composite primary key starts with cache key. |
| `landscape_data` | `expires_at` | Select expired cache rows without reading all stored landscape payloads. |
| `inflight_prewarms` | `expires_at` | Sweep expired claims on the request's claim/check path. |

SQLite still chose a table scan for pairing cleanup's original `expiry OR used` predicate. Cleanup now
uses separate expiry and used-code deletes inside one transaction. Tests cover a code matching both
conditions, a code used at timestamp zero, and preservation of a live unused code.

An index is an extra structure maintained by writes. These additions trade some storage and insert,
update, and delete work for the supported reads and sweeps. In particular, session touches update the
last-seen index, and queue state changes maintain the new queue indexes.

## N+1 queries

N+1 means reading a list and then issuing more queries separately for each item.

| Path | Finding and disposition |
| --- | --- |
| `GET /my-jobs` → `listFor` | Fixed. It previously called `getQueuePosition`, `getEta`, and sometimes `holdFor` for each queued row, repeatedly reading and simulating the same queue. It now reads the fair order, running jobs, placed jobs, and grouped watcher counts once and computes all estimates in memory. The response also avoids selecting stored result payloads. |
| `GET /me/agents` → `agentView` | Remains: one running-count query and two recent-work queries per computer after the account's agent list. Pairing is capped at ten computers. The new claimant index helps its running-count query; recent-work queries already have host/time and agent/time indexes. Batching this is a separate agent-view change. |
| Placement → `ownerAgentHosts` → `agentHostFeatures` | Remains: two load queries and one lease-history query per eligible computer. The claimant/placement indexes improve load reads; claim history already has `(agent_id, claimed_at)`. |
| `/agent/claim` → `claimForAgent` | Remains: a watcher-existence query for each candidate rejected by the placement callback, with at most 25 candidates per claim attempt. It uses the watcher primary-key prefix. Candidate state updates must still be conditional so another claimant cannot win the same job. |
| Admin FoldX bundle listing | Remains: one uploader lookup per bundle. Each lookup uses the users primary key; uploader batching would remove the repeated calls. |
| Literature sync/search | Per-paper abstract/member writes, embedding work, and per-obsolete-membership deletes remain. These are transactional writes for fetched pages, not lazy reads of each citation during listing. Citation listing itself uses one indexed join. |
| Local dbNSFP numbering | `resolveRowGenes` resolves each distinct gene at a locus, not every variant row. Cached/table numbering avoids repeated cold reads; the fallback reads a gene's indexed subset once. |

## Scans and sorts that remain

- `listUsers` returns every user and sorts by creation. `countActiveAdmins` filters users during an
  admin role/status change. These administrative scans remain; they are not on every variant request.
- `listActiveAgents` returns the active fleet. Queue recovery and the scheduler's per-owner
  last-start aggregation inspect history. The latter scans an index/history once per list snapshot,
  rather than once per listed job. Queue retention limits that history.
- `listFor` must combine owned and watched rows and sort that result by creation. Existing owner and
  watcher indexes restrict the candidates; a result-set sort remains. Scheduling's fairness order
  also depends on per-owner aggregates and an in-memory simulation, not just a sortable column.
- Literature orphan deletion still visits abstract ids to establish which papers have no membership;
  the reverse membership probe is now indexed. Startup backfill also visits abstracts once. The
  year/title sort applies to a query's joined papers, not the entire abstract table. No standalone
  abstract year/title index was added because membership is the selective side of that join.
- Recent telemetry uses an ordered index scan and stops after enough eligible samples. If many
  recent samples are ineligible, it can visit more rows than the returned limit.
- External-cache schema cleanup's `IS NULL OR != currentVersion` can scan its existing schema-version
  index. The startup stale-analysis check reads up to 1,000 payloads and parses them. Ordinary indexes
  cannot classify those JSON payloads or avoid inspecting obsolete versions.
- `executeListRecentAnalyses` sorts by `updated_at`; its current `created_at` index does not help.
  No route currently calls this API, so no new index was added for an unused path.
- dGTEx gene count and RaSP row/distinct-protein verification inspect dataset contents/indexes.
  dGTEx already has `genes(symbol)` and a metadata primary key. RaSP builders create
  `(uniprot_id,pos,wt,mut)` and `(uniprot_id,pos)`. Their verification counts are not missing point
  lookup indexes.
- Local dbNSFP expects `variant_scores(gene,pos)`, exact gene/allele, and genomic allele indexes;
  `gene_numbering(gene)` and `build_meta(key)` support metadata. Gene-wide grouping/range reads
  intentionally inspect a gene's variants. No large reference database was modified or opened for
  this audit; operator-supplied files still need their actual schema checked before diagnosing a
  missing reference-store index.
- Clearing all OOM telemetry is an infrequent admin operation and can scan telemetry. Retired secret
  removal can scan the small secrets table at account-store open. No speculative indexes were added
  solely for those operations.

## Verification and rollout

`query-indexes.test.ts` checks real SQLite plans, existing-file reopen, repeated schema application,
and row preservation. Its cache checks execute the private stores' actual schema SQL in memory.
`queue-list-snapshot.test.ts` checks a constant database-read count as the list grows and agreement
with individual polls for server/computer queues, missing estimates, FoldX companion tails, and watchers.
The existing queue hold, fairness, routing and HTTP tests also cover response behavior.

Validation: the full Vitest run reported 7,523 passed and 6 skipped tests across 598 passed and
2 skipped files. `npm run lint` (including TypeScript and code-map checks), `build:server`, and
`build:workers` succeeded. The skipped tests were not exercised by this run.

The application installs these indexes on store open, following the existing migration convention.
SQLite has no `CREATE INDEX CONCURRENTLY`; initial construction needs a writer lock and may take time
on a large existing file. Open the stores during a maintenance restart if the databases are large,
and budget disk space for the new indexes. The existing connections have a five-second busy timeout.
An index can be removed with `DROP INDEX <name>` after removing its initialization statement; no data
rollback is needed. Removing indexes while keeping this build would recreate them on the next open.

Plan terminology follows [SQLite EXPLAIN QUERY PLAN](https://www.sqlite.org/eqp.html): `SEARCH` restricts
rows, while `SCAN` can describe either a table scan or an ordered index scan. Index creation and retry
semantics follow [SQLite CREATE INDEX](https://www.sqlite.org/lang_createindex.html).
