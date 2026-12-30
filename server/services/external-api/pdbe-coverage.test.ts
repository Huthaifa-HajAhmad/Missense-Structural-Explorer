import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearResidueCoverageCache,
  dropResidueCoverageCache,
  fetchResidueCoverage,
  parseUnipdbCoverage,
  unmodelledStretches,
} from "./pdbe-coverage.ts";
import { entriesModelling } from "../../../src/shared/residueCoverage.ts";

// PDBe unipdb/P45844, read 2026-11-26: the observed ranges of two of ABCG1's five entries (best chain).
const ABCG1_UNIPDB = {
  P45844: {
    length: 678,
    data: [
      {
        accession: "7oz1",
        residues: [
          { startIndex: 1, endIndex: 73, observed: "N" },
          { startIndex: 74, endIndex: 88, observed: "Y" },
          { startIndex: 89, endIndex: 95, observed: "N" },
          { startIndex: 96, endIndex: 345, observed: "Y" },
          { startIndex: 346, endIndex: 374, observed: "N" },
          { startIndex: 387, endIndex: 397, observed: "N" },
          { startIndex: 398, endIndex: 676, observed: "Y" },
          { startIndex: 677, endIndex: 678, observed: "N" },
          // A mutation row carries no `observed` flag and is not a range of coordinates.
          { startIndex: 242, endIndex: 242, mutation: true },
        ],
      },
      {
        accession: "7FDV",
        residues: [
          { startIndex: 72, endIndex: 87, observed: "Y" },
          { startIndex: 96, endIndex: 333, observed: "Y" },
          { startIndex: 334, endIndex: 400, observed: "N" },
          { startIndex: 401, endIndex: 675, observed: "Y" },
        ],
      },
    ],
  },
};

describe("PDBe residue coverage (doc/INTERFACES_PPI_AUDIT_2026-11-26.md, C1)", () => {
  const coverage = parseUnipdbCoverage(ABCG1_UNIPDB, "P45844");

  it("reads observed ranges per entry, lower-case ids, ignoring unobserved and mutation rows", () => {
    expect(coverage.length).toBe(678);
    expect(coverage.entries.get("7oz1")).toEqual([[74, 88], [96, 345], [398, 676]]);
    expect(coverage.entries.get("7fdv")).toEqual([[72, 87], [96, 333], [401, 675]]);
  });

  it("finds no entry that models Gly358, and both model Leu300", () => {
    expect(entriesModelling(coverage.entries, ["7oz1", "7fdv"], 358)).toEqual([]);
    expect(entriesModelling(coverage.entries, ["7oz1", "7fdv"], 300)).toEqual(["7oz1", "7fdv"]);
  });

  it("keeps an entry PDBe did not list: no data is not 'not modelled'", () => {
    expect(entriesModelling(coverage.entries, ["7oz1", "9xyz"], 358)).toEqual(["9xyz"]);
  });

  it("returns the stretches no entry of the pair models, the union of their gaps", () => {
    expect(unmodelledStretches(coverage, ["7oz1", "7fdv"])).toEqual([
      { start: 1, end: 71 },
      { start: 89, end: 95 },
      { start: 346, end: 397 },
      { start: 677, end: 678 },
    ]);
    expect(unmodelledStretches(coverage, ["9xyz"])).toEqual([]);
  });
});

// PDBe unipdb/P45844, read live 2026-11-26: the observed ranges of all five ABCG1 entries (unobserved rows only
// where the entry lists them). The synthetic two-entry payload above gives 346–397; this is the captured one.
const ABCG1_CAPTURED = (rows: Array<[string, Array<[number, number, "Y" | "N"]>]>) => ({
  P45844: { length: 678, data: rows.map(([accession, r]) => ({ accession, residues: r.map(([startIndex, endIndex, observed]) => ({ startIndex, endIndex, observed })) })) },
});

describe("PDBe residue coverage on the captured ABCG1 payload", () => {
  const coverage = parseUnipdbCoverage(ABCG1_CAPTURED([
    ["7r8d", [[1, 71, "N"], [72, 86, "Y"], [87, 99, "N"], [100, 347, "Y"], [348, 374, "N"], [387, 396, "N"], [397, 678, "Y"]]],
    ["7r8c", [[1, 71, "N"], [72, 86, "Y"], [87, 99, "N"], [100, 347, "Y"], [348, 374, "N"], [387, 396, "N"], [397, 678, "Y"]]],
    ["7fdv", [[1, 71, "N"], [72, 87, "Y"], [88, 95, "N"], [96, 333, "Y"], [334, 400, "N"], [401, 675, "Y"], [676, 678, "N"]]],
    ["7r8e", [[1, 71, "N"], [72, 88, "Y"], [89, 97, "N"], [98, 347, "Y"], [348, 374, "N"], [387, 397, "N"], [398, 678, "Y"]]],
    ["7oz1", [[1, 73, "N"], [74, 88, "Y"], [89, 95, "N"], [96, 345, "Y"], [346, 374, "N"], [387, 397, "N"], [398, 676, "Y"], [677, 678, "N"]]],
  ]), "P45844");
  const entries = ["7r8d", "7r8c", "7fdv", "7r8e", "7oz1"];

  it("finds that none of the five entries models Gly358, and that the stretch no entry resolves is 348–396", () => {
    expect(entriesModelling(coverage.entries, entries, 358)).toEqual([]);
    expect(unmodelledStretches(coverage, entries).find(g => g.start <= 358 && 358 <= g.end)).toEqual({ start: 348, end: 396 });
  });
});

function coverageRes(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as any;
}

function waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("This operation was aborted", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("This operation was aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      err => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

describe("fetchResidueCoverage single-flight and cache hygiene", () => {
  beforeEach(() => {
    clearResidueCoverageCache();
    vi.restoreAllMocks();
  });

  it("coalesces concurrent case-variants into one uppercase request and serves warm cache", async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_u: any, init: any) => {
      await waitWithSignal(gate, init?.signal);
      return coverageRes(ABCG1_UNIPDB);
    });

    const p1 = fetchResidueCoverage("p45844");
    const p2 = fetchResidueCoverage(" P45844 ");
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    release();

    const [a, b] = await Promise.all([p1, p2]);
    expect(a?.length).toBe(678);
    expect(b?.length).toBe(678);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0][0])).toBe("https://www.ebi.ac.uk/pdbe/graph-api/uniprot/unipdb/P45844");

    const warmLower = await fetchResidueCoverage("p45844");
    const warmUpper = await fetchResidueCoverage("P45844");
    expect(warmLower?.length).toBe(678);
    expect(warmUpper?.length).toBe(678);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const aborted = new AbortController();
    aborted.abort();
    await expect(fetchResidueCoverage("P45844", aborted.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("isolates one caller's abort from another caller sharing the same flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_u: any, init: any) => {
      await waitWithSignal(gate, init?.signal);
      return coverageRes(ABCG1_UNIPDB);
    });

    const ctrl1 = new AbortController();
    const p1 = fetchResidueCoverage("p45844", ctrl1.signal);
    const p2 = fetchResidueCoverage("P45844");
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));

    ctrl1.abort();
    await expect(p1).rejects.toMatchObject({ name: "AbortError" });

    release();
    const res2 = await p2;
    expect(res2?.length).toBe(678);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const warm = await fetchResidueCoverage("p45844");
    expect(warm?.length).toBe(678);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("prevents a stale pre-drop flight from writing into the cache", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(r => { releaseFirst = r; });
    let callCount = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_u: any, init: any) => {
      callCount += 1;
      if (callCount === 1) await waitWithSignal(firstGate, init?.signal);
      return coverageRes(ABCG1_UNIPDB);
    });

    const stale = fetchResidueCoverage("P45844");
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));

    dropResidueCoverageCache(" p45844 ");
    releaseFirst();

    const firstResult = await stale;
    expect(firstResult?.length).toBe(678);

    const afterDrop = await fetchResidueCoverage("P45844");
    expect(afterDrop?.length).toBe(678);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("only invalidates the dropped accession's in-flight cache write, not unrelated accessions", async () => {
    let releaseA!: () => void;
    let releaseB!: () => void;
    const gateA = new Promise<void>(r => { releaseA = r; });
    const gateB = new Promise<void>(r => { releaseB = r; });
    const counts = { P45844: 0, P04637: 0 };
    const otherPayload = {
      P04637: {
        length: 393,
        data: [{ accession: "1tup", residues: [{ startIndex: 94, endIndex: 292, observed: "Y" }] }],
      },
    };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url: any, init: any) => {
      const u = String(url);
      if (u.endsWith("/P45844")) {
        counts.P45844 += 1;
        if (counts.P45844 === 1) await waitWithSignal(gateA, init?.signal);
        return coverageRes(ABCG1_UNIPDB);
      }
      counts.P04637 += 1;
      if (counts.P04637 === 1) await waitWithSignal(gateB, init?.signal);
      return coverageRes(otherPayload);
    });

    const flightA = fetchResidueCoverage("P45844");
    const flightB = fetchResidueCoverage("P04637");
    await vi.waitFor(() => {
      expect(counts.P45844).toBe(1);
      expect(counts.P04637).toBe(1);
    });

    dropResidueCoverageCache(" p45844 ");
    releaseA();
    releaseB();

    const [resA, resB] = await Promise.all([flightA, flightB]);
    expect(resA?.length).toBe(678);
    expect(resB?.length).toBe(393);

    const nextB = await fetchResidueCoverage("P04637");
    expect(nextB?.length).toBe(393);
    expect(counts.P04637).toBe(1);

    const nextA = await fetchResidueCoverage("P45844");
    expect(nextA?.length).toBe(678);
    expect(counts.P45844).toBe(2);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });
});
