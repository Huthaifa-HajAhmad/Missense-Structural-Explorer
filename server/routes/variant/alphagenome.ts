import { type Request, type Router } from "express";
import {
  alphaGenomeRegionSaturationRequestSchema
} from "../../../src/shared/contracts.ts";
import {
  fetchAlphaGenomeRegionSaturation,
  resolveAlphaGenomeAccess
} from "../../services/external-api/alphagenome-bridge.ts";
import {
  verifyAlphaGenomeConnection
} from "../../services/external-api/alphagenome-client.ts";
import { sendError, formatZodError, validateSafeCustomEndpointUrlAsync, onClientDisconnect } from "../../utils.ts";
import { sanitizeToken, sanitizeUrl } from "./variant-parser.ts";
import { analyzeVariantLimiter } from "../../middleware.ts";

/**
 * The key and endpoint this request may use. Only the request's own values are read here; the server's
 * key and URL are filled in by `resolveAlphaGenomeAccess`, which never pairs the server key with a URL
 * the request chose.
 */
function resolveRequestAccess(req: Request) {
  const body = req.body as Record<string, unknown> | undefined;
  const requestKey = sanitizeToken(req.headers["x-alphagenome-key"]) ||
    sanitizeToken(body?.apiKey) ||
    sanitizeToken(body?.alphagenomeApiKey);
  const requestUrl = sanitizeUrl(req.headers["x-alphagenome-url"]) ||
    sanitizeUrl(body?.apiUrl) ||
    sanitizeUrl(body?.alphagenomeApiUrl);
  const access = resolveAlphaGenomeAccess(requestKey, requestUrl);
  return {
    apiKey: sanitizeToken(access.apiKey),
    endpoint: requestUrl || (access.customEndpoint ? sanitizeUrl(access.endpoint) : access.endpoint),
    customEndpoint: access.customEndpoint,
  };
}

export function registerAlphaGenomeRoutes(apiRouter: Router, jsonParserRegular: any): void {
  apiRouter.post("/alphagenome/verify-connection", analyzeVariantLimiter, jsonParserRegular, async (req, res) => {
    const { apiKey: userApiKey, endpoint: userApiUrl, customEndpoint } = resolveRequestAccess(req);

    if (!userApiKey && !userApiUrl) {
      sendError(res, 400, "BAD_REQUEST", "AlphaGenome API Key is required to test connection");
      return;
    }

    if (userApiUrl) {
      const startTime = Date.now();
      try {
        if (customEndpoint) {
          const dnsCheck = await validateSafeCustomEndpointUrlAsync(userApiUrl);
          if (!dnsCheck.valid) {
            res.json({ ok: false, latencyMs: Date.now() - startTime, mode: "custom-proxy", error: dnsCheck.reason });
            return;
          }
        }
        const pingUrl = `${userApiUrl.replace(/\/+$/, "")}/health`;
        const abortCtrl = new AbortController();
        const timeout = setTimeout(() => abortCtrl.abort(), 4000);
        // oxlint-disable-next-line no-restricted-globals -- health probe: must see the host's real state, even while the circuit breaker is open
        const pingRes = await fetch(pingUrl, {
          method: "GET",
          redirect: "manual",
          signal: abortCtrl.signal,
          headers: userApiKey ? { Authorization: `Bearer ${userApiKey}` } : {}
        }).finally(() => clearTimeout(timeout));

        const latencyMs = Date.now() - startTime;
        if (pingRes.status >= 300 && pingRes.status < 400) {
          res.json({ ok: false, latencyMs, mode: "custom-proxy", error: `Proxy returned HTTP ${pingRes.status} redirect (redirects disabled)` });
        } else if (pingRes.ok) {
          res.json({ ok: true, latencyMs, mode: "custom-proxy", url: userApiUrl });
        } else {
          res.json({ ok: false, latencyMs, mode: "custom-proxy", error: `Proxy returned HTTP ${pingRes.status}` });
        }
      } catch (err: any) {
        console.warn("[AlphaGenome Route] Custom proxy probe failed:", err?.message ?? err);
        res.json({ ok: false, latencyMs: Date.now() - startTime, mode: "custom-proxy", error: "Failed to reach custom AlphaGenome endpoint." });
      }
      return;
    }

    try {
      const result = await verifyAlphaGenomeConnection(userApiKey!, 10000);
      res.json({
        ok: result.ok,
        latencyMs: result.latencyMs,
        scorersCount: result.scorersCount,
        mode: "grpc",
        target: "gdmscience.googleapis.com:443",
        error: result.error
      });
    } catch (err: any) {
      console.error("[AlphaGenome Route] Error verifying connection:", err);
      res.json({
        ok: false,
        latencyMs: 0,
        mode: "grpc",
        error: "Failed to verify AlphaGenome connection."
      });
    }
  });

  apiRouter.post("/alphagenome/region-saturation", analyzeVariantLimiter, jsonParserRegular, async (req, res) => {
    const parseResult = alphaGenomeRegionSaturationRequestSchema.safeParse(req.body);
    if (!parseResult.success) {
      sendError(res, 400, "BAD_REQUEST", formatZodError(parseResult.error));
      return;
    }

    const { apiKey: userApiKey, endpoint: userApiUrl } = resolveRequestAccess(req);
    const aborter = new AbortController();
    const removeDisconnect = onClientDisconnect(res, () => aborter.abort());

    try {
      const data = await fetchAlphaGenomeRegionSaturation(parseResult.data, {
        apiKey: userApiKey,
        apiUrl: userApiUrl,
        signal: aborter.signal
      });
      if (aborter.signal.aborted || res.writableEnded) return;
      res.json(data);
    } catch (err: any) {
      if (aborter.signal.aborted || res.writableEnded) return;
      console.error("[AlphaGenome Route] Error fetching region saturation:", err);
      sendError(res, 500, "INTERNAL_SERVER_ERROR", "Failed to fetch AlphaGenome region saturation data");
    } finally {
      removeDisconnect();
    }
  });
}
