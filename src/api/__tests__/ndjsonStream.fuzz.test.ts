import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { createBiophysicsApi } from "../biophysicsApi";

function streamFromByteSplits(bytes: Uint8Array, splitPoints: number[]): ReadableStream<Uint8Array> {
  const sorted = Array.from(new Set(splitPoints.map((n) => Math.max(0, Math.min(bytes.length, n))))).sort(
    (a, b) => a - b
  );
  const boundaries = [0, ...sorted, bytes.length];
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < boundaries.length - 1; i++) {
    if (boundaries[i + 1] > boundaries[i]) {
      chunks.push(bytes.subarray(boundaries[i], boundaries[i + 1]));
    }
  }
  if (chunks.length === 0) chunks.push(bytes);

  let idx = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(chunks[idx++]);
      } else {
        controller.close();
      }
    },
  });
}

describe("NDJSON streaming parser — arbitrary multi-byte UTF-8 chunk-boundary fuzzing", () => {
  it("reassembles control frames, Unicode ΔΔG/Å/emoji text, and trailing newline-less final frames under arbitrary byte splits", async () => {
    const unicodeArb = fc.string({ unit: "grapheme", minLength: 1, maxLength: 60 });

    await fc.assert(
      fc.asyncProperty(
        unicodeArb,
        fc.boolean(),
        fc.array(fc.integer({ min: 1, max: 600 }), { minLength: 1, maxLength: 25 }),
        async (noteText, trailingNewline, rawSplits) => {
          const expectedData = {
            serviceStatus: { uniprot: "ok" },
            ruleBasedInsights: {
              plausibility: `ΔΔG +2.4 kcal/mol · 3.2 Å − ${noteText}`,
              acmgVerdict: "Pathogenic",
              acmgCriteria: [{ code: "PM2", reason: noteText }],
            },
          };

          const ndjson =
            [
              JSON.stringify({ type: "heartbeat" }),
              JSON.stringify({ type: "stale", notes: [] }),
              JSON.stringify({ type: "credentials", uses: [] }),
              JSON.stringify({ type: "progress", detail: `warming ${noteText}` }),
              JSON.stringify({ type: "final", data: expectedData }),
            ].join("\n") + (trailingNewline ? "\n" : "");

          const bytes = new TextEncoder().encode(ndjson);
          const scaledSplits = rawSplits.map((s) => s % (bytes.length + 1));

          const fetchWithAuth = async () =>
            new Response(streamFromByteSplits(bytes, scaledSplits), {
              status: 200,
              headers: { "Content-Type": "application/x-ndjson" },
            });

          const api = createBiophysicsApi(fetchWithAuth as any);
          const got = await api.getStructuralAssessments({
            gene: "PAH",
            uniprotId: "P00439",
            variant: "p.Arg408Trp",
          });

          expect(got).toEqual(expectedData);
        }
      ),
      { seed: 20261217, numRuns: 120 }
    );
  });

  it("propagates stream error frames deterministically even when split across single-byte chunks", async () => {
    const ndjson = `${JSON.stringify({ type: "heartbeat" })}\n${JSON.stringify({
      type: "error",
      error: "Upstream structural diff worker failed (Δ > 12 Å)",
    })}\n`;
    const bytes = new TextEncoder().encode(ndjson);
    const everyByte = Array.from({ length: bytes.length }, (_, i) => i);

    const fetchWithAuth = async () =>
      new Response(streamFromByteSplits(bytes, everyByte), {
        status: 200,
        headers: { "Content-Type": "application/x-ndjson" },
      });

    const api = createBiophysicsApi(fetchWithAuth as any);
    await expect(
      api.getStructuralAssessments({ gene: "PAH", uniprotId: "P00439", variant: "p.Arg408Trp" })
    ).rejects.toThrow("Upstream structural diff worker failed (Δ > 12 Å)");
  });
});
