import { describe, expect, it, vi } from "vitest";
import { createClinicalApi } from "../clinicalApi";

describe("clinicalApi wire contract parsing", () => {
  it("accepts rule-based fallback payloads with 5-tier VUS strings and passthrough receipt fields", async () => {
    const payload = {
      analysis: "## Automated Rule-Based Clinical Synthesis\nProvisional evidence summary.",
      isFallback: true,
      fallbackReason: "API_KEY_MISSING",
      fallbackMessage: "No Gemini API key is configured.",
      fallbackRetryable: true,
      attemptedModels: [],
      insights: {
        biochemicalShift: "Not synthesized",
        structuralImpact: "Not synthesized",
        acmgCriteria: [
          { code: "PM2", reason: "Absent in gnomAD", source: "database_verified" },
          { code: "PP3", reason: "Legacy cached criterion", source: "legacy_cached", customMeta: "kept" },
        ],
        acmgVerdict: "Variant of Uncertain Significance (VUS)",
        partialEvidence: { available: ["gnomAD"], unavailable: ["REVEL"] },
        source: "rule_based",
        legacyReceiptField: { retained: true },
      },
    };

    const fetchWithAuth = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    const api = createClinicalApi(fetchWithAuth as any);
    const parsed = await api.getNarrative({ gene: "PAH", variant: "p.Arg408Trp" });
    expect(parsed.isFallback).toBe(true);
    expect(parsed.insights?.acmgVerdict).toBe("Variant of Uncertain Significance (VUS)");
    expect((parsed.insights as any)?.legacyReceiptField).toEqual({ retained: true });
  });

  it("rejects structurally corrupted narrative responses instead of passing malformed acmgCriteria to UI", async () => {
    const corrupted = {
      analysis: "Corrupted insights payload",
      insights: {
        acmgCriteria: "NOT_AN_ARRAY",
      },
    };

    const fetchWithAuth = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(corrupted), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    const api = createClinicalApi(fetchWithAuth as any);
    await expect(api.getNarrative({ gene: "PAH", variant: "p.Arg408Trp" })).rejects.toThrow();
  });
});
