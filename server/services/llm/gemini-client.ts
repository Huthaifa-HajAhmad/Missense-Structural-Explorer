/**
 * gemini-client.ts — Shared GoogleGenAI client cache and model ladder configuration.
 *
 * Extracted from `gemini.ts` so `literature-rag.ts` (embeddings) and `gemini.ts` (synthesis)
 * both depend on this leaf module instead of forming a 4-module runtime cycle through
 * `gemini -> literature-summary -> curated-literature -> literature-rag -> gemini`.
 */
import dotenv from "dotenv";
import path from "path";
import { GoogleGenAI } from "@google/genai";
import { LRUCache } from "lru-cache";

// Keep direct service imports and bundled production startup on the same root .env.
dotenv.config({ path: path.resolve(process.cwd(), ".env") });

const geminiClientCache = new LRUCache<string, GoogleGenAI>({
  max: 100,
  ttl: 15 * 60 * 1000, // 15-minute TTL matching session token lifespan
});

/*
 * Not `gemini-3.8-flash`, which Google recommends for new projects and which `gemini-3.7-flash`
 * already auto-routes to: on 2026-10-10 it returned 503 "high demand" and took 95 s to answer
 * a one-token request, while 3.6-flash answered in about 1 s. The ladder round-robins, so this
 * is only the tie-break, and it is the model reported by health and in the narrative cache key.
 */
export const DEFAULT_GEMINI_MODEL = "gemini-3.6-flash";

export const DEFAULT_GEMINI_FALLBACK_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.6-flash",
  "gemini-3.8-flash",
  "gemini-3.1-flash-lite",
] as const;

const RETIRED_GEMINI_MODELS = new Set([
  "gemini-1.5-flash",
  "gemini-1.5-pro",
  "gemini-2.0-flash",
  "gemini-2.0-flash-lite",
]);

export function isGeminiApiKeyPlaceholder(value: string | undefined): boolean {
  const normalized = (value || "").trim().toUpperCase();
  return (
    normalized.length === 0 ||
    normalized.includes("YOUR_GEMINI_API_KEY") ||
    normalized.includes("MY_GEMINI_API_KEY") ||
    normalized.includes("CHANGE_ME") ||
    normalized.includes("API_KEY_HERE") ||
    normalized.includes("YOUR-REAL-AI-STUDIO-API-KEY") ||
    normalized.includes("YOUR_REAL_AI_STUDIO_API_KEY")
  );
}

export function getConfiguredGeminiModels(): string[] {
  const configuredPrimary = process.env.GEMINI_MODEL?.trim();
  const primary =
    configuredPrimary && !RETIRED_GEMINI_MODELS.has(configuredPrimary.toLowerCase())
      ? configuredPrimary
      : DEFAULT_GEMINI_MODEL;
  const fallbackValue = process.env.GEMINI_MODEL_FALLBACKS;
  const fallbacks = !fallbackValue?.trim()
    ? [...DEFAULT_GEMINI_FALLBACK_MODELS]
    : fallbackValue
        .split(",")
        .map((model) => model.trim())
        .filter((model) => model && !RETIRED_GEMINI_MODELS.has(model.toLowerCase()));
  return [...new Set([primary, ...fallbacks])];
}

export function getGeminiClient(customApiKey?: string): GoogleGenAI {
  const apiKey = (customApiKey || process.env.GEMINI_API_KEY || "").trim();
  if (isGeminiApiKeyPlaceholder(apiKey)) {
    throw new Error("GEMINI_API_KEY environment variable is required and must not be a placeholder value.");
  }

  const cached = geminiClientCache.get(apiKey);
  if (cached) {
    return cached;
  }

  const client = new GoogleGenAI({
    apiKey,
    httpOptions: {
      timeout: 40000,
    },
  });
  geminiClientCache.set(apiKey, client);
  return client;
}
