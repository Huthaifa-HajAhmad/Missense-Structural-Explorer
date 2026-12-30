import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../infra/http-client.ts", () => ({ fetchWithRetry: vi.fn() }));

import { fetchWithRetry } from "../infra/http-client.ts";
import { clearAllCaches } from "../infra/cache.ts";
import { fetchProtVarFoldx, protvarErrorFields, protvarJobFields } from "./protvar.ts";

const json = (body: unknown, status = 200) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as any;

/** Shape taken from the live endpoint (BRAF P15056/600 and TTN Q8WZ42/20000). */
const row = (over: Record<string, unknown> = {}) => ({
  proteinAcc: "P15056",
  position: 600,
  afId: "F1",
  afPos: 600,
  wildType: "V",
  mutatedType: "E",
  foldxDdg: 2.09408,
  plddt: 49.51,
  numFragments: 1,
  ...over,
});

describe("fetchProtVarFoldx", () => {
  beforeEach(() => {
    clearAllCaches();
    vi.mocked(fetchWithRetry).mockReset();
  });
  afterEach(() => vi.mocked(fetchWithRetry).mockReset());

  it.each([undefined, null, ''])('reports an unverifiable reference residue as a provider error and permits a fresh lookup (%j)', async (wildType) => {
    vi.mocked(fetchWithRetry).mockResolvedValueOnce(json([row({ wildType })])).mockResolvedValueOnce(json([row()]));
    await expect(fetchProtVarFoldx('P15056', 600, 'V', 'E')).rejects.toThrow('reference residue');
    expect(await fetchProtVarFoldx('P15056', 600, 'V', 'E')).toMatchObject({ status: 'found', ddg: 2.09408 });
    expect(fetchWithRetry).toHaveBeenCalledTimes(2);
  });

  it.each([null, {}, "unexpected", 42])(
    "throws on malformed HTTP 200 non-array FoldX payload without caching so the next call retries (%j)",
    async (badBody) => {
      vi.mocked(fetchWithRetry)
        .mockResolvedValueOnce(json(badBody))
        .mockResolvedValueOnce(json([row()]));
      await expect(fetchProtVarFoldx("P15056", 600, "V", "E")).rejects.toThrow(/malformed/i);
      expect(await fetchProtVarFoldx("P15056", 600, "V", "E")).toMatchObject({
        status: "found",
        ddg: 2.09408,
      });
      expect(fetchWithRetry).toHaveBeenCalledTimes(2);
    }
  );

  it("returns the FoldX ΔΔG with the model and the pLDDT it ran at", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValue(json([row({ mutatedType: "K", foldxDdg: 0.27 }), row()]));
    expect(await fetchProtVarFoldx("P15056", 600, "V", "E")).toEqual({
      status: "found",
      ddg: 2.09408,
      plddt: 49.51,
      model: "AF-P15056-F1",
    });
    expect(String(vi.mocked(fetchWithRetry).mock.calls[0][0])).toBe(
      "https://www.ebi.ac.uk/ProtVar/api/prediction/foldx/P15056/600"
    );
  });

  it("refuses to pick between AlphaFold fragment models that disagree", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValue(
      json([
        row({ proteinAcc: "Q8WZ42", position: 20000, afId: "F100", wildType: "G", mutatedType: "A", foldxDdg: 3.21913 }),
        row({ proteinAcc: "Q8WZ42", position: 20000, afId: "F94", wildType: "G", mutatedType: "A", foldxDdg: 2.10623 }),
      ])
    );
    const outcome = await fetchProtVarFoldx("Q8WZ42", 20000, "G", "A");
    expect(outcome.status).toBe("absent");
    expect(outcome.status === "absent" && outcome.reason).toMatch(/fragment models disagree.*F100 \+3\.22.*F94 \+2\.11/);
  });

  it("reports fragments that agree as one value", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValue(
      json([row({ afId: "F1", foldxDdg: 1.5 }), row({ afId: "F2", foldxDdg: 1.52 })])
    );
    expect(await fetchProtVarFoldx("P15056", 600, "V", "E")).toMatchObject({ status: "found", ddg: 1.5 });
  });

  it("gives no value when ProtVar's residue is a different wild type", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValue(json([row({ wildType: "A" })]));
    const outcome = await fetchProtVarFoldx("P15056", 600, "V", "E");
    expect(outcome).toEqual({ status: "absent", reason: "ProtVar's residue 600 is A, not V" });
  });

  it("reports GATA4 Ser159Cys as not covered when the position endpoint returns 404", async () => {
    // Verified from OCI and locally on 2026-10-29; absence must never become a zero ddG.
    vi.mocked(fetchWithRetry).mockResolvedValue(json(null, 404));
    const outcome = await fetchProtVarFoldx("P43694", 159, "S", "C");
    expect(protvarJobFields(outcome)).toMatchObject({
      protvarStatus: "done", protvarVal: null,
      protvarReason: "ProtVar has no FoldX predictions for P43694 position 159"
    });
  });

  it("treats 404 as an answer and anything else as an outage", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValue(json({}, 404));
    expect((await fetchProtVarFoldx("P00000", 5, "A", "G")).status).toBe("absent");
    vi.mocked(fetchWithRetry).mockResolvedValue(json({}, 503));
    await expect(fetchProtVarFoldx("P00001", 5, "A", "G")).rejects.toThrow("HTTP 503");
  });

  it("reads the canonical accession of an isoform id, and caches the answer", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValue(json([row()]));
    await fetchProtVarFoldx("p15056-1", 600, "v", "e");
    await fetchProtVarFoldx("P15056", 600, "V", "E");
    expect(fetchWithRetry).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(fetchWithRetry).mock.calls[0][0])).toContain("/foldx/P15056/600");
  });

  it("reuses one position-wide FoldX fetch across substitutions and caches 404 positions", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValueOnce(
      json([row({ mutatedType: "E", foldxDdg: 2.09408 }), row({ mutatedType: "K", foldxDdg: 0.27 })])
    );
    expect(await fetchProtVarFoldx("P15056", 600, "V", "E")).toMatchObject({ status: "found", ddg: 2.09408 });
    expect(await fetchProtVarFoldx("P15056", 600, "V", "K")).toMatchObject({ status: "found", ddg: 0.27 });
    expect(await fetchProtVarFoldx("P15056", 600, "V", "D")).toEqual({
      status: "absent",
      reason: "ProtVar has no FoldX prediction for V600D",
    });
    expect(fetchWithRetry).toHaveBeenCalledTimes(1);

    vi.mocked(fetchWithRetry).mockResolvedValueOnce(json(null, 404));
    expect((await fetchProtVarFoldx("P43694", 159, "S", "C")).status).toBe("absent");
    expect((await fetchProtVarFoldx("P43694", 159, "S", "A")).status).toBe("absent");
    expect(fetchWithRetry).toHaveBeenCalledTimes(2);
  });

  it("does not cache a malformed position payload with blank wildType even when querying an absent substitution first", async () => {
    vi.mocked(fetchWithRetry)
      .mockResolvedValueOnce(json([row({ mutatedType: "E", wildType: "" })]))
      .mockResolvedValueOnce(json([row({ mutatedType: "E", wildType: "" })]));
    expect(await fetchProtVarFoldx("P15056", 600, "V", "A")).toEqual({
      status: "absent",
      reason: "ProtVar has no FoldX prediction for V600A",
    });
    await expect(fetchProtVarFoldx("P15056", 600, "V", "E")).rejects.toThrow("reference residue");
    expect(fetchWithRetry).toHaveBeenCalledTimes(2);
  });

  it("coalesces concurrent FoldX lookups for the same position and keeps upstream alive if one of two callers aborts", async () => {
    let release!: (value: Response) => void;
    let upstreamSignal: AbortSignal | undefined;
    vi.mocked(fetchWithRetry).mockImplementation((_url, init) => {
      upstreamSignal = init?.signal as AbortSignal | undefined;
      return new Promise((resolve) => {
        release = resolve;
      });
    });

    const abortA = new AbortController();
    const callerA = fetchProtVarFoldx("P15056", 600, "V", "E", abortA.signal);
    const callerB = fetchProtVarFoldx("P15056", 600, "V", "K");

    await vi.waitFor(() => expect(fetchWithRetry).toHaveBeenCalledTimes(1));
    abortA.abort();
    await expect(callerA).rejects.toMatchObject({ name: "AbortError" });
    expect(upstreamSignal?.aborted).toBe(false);

    release(json([row({ mutatedType: "E", foldxDdg: 2.09408 }), row({ mutatedType: "K", foldxDdg: 0.27 })]));
    expect(await callerB).toMatchObject({ status: "found", ddg: 0.27 });
    expect(fetchWithRetry).toHaveBeenCalledTimes(1);
  });

  it("aborts the upstream FoldX request when the sole caller aborts", async () => {
    let upstreamSignal: AbortSignal | undefined;
    vi.mocked(fetchWithRetry).mockImplementation((_url, init) => {
      upstreamSignal = init?.signal as AbortSignal | undefined;
      return new Promise((_resolve, reject) => {
        upstreamSignal?.addEventListener(
          "abort",
          () => reject(upstreamSignal?.reason ?? new DOMException("Aborted", "AbortError")),
          { once: true }
        );
      });
    });

    const soleAbort = new AbortController();
    const caller = fetchProtVarFoldx("P04637", 175, "R", "H", soleAbort.signal);
    await vi.waitFor(() => expect(fetchWithRetry).toHaveBeenCalledTimes(1));
    soleAbort.abort();
    await expect(caller).rejects.toMatchObject({ name: "AbortError" });
    expect(upstreamSignal?.aborted).toBe(true);
  });

  it("maps outcomes onto the run's job fields", () => {
    expect(protvarJobFields({ status: "found", ddg: 2.1, plddt: 49.5, model: "AF-P15056-F1" })).toEqual({
      protvarStatus: "done", protvarVal: 2.1, protvarPlddt: 49.5, protvarModel: "AF-P15056-F1", protvarReason: null, protvarError: null,
    });
    expect(protvarJobFields({ status: "absent", reason: "none" })).toMatchObject({ protvarStatus: "done", protvarVal: null, protvarReason: "none" });
    expect(protvarErrorFields(new Error("down"))).toMatchObject({ protvarStatus: "error", protvarError: "down" });
  });
});
