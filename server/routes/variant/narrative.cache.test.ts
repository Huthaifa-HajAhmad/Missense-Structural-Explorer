import { beforeEach, describe, expect, it, vi } from "vitest";

/** The prompt version the route sees. A test changes it to stand in for a prompt edit. */
const promptVersion = vi.hoisted(() => ({ current: 1 }));
vi.mock("../../../src/shared/narrativeSynthesis.ts", async importOriginal => {
  const original = await importOriginal<typeof import("../../../src/shared/narrativeSynthesis.ts")>();
  return Object.defineProperty({ ...original }, "NARRATIVE_PROMPT_SCHEMA_VERSION", { get: () => promptVersion.current, enumerable: true });
});
vi.mock("../../services/llm/literature-summary.ts", async importOriginal => {
  const selectSummaryCitations = vi.fn(async () => ({ citations: [], scopes: { gene: "complete" as const, variant: "complete" as const, curated: "unavailable" as const }, withoutEmbeddings: 0 }));
  return {
    ...await importOriginal<typeof import("../../services/llm/literature-summary.ts")>(),
    selectSummaryCitations,
    selectSummaryCitationsCached: selectSummaryCitations,
  };
});
import { apiRouter } from "../../routes.ts";
import * as externalServices from "../../services/external.ts";
import * as geminiService from "../../services/llm/gemini.ts";
import { geminiCache } from "../shared.ts";

/**
 * A narrative is cached for 24 hours. When the prompt changes, a cached narrative written under the old
 * prompt must not be served: the user would never see the fix.
 */
async function ask(userDirections?: string): Promise<void> {
  const route: any = apiRouter.stack.find((layer: any) => layer.route?.path === "/analyze-variant-narrative");
  const handler = route.route.stack[route.route.stack.length - 1].handle;
  const req: any = { body: { gene: "PAH", variant: "p.Arg408Trp", ...(userDirections !== undefined ? { userDirections } : {}) }, headers: {}, on: () => req };
  const res: any = { writableEnded: false, json: () => res, getHeader: () => undefined, on: () => res };
  await handler(req, res, () => {});
}

describe("narrative cache and the prompt version", () => {
  const analysis = vi.spyOn(geminiService, "performGeminiAnalysis");

  beforeEach(() => {
    geminiCache.clear();
    promptVersion.current = 1;
    analysis.mockReset().mockResolvedValue({ analysis: "text", insights: { biochemicalShift: "", structuralImpact: "", plausibility: "unknown", acmgCriteria: [] } } as any);
    vi.spyOn(externalServices, "resolveGeneToUniprot").mockResolvedValue("P00439");
  });


  it("writes the narrative again after the prompt version changes", async () => {
    await ask();
    promptVersion.current = 2;
    await ask();
    expect(analysis).toHaveBeenCalledTimes(2);
  });

  it("hashes userDirections in the cache key and never logs the clinical text on a cache hit", async () => {
    const clinicalText = "child with developmental delay and hypotonia";
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await ask(clinicalText);
      await ask(clinicalText);
      expect(analysis).toHaveBeenCalledTimes(1);

      const keys = [...geminiCache.keys()];
      expect(keys.length).toBe(1);
      expect(keys[0]).not.toContain(clinicalText);

      const logged = logSpy.mock.calls.flat().join(" ");
      expect(logged).toContain("[Cache Hit]");
      expect(logged).toContain("PAH");
      expect(logged).toContain("p.Arg408Trp");
      expect(logged).not.toContain(clinicalText);

      // Different directions must still miss the cache.
      await ask("different phenotype note");
      expect(analysis).toHaveBeenCalledTimes(2);
    } finally {
      logSpy.mockRestore();
    }
  });
});
