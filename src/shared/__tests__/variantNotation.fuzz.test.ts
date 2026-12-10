import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  assemblyAnnotationsOf,
  buildForwardStrandGenomicId,
  cdnaReferenceProblem,
  classifyNotation,
  detectAssemblyAnnotation,
  normalizeGenomicAllelesForStrand,
  normalizeGenomicNotation,
  parseAccessionedProteinNotation,
  parseGenomicHgvsNotation,
  parseGenomicNotation,
  reverseComplementDna,
} from "../variantNotation";

describe("variantNotation grammar fuzzing, strand involution, and linear-time ReDoS safety", () => {
  it("never throws on arbitrary Unicode, control-character, and punctuation strings", () => {
    const fuzzInput = fc.oneof(
      fc.string({ maxLength: 200 }),
      fc.string({ unit: "grapheme", maxLength: 120 }),
      fc
        .tuple(
          fc.constantFrom("p.", "c.", "g.", "chr1:", "NM_000277.5:", "NC_000001.11:", "(", ""),
          fc.string({ maxLength: 80 }),
          fc.constantFrom(")", "(GRCh38)", "(hg19)", ">A", "-G-A", "")
        )
        .map(([a, b, c]) => `${a}${b}${c}`)
    );

    fc.assert(
      fc.property(fuzzInput, (raw) => {
        const desc = classifyNotation(raw);
        expect(typeof desc.kind).toBe("string");
        parseGenomicNotation(raw);
        expect(typeof normalizeGenomicNotation(raw)).toBe("string");
        parseGenomicHgvsNotation(raw);
        parseAccessionedProteinNotation(raw);
        detectAssemblyAnnotation(raw);
        expect(Array.isArray(assemblyAnnotationsOf(raw))).toBe(true);
        cdnaReferenceProblem(raw);
      }),
      { seed: 20261214, numRuns: 400 }
    );
  });

  it("satisfies DNA reverse-complement involution and minus-strand normalization symmetry", () => {
    const dnaArb = fc
      .array(fc.constantFrom("A", "C", "G", "T", "a", "c", "g", "t", "N"), {
        minLength: 0,
        maxLength: 60,
      })
      .map((chars) => chars.join(""));

    fc.assert(
      fc.property(dnaArb, dnaArb, (ref, alt) => {
        expect(reverseComplementDna(reverseComplementDna(ref))).toBe(ref);

        const plus = normalizeGenomicAllelesForStrand(ref, alt, 1);
        expect(plus).toEqual({ ref, alt });

        const minusOnce = normalizeGenomicAllelesForStrand(ref, alt, -1);
        const minusTwice = normalizeGenomicAllelesForStrand(minusOnce.ref, minusOnce.alt, "-");
        expect(minusTwice).toEqual({ ref, alt });

        const id = buildForwardStrandGenomicId("chr12", 102851561, ref || "C", alt || "T", "-1");
        expect(id.startsWith("12-102851561-")).toBe(true);
      }),
      { seed: 20261215, numRuns: 250 }
    );
  });

  it("evaluates adversarial near-miss backtracking strings in linear bounded time without ReDoS blowup", () => {
    const buildPayloads = (n: number) => [
      "(" + "Ala".repeat(n) + "123",
      "p.(" + "R".repeat(n * 2),
      "chr1(" + " ".repeat(n * 2) + "GRCh39):g.12345A>G",
      "NM_" + "0".repeat(n * 2) + ".1(" + " ".repeat(n) + "hg19):c.123A>G",
      "1-" + "9".repeat(n * 2) + "-A-G!",
    ];

    const runBatch = (payloads: string[]): number => {
      const t0 = performance.now();
      for (let rep = 0; rep < 5; rep++) {
        for (const sample of payloads) {
          classifyNotation(sample);
          parseGenomicNotation(sample);
          parseGenomicHgvsNotation(sample);
          parseAccessionedProteinNotation(sample);
          detectAssemblyAnnotation(sample);
        }
      }
      return performance.now() - t0;
    };

    // Warm JIT once before measuring 8x input growth (512 vs 4096).
    runBatch(buildPayloads(128));
    const smallMs = Math.max(0.25, runBatch(buildPayloads(512)));
    const largeMs = runBatch(buildPayloads(4096));

    // 8x input growth would scale ~64x if quadratic and astronomically if exponential; cap both absolute time and growth ratio.
    expect(largeMs).toBeLessThan(500);
    expect(largeMs / smallMs).toBeLessThan(35);
  });
});
