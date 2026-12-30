import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../infra/http-client.ts", () => ({ fetchWithRetry: vi.fn() }));

import { fetchWithRetry } from "../infra/http-client.ts";
import {
  clearIdentifierIntakeCache,
  currentEnsemblTranscriptNotation,
  resolveIdentifierIntake,
} from "./identifier-intake.ts";

const json = (body: unknown, status = 200) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as any;

/** Shapes taken from live responses (Ensembl Variation, ClinVar esummary, Ensembl lookup). */
const ensemblVariation = (allele_string: string, strand = 1) => ({
  name: "rs113488022",
  mappings: [
    {
      coord_system: "chromosome",
      assembly_name: "GRCh38",
      seq_region_name: "7",
      start: 140753336,
      end: 140753336,
      strand,
      allele_string,
    },
    // Patch/alt-haplotype placements are not chromosome coordinates the pipeline can use.
    { coord_system: "chromosome", assembly_name: "GRCh38", seq_region_name: "HG2_PATCH", start: 1, end: 1, strand: 1, allele_string: "A/T" },
  ],
});

const clinvarSummary = (spdis: string[]) => ({
  result: {
    uids: ["13961"],
    "13961": { variation_set: spdis.map((canonical_spdi) => ({ canonical_spdi })) },
  },
});

const nae1Lookup = {
  display_name: "NAE1",
  biotype: "protein_coding",
  canonical_transcript: "ENST00000290810.8",
};

describe("resolveIdentifierIntake", () => {
  beforeEach(() => {
    clearIdentifierIntakeCache();
    vi.mocked(fetchWithRetry).mockReset();
  });

  it('explains a mixed ClinVar record without claiming it contains only one variant', async () => {
    vi.mocked(fetchWithRetry).mockResolvedValue(json(clinvarSummary(['NC_000007.14:140753335:A:T', 'NC_000007.14:140753335:AC:A'])));
    const outcome = await resolveIdentifierIntake('VCV000013961');
    expect(outcome).toMatchObject({ status: 'refused', code: 'AMBIGUOUS_IDENTIFIER', httpStatus: 422, candidates: ['7-140753336-A-T'] });
    if (outcome.status !== 'refused') throw new Error('Expected a refusal');
    expect(outcome.message).toContain('both single-nucleotide and non-single-nucleotide');
    expect(outcome.message).toContain('exact genomic coordinate');
    expect(outcome.message).not.toContain('1 different variants');
    // Mixed responses are not cached as though they were a unique SNV.
    expect((await resolveIdentifierIntake('VCV000013961')).status).toBe('refused');
    expect(fetchWithRetry).toHaveBeenCalledTimes(2);
  });

  it("refuses a multi-allelic rsID and lists every allele instead of picking one", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValue(json(ensemblVariation("A/C/G/T")));
    const outcome = await resolveIdentifierIntake("rs113488022");
    expect(outcome).toMatchObject({ status: "refused", code: "AMBIGUOUS_IDENTIFIER", httpStatus: 422 });
    expect(outcome.status === "refused" && outcome.candidates).toEqual([
      "7-140753336-A-C",
      "7-140753336-A-G",
      "7-140753336-A-T",
    ]);
  });

  it("rewrites a single-allele rsID to its GRCh38 coordinate and says so", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValue(json(ensemblVariation("A/T")));
    const outcome = await resolveIdentifierIntake("RS113488022");
    expect(outcome).toMatchObject({
      status: "rewritten",
      notation: "7-140753336-A-T",
      resolution: { method: "dbsnp-rsid", submitted: "RS113488022", resolvedNotation: "7-140753336-A-T" },
    });
  });

  it("writes reverse-strand alleles on the forward strand", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValue(json(ensemblVariation("T/A", -1)));
    const outcome = await resolveIdentifierIntake("rs113488022");
    expect(outcome).toMatchObject({ status: "rewritten", notation: "7-140753336-A-T" });
  });

  it("answers 404 for an unknown rsID rather than an outage", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValue(json({ error: "not found" }, 400));
    const outcome = await resolveIdentifierIntake("rs1");
    expect(outcome).toMatchObject({ status: "refused", code: "IDENTIFIER_NOT_FOUND", httpStatus: 404 });
  });

  it("reports an unreachable identifier service as an upstream failure, not as 'not found'", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValue(json({}, 503));
    await expect(resolveIdentifierIntake("rs113488022")).rejects.toMatchObject({
      name: "CoordinateResolutionError",
      kind: "upstream_unavailable",
    });
  });

  it("converts a ClinVar canonical SPDI (0-based) to a 1-based coordinate", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValue(json(clinvarSummary(["NC_000007.14:140753335:A:T"])));
    const outcome = await resolveIdentifierIntake("VCV000013961");
    expect(outcome).toMatchObject({ status: "rewritten", notation: "7-140753336-A-T" });
    expect(vi.mocked(fetchWithRetry).mock.calls[0][0]).toContain("id=13961");
  });

  it("refuses a ClinVar record that is not a single-nucleotide variant", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValue(json(clinvarSummary(["NC_000007.14:140753335:AC:A"])));
    const outcome = await resolveIdentifierIntake("VCV000013961");
    expect(outcome).toMatchObject({ status: "refused", code: "NON_MISSENSE_VARIANT" });
  });

  it("pins a gene-qualified cDNA to the gene's canonical (MANE Select) transcript before any provider sees it", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValue(json(nae1Lookup));
    const outcome = await resolveIdentifierIntake("NAE1:c.347A>G");
    expect(outcome).toMatchObject({
      status: "rewritten",
      notation: "ENST00000290810.8:c.347A>G",
      resolution: { method: "gene-canonical-transcript" },
    });
    // The light lookup, not the expanded transcript list that timed out under load.
    expect(String(vi.mocked(fetchWithRetry).mock.calls[0][0])).not.toContain("expand=1");
  });

  it.each(["HLA-A", "NKX2-1"])("pins hyphenated gene symbols too (%s)", async (gene) => {
    vi.mocked(fetchWithRetry).mockResolvedValue(json({ biotype: "protein_coding", canonical_transcript: "ENST00000376809.10" }));
    const outcome = await resolveIdentifierIntake(`${gene}:c.123A>G`);
    expect(outcome).toMatchObject({ status: "rewritten", notation: "ENST00000376809.10:c.123A>G" });
  });

  it("refuses a non-coding or unknown gene instead of letting VEP spread the c. across transcripts", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValue(json({ display_name: "FAKE1", biotype: "lncRNA", canonical_transcript: "ENST1.1" }));
    expect(await resolveIdentifierIntake("FAKE1:c.10A>G")).toMatchObject({ status: "refused", code: "IDENTIFIER_NOT_FOUND" });
    vi.mocked(fetchWithRetry).mockResolvedValue(json({ error: "not found" }, 400));
    expect(await resolveIdentifierIntake("NOPE1:c.10A>G")).toMatchObject({ status: "refused", code: "IDENTIFIER_NOT_FOUND" });
  });

  it("tells a known indel rsID apart from an unknown one", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValue(
      json({ mappings: [{ coord_system: "chromosome", assembly_name: "GRCh38", seq_region_name: "17", start: 43057062, end: 43057063, strand: 1, allele_string: "-/G" }] })
    );
    expect(await resolveIdentifierIntake("rs80357906")).toMatchObject({ status: "refused", code: "NON_MISSENSE_VARIANT" });
  });

  it.each([
    "NM_004333.6:c.1799T>A",
    "ENST00000288602.11:c.1799T>A",
    "LRG_299t1:c.1799T>A",
    "chr7:g.140753336A>T",
    "7-140753336-A-T",
    "p.Val600Glu",
    "c.1799T>A",
  ])("leaves %j untouched and makes no request", async (input) => {
    const outcome = await resolveIdentifierIntake(input);
    expect(outcome).toEqual({ status: "unchanged", notation: input });
    expect(fetchWithRetry).not.toHaveBeenCalled();
  });
});

describe("currentEnsemblTranscriptNotation", () => {
  beforeEach(() => {
    clearIdentifierIntakeCache();
    vi.mocked(fetchWithRetry).mockReset();
  });
  // Cleared after each test as well: a spy left holding a THROWN result failed the test after its
  // assertions had passed (observed with vitest 4; the code under test returned null as expected).
  afterEach(() => vi.mocked(fetchWithRetry).mockReset());

  it("offers the current version of a retired Ensembl transcript, body unchanged", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValue(json({ id: "ENST00000646891", version: 2 }));
    expect(await currentEnsemblTranscriptNotation("ENST00000646891.1:c.1799T>A")).toBe("ENST00000646891.2:c.1799T>A");
    expect(String(vi.mocked(fetchWithRetry).mock.calls[0][0])).toContain("/lookup/id/ENST00000646891?");
  });

  it("offers nothing when the stated version is current", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValue(json({ id: "ENST00000646891", version: 2 }));
    expect(await currentEnsemblTranscriptNotation("ENST00000646891.2:c.1799T>A")).toBeNull();
  });

  it("offers nothing for unversioned, RefSeq or protein notations, without asking Ensembl", async () => {
    for (const notation of ["ENST00000646891:c.1799T>A", "NM_004333.4:c.1799T>A", "ENSP00000493543.1:p.Val600Glu"]) {
      expect(await currentEnsemblTranscriptNotation(notation)).toBeNull();
    }
    expect(fetchWithRetry).not.toHaveBeenCalled();
  });

  it("offers nothing when Ensembl cannot be asked", async () => {
    vi.mocked(fetchWithRetry).mockImplementation(() => {
      throw new TypeError("fetch failed");
    });
    expect(await currentEnsemblTranscriptNotation("ENST00000646891.1:c.1799T>A")).toBeNull();
  });
});

/**
 * The identifier step runs BEFORE the coordinate ladder, so it spends the same request allowance.
 *
 * `fetchJson` asks `fetchWithRetry` for two attempts of 12s each and passed no `deadlineAt`, so a
 * provider that is slow rather than down could spend ~25s here — on top of the 52s the route already
 * budgets for the lift and the ladder, and the client abandons the request at 60s
 * (`src/api/structureApi.ts`). `fetchWithRetry` will not START an attempt that cannot finish inside
 * the caller's deadline, but only when it is given one.
 */
describe("the identifier step stays inside the caller's allowance", () => {
  beforeEach(() => {
    clearIdentifierIntakeCache();
    vi.mocked(fetchWithRetry).mockReset();
  });

  /**
   * One case per identifier kind: the step has three providers (Ensembl Variation for `rs…`, ClinVar
   * esummary for `VCV…`, Ensembl lookup for `GENE:c.…`) and each is a separate `fetchJson` call site.
   * Testing only the `rs…` path left the other two free to drop the deadline unnoticed.
   */
  it.each([
    ["an rsID", "rs113488022", () => json(ensemblVariation("A/T"))],
    ["a ClinVar VCV", "VCV000013961", () => json(clinvarSummary(["NC_000007.14:140753335:A:T"]))],
    ["a gene-symbol c. notation", "NAE1:c.347A>G", () => json(nae1Lookup)],
  ])("hands its deadline to every provider request it makes for %s", async (_label, input, reply) => {
    const deadlineAt = Date.now() + 9_000;
    vi.mocked(fetchWithRetry).mockResolvedValue(reply());
    await resolveIdentifierIntake(input, undefined, deadlineAt);
    expect(vi.mocked(fetchWithRetry).mock.calls.length).toBeGreaterThan(0);
    for (const [, options] of vi.mocked(fetchWithRetry).mock.calls) {
      expect(options, "every intake request carries the caller's deadline").toMatchObject({ deadlineAt });
    }
  });

  /**
   * The version explainer runs in the route's FAILURE path, after the coordinate ladder has given up —
   * including when it gave up because the 52s allowance ran out. It passed no deadline at all, so its
   * two 12s attempts were added to a request the client abandons at 60s.
   */
  it("hands its deadline to the retired-version explainer as well", async () => {
    const deadlineAt = Date.now() + 9_000;
    vi.mocked(fetchWithRetry).mockResolvedValue(json({ version: 2 }));
    await currentEnsemblTranscriptNotation("ENST00000646891.1:c.1799T>A", deadlineAt);
    expect(vi.mocked(fetchWithRetry).mock.calls.length).toBeGreaterThan(0);
    for (const [, options] of vi.mocked(fetchWithRetry).mock.calls) {
      expect(options, "the explainer is inside the allowance too").toMatchObject({ deadlineAt });
    }
  });

  /**
   * Both ClinVar lookups in this app read the same endpoint, so both follow the same rule: NCBI
   * reports a failure of its own service as HTTP 200 without the result payload, and reading that as
   * "no such record" answered the reader "VCV… was not found in ClinVar" — a 404 the caller does not
   * retry. `clinvar.ts` applies the identical rule to the identical endpoint.
   */
  it("refuses a ClinVar summary with no result payload instead of reporting the record as absent", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValue(json({ esummaryresult: ["Empty id list - nothing todo"] }));
    // The step reports an unreachable provider by throwing (the two lookups above it already do), and
    // the route turns that into a retryable failure instead of a 404 "not found in ClinVar".
    await expect(resolveIdentifierIntake("VCV000013961")).rejects.toMatchObject({
      kind: "upstream_unavailable",
    });
  });

  /**
   * The gene lookup remembers `false` ("this symbol has no canonical protein-coding transcript") for
   * 24 hours. A 200 that carries no `biotype` has not answered, and caching that silenced the gene for
   * a day — every later `GENE:c.…` run was refused without asking Ensembl again.
   */
  it("does not remember a gene as having no transcript when Ensembl answered without a biotype", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValue(json({ id: "ENSG00000159593" }));
    await expect(resolveIdentifierIntake("NAE1:c.347A>G")).rejects.toMatchObject({
      kind: "upstream_unavailable",
    });
    // The next run asks again rather than serving the cached refusal.
    vi.mocked(fetchWithRetry).mockResolvedValue(json(nae1Lookup));
    const second = await resolveIdentifierIntake("NAE1:c.347A>G");
    expect(second.status, "the outage was not remembered as an answer").toBe("rewritten");
  });

  it("asks without one when the caller gives no deadline, as before", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValue(json(ensemblVariation("A/T")));
    await resolveIdentifierIntake("rs113488022");
    expect(vi.mocked(fetchWithRetry).mock.calls[0][1]).not.toHaveProperty("deadlineAt");
  });
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("single-flight coalescing, cache hygiene, and budget isolation", () => {
  beforeEach(() => {
    clearIdentifierIntakeCache();
    vi.mocked(fetchWithRetry).mockReset();
  });

  afterEach(() => {
    vi.mocked(fetchWithRetry).mockReset();
  });

  it("coalesces concurrent rsID lookups across casing into one upstream request", async () => {
    const deferred = createDeferred<any>();
    vi.mocked(fetchWithRetry).mockReturnValueOnce(deferred.promise);

    const first = resolveIdentifierIntake("rs113488022");
    const second = resolveIdentifierIntake("RS113488022");
    expect(fetchWithRetry).toHaveBeenCalledTimes(1);

    deferred.resolve(json(ensemblVariation("A/T")));
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1).toMatchObject({ status: "rewritten", notation: "7-140753336-A-T" });
    expect(r2).toMatchObject({ status: "rewritten", notation: "7-140753336-A-T" });
  });

  it("coalesces concurrent ClinVar VCV lookups across version suffixes into one upstream request", async () => {
    const deferred = createDeferred<any>();
    vi.mocked(fetchWithRetry).mockReturnValueOnce(deferred.promise);

    const first = resolveIdentifierIntake("VCV000013961");
    const second = resolveIdentifierIntake("vcv000013961.2");
    expect(fetchWithRetry).toHaveBeenCalledTimes(1);

    deferred.resolve(json(clinvarSummary(["NC_000007.14:140753335:A:T"])));
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1).toMatchObject({ status: "rewritten", notation: "7-140753336-A-T" });
    expect(r2).toMatchObject({ status: "rewritten", notation: "7-140753336-A-T" });
  });

  it("coalesces concurrent gene canonical transcript lookups across different c. notations into one upstream request", async () => {
    const deferred = createDeferred<any>();
    vi.mocked(fetchWithRetry).mockReturnValueOnce(deferred.promise);

    const first = resolveIdentifierIntake("NAE1:c.347A>G");
    const second = resolveIdentifierIntake("nae1:c.100T>C");
    expect(fetchWithRetry).toHaveBeenCalledTimes(1);

    deferred.resolve(json(nae1Lookup));
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1).toMatchObject({ status: "rewritten", notation: "ENST00000290810.8:c.347A>G" });
    expect(r2).toMatchObject({ status: "rewritten", notation: "ENST00000290810.8:c.100T>C" });
  });

  it("coalesces concurrent currentEnsemblTranscriptNotation lookups for the same bare transcript ID", async () => {
    const deferred = createDeferred<any>();
    vi.mocked(fetchWithRetry).mockReturnValueOnce(deferred.promise);

    const first = currentEnsemblTranscriptNotation("ENST00000646891.1:c.1799T>A");
    const second = currentEnsemblTranscriptNotation("enst00000646891.1:c.500A>G");
    expect(fetchWithRetry).toHaveBeenCalledTimes(1);

    deferred.resolve(json({ id: "ENST00000646891", version: 2 }));
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1).toBe("ENST00000646891.2:c.1799T>A");
    expect(r2).toBe("ENST00000646891.2:c.500A>G");
  });

  it("isolates tight deadlineAt and aborted signal waiters without cancelling the shared rsID flight", async () => {
    const deferred = createDeferred<any>();
    vi.mocked(fetchWithRetry).mockReturnValueOnce(deferred.promise);

    const uncapped = resolveIdentifierIntake("rs113488022");
    const tight = resolveIdentifierIntake("rs113488022", undefined, Date.now() + 35);
    const controller = new AbortController();
    const aborted = resolveIdentifierIntake("rs113488022", controller.signal);

    expect(fetchWithRetry).toHaveBeenCalledTimes(1);
    const sharedOpts = vi.mocked(fetchWithRetry).mock.calls[0][1] as Record<string, unknown>;
    expect(sharedOpts.signal).toBeUndefined();
    expect(sharedOpts).not.toHaveProperty("deadlineAt");

    controller.abort(new Error("caller disconnected"));
    await expect(aborted).rejects.toMatchObject({
      name: "CoordinateResolutionError",
      kind: "upstream_unavailable",
    });
    await expect(tight).rejects.toMatchObject({
      name: "CoordinateResolutionError",
      kind: "upstream_unavailable",
    });

    deferred.resolve(json(ensemblVariation("A/T")));
    await expect(uncapped).resolves.toMatchObject({ status: "rewritten", notation: "7-140753336-A-T" });

    // Shared flight warmed the cache for subsequent callers.
    await expect(resolveIdentifierIntake("rs113488022")).resolves.toMatchObject({
      status: "rewritten",
      notation: "7-140753336-A-T",
    });
    expect(fetchWithRetry).toHaveBeenCalledTimes(1);
  });

  it("returns null promptly for a tight deadlineAt waiter on currentEnsemblTranscriptNotation without disrupting an uncapped peer", async () => {
    const deferred = createDeferred<any>();
    vi.mocked(fetchWithRetry).mockReturnValueOnce(deferred.promise);

    const uncapped = currentEnsemblTranscriptNotation("ENST00000646891.1:c.1799T>A");
    const tight = currentEnsemblTranscriptNotation("ENST00000646891.1:c.500A>G", Date.now() + 35);
    expect(fetchWithRetry).toHaveBeenCalledTimes(1);

    await expect(tight).resolves.toBeNull();

    deferred.resolve(json({ id: "ENST00000646891", version: 2 }));
    await expect(uncapped).resolves.toBe("ENST00000646891.2:c.1799T>A");
  });

  it("promotes a fresh flight when an incoming caller has a longer deadlineAt or is uncapped", async () => {
    const d1 = createDeferred<any>();
    const d2 = createDeferred<any>();
    const d3 = createDeferred<any>();
    vi.mocked(fetchWithRetry)
      .mockReturnValueOnce(d1.promise)
      .mockReturnValueOnce(d2.promise)
      .mockReturnValueOnce(d3.promise);

    const shortDeadline = Date.now() + 300;
    const longDeadline = Date.now() + 9_000;

    const pShort = resolveIdentifierIntake("rs113488022", undefined, shortDeadline);
    const pLong = resolveIdentifierIntake("rs113488022", undefined, longDeadline);
    const pMedium = resolveIdentifierIntake("rs113488022", undefined, longDeadline - 1_000);
    const pUncapped = resolveIdentifierIntake("rs113488022");

    expect(fetchWithRetry).toHaveBeenCalledTimes(3);
    expect(vi.mocked(fetchWithRetry).mock.calls[0][1]).toMatchObject({ deadlineAt: shortDeadline });
    expect(vi.mocked(fetchWithRetry).mock.calls[1][1]).toMatchObject({ deadlineAt: longDeadline });
    expect(vi.mocked(fetchWithRetry).mock.calls[2][1]).not.toHaveProperty("deadlineAt");

    d1.resolve(json(ensemblVariation("A/T")));
    d2.resolve(json(ensemblVariation("A/T")));
    d3.resolve(json(ensemblVariation("A/T")));
    const results = await Promise.all([pShort, pLong, pMedium, pUncapped]);
    for (const r of results) {
      expect(r).toMatchObject({ status: "rewritten", notation: "7-140753336-A-T" });
    }
  });

  it("fails fast on an already-expired deadlineAt without starting or joining a flight", async () => {
    for (const expired of [Date.now() - 1, Date.now()]) {
      for (const input of ["rs113488022", "VCV000013961", "NAE1:c.347A>G"]) {
        await expect(resolveIdentifierIntake(input, undefined, expired)).rejects.toMatchObject({
          name: "CoordinateResolutionError",
          kind: "upstream_unavailable",
        });
      }
      await expect(currentEnsemblTranscriptNotation("ENST00000646891.1:c.1799T>A", expired)).resolves.toBeNull();
    }
    expect(fetchWithRetry).not.toHaveBeenCalled();
  });

  it("caches numeric ENST versions by bare uppercased transcript ID and skips caching errors or malformed 200s", async () => {
    vi.mocked(fetchWithRetry)
      .mockResolvedValueOnce(json({}, 503))
      .mockRejectedValueOnce(new TypeError("network down"))
      .mockResolvedValueOnce(json({ id: "ENST00000646891" }))
      .mockResolvedValueOnce(json({ id: "ENST00000646891", version: 2 }));

    expect(await currentEnsemblTranscriptNotation("ENST00000646891.1:c.1799T>A")).toBeNull();
    expect(await currentEnsemblTranscriptNotation("ENST00000646891.1:c.1799T>A")).toBeNull();
    expect(await currentEnsemblTranscriptNotation("ENST00000646891.1:c.1799T>A")).toBeNull();
    expect(await currentEnsemblTranscriptNotation("ENST00000646891.1:c.1799T>A")).toBe("ENST00000646891.2:c.1799T>A");
    expect(fetchWithRetry).toHaveBeenCalledTimes(4);

    // Warm cache hit across different c. body, casing, and current-version check.
    expect(await currentEnsemblTranscriptNotation("enst00000646891.1:c.500A>G")).toBe("ENST00000646891.2:c.500A>G");
    expect(await currentEnsemblTranscriptNotation("ENST00000646891.2:c.500A>G")).toBeNull();
    expect(fetchWithRetry).toHaveBeenCalledTimes(4);

    // Definitive 404 is negatively cached.
    vi.mocked(fetchWithRetry).mockResolvedValueOnce(json({ error: "not found" }, 404));
    expect(await currentEnsemblTranscriptNotation("ENST00009999999.1:c.10A>G")).toBeNull();
    expect(await currentEnsemblTranscriptNotation("ENST00009999999.1:c.20C>T")).toBeNull();
    expect(fetchWithRetry).toHaveBeenCalledTimes(5);
  });

  it("caches non-SNV and 404 rsID answers while leaving malformed 200 responses uncached", async () => {
    // Non-SNV rsID cached.
    vi.mocked(fetchWithRetry).mockResolvedValueOnce(
      json({ mappings: [{ coord_system: "chromosome", assembly_name: "GRCh38", seq_region_name: "17", start: 43057062, end: 43057063, strand: 1, allele_string: "-/G" }] })
    );
    expect(await resolveIdentifierIntake("rs80357906")).toMatchObject({ status: "refused", code: "NON_MISSENSE_VARIANT" });
    expect(await resolveIdentifierIntake("rs80357906")).toMatchObject({ status: "refused", code: "NON_MISSENSE_VARIANT" });
    expect(fetchWithRetry).toHaveBeenCalledTimes(1);

    // Definitive 404 rsID cached.
    vi.mocked(fetchWithRetry).mockResolvedValueOnce(json({ error: "not found" }, 404));
    expect(await resolveIdentifierIntake("rs1")).toMatchObject({ status: "refused", code: "IDENTIFIER_NOT_FOUND", httpStatus: 404 });
    expect(await resolveIdentifierIntake("rs1")).toMatchObject({ status: "refused", code: "IDENTIFIER_NOT_FOUND", httpStatus: 404 });
    expect(fetchWithRetry).toHaveBeenCalledTimes(2);

    // Malformed HTTP 200 missing `mappings` is NOT cached.
    vi.mocked(fetchWithRetry)
      .mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(json(ensemblVariation("A/T")));
    expect(await resolveIdentifierIntake("rs222222")).toMatchObject({ status: "refused", code: "IDENTIFIER_NOT_FOUND", httpStatus: 404 });
    expect(await resolveIdentifierIntake("rs222222")).toMatchObject({ status: "rewritten", notation: "7-140753336-A-T" });
    expect(fetchWithRetry).toHaveBeenCalledTimes(4);
  });

  it("caches 404 and pure non-SNV ClinVar VCV answers while leaving error records uncached", async () => {
    // Definitive 404 VCV cached.
    vi.mocked(fetchWithRetry).mockResolvedValueOnce(json({}, 404));
    expect(await resolveIdentifierIntake("VCV000000001")).toMatchObject({ status: "refused", code: "IDENTIFIER_NOT_FOUND", httpStatus: 404 });
    expect(await resolveIdentifierIntake("VCV000000001")).toMatchObject({ status: "refused", code: "IDENTIFIER_NOT_FOUND", httpStatus: 404 });
    expect(fetchWithRetry).toHaveBeenCalledTimes(1);

    // Pure non-SNV VCV cached.
    vi.mocked(fetchWithRetry).mockResolvedValueOnce(json(clinvarSummary(["NC_000007.14:140753335:AC:A"])));
    expect(await resolveIdentifierIntake("VCV000013961")).toMatchObject({ status: "refused", code: "NON_MISSENSE_VARIANT" });
    expect(await resolveIdentifierIntake("VCV000013961")).toMatchObject({ status: "refused", code: "NON_MISSENSE_VARIANT" });
    expect(fetchWithRetry).toHaveBeenCalledTimes(2);

    // Record-level error or missing record inside HTTP 200 is NOT cached.
    vi.mocked(fetchWithRetry)
      .mockResolvedValueOnce(json({ result: { "99999": { error: "temporarily unavailable" } } }))
      .mockResolvedValueOnce(json({ result: {} }))
      .mockResolvedValueOnce(json({ result: { "99999": { variation_set: [{ canonical_spdi: "NC_000007.14:140753335:A:T" }] } } }));
    expect(await resolveIdentifierIntake("VCV000099999")).toMatchObject({ status: "refused", code: "IDENTIFIER_NOT_FOUND" });
    expect(await resolveIdentifierIntake("VCV000099999")).toMatchObject({ status: "refused", code: "IDENTIFIER_NOT_FOUND" });
    expect(await resolveIdentifierIntake("VCV000099999")).toMatchObject({ status: "rewritten", notation: "7-140753336-A-T" });
    expect(fetchWithRetry).toHaveBeenCalledTimes(5);
  });

  it("returns shallow copies of cached and shared candidates so callers cannot mutate cached arrays", async () => {
    const rsDeferred = createDeferred<any>();
    vi.mocked(fetchWithRetry).mockReturnValueOnce(rsDeferred.promise);
    const rsA = resolveIdentifierIntake("rs113488022");
    const rsB = resolveIdentifierIntake("rs113488022");
    rsDeferred.resolve(json(ensemblVariation("A/C/G/T")));
    const [outA, outB] = await Promise.all([rsA, rsB]);
    if (outA.status !== "refused" || outB.status !== "refused") throw new Error("Expected refusal");
    outA.candidates!.push("CORRUPTED");
    outA.candidates![0] = "MUTATED";
    expect(outB.candidates).toEqual(["7-140753336-A-C", "7-140753336-A-G", "7-140753336-A-T"]);
    const rsWarm = await resolveIdentifierIntake("rs113488022");
    expect(rsWarm.status === "refused" && rsWarm.candidates).toEqual([
      "7-140753336-A-C",
      "7-140753336-A-G",
      "7-140753336-A-T",
    ]);

    const vcvDeferred = createDeferred<any>();
    vi.mocked(fetchWithRetry).mockReturnValueOnce(vcvDeferred.promise);
    const vcvA = resolveIdentifierIntake("VCV000013961");
    const vcvB = resolveIdentifierIntake("VCV000013961");
    vcvDeferred.resolve(json(clinvarSummary(["NC_000007.14:140753335:A:T", "NC_000007.14:140753335:A:G"])));
    const [vOutA, vOutB] = await Promise.all([vcvA, vcvB]);
    if (vOutA.status !== "refused" || vOutB.status !== "refused") throw new Error("Expected refusal");
    vOutA.candidates!.push("CORRUPTED");
    expect(vOutB.candidates).toEqual(["7-140753336-A-T", "7-140753336-A-G"]);
    const vcvWarm = await resolveIdentifierIntake("VCV000013961");
    expect(vcvWarm.status === "refused" && vcvWarm.candidates).toEqual(["7-140753336-A-T", "7-140753336-A-G"]);
  });

  it("prevents an in-flight lookup from repopulating caches after clearIdentifierIntakeCache()", async () => {
    const rsFirst = createDeferred<any>();
    const rsSecond = createDeferred<any>();
    vi.mocked(fetchWithRetry)
      .mockReturnValueOnce(rsFirst.promise)
      .mockReturnValueOnce(rsSecond.promise);

    const staleRs = resolveIdentifierIntake("rs113488022");
    clearIdentifierIntakeCache();
    rsFirst.resolve(json(ensemblVariation("A/T")));
    await expect(staleRs).resolves.toMatchObject({ status: "rewritten", notation: "7-140753336-A-T" });

    const freshRs = resolveIdentifierIntake("rs113488022");
    expect(fetchWithRetry).toHaveBeenCalledTimes(2);
    rsSecond.resolve(json(ensemblVariation("A/G")));
    await expect(freshRs).resolves.toMatchObject({ status: "rewritten", notation: "7-140753336-A-G" });

    const enstFirst = createDeferred<any>();
    const enstSecond = createDeferred<any>();
    vi.mocked(fetchWithRetry)
      .mockReturnValueOnce(enstFirst.promise)
      .mockReturnValueOnce(enstSecond.promise);

    const staleEnst = currentEnsemblTranscriptNotation("ENST00000646891.1:c.1799T>A");
    clearIdentifierIntakeCache();
    enstFirst.resolve(json({ id: "ENST00000646891", version: 2 }));
    await expect(staleEnst).resolves.toBe("ENST00000646891.2:c.1799T>A");

    const freshEnst = currentEnsemblTranscriptNotation("ENST00000646891.1:c.1799T>A");
    expect(fetchWithRetry).toHaveBeenCalledTimes(4);
    enstSecond.resolve(json({ id: "ENST00000646891", version: 3 }));
    await expect(freshEnst).resolves.toBe("ENST00000646891.3:c.1799T>A");
  });
});
