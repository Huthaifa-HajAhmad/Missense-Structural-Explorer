import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import os from 'os';
import path from 'path';
import {defineConfig, configDefaults} from 'vitest/config';

export default defineConfig(() => {
  return {
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    build: {
      minify: true,
      sourcemap: false,
      // `vendor-molstar` (3.34 MB raw, 938 kB gzipped) is intentionally isolated for the lazy-loaded 3D WebGL viewer.
      chunkSizeWarningLimit: 3500,
      rollupOptions: {
        onwarn(warning, warn) {
          if (warning.code === 'INVALID_ANNOTATION' && typeof warning.id === 'string' && warning.id.includes('node_modules')) {
            return;
          }
          warn(warning);
        },
        output: {
          manualChunks(id) {
            const norm = id.replace(/\\/g, "/");
            if (!norm.includes("/node_modules/")) return undefined;
            /**
             * tslib FIRST, and in a chunk of its own.
             *
             * tslib holds TypeScript's generated helper functions. Two unrelated parts of the app
             * reach for the same copy: `rxjs`, which Mol* depends on, and Radix's
             * `react-remove-scroll` and `use-sidecar`, which the eagerly loaded app shell depends on
             * (these three are the only packages in this build that import tslib — checked, not
             * assumed). Rollup therefore placed the one shared copy inside `vendor-molstar`, because
             * molstar is forced into a named chunk below, and the entry chunk — which needs
             * `__assign`, `__rest` and `__spreadArray` — then STATICALLY imported it. That made the
             * 3.34 MB Mol* library part of the entry's static graph, so Vite preloaded it in
             * `index.html` and every first page load fetched 940 kB gzipped of a 3D viewer the user
             * had not opened, defeating the lazy boundary at `AppViews.tsx`
             * (`lazyWithRetry(() => import("./MolstarViewer"))`).
             *
             * Note that the viewer's STYLESHEET is still eager: `src/index.css` imports
             * `styles/molstar.css`, which imports Mol*'s own CSS, so roughly 16 kB gzipped of viewer
             * styling remains in the entry CSS. Moving it changes stylesheet order, so it is a
             * separate change with a visual check, not part of this one.
             */
            if (norm.includes("/node_modules/tslib/")) return "vendor-tslib";
            if (norm.includes("/node_modules/molstar/")) return "vendor-molstar";
            if (norm.includes("/node_modules/lucide-react/")) return "vendor-icons";
            if (norm.includes("/node_modules/motion/") || norm.includes("/node_modules/framer-motion/")) return "vendor-motion";
            if (norm.includes("/node_modules/@tanstack/")) return "vendor-tanstack";
            if (
              norm.includes("/node_modules/react/") ||
              norm.includes("/node_modules/react-dom/") ||
              norm.includes("/node_modules/scheduler/")
            ) {
              return "vendor-react";
            }
            return undefined;
          }
        }
      }
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: process.env.DISABLE_HMR === 'true' ? null : {
        ignored: [
          '**/temp_jobs/**',
          '**/tools/**',
          '**/data/**',
          '**/logs/**',
          '**/graphify-out/**',
          '**/*.sqlite*',
          '**/*.sqlite-shm',
          '**/*.sqlite-wal',
          '**/.venv/**',
          '**/brain/**'
        ]
      },
    },
    test: {
      environment: 'node',
      /**
       * Scratch is a working area, not source.
       *
       * It holds throwaway probes and — during concurrent multi-agent work — full copies of this
       * repository (`scratch/staged-tree/`, `scratch/verify-tree/`). Those copies contain test files,
       * so the default include glob collected ~450 files and ~5,000 tests, roughly three times the
       * real suite, and a failure inside a copied tree was reported as a project failure. One such
       * copy also injected `vi.mock` state into the real suite's module registry and caused three
       * unrelated failures in real test files.
       *
       * Appending to vitest's own defaults rather than replacing them keeps every legitimate pattern
       * (including deliberately-failing fixtures under `src/test/`) intact.
       */
      exclude: [...configDefaults.exclude, 'scratch/**', '.e2e/**', '**/*.e2e.ts'],
      globals: true,
      // Use process-isolated forks rather than worker_threads: threads share one 4-thread libuv
      // pool across all workers, starving crypto.scrypt and async fs under parallel HTTP suites.
      pool: 'forks',
      silent: 'passed-only',
      deps: {
        optimizer: {
          client: {
            enabled: true,
            include: [
              'lucide-react',
              '@remixicon/react',
              '@testing-library/react',
              '@testing-library/dom',
              'zod',
              'lru-cache',
              // Only lazy chunks import the charts, so without this each one is transformed cold mid-test.
              '@tanstack/charts',
              '@tanstack/charts/react',
              '@tanstack/charts/scales/linear',
              '@tanstack/charts/mark/decorative',
            ],
          },
        },
      },
      /**
       * Use every core on CI (2-vCPU runner). Locally, cap forked workers to avoid exhausting
       * 16 GB RAM on high-thread laptops while still allowing override via VITEST_MAX_WORKERS.
       */
      maxWorkers: process.env.VITEST_MAX_WORKERS
        ? Number(process.env.VITEST_MAX_WORKERS)
        : process.env.CI
          ? os.availableParallelism()
          : Math.max(2, Math.min(8, Math.floor(os.availableParallelism() / 2))),
      globalSetup: './src/test/global-setup.ts',
      setupFiles: './src/test/setup.ts',
      /**
       * A real margin over the retry backoff, because the default is thinner than it looks.
       *
       * `fetchWithRetry` sleeps `delay * jitter` per attempt with `jitter = 0.5 + random * 0.5`
       * (server/services/infra/http-client.ts:205), so a test that drives deliberately-failing providers
       * spends 1500-3000 ms of REAL wall clock per call. With vitest's unconfigured 5000 ms default, one
       * such test has under 2x headroom — which is how a suite passes locally and fails in CI. This is
       * the mechanism behind the intermittent failures observed during the audit; it is a timing bound,
       * not a network dependency (those tests mock `fetch`).
       */
      testTimeout: 20000,
      hookTimeout: 20000,
      coverage: {
        provider: 'v8' as const,
        /**
         * `text` (for the job log) and `json` (machine-readable). The HTML report is NOT generated:
         * nothing consumes it — CI uploads no coverage artifact — and writing it costs I/O on every
         * run for a report no one opens.
         */
        reporter: ['text', 'json'],
        thresholds: {
          statements: 35,
          branches: 30,
          functions: 40,
          lines: 35,
        },
        exclude: [
          'node_modules/**',
          'dist/**',
          'src/test/**',
          '**/*.test.ts',
          '**/*.test.tsx',
        ],
      },
    },
  };
});
