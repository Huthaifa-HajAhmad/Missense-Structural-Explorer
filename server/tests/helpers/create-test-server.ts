import type express from "express";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { createExpressApp, jsonErrorHandler } from "../../express-config.ts";

export interface FullStackTestServer {
  app: express.Express;
  server: Server;
  baseUrl: string;
  apiToken: string;
  close: () => Promise<void>;
}

const DEFAULT_TEST_API_TOKEN = "fullstack-test-api-token-32-chars-minimum!";
const DEFAULT_TEST_SESSION_SECRET = "fullstack-test-session-secret-32-chars!";

export function restoreEnvVar(key: string, previous: string | undefined): void {
  if (previous === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = previous;
  }
}

/**
 * Boots the real `createExpressApp({ frontend: "none" })` HTTP pipeline (`compression`, `helmet`,
 * `cors(corsDecision)`, `requestLogger`, `validateContentType`, `/internal/deployment`, `/api/v1`,
 * `forwardAsyncRouteErrors`, and `jsonErrorHandler`) on an ephemeral loopback port.
 */
export async function startFullStackTestServer(options?: {
  customizeApp?: (app: express.Express) => void;
}): Promise<FullStackTestServer> {
  const prevApiToken = process.env.APP_API_TOKEN;
  const prevSessionSecret = process.env.APP_SESSION_SECRET;
  const prevAuthMode = process.env.AUTH_MODE;

  process.env.APP_API_TOKEN = DEFAULT_TEST_API_TOKEN;
  process.env.APP_SESSION_SECRET = DEFAULT_TEST_SESSION_SECRET;
  process.env.AUTH_MODE = "legacy";

  const app = await createExpressApp({ frontend: "none" });
  options?.customizeApp?.(app);
  app.use(jsonErrorHandler);

  const server = await new Promise<Server>((resolve, reject) => {
    const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
    srv.on("error", reject);
  });

  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    app,
    server,
    baseUrl,
    apiToken: DEFAULT_TEST_API_TOKEN,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      restoreEnvVar("APP_API_TOKEN", prevApiToken);
      restoreEnvVar("APP_SESSION_SECRET", prevSessionSecret);
      restoreEnvVar("AUTH_MODE", prevAuthMode);
    },
  };
}
