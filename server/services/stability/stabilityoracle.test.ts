import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  clearStabilityOracleCache,
  runStabilityOracleAnalysisDetailed,
  STABILITY_ORACLE_BACKGROUND_BUDGET_MS,
} from "./stabilityoracle.ts";
import { SIDECAR_BUDGET_HEADER } from "../infra/sidecar-budget.ts";

/** The value of a run, or null for every outcome that carries none. */
async function valueOf(...args: Parameters<typeof runStabilityOracleAnalysisDetailed>) {
  const outcome = await runStabilityOracleAnalysisDetailed(...args);
  return outcome.kind === "value" ? outcome.result : null;
}

describe("StabilityOracle Service Integration Tests", () => {
  beforeEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    clearStabilityOracleCache();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("should return null if sidecar is unreachable/fails (No Heuristics Policy)", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("Network connection failed"));
    vi.stubGlobal("fetch", fetchMock);

    const result = await valueOf("LMNA", "p.Arg527His", "P02545", "MAEQ...", null);
    expect(result).toBeNull();
  });

  it("should return null for an unparseable variant string", async () => {
    const result = await valueOf("LMNA", "invalid_variant", "P02545", "MAEQ...", null);
    expect(result).toBeNull();
  });

  it("should successfully parse sidecar response and return ddG and provenance", async () => {
    const mockSidecarResponse = {
      status: "success",
      ddG: 1.85,
      isStabilizing: false,
      contactsAnalyzed: 12,
      provenance: "StabilityOracle (Graph-Transformer Local)"
    };

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => mockSidecarResponse
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await valueOf("LMNA", "p.Arg527His", "P02545", "MAEQ...", "PDB TEXT DUMMY");

    expect(result).toBeDefined();
    expect(result!.ddG).toBe(1.85);
    expect(result!.isStabilizing).toBe(false);
    expect(result!.contactsAnalyzed).toBe(12);
    expect(result!.provenance).toBe("StabilityOracle (Graph-Transformer Local)");
  });

  it("tells the model server how long it will wait, and says so plainly when the server was too busy to start", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 503, json: async () => ({ status: "busy", message: "late", retryable: true }) });
    vi.stubGlobal("fetch", fetchMock);
    const outcome = await runStabilityOracleAnalysisDetailed("GENE", "p.Arg527His", "P00000", "", "ATOM");
    expect(fetchMock.mock.calls[0][1].headers[SIDECAR_BUDGET_HEADER]).toBe("60000");
    expect(outcome).toMatchObject({ kind: "error" });
    expect((outcome as { message: string }).message).toContain("still busy");
  });

  it("should correctly parse three-letter variant notation (e.g. p.Arg527His)", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ status: "success", ddG: 0.5, isStabilizing: false, contactsAnalyzed: 8, provenance: "StabilityOracle" })
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await valueOf("LMNA", "p.Arg527His", "P02545", "MAEQ...", null);
    expect(result).not.toBeNull();
    // Verify fetch was called with correct single-letter codes
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.wt).toBe("R"); // Arg -> R
    expect(body.mut).toBe("H"); // His -> H
    expect(body.position).toBe(527);
  });

  it("should return null when sidecar returns non-success status (No Heuristics Policy)", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ status: "error", error: "Model loading failed" })
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await valueOf("LMNA", "p.Arg527His", "P02545", "MAEQ...", null);
    expect(result).toBeNull();
  });

  it("should parse FoldX 4-part mutation format (RA408W) without mistaking chain for wild-type and forward chain", async () => {
    const fetchMock = vi.spyOn(global, "fetch");
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        status: "success",
        ddG: 2.15,
        isStabilizing: false,
        contactsAnalyzed: 38,
      })
    } as any);

    const result = await valueOf("PAH", "RA408W", "P00439", "MSTAV...", "ATOM  ...", "B");
    expect(result).not.toBeNull();
    expect(result?.ddG).toBe(2.15);

    const calledBody = JSON.parse(fetchMock.mock.calls[0][1]?.body as string);
    expect(calledBody).toEqual({
      sequence: "MSTAV...",
      position: 408,
      wt: "R",
      mut: "W",
      wtPdb: "ATOM  ...",
      chain: "B",
    });
  });

  it("detailed: a live sidecar rejecting the query is an error with its own message, not an unavailability", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 422,
      json: async () => ({ detail: "Wild-type residue mismatch at position 527: structure has GLY, expected ARG." }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await runStabilityOracleAnalysisDetailed("LMNA", "p.Arg527Gly", "P02545", "MAEQ...", "PDB TEXT", "A");
    if (outcome.kind !== "error") throw new Error(`expected kind "error", got ${outcome.kind}`);
    expect(outcome.message).toContain("Wild-type residue mismatch");
  });

  it("detailed: only a 4xx answer about the input is a rejection; a 5xx with a detail stays a service error", async () => {
    // A rejection tells the reader that retrying will not help, so a passing server fault must never read as one.
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 422, json: async () => ({ detail: "PDB2PQR could not add hydrogens to this chain." }) }));
    const rejected = await runStabilityOracleAnalysisDetailed("TP53", "p.Arg175His", "P04637", "", "PDB TEXT", "K");
    if (rejected.kind !== "error") throw new Error(`expected kind "error", got ${rejected.kind}`);
    expect(rejected.message).toContain("rejected this query");

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 503, json: async () => ({ detail: "CUDA out of memory" }) }));
    const serverFault = await runStabilityOracleAnalysisDetailed("TP53", "p.Arg175His", "P04637", "", "PDB TEXT", "K");
    if (serverFault.kind !== "error") throw new Error(`expected kind "error", got ${serverFault.kind}`);
    expect(serverFault.message).not.toContain("rejected this query");
    expect(serverFault.message).toContain("CUDA out of memory");
  });

  it("detailed: a wait that ran out is an error that says so, not an engine this deployment lacks", async () => {
    // What `AbortSignal.timeout` raises when the model service is still busy after the wait.
    const fetchMock = vi.fn().mockRejectedValue(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await runStabilityOracleAnalysisDetailed("CNNM2", "p.Glu357Lys", "Q9H8M5", "", "PDB TEXT", "A");
    if (outcome.kind !== "error") throw new Error(`expected kind "error", got ${outcome.kind}`);
    expect(outcome.message).toContain("did not answer within 60 s");
    expect(outcome.message).toContain("may be busy");
    expect(outcome.message).toContain("run the analysis again");
  });

  it("detailed: the caller can ask for a longer wait, and the model server is told the same number", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ status: "success", ddG: 0.4 }) });
    vi.stubGlobal("fetch", fetchMock);

    await runStabilityOracleAnalysisDetailed("CNNM2", "p.Glu357Lys", "Q9H8M5", "", "PDB TEXT", "A", STABILITY_ORACLE_BACKGROUND_BUDGET_MS);
    expect(fetchMock.mock.calls[0][1].headers[SIDECAR_BUDGET_HEADER]).toBe(String(STABILITY_ORACLE_BACKGROUND_BUDGET_MS));
    expect(STABILITY_ORACLE_BACKGROUND_BUDGET_MS).toBeGreaterThan(60000);
  });

  it("detailed: an unreachable sidecar is unavailable — the engine is not running here", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await runStabilityOracleAnalysisDetailed("LMNA", "p.Arg527His", "P02545", "MAEQ...", "PDB TEXT", "A");
    expect(outcome.kind).toBe("unavailable");
  });

  it("caches warm L1 hits across equivalent notation, chain case, and sequence while distinguishing chain=null", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          status: "success",
          ddG: 2.15,
          isStabilizing: false,
          contactsAnalyzed: 38,
          provenance: "StabilityOracle (Local)",
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          status: "success",
          ddG: -0.9,
          isStabilizing: true,
          contactsAnalyzed: 19,
          provenance: "StabilityOracle (NoChain)",
        }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const pdb = "ATOM  1  CA  ARG B 408      0.000   0.000   0.000  1.00 90.00           C\n";

    // Lowercase wire chain "b" is forwarded verbatim on the wire, including sequence.
    const first = await runStabilityOracleAnalysisDetailed("PAH", "p.Arg408Trp", "P00439", "MSTAVLEN...", pdb, "b");
    expect(first).toEqual({
      kind: "value",
      result: {
        ddG: 2.15,
        isStabilizing: false,
        contactsAnalyzed: 38,
        provenance: "StabilityOracle (Local)",
      },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const firstBody = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(firstBody.chain).toBe("b");
    expect(firstBody.sequence).toBe("MSTAVLEN...");

    // Uppercase chain "B" hits the same normalized cache entry.
    const second = await runStabilityOracleAnalysisDetailed("PAH", "p.Arg408Trp", "P00439", "MSTAVLEN...", pdb, "B");
    expect(second).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // FoldX 4-part notation RB408W resolves chain "B" and hits even with different gene/uniprot/sequence.
    const third = await runStabilityOracleAnalysisDetailed("PAH_ALT", "RB408W", "Q99999", "DIFFERENT_SEQ", pdb);
    expect(third).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // chain=null normalizes to "" which must remain distinct from "B".
    const fourth = await runStabilityOracleAnalysisDetailed("PAH", "p.Arg408Trp", "P00439", "MSTAVLEN...", pdb, null);
    expect(fourth).toEqual({
      kind: "value",
      result: {
        ddG: -0.9,
        isStabilizing: true,
        contactsAnalyzed: 19,
        provenance: "StabilityOracle (NoChain)",
      },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const fourthBody = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(fourthBody.chain).toBeUndefined();

    // Equivalent notation with undefined chain hits the "" cache entry.
    const fifth = await runStabilityOracleAnalysisDetailed("PAH", "R408W", "P00439", "ANOTHER_SEQ", pdb, undefined);
    expect(fifth).toEqual(fourth);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("isolates returned result objects from mutation across concurrent siblings and warm cache hits", async () => {
    let releaseFetch!: (res: unknown) => void;
    const fetchMock = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseFetch = resolve;
        })
    );
    vi.stubGlobal("fetch", fetchMock);

    const p1 = runStabilityOracleAnalysisDetailed("PAH", "p.Arg408Trp", "P00439", "SEQ", "PDB_MUTATION_ISO", "A");
    const p2 = runStabilityOracleAnalysisDetailed("PAH", "p.Arg408Trp", "P00439", "SEQ", "PDB_MUTATION_ISO", "A");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    releaseFetch({
      ok: true,
      json: async () => ({
        status: "success",
        ddG: 1.42,
        isStabilizing: false,
        contactsAnalyzed: 24,
        provenance: "StabilityOracle (Graph-Transformer)",
      }),
    });

    const [firstOutcome, siblingOutcome] = await Promise.all([p1, p2]);
    if (firstOutcome.kind !== "value" || siblingOutcome.kind !== "value") {
      throw new Error(`Expected value outcomes, got ${firstOutcome.kind} and ${siblingOutcome.kind}`);
    }

    firstOutcome.result.ddG = 999;
    firstOutcome.result.provenance = "corrupted";

    expect(siblingOutcome.result.ddG).toBe(1.42);
    expect(siblingOutcome.result.provenance).toBe("StabilityOracle (Graph-Transformer)");

    const warmOutcome = await runStabilityOracleAnalysisDetailed("PAH", "p.Arg408Trp", "P00439", "SEQ", "PDB_MUTATION_ISO", "A");
    if (warmOutcome.kind !== "value") {
      throw new Error(`Expected warm value outcome, got ${warmOutcome.kind}`);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(warmOutcome.result.ddG).toBe(1.42);
    expect(warmOutcome.result.provenance).toBe("StabilityOracle (Graph-Transformer)");
  });

  it("bypasses cache and single-flight when wtPdb is empty and never caches NaN, 422, 503, TimeoutError, or ECONNREFUSED", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => ({
      ok: true,
      json: async () => ({ status: "success", ddG: 1.1, isStabilizing: false, contactsAnalyzed: 5, provenance: "SO" }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    // !wtPdb bypasses both cache (sequential null) and single-flight (concurrent empty string).
    await runStabilityOracleAnalysisDetailed("LMNA", "p.Arg527His", "P02545", "SEQ", null, "A");
    await runStabilityOracleAnalysisDetailed("LMNA", "p.Arg527His", "P02545", "SEQ", null, "A");
    await Promise.all([
      runStabilityOracleAnalysisDetailed("LMNA", "p.Arg527His", "P02545", "SEQ", "", "A"),
      runStabilityOracleAnalysisDetailed("LMNA", "p.Arg527His", "P02545", "SEQ", "", "A"),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    const nonCacheableCases: Array<{
      pdb: string;
      fail: () => Promise<unknown>;
      expectedKind: "value" | "error" | "unavailable";
      recoveredDdG: number;
    }> = [
      {
        pdb: "PDB_NAN",
        fail: async () => ({ ok: true, json: async () => ({ status: "success", ddG: Number.NaN }) }),
        expectedKind: "value",
        recoveredDdG: 1.2,
      },
      {
        pdb: "PDB_422",
        fail: async () => ({ ok: false, status: 422, json: async () => ({ detail: "Wild-type residue mismatch" }) }),
        expectedKind: "error",
        recoveredDdG: 1.3,
      },
      {
        pdb: "PDB_503",
        fail: async () => ({ ok: false, status: 503, json: async () => ({ detail: "busy" }) }),
        expectedKind: "error",
        recoveredDdG: 1.4,
      },
      {
        pdb: "PDB_TIMEOUT",
        fail: async () => {
          throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
        },
        expectedKind: "error",
        recoveredDdG: 1.5,
      },
      {
        pdb: "PDB_CONNREFUSED",
        fail: async () => {
          throw new Error("ECONNREFUSED");
        },
        expectedKind: "unavailable",
        recoveredDdG: 1.6,
      },
    ];

    for (const c of nonCacheableCases) {
      fetchMock.mockReset();
      fetchMock
        .mockImplementationOnce(c.fail)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ status: "success", ddG: c.recoveredDdG, isStabilizing: false, contactsAnalyzed: 7, provenance: "SO" }),
        });

      const failed = await runStabilityOracleAnalysisDetailed("LMNA", "p.Arg527His", "P02545", "SEQ", c.pdb, "A");
      expect(failed.kind).toBe(c.expectedKind);

      const retried = await runStabilityOracleAnalysisDetailed("LMNA", "p.Arg527His", "P02545", "SEQ", c.pdb, "A");
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(retried).toMatchObject({ kind: "value", result: { ddG: c.recoveredDdG } });
    }
  });

  it("isolates single-flight caller budgets, retries late joiners with remaining budget, and promotes higher-budget flights", async () => {
    vi.useFakeTimers();

    // Sub-case A: 180_000 ms leader + 60_000 ms joiner.
    let resolveLeaderA!: (res: unknown) => void;
    const fetchMock = vi.fn().mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLeaderA = resolve;
        })
    );
    vi.stubGlobal("fetch", fetchMock);

    const leaderA = runStabilityOracleAnalysisDetailed("CFTR", "p.Phe508Leu", "P13569", "SEQ", "PDB_BUDGET_ISO", "A", STABILITY_ORACLE_BACKGROUND_BUDGET_MS);
    const joinerA = runStabilityOracleAnalysisDetailed("CFTR", "p.Phe508Leu", "P13569", "SEQ", "PDB_BUDGET_ISO", "A", 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].headers[SIDECAR_BUDGET_HEADER]).toBe("180000");

    await vi.advanceTimersByTimeAsync(60_000);
    const joinerOutcomeA = await joinerA;
    if (joinerOutcomeA.kind !== "error") {
      throw new Error(`Expected timeout error for joinerA, got ${joinerOutcomeA.kind}`);
    }
    expect(joinerOutcomeA.message).toContain("did not answer within 60 s");

    await vi.advanceTimersByTimeAsync(30_000);
    resolveLeaderA({
      ok: true,
      json: async () => ({ status: "success", ddG: 3.1, isStabilizing: false, contactsAnalyzed: 22, provenance: "SO" }),
    });
    const leaderOutcomeA = await leaderA;
    expect(leaderOutcomeA).toMatchObject({ kind: "value", result: { ddG: 3.1 } });

    const followUpA = await runStabilityOracleAnalysisDetailed("CFTR", "p.Phe508Leu", "P13569", "SEQ", "PDB_BUDGET_ISO", "A", 60_000);
    expect(followUpA).toMatchObject({ kind: "value", result: { ddG: 3.1 } });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Sub-case B: late joiner arrives at t=50_000 ms, leader times out at t=60_000 ms, late joiner retries with 50_000 ms remaining.
    let rejectLeaderB!: (err: unknown) => void;
    fetchMock.mockReset();
    fetchMock
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectLeaderB = reject;
          })
      )
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ status: "success", ddG: 2.45, isStabilizing: false, contactsAnalyzed: 15, provenance: "SO" }),
      });

    const leaderB = runStabilityOracleAnalysisDetailed("CFTR", "p.Phe508Leu", "P13569", "SEQ", "PDB_LATE_JOIN", "A", 60_000);
    await vi.advanceTimersByTimeAsync(50_000);
    const lateJoinerB = runStabilityOracleAnalysisDetailed("CFTR", "p.Phe508Leu", "P13569", "SEQ", "PDB_LATE_JOIN", "A", 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10_000);
    rejectLeaderB(new DOMException("The operation was aborted due to timeout", "TimeoutError"));

    const [leaderOutcomeB, lateOutcomeB] = await Promise.all([leaderB, lateJoinerB]);
    expect(leaderOutcomeB).toMatchObject({ kind: "error" });
    expect((leaderOutcomeB as { message: string }).message).toContain("did not answer within 60 s");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1].headers[SIDECAR_BUDGET_HEADER]).toBe("50000");
    expect(lateOutcomeB).toMatchObject({ kind: "value", result: { ddG: 2.45 } });

    // Sub-case C: 60_000 ms flight promoted by incoming 180_000 ms background flight; earlier failure does not evict promoted flight.
    let rejectShortC!: (err: unknown) => void;
    let resolvePromotedC!: (res: unknown) => void;
    fetchMock.mockReset();
    fetchMock
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectShortC = reject;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePromotedC = resolve;
          })
      );

    const shortC = runStabilityOracleAnalysisDetailed("BRCA2", "p.Asp2723His", "P51587", "SEQ", "PDB_PROMOTE", "A", 60_000);
    const promotedC = runStabilityOracleAnalysisDetailed("BRCA2", "p.Asp2723His", "P51587", "SEQ", "PDB_PROMOTE", "A", STABILITY_ORACLE_BACKGROUND_BUDGET_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1].headers[SIDECAR_BUDGET_HEADER]).toBe("60000");
    expect(fetchMock.mock.calls[1][1].headers[SIDECAR_BUDGET_HEADER]).toBe("180000");

    rejectShortC(new Error("ECONNREFUSED"));
    const shortOutcomeC = await shortC;
    expect(shortOutcomeC.kind).toBe("unavailable");

    // A new 60_000 ms caller must still join the active promoted 180_000 ms flight.
    const postRejectJoinerC = runStabilityOracleAnalysisDetailed("BRCA2", "p.Asp2723His", "P51587", "SEQ", "PDB_PROMOTE", "A", 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    resolvePromotedC({
      ok: true,
      json: async () => ({ status: "success", ddG: 4.2, isStabilizing: false, contactsAnalyzed: 41, provenance: "SO" }),
    });

    const [promotedOutcomeC, joinerOutcomeC] = await Promise.all([promotedC, postRejectJoinerC]);
    expect(promotedOutcomeC).toMatchObject({ kind: "value", result: { ddG: 4.2 } });
    expect(joinerOutcomeC).toMatchObject({ kind: "value", result: { ddG: 4.2 } });
  });

  it("guards in-flight writes against mid-flight clearStabilityOracleCache() via clearEpoch", async () => {
    let resolveFirst!: (res: unknown) => void;
    const fetchMock = vi.fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ status: "success", ddG: 2.35, isStabilizing: false, contactsAnalyzed: 18, provenance: "SO2" }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const callerA = runStabilityOracleAnalysisDetailed("LMNA", "p.Arg527His", "P02545", "SEQ", "PDB_EPOCH", "A");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    clearStabilityOracleCache();

    resolveFirst({
      ok: true,
      json: async () => ({ status: "success", ddG: 1.95, isStabilizing: false, contactsAnalyzed: 17, provenance: "SO1" }),
    });

    const outcomeA = await callerA;
    expect(outcomeA).toMatchObject({ kind: "value", result: { ddG: 1.95 } });

    const callerB = await runStabilityOracleAnalysisDetailed("LMNA", "p.Arg527His", "P02545", "SEQ", "PDB_EPOCH", "A");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(callerB).toMatchObject({ kind: "value", result: { ddG: 2.35 } });
  });

  it("fences post-clear retry flights using entry callerEpoch so pre-clear callers never populate the cleared cache", async () => {
    let rejectFirst!: (err: unknown) => void;
    let resolveRetry!: (res: unknown) => void;
    const fetchMock = vi.fn()
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirst = reject;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRetry = resolve;
          })
      )
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ status: "success", ddG: 2.65, isStabilizing: false, contactsAnalyzed: 21, provenance: "SO_POST_CLEAR" }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const leader = runStabilityOracleAnalysisDetailed("LMNA", "p.Arg527His", "P02545", "SEQ", "PDB_RETRY_EPOCH", "A", 60_000);
    const joiner = runStabilityOracleAnalysisDetailed("LMNA", "p.Arg527His", "P02545", "SEQ", "PDB_RETRY_EPOCH", "A", 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    clearStabilityOracleCache();

    rejectFirst(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    const leaderOutcome = await leader;
    expect(leaderOutcome.kind).toBe("error");

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    // A fresh post-clear caller arriving while the pre-clear retry is in flight (or after it resolves)
    // must not see pre-clear results in the cleared cache.
    resolveRetry({
      ok: true,
      json: async () => ({ status: "success", ddG: 1.75, isStabilizing: false, contactsAnalyzed: 14, provenance: "SO_PRE_CLEAR_RETRY" }),
    });

    const joinerOutcome = await joiner;
    expect(joinerOutcome).toMatchObject({ kind: "value", result: { ddG: 1.75 } });

    const postClearOutcome = await runStabilityOracleAnalysisDetailed("LMNA", "p.Arg527His", "P02545", "SEQ", "PDB_RETRY_EPOCH", "A", 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(postClearOutcome).toMatchObject({ kind: "value", result: { ddG: 2.65 } });
  });
});
