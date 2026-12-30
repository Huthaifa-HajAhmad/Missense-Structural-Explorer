import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { agentModel, agentSystem } from './e2e.agent.ts';
import { buildE2eSandboxEnv } from './tests/e2e-sandbox.ts';

/**
 * Local dev server (`tsx server.ts`: Express + Vite middleware + ML sidecar). Server reuse is
 * strictly opt-in (`E2E_REUSE=1`) so default runs always start an isolated sandbox server with
 * redirected DB/log/temp paths rather than attaching to a developer server backed by live `data/`.
 * Override target URL with APP_URL / PORT. AUTH_MODE=legacy needs no sign-in.
 */
const url = process.env.APP_URL ?? 'http://127.0.0.1:3917';

function hasLiveTag(argv: readonly string[]): boolean {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') break;
    let rawValue: string | undefined;
    if (arg === '--tag' || arg === '-t') {
      rawValue = argv[i + 1];
      i++;
    } else if (arg.startsWith('--tag=')) {
      rawValue = arg.slice('--tag='.length);
    } else if (arg.startsWith('-t=')) {
      rawValue = arg.slice('-t='.length);
    }
    if (rawValue !== undefined && rawValue.split(',').some((tag) => tag.trim() === 'live')) {
      return true;
    }
  }
  return false;
}

const isLiveRun = Boolean(process.env.E2E_PROOF) || hasLiveTag(process.argv.slice(2));

export default {
  // Implicitly-runnable suites: the deterministic, offline tests. The live-network proof suites under
  // tests/proof/ call the real gnomAD/Alliance endpoints and would burn minutes (and retry once) on every
  // short CI pass, so they are excluded by default. A positional path does NOT override an exclusion
  // glob — `e2e run` only narrows the discovered set — so opting in is a flag, not a path argument:
  // `npm run test:e2e:proof` sets E2E_PROOF, which removes the exclusion.
  // `tests/accounts/` runs under `e2e.accounts.config.ts` with `AUTH_MODE=accounts` and an isolated SQLite store.
  tests: process.env.E2E_PROOF
    ? ['tests/**/*.e2e.ts', '!tests/accounts/**']
    : ['tests/**/*.e2e.ts', '!tests/proof/**', '!tests/accounts/**'],
  // Offline PR runs use 4 workers: every page shares 127.0.0.1, so API_RATE_LIMIT_MAX raises the
  // development/test apiLimiter ceiling above 120/min and E2E_OFFLINE_PROBES stubs external health
  // probes in /diagnostics. Live proof or live-tagged runs (`--tag live` / `-t live`) keep 1 worker
  // against real providers.
  workers: isLiveRun ? 1 : 4,
  retries: 1,
  // Model behind every agent.* step and `e2e explore` (bug bash). The tests under tests/ stay
  // deterministic and never spend a token; only an explicit agent step or an explore run does.
  agents: { default: { model: agentModel, system: agentSystem } },
  targets: [{
    engine: web(),
    app: {
      url,
      command: {
        // `npm run dev` is `tsx server.ts`; spawning tsx's CLI through node avoids npm.cmd,
        // which a Windows spawn cannot resolve (ENOENT).
        executable: process.execPath,
        args: ['node_modules/tsx/dist/cli.mjs', 'server.ts'],
        env: {
          PORT: new URL(url).port || '3917',
          NODE_ENV: process.env.NODE_ENV || 'development',
          DISABLE_HMR: 'true',
          API_RATE_LIMIT_MAX: '2000',
          E2E_OFFLINE_PROBES: isLiveRun ? '0' : '1',
          AUTH_MODE: process.env.AUTH_MODE || 'legacy',
          APP_API_TOKEN: process.env.APP_API_TOKEN || 'e2e-local-throwaway-api-token-0123456789',
          APP_SESSION_SECRET: process.env.APP_SESSION_SECRET || 'e2e-local-throwaway-session-secret-0123456789',
          ...buildE2eSandboxEnv('legacy'),
        },
        reuseExisting: process.env.E2E_REUSE === '1',
        log: '.e2e/logs/app.log',
      },
    },
  }],
} satisfies E2EConfig;
