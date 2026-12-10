import { afterEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { Semaphore } from "./concurrency.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Semaphore concurrency, queue bounds, abort/timeout eviction, and randomized schedules", () => {
  it("enforces maxConcurrency, exact maxQueueLength rejection boundary, and isIdle()", async () => {
    const sem = new Semaphore(2, 2);
    expect(sem.isIdle()).toBe(true);

    await sem.acquire();
    expect(sem.isIdle()).toBe(false);
    await sem.acquire();
    expect(sem.isIdle()).toBe(false);

    // Queue 2 waiters (reaches maxQueueLength = 2).
    let w1Resolved = false;
    let w2Resolved = false;
    const p1 = sem.acquire().then(() => {
      w1Resolved = true;
    });
    const p2 = sem.acquire().then(() => {
      w2Resolved = true;
    });

    // 3rd queued waiter must reject immediately because queue.length (2) >= maxQueueLength (2).
    await expect(sem.acquire()).rejects.toThrow(/Concurrency limit reached/);

    sem.release();
    await p1;
    expect(w1Resolved).toBe(true);
    expect(w2Resolved).toBe(false);
    expect(sem.isIdle()).toBe(false); // active=2, queue=1

    sem.release();
    await p2;
    expect(w2Resolved).toBe(true);
    expect(sem.isIdle()).toBe(false); // active=2, queue=0

    sem.release();
    expect(sem.isIdle()).toBe(false); // active=1, queue=0
    sem.release();
    expect(sem.isIdle()).toBe(true); // active=0, queue=0
  });

  it("ignores over-release without driving activeCount negative", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const sem = new Semaphore(1, 2);

    // Over-release at 0 must not decrement activeCount to -1 (which would let 2 callers enter a 1-slot semaphore).
    sem.release();
    expect(errSpy).toHaveBeenCalledWith("Semaphore over-release detected");
    expect(sem.isIdle()).toBe(true);

    await sem.acquire();
    let secondEntered = false;
    const p2 = sem.acquire().then(() => {
      secondEntered = true;
    });
    await Promise.resolve();
    expect(secondEntered).toBe(false);

    sem.release();
    await p2;
    expect(secondEntered).toBe(true);
    sem.release();
    expect(sem.isIdle()).toBe(true);
  });

  it("rejects pre-aborted and queued-aborted callers with signal.reason or default Error while preserving FIFO neighbours", async () => {
    const sem = new Semaphore(1, 5);

    const preCustom = new AbortController();
    preCustom.abort(new Error("CustomPreAbort"));
    await expect(sem.acquire(1000, preCustom.signal)).rejects.toThrow("CustomPreAbort");

    // Pre-aborted signal with falsy reason falls back to Error("Aborted").
    const fakeBareAborted = { aborted: true, reason: undefined } as unknown as AbortSignal;
    await expect(sem.acquire(1000, fakeBareAborted)).rejects.toThrow("Aborted");

    // Hold the single slot, queue 3 waiters, abort the middle waiter, and verify waiter 1 and waiter 3 still acquire in FIFO order.
    await sem.acquire();
    const order: string[] = [];
    const c2 = new AbortController();

    const w1 = sem.acquire(5000).then(() => order.push("w1"));
    const w2 = sem.acquire(5000, c2.signal);
    const w3 = sem.acquire(5000).then(() => order.push("w3"));

    c2.abort(new Error("MiddleCancelled"));
    await expect(w2).rejects.toThrow("MiddleCancelled");

    // Also test queued abort with falsy reason fallback.
    const listeners: Array<() => void> = [];
    const bareQueuedSignal = {
      aborted: false,
      reason: "",
      addEventListener: (_ev: string, fn: () => void) => listeners.push(fn),
      removeEventListener: vi.fn(),
    } as unknown as AbortSignal;
    const wBare = sem.acquire(5000, bareQueuedSignal);
    listeners[0]();
    await expect(wBare).rejects.toThrow("Aborted");

    sem.release();
    await w1;
    expect(order).toEqual(["w1"]);

    sem.release();
    await w3;
    expect(order).toEqual(["w1", "w3"]);

    sem.release();
    expect(sem.isIdle()).toBe(true);
  });

  it("evicts only timed-out waiters and cleans up abort listeners so later aborts or timeouts do not corrupt the queue", async () => {
    vi.useFakeTimers();
    const sem = new Semaphore(1, 5);
    await sem.acquire();

    const cTimed = new AbortController();
    const cSurvivor = new AbortController();

    const timedOut = sem.acquire(100, cTimed.signal);
    const assertion = expect(timedOut).rejects.toThrow(/Timeout acquiring biophysical semaphore/);
    let survivorAcquired = false;
    const survivor = sem.acquire(500, cSurvivor.signal).then(() => {
      survivorAcquired = true;
    });

    await vi.advanceTimersByTimeAsync(150);
    await assertion;

    // Aborting cTimed AFTER timeout must be a harmless no-op that does not evict cSurvivor.
    cTimed.abort();
    expect(survivorAcquired).toBe(false);

    sem.release();
    await survivor;
    expect(survivorAcquired).toBe(true);

    // Advancing past survivor's original 500ms timeout AFTER it already acquired must not reject or evict anything.
    await vi.advanceTimersByTimeAsync(500);
    sem.release();
    expect(sem.isIdle()).toBe(true);
  });

  it("maintains 0 <= activeHolders <= maxConcurrency across random acquire/release/abort/timeout schedules", async () => {
    type Step =
      | { kind: "acquire"; timeoutMs: number }
      | { kind: "release" }
      | { kind: "abort"; idx: number }
      | { kind: "advance"; ms: number };

    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.integer({ min: 20, max: 200 }).map((timeoutMs): Step => ({ kind: "acquire", timeoutMs })),
      fc.constant<Step>({ kind: "release" }),
      fc.integer({ min: 0, max: 15 }).map((idx): Step => ({ kind: "abort", idx })),
      fc.integer({ min: 10, max: 120 }).map((ms): Step => ({ kind: "advance", ms }))
    );

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4 }),
        fc.array(stepArb, { minLength: 8, maxLength: 35 }),
        async (maxConc, steps) => {
          vi.useFakeTimers();
          const sem = new Semaphore(maxConc, 6);
          let activeHolders = 0;
          let maxObservedHolders = 0;
          const controllers: AbortController[] = [];
          const settled: Promise<void>[] = [];

          for (const step of steps) {
            if (step.kind === "acquire") {
              const ctrl = new AbortController();
              controllers.push(ctrl);
              const p = sem.acquire(step.timeoutMs, ctrl.signal).then(
                () => {
                  activeHolders++;
                  if (activeHolders > maxObservedHolders) {
                    maxObservedHolders = activeHolders;
                  }
                },
                () => {
                  /* expected queue full, timeout, or abort */
                }
              );
              settled.push(p);
              await Promise.resolve();
            } else if (step.kind === "release") {
              if (activeHolders > 0) {
                activeHolders--;
                sem.release();
                await Promise.resolve();
              }
            } else if (step.kind === "abort") {
              if (controllers.length > 0) {
                controllers[step.idx % controllers.length].abort();
                await Promise.resolve();
              }
            } else {
              await vi.advanceTimersByTimeAsync(step.ms);
            }
            expect(activeHolders).toBeGreaterThanOrEqual(0);
            expect(maxObservedHolders).toBeLessThanOrEqual(maxConc);
          }

          // Drain all remaining waiters/holders cleanly and verify no late resolution exceeded maxConc.
          for (const c of controllers) c.abort();
          await Promise.allSettled(settled);
          expect(maxObservedHolders).toBeLessThanOrEqual(maxConc);
          while (activeHolders > 0) {
            activeHolders--;
            sem.release();
          }
          expect(sem.isIdle()).toBe(true);
          vi.useRealTimers();
        }
      ),
      { seed: 20261212, numRuns: 100 }
    );
  });
});
