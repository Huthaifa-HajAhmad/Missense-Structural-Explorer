import { describe, expect, it, vi } from "vitest";
import { AlphaFoldModelUnavailableError, buildStructureRequestBody, createStructureApi, parseProvenanceFromHeaders } from "./structureApi";
import { SEQUENCE_LOOKUP_BUDGET_MS, HOMOLOG_DISCOVERY_BUDGET_MS } from "../shared/structureLookupBudgets";

it("lets sequence and homolog requests outlast their server work", async () => {
  const fetchWithAuth = vi.fn()
    .mockResolvedValueOnce(Response.json({ sequence: "MPEPTIDE" }))
    .mockResolvedValueOnce(Response.json({ homologs: [] }));
  const api = createStructureApi(fetchWithAuth);
  const signal = new AbortController().signal;
  expect(await api.getSequence("Q9H8M5", signal)).toBe("MPEPTIDE");
  expect(await api.getHomologs("Q9H8M5", 357, signal)).toEqual([]);
  expect(fetchWithAuth.mock.calls[0][1].timeout).toBeGreaterThan(SEQUENCE_LOOKUP_BUDGET_MS);
  expect(fetchWithAuth.mock.calls[1][1].timeout).toBeGreaterThan(SEQUENCE_LOOKUP_BUDGET_MS + HOMOLOG_DISCOVERY_BUDGET_MS);
  expect(fetchWithAuth.mock.calls[1]).toEqual(["/api/v1/homologs/Q9H8M5?pos=357", expect.objectContaining({ signal })]);
});

/**
 * The viewer's disclosure travels in response headers. The server side is pinned by
 * `server/routes/structure.test.ts`; this is the client half of the round-trip, including the
 * malformed-header policy (degrade to no note, never fail the structure).
 */

const response = (headers: Record<string, string>) => new Response("", { status: 200, headers });

describe("parseProvenanceFromHeaders", () => {
  it("reads the AlphaFold version and the disclosed sequence differences", () => {
    const provenance = parseProvenanceFromHeaders(
      response({
        "X-Template-Source": "experimental",
        "X-Template-PdbId": "1R3S",
        "X-Template-ChainId": "A",
        "X-Template-Resolution": "1.65",
        "X-Template-AfdbVersion": "v6",
        "X-Template-Sequence-Differences": encodeURIComponent(JSON.stringify(["D86G (engineered mutation)"])),
      })
    );

    expect(provenance).toMatchObject({
      source: "experimental",
      pdbId: "1R3S",
      chainId: "A",
      resolution: 1.65,
      afdbVersion: "v6",
      sequenceDifferences: ["D86G (engineered mutation)"],
    });
  });

  it("keeps a valid structure when the differences header is malformed or empty", () => {
    for (const header of ["%7Bnot-json", encodeURIComponent(JSON.stringify([])), encodeURIComponent(JSON.stringify([1, 2]))]) {
      const provenance = parseProvenanceFromHeaders(
        response({ "X-Template-Source": "experimental", "X-Template-PdbId": "1R3S", "X-Template-Sequence-Differences": header })
      );
      expect(provenance.source).toBe("experimental");
      expect(provenance.pdbId).toBe("1R3S");
      expect(provenance.sequenceDifferences).toBeUndefined();
    }
  });

  it("omits the fields an older server does not send", () => {
    const provenance = parseProvenanceFromHeaders(response({ "X-Template-Source": "alphafold" }));
    expect(provenance.source).toBe("alphafold");
    expect(provenance.afdbVersion).toBeUndefined();
    expect(provenance.sequenceDifferences).toBeUndefined();
  });
});

function atomLine(serial: number, resSeq: number, extra = ""): string {
  return `ATOM  ${String(serial).padStart(5, " ")}  CA  ALA A${String(resSeq).padStart(4, " ")}       1.000   1.000   1.000  1.00 90.00           C\n${extra}`;
}

function makeRef(index: number): string {
  return `sref1_${String(index).padStart(32, "0")}`;
}

function pdbResponse(
  pdbText: string,
  headers: Record<string, string> = {},
  status = 200
): Response {
  return new Response(pdbText, {
    status,
    headers: { "Content-Type": "text/plain", "X-Template-Source": "alphafold", ...headers },
  });
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function getFetchAlphaFoldCached(): Promise<
  (
    fetchWithAuth: ReturnType<typeof vi.fn>,
    uniprotId: string,
    options?: { signal?: AbortSignal; bypassCache?: boolean; caller?: "api" | "molstar" }
  ) => Promise<{ pdbText: string; provenance: Record<string, unknown>; structureRef?: string; afdbVersion?: string }>
> {
  const mod = (await import("./structureApi")) as Record<string, unknown>;
  expect(typeof mod.fetchAlphaFoldStructureCached).toBe("function");
  return mod.fetchAlphaFoldStructureCached as never;
}

describe("AlphaFold cache and abort-isolated single-flight", () => {
  it("coalesces concurrent case-varied requests, serves LRU hits, and re-registers structureRef", async () => {
    const p00439Text = atomLine(1, 1);
    const p00439Ref = makeRef(1);
    const gate = deferred<Response>();

    const fetchWithAuth = vi.fn((url: string, _init?: RequestInit & { timeout?: number }) => {
      if (url === "/api/v1/alphafold-pdb/P00439") return gate.promise;
      const match = /P0000(\d)$/.exec(url);
      if (match) {
        const idx = Number(match[1]);
        return Promise.resolve(
          pdbResponse(atomLine(idx + 1, idx + 1), {
            "X-Template-StructureRef": makeRef(idx + 10),
          })
        );
      }
      return Promise.resolve(pdbResponse("", {}, 404));
    });

    const api = createStructureApi(fetchWithAuth);
    const p1 = api.getAlphaFoldPdbWithProvenance(" p00439 ");
    const p2 = api.getAlphaFoldPdbWithProvenance("P00439");

    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    expect(fetchWithAuth.mock.calls[0][0]).toBe("/api/v1/alphafold-pdb/P00439");
    expect(fetchWithAuth.mock.calls[0][1]).toEqual(
      expect.objectContaining({ timeout: 35000, signal: expect.any(AbortSignal) })
    );

    gate.resolve(
      pdbResponse(p00439Text, {
        "X-Template-AfdbVersion": "v6",
        "X-Template-StructureRef": p00439Ref,
      })
    );
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.pdbText).toBe(p00439Text);
    expect(r2.pdbText).toBe(p00439Text);
    expect(r1.structureRef).toBe(p00439Ref);
    expect(r2.structureRef).toBe(p00439Ref);

    // Subsequent call hits LRU without another fetch.
    expect(await api.getAlphaFoldPdb("p00439")).toBe(p00439Text);
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);

    // Fetch 6 more distinct structures to evict P00439 from the 6-entry structureRefRegistry
    // while keeping P00439 inside the 16-entry AlphaFold LRU.
    for (let i = 1; i <= 6; i++) {
      await api.getAlphaFoldPdbWithProvenance(`P0000${i}`);
    }
    expect(buildStructureRequestBody({ pdbText: p00439Text }).body).toHaveProperty("pdbText");

    // Cache hit for P00439 must re-register structureRef without re-fetching.
    const countBeforeHit = fetchWithAuth.mock.calls.length;
    await api.getAlphaFoldPdbWithProvenance("P00439");
    expect(fetchWithAuth).toHaveBeenCalledTimes(countBeforeHit);
    expect(buildStructureRequestBody({ pdbText: p00439Text }).body).toEqual({
      structureRef: p00439Ref,
    });
  });

  it("isolates buckets across distinct injected vi.fn() clients", async () => {
    const fetchA = vi.fn().mockResolvedValue(pdbResponse(atomLine(1, 10)));
    const fetchB = vi.fn().mockResolvedValue(pdbResponse(atomLine(2, 20)));
    const apiA = createStructureApi(fetchA);
    const apiB = createStructureApi(fetchB);

    const a = await apiA.getAlphaFoldPdbWithProvenance("P00439");
    const b = await apiB.getAlphaFoldPdbWithProvenance("P00439");

    expect(a.pdbText).toBe(atomLine(1, 10));
    expect(b.pdbText).toBe(atomLine(2, 20));
    expect(fetchA).toHaveBeenCalledTimes(1);
    expect(fetchB).toHaveBeenCalledTimes(1);
  });

  it("rejects pre-aborted signals immediately without invoking fetchWithAuth", async () => {
    const fetchWithAuth = vi.fn().mockResolvedValue(pdbResponse(atomLine(1, 1)));
    const api = createStructureApi(fetchWithAuth);
    const controller = new AbortController();
    controller.abort();

    await expect(api.getAlphaFoldPdbWithProvenance("P00439", controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it("isolates one caller's abort from other waiters and aborts the flight when all waiters abort", async () => {
    const gate = deferred<Response>();
    let capturedSignal: AbortSignal | undefined;
    const fetchWithAuth = vi.fn((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return gate.promise;
    });
    const api = createStructureApi(fetchWithAuth);

    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = api.getAlphaFoldPdbWithProvenance("P11111", c1.signal);
    const p2 = api.getAlphaFoldPdbWithProvenance("P11111", c2.signal);

    c1.abort();
    await expect(p1).rejects.toMatchObject({ name: "AbortError" });
    expect(capturedSignal?.aborted).toBe(false);

    gate.resolve(pdbResponse(atomLine(1, 11)));
    expect((await p2).pdbText).toBe(atomLine(1, 11));
    expect((await api.getAlphaFoldPdbWithProvenance("P11111")).pdbText).toBe(atomLine(1, 11));
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);

    // Sole waiter abort cancels underlying flight signal and allows retry.
    let soleSignal: AbortSignal | undefined;
    const soleGate = deferred<Response>();
    const soleFetch = vi
      .fn()
      .mockImplementationOnce((_url: string, init?: RequestInit) => {
        soleSignal = init?.signal ?? undefined;
        return soleGate.promise;
      })
      .mockResolvedValueOnce(pdbResponse(atomLine(2, 22)));
    const soleApi = createStructureApi(soleFetch);
    const soleController = new AbortController();
    const solePromise = soleApi.getAlphaFoldPdbWithProvenance("P22222", soleController.signal);
    soleController.abort();
    await expect(solePromise).rejects.toMatchObject({ name: "AbortError" });
    expect(soleSignal?.aborted).toBe(true);
    soleGate.reject(new DOMException("Aborted", "AbortError"));

    expect((await soleApi.getAlphaFoldPdbWithProvenance("P22222")).pdbText).toBe(atomLine(2, 22));
    expect(soleFetch).toHaveBeenCalledTimes(2);
  });

  it("evicts least-recently-used entries past 16 entries and refreshes recency on hit", async () => {
    const counts = new Map<string, number>();
    const fetchWithAuth = vi.fn((url: string) => {
      counts.set(url, (counts.get(url) ?? 0) + 1);
      const id = url.split("/").pop()!;
      return Promise.resolve(pdbResponse(atomLine(1, counts.get(url)!, `REMARK ${id}\n`)));
    });
    const api = createStructureApi(fetchWithAuth);

    for (let i = 1; i <= 16; i++) {
      await api.getAlphaFoldPdbWithProvenance(`Q${String(i).padStart(5, "0")}`);
    }
    // Touch Q00001 so Q00002 becomes LRU.
    await api.getAlphaFoldPdbWithProvenance("Q00001");
    await api.getAlphaFoldPdbWithProvenance("Q00017");

    await api.getAlphaFoldPdbWithProvenance("Q00001");
    expect(counts.get("/api/v1/alphafold-pdb/Q00001")).toBe(1);

    await api.getAlphaFoldPdbWithProvenance("Q00002");
    expect(counts.get("/api/v1/alphafold-pdb/Q00002")).toBe(2);
  });

  it("accounts exact UTF-8 byte length and bypasses caching entries over 16 MiB without evicting", async () => {
    const emDash = "\u2014"; // 3 UTF-8 bytes per UTF-16 code unit
    const nineMbUtf8 = atomLine(1, 1, `REMARK ${emDash.repeat(3_100_000)}`);
    const nineMbUtf8Second = atomLine(2, 2, `REMARK ${emDash.repeat(3_100_000)}`);
    const over16MbUtf8 = atomLine(3, 3, `REMARK ${emDash.repeat(5_700_000)}`);
    const small = atomLine(4, 4);

    // Sanity check: JS length sum is well under 16M UTF-16 units, while UTF-8 byte sum exceeds 16 MiB.
    expect(nineMbUtf8.length + nineMbUtf8Second.length).toBeLessThan(16 * 1024 * 1024);

    const calls = new Map<string, number>();
    const payloads: Record<string, string> = {
      "/api/v1/alphafold-pdb/U00001": nineMbUtf8,
      "/api/v1/alphafold-pdb/U00002": nineMbUtf8Second,
      "/api/v1/alphafold-pdb/U00003": over16MbUtf8,
      "/api/v1/alphafold-pdb/U00004": small,
    };
    const fetchWithAuth = vi.fn((url: string) => {
      calls.set(url, (calls.get(url) ?? 0) + 1);
      return Promise.resolve(pdbResponse(payloads[url]));
    });
    const api = createStructureApi(fetchWithAuth);

    await api.getAlphaFoldPdbWithProvenance("U00001");
    await api.getAlphaFoldPdbWithProvenance("U00002");
    // U00002 must have evicted U00001 by UTF-8 byte budget (~18.6 MB > 16 MiB).
    await api.getAlphaFoldPdbWithProvenance("U00001");
    expect(calls.get("/api/v1/alphafold-pdb/U00001")).toBe(2);

    // Fresh client: >16 MiB single entry is returned without caching and without evicting small entry.
    const singleCalls = new Map<string, number>();
    const singleFetch = vi.fn((url: string) => {
      singleCalls.set(url, (singleCalls.get(url) ?? 0) + 1);
      return Promise.resolve(pdbResponse(payloads[url]));
    });
    const singleApi = createStructureApi(singleFetch);
    await singleApi.getAlphaFoldPdbWithProvenance("U00004");
    expect((await singleApi.getAlphaFoldPdbWithProvenance("U00003")).pdbText.length).toBe(over16MbUtf8.length);
    await singleApi.getAlphaFoldPdbWithProvenance("U00004");
    await singleApi.getAlphaFoldPdbWithProvenance("U00003");
    expect(singleCalls.get("/api/v1/alphafold-pdb/U00004")).toBe(1);
    expect(singleCalls.get("/api/v1/alphafold-pdb/U00003")).toBe(2);
  });

  it("never caches 404/500/coordinate-less responses and preserves api vs molstar error contracts", async () => {
    const fetchCached = await getFetchAlphaFoldCached();
    const fetch404 = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify({ error: { message: "Too long for AlphaFold DB" } }), {
            status: 404,
            headers: {
              "Content-Type": "application/json",
              "X-Alphafold-Absence": "beyond-length-limit",
            },
          })
        )
      );
    const api404 = createStructureApi(fetch404);
    await expect(api404.getAlphaFoldPdbWithProvenance("P98161")).rejects.toBeInstanceOf(
      AlphaFoldModelUnavailableError
    );
    await expect(fetchCached(fetch404, "P98161", { caller: "molstar" })).rejects.toThrow(
      "AlphaFold DB has no model for P98161."
    );
    expect(fetch404).toHaveBeenCalledTimes(2);

    const fetch500 = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(new Response("boom", { status: 500, headers: { "Content-Type": "text/plain" } }))
      );
    const api500 = createStructureApi(fetch500);
    await expect(api500.getAlphaFoldPdbWithProvenance("P50000")).rejects.toThrow(/boom/);
    await expect(fetchCached(fetch500, "P50000", { caller: "molstar" })).rejects.toThrow(
      "Could not load the AlphaFold model (HTTP 500)."
    );
    expect(fetch500).toHaveBeenCalledTimes(2);

    const fetchEmpty = vi
      .fn()
      .mockImplementation(() => Promise.resolve(pdbResponse("HEADER ONLY\n")));
    const apiEmpty = createStructureApi(fetchEmpty);
    const apiResult = await apiEmpty.getAlphaFoldPdbWithProvenance("PEMPTY");
    expect(apiResult.pdbText).toBe("HEADER ONLY\n");
    await expect(fetchCached(fetchEmpty, "PEMPTY", { caller: "molstar" })).rejects.toThrow(
      "The structure file contained no atomic coordinates."
    );
    expect(fetchEmpty).toHaveBeenCalledTimes(2);
  });
});
