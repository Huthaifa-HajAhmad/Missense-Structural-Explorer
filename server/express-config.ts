import path from "path";
import crypto from "crypto";
import net from "node:net";
import express from "express";
import helmet from "helmet";
import cors from "cors";
import compression from "compression";

import { requestLogger, validateContentType } from "./middleware.ts";
import { apiRouter } from "./routes.ts";
import { safeCompare, sendError } from "./utils.ts";
import { createSpaShellHandler, setStaticShellHeaders } from "./spa-shell-cache.ts";
import { CONFIG, validateStartupEnvironment } from "./config.ts";
import { DEFAULT_PUBLIC_BASE_URL } from "./auth/config.ts";
import { installDeploymentControl } from "./deployment-control.ts";
import { forwardAsyncRouteErrors } from "./async-route-errors.ts";
import { STALE_DATA_HEADER } from "../src/shared/providerLimits.ts";
import { CREDENTIALS_HEADER } from "../src/shared/credentials.ts";

export { validateStartupEnvironment };

/**
 * Creates and configures the Express application with security middleware,
 * API routes, and Vite dev / production SPA static serving.
 */
/**
 * Which cross-origin callers may use the API, and which of them may do so signed in.
 *
 * Credentialed access (cookies, so a signed-in session) goes only to EXACT origins: `ALLOWED_ORIGINS`
 * and the public origin (`PUBLIC_BASE_URL`). Any other `*.duckdns.org` / `*.trycloudflare.com` origin
 * still gets plain CORS, as before, but never with credentials: those are subdomains anyone can
 * register, and with credentials a page there could read `/my-jobs`, `/auth/me` or `/admin/users` in a
 * signed-in browser. `ALLOWED_ORIGINS=*` allows any origin, also without credentials.
 */
export function corsDecision(origin: string | undefined, env: NodeJS.ProcessEnv = process.env): { allowed: boolean; credentials: boolean } {
  if (!origin) return { allowed: true, credentials: true }; // same-origin and non-browser callers
  const listed = (env.ALLOWED_ORIGINS?.split(",") || [`http://localhost:${CONFIG.server.port}`]).map(o => o.trim());
  const exact = new Set(listed.filter(o => o !== "*"));
  try {
    exact.add(new URL(env.PUBLIC_BASE_URL || DEFAULT_PUBLIC_BASE_URL).origin);
  } catch (_) {}
  if (exact.has(origin)) return { allowed: true, credentials: true };
  if (listed.includes("*")) return { allowed: true, credentials: false };
  try {
    const host = new URL(origin).hostname;
    if (host.endsWith(".trycloudflare.com") || host.endsWith(".duckdns.org")) return { allowed: true, credentials: false };
  } catch (_) {}
  return { allowed: false, credentials: false };
}

const INTERNAL_ERROR_CODE_RE = /^(?:ERR_|SQLITE_|ENOENT$|EACCES$|EPERM$|ECONN|ETIMEDOUT$|EHOST|ENOTFOUND$|EAI_|EPIPE$|ERESET)/;

/** Global Express JSON error handler. Never logs or echoes the raw request body. */
export function jsonErrorHandler(err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) {
  /*
   * Never log or echo the request body. body-parser attaches the raw body to a parse error (`err.body`)
   * and Node's JSON error message can quote part of it, so a malformed request that carried a token
   * (a saved provider token, `japanfoldApiKey`, ...) would otherwise land in the logs and in
   * the reply. Only the error's kind, status and stack are logged; a parse failure gets a fixed sentence.
   */
  const parseFailure = err?.type === "entity.parse.failed";
  const rawStatus = Number(err?.status || err?.statusCode);
  const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;
  console.error("[Global Error Handler]:", {
    type: err?.type,
    status,
    code: err?.code,
    message: parseFailure ? "Request body is not valid JSON." : err?.message,
    stack: parseFailure ? undefined : err?.stack,
  });
  const rawCode = typeof err?.code === "string" ? err.code : "";
  const isSafeAppCode = rawCode.length > 0 && !INTERNAL_ERROR_CODE_RE.test(rawCode);
  const code = parseFailure
    ? "BAD_REQUEST"
    : status === 500
      ? "INTERNAL_SERVER_ERROR"
      : isSafeAppCode
        ? rawCode
        : status >= 500
          ? "INTERNAL_SERVER_ERROR"
          : "BAD_REQUEST";
  const message = parseFailure
    ? "Request body is not valid JSON."
    : status >= 500
      ? "An internal server error occurred."
      : err?.message || "Request failed.";
  sendError(res, status, code, message);
  // A reply that failed part-way (a stream) cannot take an error body. End it so the browser is not left waiting.
  if (res.headersSent && !res.writableEnded) res.end();
}

/**
 * When `EDGE_SHARED_SECRET` is configured and the request carries a matching `X-Edge-Auth` header plus
 * one valid IP in `X-Edge-Client-IP`, replace `X-Forwarded-For` with that address so `trust proxy = 1`
 * resolves `req.ip` to the visitor rather than the Cloudflare edge node. Both edge headers are always
 * removed afterwards so downstream code and logs never see them.
 */
export function edgeClientIpMiddleware(
  req: express.Request,
  _res: express.Response,
  next: express.NextFunction,
): void {
  const rawAuth = req.headers["x-edge-auth"];
  const rawClientIp = req.headers["x-edge-client-ip"];
  delete req.headers["x-edge-auth"];
  delete req.headers["x-edge-client-ip"];

  const secret = process.env.EDGE_SHARED_SECRET?.trim() || "";
  if (
    secret &&
    typeof rawAuth === "string" &&
    typeof rawClientIp === "string" &&
    safeCompare(rawAuth, secret) &&
    net.isIP(rawClientIp) !== 0
  ) {
    req.headers["x-forwarded-for"] = rawClientIp;
  }
  next();
}

export interface CreateExpressAppOptions {
  /** Set to `"none"` in HTTP integration tests to skip booting Vite's dev bundler while keeping every middleware. */
  frontend?: "auto" | "none";
}

export async function createExpressApp(options: CreateExpressAppOptions = {}): Promise<express.Express> {
  validateStartupEnvironment();
  forwardAsyncRouteErrors();

  const app = express();
  app.disable("x-powered-by");
  installDeploymentControl(app);

  // Set trust proxy for reverse proxies (GCP LB or Caddy)
  app.set("trust proxy", 1);
  // Must run before any middleware reads req.ip so the validated edge client IP is used everywhere.
  app.use(edgeClientIpMiddleware);

  // Crypto nonce generation for CSP. Must precede helmet, which reads it for `script-src` below.
  app.use((req, res, next) => {
    res.locals.nonce = crypto.randomBytes(16).toString("base64");
    next();
  });

  const isProd = CONFIG.server.isProduction;
  if (!isProd) {
    console.warn("[WARNING] Content-Security-Policy enables 'unsafe-inline' and 'unsafe-eval' in development. Do NOT deploy this configuration to production.");
  }

  app.use(helmet({
    // One year, subdomains included, and asking to be added to the browsers' built-in preload list.
    // Caddy used to add this header in front of the app, which meant two of them arrived comma-joined;
    // a browser then honours only the first, and the preload list refuses any site that sends two. The
    // values here are exactly what Caddy sent, so the live header does not change in CONTENT — but it
    // does change in COUNT: one header now arrives where two used to, which is the whole point. Note that
    // asking for preload is not the same as being on the list: submitting the domain is a separate step.
    hsts: { maxAge: 31536000, includeSubDomains: true, preload: true },
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: isProd
          ? [
              "'self'",
              "'wasm-unsafe-eval'",
              (req, res) => `'nonce-${(res as any).locals.nonce}'`
            ]
          : [
              "'self'",
              "'unsafe-inline'",
              "'unsafe-eval'"
            ],
        // Note on styleSrc: 'unsafe-inline' is required for Mol* 3D WebGL viewer canvas CSS and dynamic chart tooltips;
        // cdn.jsdelivr.net is required by the Scalar API docs page (/api/v1/docs).
        styleSrc: ["'self'", "'unsafe-inline'", "https://cdn.jsdelivr.net"],
        fontSrc: ["'self'", "data:", "https://cdn.jsdelivr.net"],
        imgSrc: ["'self'", "data:", "blob:"],
        connectSrc: isProd
          ? [
              "'self'",
              "https://*.ebi.ac.uk",
              "https://alphafold.ebi.ac.uk",
              "https://*.uniprot.org",
              "https://myvariant.info",
              "https://*.rcsb.org",
              "https://*.trycloudflare.com",
              "wss://*.trycloudflare.com",
              "https://*.duckdns.org",
              "wss://*.duckdns.org"
            ]
          : [
              "'self'",
              "https://*.ebi.ac.uk",
              "https://alphafold.ebi.ac.uk",
              "https://*.uniprot.org",
              "https://myvariant.info",
              "https://*.rcsb.org",
              "ws://localhost:*",
              "ws://127.0.0.1:*",
              "ws:",
              "wss:"
            ]
      }
    }
  }));

  // These come AFTER helmet on purpose. A middleware that answers a request itself never reaches the
  // ones below it, so anything installed above helmet replies without security headers and without
  // helmet's `X-Powered-By` removal. `validateContentType` does exactly that: it refuses a wrong content
  // type with a 415 of its own. While Caddy set these headers in front of the app the gap was hidden;
  // with the app as the only source it is not, so helmet goes first and these follow.
  app.use(compression());
  app.use(requestLogger);
  app.use(validateContentType);

  app.use(cors((req, callback) => {
    const decision = corsDecision(req.headers.origin);
    // A disallowed origin is not a server error. Answer WITHOUT CORS headers (the browser then blocks
    // the response) instead of throwing: throwing produced a 500 whose body echoed the caller's own
    // Origin back at them and reported "server error" for a client-side refusal — `Origin: null` from
    // a sandboxed iframe or a `file://` page met exactly that. A cookie write from a foreign origin is
    // refused in its own right, with 403 CROSS_SITE_REQUEST (see `crossSiteWrite`).
    if (!decision.allowed) return callback(null, { origin: false });
    // `X-MSE-Stale` says a response used saved data past its expiry (WP-I2); a browser only lets an
    // allowed cross-origin page read it when it is exposed.
    callback(null, { origin: true, credentials: decision.credentials, exposedHeaders: [STALE_DATA_HEADER, CREDENTIALS_HEADER] });
  }));

  // Mount versioned API router
  app.use("/api/v1", apiRouter);

  // Vite middleware for development / Static assets serving for production
  if (options.frontend !== "none") {
    if (!isProd) {
      const { createServer: createViteServer } = await import("vite");
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: "spa",
      });
      app.use(vite.middlewares);
    } else {
      const distPath = path.join(process.cwd(), "dist");
      app.use("/assets", express.static(path.join(distPath, "assets"), {
        immutable: true,
        maxAge: "1y"
      }));
      const spaShell = createSpaShellHandler(distPath);
      // `/` and `/index.html` first, and `index: false` below: the static middleware would otherwise
      // answer them from disk with no CSP nonce on the scripts.
      app.get(["/", "/index.html"], spaShell);
      app.use(express.static(distPath, { index: false, setHeaders: setStaticShellHeaders }));

      // Never return index.html for missing /assets/* or /api/* endpoints
      app.all("/assets/*", (_req, res) => {
        res.status(404).type("text/plain").send("Asset not found");
      });
      app.all("/api/*", (_req, res) => {
        sendError(res, 404, "NOT_FOUND", "API endpoint not found");
      });

      app.get("*", spaShell);
    }
  }

  // Global Express JSON error handler
  app.use(jsonErrorHandler);

  return app;
}
