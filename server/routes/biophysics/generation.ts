import { type Router } from "express";

import {
  sendError,
  validateGene,
  validateVariant,
  validateUniProt,
  getApiKeyFromSession,
  anySignal,
  onClientDisconnect,
} from "../../utils.ts";
import { analyzeVariantLimiter } from "../../middleware.ts";
import { requireSignInWhenAccountsOn } from "../../auth/middleware.ts";
import { geminiCredentialSegment } from "../../services/infra/cache-keys.ts";
import {
  performGeminiBiophysicalAnalysis,
  getConfiguredGeminiModels,
  isGeminiApiKeyPlaceholder,
} from "../../services/llm/gemini.ts";
import { getFromCache, writeToCache } from "../shared.ts";
import { handleGenerateMutant } from "./generate-mutant/handler.ts";
import { pendingRemoteSubmissions, pruneRemoteSubmissions } from "./remote-submissions.ts";

export {
  BACKGROUND_REMOTE_TIMEOUT_MS,
  clearInFlightRemoteSubmissions,
  inFlightRemoteSubmissions,
  releaseThermoSubmission,
} from "./remote-submissions.ts";

/** Longest the long-poll holds a request open: past the 30 s submission timeout plus one retry. */
export const REMOTE_SUBMISSION_WAIT_MS = 75_000;

export function registerGenerationRoutes(apiRouter: Router, jsonParserPdb: any): void {

  /**
   * The job ids of remote engines submitted during a FoldX cache hit (see `pendingRemoteSubmissions`).
   * Holds the request open until every submission has settled or REMOTE_SUBMISSION_WAIT_MS passes;
   * `settled: false` means the wait ran out, which the client reports as no result.
   */
  apiRouter.get("/remote-submissions/:token", requireSignInWhenAccountsOn, async (req, res) => {
    const token = req.params.token;
    if (!token || !/^[0-9a-f-]{36}$/i.test(token)) {
      sendError(res, 400, "BAD_REQUEST", "Invalid remote submission token.");
      return;
    }
    pruneRemoteSubmissions();
    const entry = pendingRemoteSubmissions.get(token);
    if (!entry) {
      sendError(res, 404, "NOT_FOUND", "Unknown or expired remote submission token.");
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let removeDisconnect = () => {};
    const timedOut = new Promise<null>(resolve => {
      timer = setTimeout(() => resolve(null), REMOTE_SUBMISSION_WAIT_MS);
      removeDisconnect = onClientDisconnect(res, () => {
        if (timer) clearTimeout(timer);
        resolve(null);
      });
    });
    const outcome = await Promise.race([entry.promise, timedOut]);
    if (timer) clearTimeout(timer);
    removeDisconnect();
    if ((res as any).writableEnded || (res as any).destroyed) {
      return;
    }
    if (!outcome) {
      res.json({ settled: false });
      return;
    }
    res.json({ settled: true, ...outcome });
  });

  apiRouter.post("/analyze-variant-biophysical", jsonParserPdb, async (req, res) => {
    try {
      let gene: string, variant: string, uniprotId: string;
      try {
        gene = validateGene(req.body.gene);
        variant = validateVariant(req.body.variant);
        uniprotId = validateUniProt(req.body.uniprotId);
      } catch (err: any) {
        sendError(res, 400, "BAD_REQUEST", err.message);
        return;
      }

      const customSessionId = req.headers["x-gemini-session-id"] as string | undefined;
      let customApiKey: string | undefined;
      if (customSessionId) {
        customApiKey = getApiKeyFromSession(customSessionId);
        if (!customApiKey) {
          sendError(res, 401, "SESSION_EXPIRED", "Gemini API key session has expired. Please re-authenticate in Settings.");
          return;
        }
      }

      const model = getConfiguredGeminiModels()[0];
      // Same effective key as the narrative route: a placeholder env value is no key.
      const envKey = process.env.GEMINI_API_KEY && !isGeminiApiKeyPlaceholder(process.env.GEMINI_API_KEY)
        ? process.env.GEMINI_API_KEY
        : undefined;
      const credential = geminiCredentialSegment(customApiKey || envKey);
      const cacheKey = `biophysical_${uniprotId}_${variant}_${credential}_model:${model}_schema:v3`;
      const cached = getFromCache(cacheKey);
      if (cached) {
        console.log(`[Cache Hit] Serving cached biophysical Gemini insights for ${cacheKey}`);
        res.json(cached);
        return;
      }

      const runHandler = async () => {
        try {
          const mutMatch = variant.match(/([a-zA-Z]{3}|\w)\s*(\d+)\s*([a-zA-Z]{3}|\w)/);
          if (!mutMatch) {
            sendError(res, 400, "BAD_REQUEST", `Invalid protein variant format: ${variant}`);
            return;
          }
          const wildType = mutMatch[1];
          const residueIndex = mutMatch[2];
          const mutant = mutMatch[3];

          const clientAbortController = new AbortController();
          // Detect disconnects on `res`: `req` 'close' fires as soon as the body is read.
          onClientDisconnect(res, () => clientAbortController.abort());

          const timeoutSignal = AbortSignal.timeout(60000);
          const combinedSignal = anySignal([clientAbortController.signal, timeoutSignal]);
          let result;
          try {
            result = await performGeminiBiophysicalAnalysis(
              gene,
              variant,
              uniprotId,
              residueIndex,
              wildType,
              mutant,
              customApiKey,
              combinedSignal as AbortSignal
            );
            // A placeholder ("details unavailable …", returned when no model produced anything) is
            // answered but not cached: the key is shared by every keyed user for 24 h (WP-I2).
            if (!/details unavailable/i.test(String(result?.biochemicalShift ?? ""))) writeToCache(cacheKey, result);
          } catch (err: any) {
            console.warn("[Graceful Fallback] Biophysical Gemini narrative execution failed:", err.message);
            result = {
              biochemicalShift: "Biochemical shift details unavailable (Gemini service limit or timeout).",
              structuralImpact: "structural impact details unavailable (Gemini service limit or connection error)."
            };
          }
          res.json(result);
        } catch (innerError: any) {
          console.error("Biophysical inner execution failure:", innerError);
          sendError(res, 500, "INTERNAL_SERVER_ERROR", "Failed to process biophysical request.");
        }
      };

      if (process.env.NODE_ENV === "test") {
        await runHandler();
      } else {
        analyzeVariantLimiter(req, res, runHandler);
      }
    } catch (error: any) {
      console.error("Biophysical endpoint failure:", error);
      sendError(res, 500, "INTERNAL_SERVER_ERROR", "Failed to process biophysical request.");
    }
  });

  apiRouter.post("/generate-mutant", jsonParserPdb, handleGenerateMutant);
}
