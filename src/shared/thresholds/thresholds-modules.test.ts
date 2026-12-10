import { describe, it, expect } from "vitest";
import { computeStabilityConsensus } from "./index.ts";

describe("Thresholds Modular Sub-Domain Tests", () => {
  describe("consensus.ts", () => {
    it("counts engines on their own marks and reports the median", () => {
      const consensus = computeStabilityConsensus({ foldxMean: 2.5, thermompnn: 1.5, rasp: 1.8 });
      expect(consensus.consensusVerdict).toBe("Destabilizing (Engines Agree)");
      expect(consensus.enginesCounted).toBe(3);
      expect(consensus.enginesDestabilizing).toBe(3);
      expect(consensus.medianDdg).toBe(1.8);
    });
  });
});
