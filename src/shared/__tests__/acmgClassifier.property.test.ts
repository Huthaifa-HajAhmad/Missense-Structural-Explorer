import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  classifyVariant,
  codeWeight,
  strengthWord,
  type ACMGItem,
} from "../acmgClassifier";

const TIER_RANK: Record<string, number> = {
  Benign: -2,
  "Likely Benign": -1,
  "Variant of Uncertain Significance (VUS)": 0,
  "Likely Pathogenic": 1,
  Pathogenic: 2,
};

const PATHOGENIC_CODES = [
  "PVS1",
  "PVS1_Strong",
  "PVS1_Moderate",
  "PS1",
  "PS3",
  "PM1",
  "PM2",
  "PM5",
  "PP2",
  "PP2_Moderate",
  "PP3",
  "PP3_Moderate",
  "PP3_Strong",
] as const;

const BENIGN_NON_BA1_CODES = [
  "BS1",
  "BS2",
  "BP4",
  "BP4_Moderate",
  "BP4_Strong",
  "BP4_VeryStrong",
  "BP7",
] as const;

const ALL_CODES = [...PATHOGENIC_CODES, ...BENIGN_NON_BA1_CODES, "BA1", "INFO_UNWEIGHTED"] as const;

const itemsOf = (...codes: string[]): ACMGItem[] =>
  codes.map((code, i) => ({ code, reason: `evidence-${i}` }));

describe("ACMG Combinatorial Classifier — properties & exact Richards/Tavtigian boundaries", () => {
  it("pins codeWeight and strengthWord across every strength tier and unknown codes", () => {
    expect(codeWeight("PVS1")).toBe(8);
    expect(codeWeight("PVS1_Strong")).toBe(4);
    expect(codeWeight("PP3_Strong")).toBe(4);
    expect(codeWeight("PVS1_Moderate")).toBe(2);
    expect(codeWeight("PP3_Moderate")).toBe(2);
    expect(codeWeight("PP2_Moderate")).toBe(2);
    expect(codeWeight("PM1")).toBe(2);
    expect(codeWeight("PM2")).toBe(1);
    expect(codeWeight("PM2_Supporting")).toBe(1);
    expect(codeWeight("PP3")).toBe(1);
    expect(codeWeight("BA1")).toBe(-8);
    expect(codeWeight("BP4_VeryStrong")).toBe(-8);
    expect(codeWeight("BS1")).toBe(-4);
    expect(codeWeight("BP4_Strong")).toBe(-4);
    expect(codeWeight("BP4_Moderate")).toBe(-2);
    expect(codeWeight("BP4")).toBe(-1);
    expect(codeWeight("UNWEIGHTED_NOTE")).toBe(0);

    expect(strengthWord("BA1")).toBe("Stand-alone");
    expect(strengthWord("BP4_VeryStrong")).toBe("Very strong");
    expect(strengthWord("PVS1")).toBe("Very strong");
    expect(strengthWord("PS1")).toBe("Strong");
    expect(strengthWord("PVS1_Moderate")).toBe("Moderate");
    expect(strengthWord("PM2")).toBe("Supporting");
    expect(strengthWord("UNWEIGHTED_NOTE")).toBe("Not weighted");
  });

  it("ignores weight-0 informational items instead of counting them as pathogenic or benign", () => {
    expect(classifyVariant(itemsOf("PS1", "PP3", "UNWEIGHTED_NOTE"))).toBe(
      "Variant of Uncertain Significance (VUS)"
    );
    expect(classifyVariant(itemsOf("BP4", "UNWEIGHTED_NOTE"))).toBe(
      "Variant of Uncertain Significance (VUS)"
    );
  });

  it("pins every Richards 2015 Table 5 Pathogenic & Likely Pathogenic minimal boundary", () => {
    // Row: 1 PS + >=3 PM -> Pathogenic; 1 PS + 2 PM -> Likely Pathogenic; 0 PS + 3 PM -> Likely Pathogenic
    expect(classifyVariant(itemsOf("PS1", "PM1", "PM5", "PP2_Moderate"))).toBe("Pathogenic");
    expect(classifyVariant(itemsOf("PS1", "PM1", "PM5"))).toBe("Likely Pathogenic");
    expect(classifyVariant(itemsOf("PM1", "PM5", "PP2_Moderate"))).toBe("Likely Pathogenic");

    // Row: 1 PS + 2 PM + >=2 PP -> Pathogenic; dropping any single count demotes to Likely Pathogenic
    expect(classifyVariant(itemsOf("PS1", "PM1", "PM5", "PM2", "PP3"))).toBe("Pathogenic");
    expect(classifyVariant(itemsOf("PS1", "PM1", "PM5", "PM2"))).toBe("Likely Pathogenic");
    expect(classifyVariant(itemsOf("PS1", "PM1", "PM2", "PP3"))).toBe("Likely Pathogenic");
    expect(classifyVariant(itemsOf("PM1", "PM5", "PM2", "PP3"))).toBe("Likely Pathogenic");

    // Row: 1 PS + 1 PM + >=4 PP -> Pathogenic; dropping any single count demotes to Likely Pathogenic
    expect(classifyVariant(itemsOf("PS1", "PM1", "PM2", "PP1", "PP2", "PP3"))).toBe("Pathogenic");
    expect(classifyVariant(itemsOf("PS1", "PM1", "PM2", "PP1", "PP2"))).toBe("Likely Pathogenic");
    expect(classifyVariant(itemsOf("PS1", "PM2", "PP1", "PP2", "PP3"))).toBe("Likely Pathogenic");
    expect(classifyVariant(itemsOf("PM1", "PM2", "PP1", "PP2", "PP3"))).toBe("Likely Pathogenic");

    // Likely Pathogenic minimal boundaries: 1 PS + 2 PP vs 1 PS + 1 PP; 1 PM + 4 PP vs 1 PM + 3 PP / 0 PM + 4 PP
    expect(classifyVariant(itemsOf("PS1", "PM2", "PP3"))).toBe("Likely Pathogenic");
    expect(classifyVariant(itemsOf("PS1", "PM2"))).toBe("Variant of Uncertain Significance (VUS)");
    expect(classifyVariant(itemsOf("PM1", "PM2", "PP1", "PP2", "PP3"))).toBe("Likely Pathogenic");
    expect(classifyVariant(itemsOf("PM1", "PM2", "PP1", "PP2"))).toBe(
      "Variant of Uncertain Significance (VUS)"
    );
    expect(classifyVariant(itemsOf("PM2", "PP1", "PP2", "PP3"))).toBe(
      "Variant of Uncertain Significance (VUS)"
    );
  });

  it("pins Benign & Likely Benign Tavtigian/Pejaver point boundaries and net-benign subtraction", () => {
    // 2 Strong benign -> Benign; 1 Strong benign (4 pts) -> Likely Benign (< 7 pts)
    expect(classifyVariant(itemsOf("BS1", "BS2"))).toBe("Benign");
    expect(classifyVariant(itemsOf("BS1"))).toBe("Likely Benign");

    // Exact 7-point Benign threshold (BS1=4 + BP4_Moderate=2 + BP7=1 = 7) vs 6 points (-> Likely Benign)
    expect(classifyVariant(itemsOf("BS1", "BP4_Moderate", "BP7"))).toBe("Benign");
    expect(classifyVariant(itemsOf("BS1", "BP4_Moderate"))).toBe("Likely Benign");

    // Net-benign subtraction: 2 BS (8 benign pts) minus 1 PM1 (2 pathogenic pts) = 6 net benign (< 7) -> Likely Benign
    expect(classifyVariant(itemsOf("BS1", "BS2", "PM1"))).toBe("Likely Benign");
    // 2 BS + BP4_Moderate (10 benign pts) minus 1 PM1 (2 pathogenic pts) = 8 net benign (>= 7) -> Benign
    expect(classifyVariant(itemsOf("BS1", "BS2", "BP4_Moderate", "PM1"))).toBe("Benign");
    // 1 BP4_Moderate (2 benign pts) minus 1 PM2 (1 pathogenic pt) = 1 net benign (< 2) -> VUS
    expect(classifyVariant(itemsOf("BP4_Moderate", "PM2"))).toBe(
      "Variant of Uncertain Significance (VUS)"
    );
  });

  it("satisfies BA1 stand-alone dominance and permutation invariance over random criteria sets", () => {
    const arbCriteria = fc.array(
      fc.constantFrom(...ALL_CODES).map((code): ACMGItem => ({ code, reason: "generated" })),
      { minLength: 0, maxLength: 10 }
    );

    fc.assert(
      fc.property(arbCriteria, (criteria) => {
        const verdict = classifyVariant(criteria);
        expect(Object.hasOwn(TIER_RANK, verdict)).toBe(true);

        // Reversed order must give the identical verdict.
        expect(classifyVariant([...criteria].reverse())).toBe(verdict);

        // Adding BA1 always yields Benign regardless of conflicting pathogenic evidence.
        expect(classifyVariant([...criteria, { code: "BA1", reason: "stand-alone" }])).toBe("Benign");
      }),
      { seed: 20261210, numRuns: 300 }
    );
  });

  it("satisfies pathogenic monotonicity when no benign evidence is present", () => {
    const arbPathogenicList = fc.array(fc.constantFrom(...PATHOGENIC_CODES), {
      minLength: 0,
      maxLength: 8,
    });
    const arbExtraPathogenic = fc.constantFrom(...PATHOGENIC_CODES);

    fc.assert(
      fc.property(arbPathogenicList, arbExtraPathogenic, (baseCodes, extraCode) => {
        const baseVerdict = classifyVariant(itemsOf(...baseCodes));
        const augmentedVerdict = classifyVariant(itemsOf(...baseCodes, extraCode));
        expect(TIER_RANK[augmentedVerdict]).toBeGreaterThanOrEqual(TIER_RANK[baseVerdict]);
        expect(TIER_RANK[baseVerdict]).toBeGreaterThanOrEqual(0);
      }),
      { seed: 20261211, numRuns: 300 }
    );
  });
});
