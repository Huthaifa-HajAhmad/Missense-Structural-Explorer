import express from "express";
import rateLimit from "express-rate-limit";
import crypto from "crypto";
import { sendError, safeCompare, getApiKeyFromSession } from "./utils.ts";
import { isPublicEndpointPath } from "./routes/state.ts";
import { accountAccess, attachPrincipal } from "./auth/middleware.ts";

// [MOD-12] Request/Response Logging Middleware
export function requestLogger(req: express.Request, res: express.Response, next: express.NextFunction) {
  const requestId = (req.headers["x-request-id"] || req.headers["x-correlation-id"] || crypto.randomUUID()) as string;
  req.headers["x-request-id"] = requestId;
  res.setHeader("X-Request-ID", requestId);

  const start = Date.now();
  res.on("finish", () => {
    const duration = Date.now() - start;
    let loggedUrl = req.originalUrl.replace(
      /(\/(?:remote-submissions|foldx-job|pocket-job)\/)[^/?#]+/gi, "$1[REDACTED]"
    );
    try {
      const parsedUrl = new URL(loggedUrl, "http://localhost");
      let changed = false;
      const SENSITIVE_PARAM_PATTERN = /(key|token|secret|session|auth|password|cred)/i;
      for (const k of Array.from(parsedUrl.searchParams.keys())) {
        if (SENSITIVE_PARAM_PATTERN.test(k)) {
          parsedUrl.searchParams.set(k, "[REDACTED]");
          changed = true;
        }
      }
      if (changed) {
        loggedUrl = parsedUrl.pathname + parsedUrl.search;
      }
    } catch (_) {}
    console.log(`[HTTP] [ReqId: ${requestId}] ${req.method} ${loggedUrl} - ${res.statusCode} (${duration}ms)`);
  });
  next();
}

/**
 * The one write that is not JSON: an admin uploading the team's FoldX bundle as a raw zip (WP-F,
 * routes/agent.ts). A zip content type is not a "simple" one, so a cross-site page cannot send it
 * without a CORS preflight, and the route also requires an admin session and an explicit licence header.
 */
const RAW_ZIP_UPLOAD = /^\/(?:api\/v1\/)?admin\/tools\/foldx\/[a-z0-9]+$/i;

function isRawZipUpload(req: express.Request): boolean {
  return req.method === "PUT" && RAW_ZIP_UPLOAD.test(req.path) && Boolean(req.is(["application/zip", "application/octet-stream"]));
}

// Content-Type validation middleware (A-4)
export const validateContentType = (req: express.Request, res: express.Response, next: express.NextFunction) => {
  if ((req.method === "POST" || req.method === "PUT" || req.method === "PATCH") && !req.is("application/json") && !isRawZipUpload(req)) {
    sendError(res, 415, "UNSUPPORTED_MEDIA_TYPE", "Request body must be application/json.");
    return;
  }
  next();
};

// Basic authentication middleware (SEC-2)
export const authCheck = (req: express.Request, res: express.Response, next: express.NextFunction) => {
  // 0. Accounts (server/auth): who is asking, and the AUTH_MODE rules. Production defaults to
  //    AUTH_MODE=accounts (and refuses legacy without ALLOW_LEGACY_AUTH_IN_PRODUCTION=true); local
  //    dev/test default to AUTH_MODE=legacy, where every check below runs unchanged.
  const verdict = accountAccess(req, attachPrincipal(req));
  if (verdict.allow === true) {
    next();
    return;
  }
  if (verdict.allow === false) {
    sendError(res, verdict.status, verdict.code, verdict.message);
    return;
  }

  // 1. Allow public metadata/session endpoints to bypass auth
  if (isPublicEndpointPath(req.path, req.method)) {
    next();
    return;
  }

  // 2. A valid Gemini session id passes the APP_API_TOKEN check. This is deliberate: the browser app
  //    cannot hold APP_API_TOKEN, so in AUTH_MODE=legacy (open by design, see doc/ACCOUNTS.md) the
  //    session is how it reaches routes behind this check. It is not a login. Step 0 above already
  //    refuses every write in hybrid and accounts mode before this line runs, and
  //    server/routes/auth.test.ts pins that. Do not remove it without a replacement for the browser.
  const sessionId = req.headers["x-gemini-session-id"] as string | undefined;
  if (sessionId) {
    try {
      const apiKey = getApiKeyFromSession(sessionId);
      if (apiKey) {
        next();
        return;
      }
    } catch (err) {
      // Invalid/expired session fallback to token check
    }
  }

  // 3. Enforce APP_API_TOKEN configured on server
  const currentApiToken = process.env.APP_API_TOKEN;
  if (!currentApiToken) {
    sendError(res, 500, "CONFIGURATION_ERROR", "Authentication token is required but not configured on the server.");
    return;
  }

  // 4. Try Bearer token authentication (for API clients)
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const token = authHeader.split(" ")[1];
    if (safeCompare(token, currentApiToken)) {
      next();
      return;
    }
  }

  // 5. If Bearer token fails, return 401 Unauthorized
  sendError(res, 401, "UNAUTHORIZED", "Unauthorized: Invalid or missing API token.");
};

export function getClientIp(req: any): string {
  // Signed-in accounts get a stable per-user bucket so researchers behind a shared lab NAT do not
  // exhaust one another's quota. Never key rate limiters on X-Gemini-Session-ID: POST /session/refresh
  // re-encrypts the same key with a fresh random IV, which allowed infinite bucket rotation.
  if (req.principal?.kind === "user" && req.principal.userId) {
    return `user_${req.principal.userId}`;
  }

  // Use Express's built-in req.ip which respects the configured 'trust proxy' setting
  if (req.ip) {
    return req.ip;
  }

  // Fallback to manual proxy extraction for unit test environments
  const remoteAddress = req.socket?.remoteAddress;
  const isLocal = remoteAddress === "127.0.0.1" || remoteAddress === "::1" || remoteAddress === "::ffff:127.0.0.1";

  if (isLocal && req.headers["x-forwarded-for"]) {
    const forwardedFor = req.headers["x-forwarded-for"];
    const ips = Array.isArray(forwardedFor)
      ? forwardedFor
      : typeof forwardedFor === "string"
      ? forwardedFor.split(",").map(ip => ip.trim())
      : [];
    const clientIp = ips[0];
    if (clientIp) return clientIp;
  }

  return remoteAddress || `fallback_${crypto.randomUUID()}`;
}

// Rate Limiting Middleware (CRIT-5)
const rawApiMax = Number(process.env.API_RATE_LIMIT_MAX);
const isDevOrTestEnv = process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test";
export const apiLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  // Limit each IP to 120 requests per minute (accommodates job status polling); development/test E2E may override within [1, 100_000].
  max:
    isDevOrTestEnv && Number.isInteger(rawApiMax) && rawApiMax >= 1 && rawApiMax <= 100_000
      ? rawApiMax
      : 120,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { keyGeneratorIpFallback: false },
  keyGenerator: (req) => getClientIp(req),
  // A paired computer has its own per-agent limit (`agentLimiter`, routes/agent.ts). It sits behind the
  // same lab NAT address as its owner's browser, and its long polls must not use up the browser's budget.
  skip: (req) => req.principal?.kind === "agent",
  message: {
    error: {
      code: "RATE_LIMITED",
      message: "Too many requests from this IP. Please try again after a minute."
    }
  }
});

// Specific rate limiter for external third-party / expensive single-call endpoints (e.g. SpliceAI, AlphaGenome, narrative)
export const analyzeVariantLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { keyGeneratorIpFallback: false },
  keyGenerator: (req) => getClientIp(req),
  message: {
    error: {
      code: "RATE_LIMITED",
      message: "Too many analysis requests. Please try again after a minute."
    }
  }
});

// Higher burst budget for the variant analysis fan-out routes (one search issues 4-8 sub-requests)
const rawAnalyzeMax = Number(process.env.ANALYZE_VARIANT_RATE_LIMIT_MAX);
export const variantAnalysisPipelineLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: Number.isFinite(rawAnalyzeMax) && rawAnalyzeMax > 0 ? Math.floor(rawAnalyzeMax) : 60,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { keyGeneratorIpFallback: false },
  keyGenerator: (req) => getClientIp(req),
  message: {
    error: {
      code: "RATE_LIMITED",
      message: "Too many analysis requests. Please try again after a minute."
    }
  }
});
