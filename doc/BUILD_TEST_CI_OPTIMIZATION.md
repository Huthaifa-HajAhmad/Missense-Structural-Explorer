# Build, Test & CI Pipeline Optimization

Measured audit and remediation of build determinism, test sandboxing, validation latency, and log/token output on Missense & Fold (measured on Node `v22.23.5`, `uv 0.13.9`, 20-thread / 16 GB Windows 11 host).

---

## 1. Bottlenecks & Defects Identified

1. **Sequential static gates & non-incremental typechecking**: `npm run lint` spawned 7 separate Node/`tsx` processes sequentially (scanning and AST-parsing ~1,600 tracked files multiple times) followed by `oxlint` and non-incremental `tsc --noEmit` (`35,690 ms` total; `tsc` alone took `12,753 ms`).
2. **Sequential build sub-scripts & Docker reproducibility gaps**:
   - `npm run build` chained 8 sequential `npm run` sub-scripts (`24,869 ms`) without a deterministic artifact manifest.
   - `Dockerfile` and `deploy/Dockerfile.oci` pulled floating `ghcr.io/astral-sh/uv:latest` and ran `uv sync` without `--frozen` (same in `.github/workflows/sidecar.yml`).
   - `Dockerfile` Stage 2 (`runner`) omitted `/root/.local/share/uv`, leaving `/app/tools/.venv/bin/python` dangling.
   - `deploy/Dockerfile.oci` omitted `COPY public ./public` and omitted `tools/landscape-geometry` / `tools/report-geometry` from `verify:image` (`tsc --noEmit`).
   - Repository root lacked `.nvmrc`, and Vite emitted noisy third-party `INVALID_ANNOTATION` Rollup warnings from `node_modules/zod/v4/core/`.
3. **Sequential headless Chromium geometry checks & unconditioned screenshots**: `npm run verify:geometry` ran all 5 disjoint browser harnesses sequentially (`55,630 ms`, ~360 lines / ~6 KB stdout), and `tools/review-preview/check.mjs` saved 17 PNGs unconditionally on every local pass.
4. **Vitest token bloat, worker contention, unisolated state, and broken test seam**:
   - `vitest run` without `silent: 'passed-only'` emitted `1,825,729` UTF-8 bytes (`20,962` lines) of passing-test logs (`[Circuit Breaker]`, `[AUDIT]`, `[HTTP] [Retry]`, etc.).
   - `src/test/setup.ts` leaked one `%TEMP%\missense-test-state-*` directory per test file (~619 dirs per full run; 8,817 accumulated before cleanup), set `SHARED_STATE_DB_PATH` to a disk SQLite path whose handle remained open across Windows teardown, and left 8 mutable paths unredirected (`LANDSCAPE_CACHE_DB_PATH`, `DBNSFP_SQLITE_PATH`, `GENCC_CONTEXT_PATH`, `G2P_CONTEXT_PATH`, `DGTEX_CONTEXT_PATH`, `TOOL_BUNDLES_DIR`, `DEPLOYMENT_ROLE_PATH`, `TEMP_JOBS_DIR`).
   - Nine server modules (`server.ts`, `server/utils/audit-logger.ts`, `server/utils/janitor.ts`, `server/services/prediction/landscape.ts`, `server/routes/biophysics/generation.ts`, `server/routes/biophysics/pocket.ts`, `server/services/infra/prewarm-manager.ts`, `server/services/stability/foldx/background-repair.ts`, `server/services/structure/sasa-runner.ts`) hardcoded `process.cwd()` for `temp_jobs/`, `logs/audit.jsonl`, `logs/gemini_cache/`, or `data/landscape_cache.sqlite`.
   - `server/services/prediction/local-population.test.ts` failed all 38 tests because removing `import * as self` from `server/services/prediction/dbnsfp_local.ts` broke `vi.spyOn(local, "getDbInstance")`.
   - HTTP auth suites (`server/routes/auth.test.ts`, `agent.test.ts`, `live-routing.test.ts`) recomputed 32 MiB `scrypt` (`N = 2^15`) hashes per seeded test user, and `scripts/__tests__/code-map.test.ts` called `buildCodeMap()` twice on the full repository.
   - `e2e.config.ts` and `e2e.accounts.config.ts` did not isolate all mutable server stores/logs/temp directories.

---

## 2. Implemented Changes

### Reproducible Builds & Automated Parity Gates
- Pinned Node in [`.nvmrc`](../.nvmrc) (`22.23.5`) and CPython in [`tools/.python-version`](../tools/.python-version) (`3.12.13`); updated [`ci.yml`](../.github/workflows/ci.yml), [`e2e.yml`](../.github/workflows/e2e.yml), and [`formal.yml`](../.github/workflows/formal.yml) to use `node-version-file: '.nvmrc'`, and pinned exact versions + `@sha256` digests + `uv sync --frozen` across [`Dockerfile`](../Dockerfile), [`deploy/Dockerfile.oci`](../deploy/Dockerfile.oci), and [`.github/workflows/sidecar.yml`](../.github/workflows/sidecar.yml).
- Repaired [`Dockerfile`](../Dockerfile) (`UV_LINK_MODE=copy`, `UV_COMPILE_BYTECODE=1`, `uv python install 3.12.13`, copying `/root/.local/share/uv` into `runner`) and [`deploy/Dockerfile.oci`](../deploy/Dockerfile.oci) (`COPY public ./public`, `tools/landscape-geometry`, `tools/report-geometry`, `COPY tests/e2e-sandbox.ts ./tests/`).
- Built [`scripts/build-production.ts`](../scripts/build-production.ts) (`npm run build`, `npm run build:reproducible` — wired into both [`ci.yml`](../.github/workflows/ci.yml) and `npm run verify`) settling concurrent Vite + `esbuild` + asset tasks cleanly, emitting deterministic SHA-256 tree manifests at `dist/.build-manifest.json`, and verifying byte-for-byte reproducibility across two clean builds.
- Added [`scripts/check-build-reproducibility.ts`](../scripts/check-build-reproducibility.ts) (`npm run lint:reproducibility`, verifying digest-pinned Docker refs, exact Node/Python parity, frozen lockfiles, and `OCI_BUILDER_COPY_CLOSURE` before `verify:image`) and [`scripts/__tests__/build-reproducibility.test.ts`](../scripts/__tests__/build-reproducibility.test.ts) wired into `npm run lint` and [`scripts/check-verify-parity.ts`](../scripts/check-verify-parity.ts).

### Sandboxed Test & E2E Environments
- Added [`server/utils/runtime-paths.ts`](../server/utils/runtime-paths.ts) (`resolveTempJobsDir`, `resolveAuditLogPath`, `resolveGeminiCacheDir`, `resolveLandscapeCacheDbPath`) and wired it across all mutable server paths.
- Hardened [`src/test/setup.ts`](../src/test/setup.ts) + [`src/test/global-setup.ts`](../src/test/global-setup.ts): redirects every mutable store/log/role path, sets `SHARED_STATE_DB_PATH=":memory:"` (using the `:memory:` SQLite handling in [`server/services/infra/prewarm-claims.ts`](../server/services/infra/prewarm-claims.ts)), keeps `TEMP_JOBS_DIR` inside `node_modules/.cache/tmp` (so Windows FoldX writes output reliably), flushes pending `AuditLogger` writes on teardown, and sweeps per-run temp buckets after worker exit.
- Added `setLocalDbnsfpForTesting` in [`server/services/prediction/dbnsfp_local.ts`](../server/services/prediction/dbnsfp_local.ts) and updated [`server/services/prediction/local-population.test.ts`](../server/services/prediction/local-population.test.ts).
- Added [`tests/e2e-sandbox.ts`](../tests/e2e-sandbox.ts) (including `RASP_CSV_PATH`, `RASP_SQLITE_PATH`, and `RASP_AUTO_INIT="false"` wired to `initializeRaspDatabase`) used by [`e2e.config.ts`](../e2e.config.ts) (`reuseExisting` opt-in via `E2E_REUSE=1`) and [`e2e.accounts.config.ts`](../e2e.accounts.config.ts), plus [`server/tests/sandbox-isolation.test.ts`](../server/tests/sandbox-isolation.test.ts).

### Fast Validation Loops & Low-Token CI Gates
- Enabled incremental TypeScript checking in [`tsconfig.json`](../tsconfig.json) (`node_modules/.cache/tsc/tsconfig.tsbuildinfo`) and parallelized all 10 static gates in [`scripts/run-lint.ts`](../scripts/run-lint.ts) (forwarding `lint:rules` and `typecheck` flags directly from `package.json` and settling with `Promise.allSettled`) + [`scripts/lint-worker.ts`](../scripts/lint-worker.ts), emitting a single compact summary line when passing without repeating full lint inside Vitest ([`scripts/__tests__/run-lint.test.ts`](../scripts/__tests__/run-lint.test.ts)).
- Parallelized the 5 browser geometry harnesses in [`scripts/run-geometry.mjs`](../scripts/run-geometry.mjs) and gated routine `tools/review-preview/check.mjs` screenshots behind `REVIEW_SHOT=1` / `CI` (with `REVIEW_SHOT: "1"` preserved in [`.github/workflows/ci.yml`](../.github/workflows/ci.yml), and failure screenshots saved locally).
- Updated [`vite.config.ts`](../vite.config.ts) with `pool: 'forks'`, capped local `maxWorkers`, `silent: 'passed-only'`, and `deps.optimizer.client` pre-bundling (`lucide-react`, `@remixicon/react`, `clsx`, `tailwind-merge`); pre-computed constant test password hashes in `auth.test.ts`, `agent.test.ts`, and `live-routing.test.ts`; deduplicated `buildCodeMap()` in `code-map.test.ts`; added `test:quiet`, `test:changed` (`--changed origin/main`), `test:related`, `verify:fast`, and `pipeline:doctor` in [`package.json`](../package.json).

---

## 3. Measured Results (Before vs After)

| Gate / Metric | Baseline | After | Notes |
| --- | --- | --- | --- |
| `npm run lint` (10 static gates, warm) | `35,690 ms` (9 gates, serial) | `5,070–5,200 ms` (`148 B`, 1 line) | `tsc --noEmit` incremental (`12,753 ms` -> `1,794 ms` direct); parallel workers + `oxlint` |
| `npm run verify:geometry` | `55,630 ms`, ~360 lines | `16,360 ms` runner (`492 B`, 6 lines) | 5 Chromium harnesses in parallel; `REVIEW_SHOT` skipped on local green passes |
| `npm run build` / `build:reproducible` | `24,869 ms`, no manifest | `24,300 ms` for **2** clean builds (`~12.15s`/build) | 66 files (`20.53 MB`), identical `treeSha256: a32489114160`, 0 Rollup warnings |
| `server/routes/auth.test.ts` | `59,564 ms` | `16.27s` Vitest (`18,054 ms` CLI) | Pre-computed scrypt hash once in `beforeAll` |
| Full Vitest suite (`test:quiet`) | `196,406 ms`, **38 failed**, `1,825,729` UTF-8 bytes / `20,962` lines | `222.46s` Vitest (`224,010 ms` CLI), **0 failed**, `197,789` UTF-8 bytes / `371` lines | 619 passed, 2 skipped (7,581 passed, 6 skipped); **9.2x fewer bytes**, **56.5x fewer lines** |
| Per-run temp directory leaks (`%TEMP%` & `vitest-jobs-*`) | ~619 leaked dirs/run | **0** (`TEMP delta: 0`, `vitest-jobs delta: 0`) | `SHARED_STATE_DB_PATH=:memory:`, `AuditLogger` flush, `globalSetup` teardown |
