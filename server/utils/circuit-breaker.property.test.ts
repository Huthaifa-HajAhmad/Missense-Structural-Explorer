import { afterEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { CircuitBreaker } from "./concurrency.ts";

/**
 * The breaker's rules (doc/STATE_MACHINES.md, section 8a), checked over random sequences of callers
 * asking, answers arriving late or out of order, and time passing, instead of a few chosen cases.
 *
 * Any caller may report: a request sent before the breaker opened can still answer while a trial is out.
 * The rules, written from the document rather than from the class:
 *   - Fewer than `threshold` failures since the last success: every caller may send.
 *   - Otherwise a caller may send only when the cooldown (with its random spread) has passed since the
 *     last failure, and no other caller was let through since that failure less than one cooldown ago.
 * So nobody is let through early, at most one trial is out per cooldown, and nobody is locked out for
 * longer than one cooldown after the last failure or the last unanswered trial.
 */

const THRESHOLD = 3;
const COOLDOWN = 1000;

type Op = { kind: "ask" } | { kind: "ok" } | { kind: "fail" } | { kind: "wait"; ms: number };

const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 4, arbitrary: fc.constant<Op>({ kind: "ask" }) },
  { weight: 1, arbitrary: fc.constant<Op>({ kind: "ok" }) },
  { weight: 3, arbitrary: fc.constant<Op>({ kind: "fail" }) },
  // Waits cluster around the cooldown's edges, where an off-by-one would hide.
  { weight: 3, arbitrary: fc.oneof(fc.integer({ min: 0, max: 3 * COOLDOWN }), fc.constantFrom(799, 800, 801, 999, 1000, 1001, 1199, 1200, 1201)).map((ms): Op => ({ kind: "wait", ms })) },
);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("CircuitBreaker, random schedules", () => {
  it("lets a caller through exactly when the rules allow", () => {
    fc.assert(
      fc.property(fc.array(op, { minLength: 10, maxLength: 80, size: "max" }), fc.double({ min: 0, max: 0.999_999, noNaN: true }), (ops, spread) => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000_000);
        vi.spyOn(Math, "random").mockReturnValue(spread);
        const cooldown = Math.round(COOLDOWN * (0.8 + spread * 0.4));
        const breaker = new CircuitBreaker(THRESHOLD, COOLDOWN);

        let failures = 0;
        let lastFailureAt = 0;
        let lastLetThroughAt: number | null = null; // while open: the last caller let through since the last failure
        for (const step of ops) {
          const now = Date.now();
          if (step.kind === "wait") vi.advanceTimersByTime(step.ms);
          else if (step.kind === "ok") {
            breaker.recordSuccess();
            failures = 0;
            lastLetThroughAt = null;
          } else if (step.kind === "fail") {
            breaker.recordFailure();
            failures++;
            lastFailureAt = now;
            lastLetThroughAt = null;
          } else {
            const open = failures >= THRESHOLD;
            const expected = !open || (now - lastFailureAt > cooldown && (lastLetThroughAt === null || now - lastLetThroughAt > COOLDOWN));
            const got = breaker.canExecute();
            expect(got, `at +${now - 1_000_000} ms after ${failures} failures`).toBe(expected);
            if (open && got) lastLetThroughAt = now;
          }
        }
        vi.useRealTimers();
        vi.restoreAllMocks();
      }),
      { numRuns: 400 },
    );
  });

  it("only looks when asked whether it is available: isAvailable() never takes the trial", () => {
    fc.assert(
      fc.property(fc.array(op, { minLength: 10, maxLength: 60, size: "max" }), (ops) => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000_000);
        vi.spyOn(Math, "random").mockReturnValue(0.5);
        const breaker = new CircuitBreaker(THRESHOLD, COOLDOWN);
        for (const step of ops) {
          if (step.kind === "wait") vi.advanceTimersByTime(step.ms);
          else if (step.kind === "ok") breaker.recordSuccess();
          else if (step.kind === "fail") breaker.recordFailure();
          else {
            const looked = breaker.isAvailable();
            expect(breaker.isAvailable()).toBe(looked);
            expect(breaker.canExecute()).toBe(looked);
          }
        }
        vi.useRealTimers();
        vi.restoreAllMocks();
      }),
      { numRuns: 200 },
    );
  });
});
