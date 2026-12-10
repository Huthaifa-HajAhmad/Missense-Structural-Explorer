import path from 'node:path';
import crypto from 'node:crypto';
import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { agentModel, agentSystem } from './e2e.agent.ts';

/**
 * Isolated `AUTH_MODE=accounts` end-to-end config.
 *
 * Uses `process.env.E2E_ACCOUNTS_* ??=` so the main runner process generates per-run throwaway
 * secrets once and child worker processes inherit the exact same values (never reading the
 * developer's real `.env` credentials). Database paths sit inside gitignored `.e2e/accounts-db/`
 * and are created lazily by the server's SQLite stores on launch, so `e2e list` writes nothing.
 */
const url = process.env.ACCOUNTS_APP_URL ?? 'http://127.0.0.1:3918';
const runId = (process.env.E2E_ACCOUNTS_RUN_ID ??= crypto.randomBytes(6).toString('hex'));
const runDir = path.join(process.cwd(), '.e2e', 'accounts-db', runId);

const setupSecretValue = (process.env.E2E_ACCOUNTS_SETUP_SECRET ??= `e2e-setup-${crypto.randomBytes(12).toString('hex')}`);
const apiTokenValue = (process.env.E2E_ACCOUNTS_API_TOKEN ??= `e2e-token-${crypto.randomBytes(12).toString('hex')}`);
const sessionSecretValue = (process.env.E2E_ACCOUNTS_SESSION_SECRET ??= `e2e-session-${crypto.randomBytes(16).toString('hex')}`);
const adminPasswordValue = (process.env.E2E_ACCOUNTS_ADMIN_PASSWORD ??= `correct horse battery ${crypto.randomBytes(4).toString('hex')}`);
const memberPasswordValue = (process.env.E2E_ACCOUNTS_MEMBER_PASSWORD ??= `staple solar harbor ${crypto.randomBytes(4).toString('hex')}`);

export default {
  tests: ['tests/accounts/**/*.e2e.ts'],
  workers: 1,
  retries: 0,
  credentials: {
    admin: {
      username: 'admin@lab.example',
      password: () => adminPasswordValue,
    },
    member: {
      username: 'member@lab.example',
      password: () => memberPasswordValue,
    },
  },
  secrets: {
    setupSecret: () => setupSecretValue,
  },
  agents: { default: { model: agentModel, system: agentSystem } },
  targets: [
    {
      engine: web(),
      app: {
        url,
        command: {
          executable: process.execPath,
          args: ['node_modules/tsx/dist/cli.mjs', 'server.ts'],
          env: {
            NODE_ENV: 'development',
            PORT: new URL(url).port || '3918',
            DISABLE_HMR: 'true',
            AUTH_MODE: 'accounts',
            AUTH_PROVIDER: 'password',
            PUBLIC_BASE_URL: url,
            ADMIN_SETUP_SECRET: setupSecretValue,
            APP_API_TOKEN: apiTokenValue,
            APP_SESSION_SECRET: sessionSecretValue,
            ACCOUNTS_DB_PATH: path.join(runDir, 'accounts.sqlite'),
            SHARED_STATE_DB_PATH: path.join(runDir, 'shared_state.sqlite'),
            ANALYSIS_DB_PATH: path.join(runDir, 'analyses.sqlite'),
          },
          reuseExisting: false,
          log: '.e2e/logs/accounts-app.log',
        },
      },
    },
  ],
} satisfies E2EConfig;
