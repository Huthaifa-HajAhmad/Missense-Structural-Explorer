import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as external from "../../services/external.ts";
import * as intact from "../../services/external-api/intact.ts";
import { clearAllCaches } from "../../services/infra/cache.ts";
import { resetHostStateForTests } from "../../services/infra/http-client.ts";
import { ACOT9_CANONICAL, ACOT9_ISOFORM_4, withInsertion } from "../../services/translation/__fixtures__/acot9.ts";
import { GENE_RESOLVE_BUDGET_MS, NUMBERING_CHECK_BUDGET_MS } from "../../../src/shared/structureLookupBudgets.ts";
import { AuditLogger } from "../../utils.ts";
import { validateAndParseVariantRequest } from "./variant-parser.ts";

/**
 * When UniProt gives no answer, the analysis is still not run, but the reader must be told that UniProt is
 * the problem. Sending them to correct a notation that is fine is what this file guards against.
 */
const CANONICAL_FASTA = `>sp|Q9Y305|ACOT9_HUMAN\n${ACOT9_CANONICAL}\n`;
const ISOFORM_FASTA = `${CANONICAL_FASTA}>sp|Q9Y305-4|ACOT9_HUMAN Isoform 4\n${ACOT9_ISOFORM_4}\n`;
const ENTRY = {
  primaryAccession: "Q9Y305",
  uniProtKBCrossReferences: [{
    database: "MANE-Select", id: "ENST00000379303.10", isoformId: "Q9Y305-4",
    properties: [{ key: "RefSeqProteinId", value: "NP_001032248.1" }],
  }],
};
const QUERY = { gene: "ACOT9", variant: "p.Arg55Ala", uniprotId: "Q9Y305" };

/** UniProt with everything working except the isoform sequences, which `isoforms` answers. */
const installUniprot = (isoforms: (signal?: AbortSignal | null) => Response | Promise<Response>) =>
  vi.spyOn(global, "fetch").mockImplementation(async (url: any, init?: RequestInit) => {
    const target = String(url);
    if (target.includes("includeIsoform")) return isoforms(init?.signal);
    if (target.includes(".fasta")) return new Response(CANONICAL_FASTA);
    return Response.json(ENTRY);
  });

async function parse(body: Record<string, unknown>, options?: { verificationBudgetMs?: number }, path = "/analyze") {
  const sent: { status: number; body: any; headers: Record<string, string> } = { status: 200, body: null, headers: {} };
  const res: any = {
    status(code: number) { sent.status = code; return this; },
    json(value: unknown) { sent.body = value; return this; },
    getHeader: () => undefined,
    setHeader: (name: string, value: string) => { sent.headers[name] = value; },
  };
  const context = await validateAndParseVariantRequest({ body, headers: {}, route: { path } }, res, options);
  return { ...sent, context };
}

describe("a source that gives no answer before the analysis", () => {
  let audit: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    clearAllCaches(true);
    resetHostStateForTests();
    vi.restoreAllMocks();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    audit = vi.spyOn(AuditLogger, "logVariantQuery").mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("looks up gene partners even if accession resolution stalls", async () => {
    const partners = vi.spyOn(external, "fetchStringPartnerLists").mockResolvedValue(null as any);
    vi.spyOn(external, "resolveGeneToUniprot").mockRejectedValue(new Error("offline"));
    await parse({ ...QUERY, uniprotId: "" }, undefined, "/numbering-proof");
    expect(partners).toHaveBeenCalledWith("ACOT9");
  });

  it("starts protein lookups before numbering settles and ignores optional failures", async () => {
    const model = vi.spyOn(external, "fetchAlphafoldPdb").mockRejectedValue(new Error("offline"));
    const partners = vi.spyOn(external, "fetchStringPartnerLists").mockResolvedValue(null as any);
    const features = vi.spyOn(external, "fetchUniprotFeatures").mockResolvedValue(null);
    const studies = vi.spyOn(intact, "fetchIntactEvidence").mockResolvedValue({ status: "ok", byPartner: new Map() });
    let started = false;
    installUniprot(() => {
      started = [model, partners, features, studies].every(task => task.mock.calls.length > 0);
      return new Response(ISOFORM_FASTA);
    });
    const { status } = await parse(QUERY, undefined, "/numbering-proof");
    expect(status).toBe(200);
    expect(started).toBe(true);
    expect(model).toHaveBeenCalledWith("Q9Y305");
    expect(partners).toHaveBeenCalledWith("ACOT9");
  });

  it("is reported as that source's failure, not as a problem with the notation", async () => {
    installUniprot(() => { throw new TypeError("fetch failed"); });

    const { context, status, body, headers } = await parse(QUERY);

    expect(context).toBeNull();
    expect(status).toBe(503);
    expect(body.error.code).toBe("SOURCE_NO_ANSWER");
    expect(body.error.message).toContain("UniProt could not be reached");
    expect(body.error.message).not.toContain("isoform");
    expect(body.error.details.sourceFailure).toMatchObject({ source: "UniProt", step: "numbering", subject: "p.Arg55Ala", cause: "unreachable" });
    // Over the 2 s the browser waits inside one request, so it shows this answer instead of silently asking again.
    expect(Number(headers["Retry-After"])).toBeGreaterThan(2);
    // The stopped run is still counted, now with its cause.
    expect(audit).toHaveBeenCalledWith("ANALYSIS_REFUSED_UNVERIFIED_NUMBERING",
      expect.objectContaining({ numberingBasis: "unavailable", numberingFailure: "unreachable" }));
  });

  it("is reported as a timeout when the check runs out of time", async () => {
    installUniprot(() => new Promise<Response>(() => {}));

    const { status, body } = await parse(QUERY, { verificationBudgetMs: 50 });

    expect(status).toBe(503);
    expect(body.error.details.sourceFailure).toMatchObject({ cause: "timeout" });
  });

  it("does not stop the run when only the first isoform request stalls", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let asked = 0;
    installUniprot(signal => {
      if (++asked > 1) return new Response(ISOFORM_FASTA);
      // Silent until the app itself gives up on this attempt.
      return new Promise<Response>((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));
    });

    const pending = parse(QUERY);
    await vi.waitFor(() => expect(asked).toBe(1));
    await vi.advanceTimersByTimeAsync(NUMBERING_CHECK_BUDGET_MS - 1_000);

    expect(asked).toBe(2);
    expect((await pending).status).toBe(200);
  });

  it("stops waiting for the gene lookup before the browser does", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(global, "fetch").mockImplementation(() => new Promise<Response>(() => {}));

    const pending = parse({ gene: "ACOT9", variant: "p.Arg55Ala" });
    let sent: Awaited<typeof pending> | undefined;
    void pending.then(answer => { sent = answer; });
    await vi.advanceTimersByTimeAsync(GENE_RESOLVE_BUDGET_MS);

    expect(sent?.status).toBe(503);
    expect(sent?.body.error.details.sourceFailure).toMatchObject({ step: "gene-lookup", cause: "timeout" });
  });

  it("saves a late answer, so that trying again succeeds without asking UniProt again", async () => {
    let answer!: (reply: Response) => void;
    const fetchSpy = installUniprot(() => new Promise<Response>(resolve => { answer = resolve; }));
    expect((await parse(QUERY, { verificationBudgetMs: 50 })).status).toBe(503);

    answer(new Response(ISOFORM_FASTA));
    await vi.waitFor(async () => expect((await parse(QUERY, { verificationBudgetMs: 50 })).status).toBe(200));

    expect(fetchSpy.mock.calls.filter(([url]) => String(url).includes("includeIsoform"))).toHaveLength(1);
  });

  it("does not let one reader's time limit cancel the check for another", async () => {
    let answer!: (reply: Response) => void;
    installUniprot(() => new Promise<Response>(resolve => { answer = resolve; }));
    const patient = parse({ ...QUERY, variant: "p.Arg55Gly" }, { verificationBudgetMs: 5_000 });
    expect((await parse(QUERY, { verificationBudgetMs: 50 })).status).toBe(503);

    answer(new Response(ISOFORM_FASTA));

    expect((await patient).status).toBe(200);
  });

  it.each([
    [404, 422, "no-record"],
    [503, 503, "server-error"],
  ])("tells an accession UniProt does not hold from an outage (HTTP %i)", async (upstream, expected, cause) => {
    vi.spyOn(global, "fetch").mockImplementation(async () => new Response("", { status: upstream }));

    const { status, body } = await parse(QUERY);

    expect(status).toBe(expected);
    expect(body.error.details.sourceFailure).toMatchObject({ step: "sequence", subject: "Q9Y305", cause });
  });

  it("names UniProt when the gene lookup has no answer", async () => {
    vi.spyOn(global, "fetch").mockRejectedValue(new TypeError("fetch failed"));

    const { status, body } = await parse({ gene: "ACOT9", variant: "p.Arg55Ala" });

    expect(status).toBe(503);
    expect(body.error.details.sourceFailure).toMatchObject({ step: "gene-lookup", subject: "ACOT9", cause: "unreachable" });
  });

  it("leaves a real numbering conflict a refusal, with the gene's own protein as the example", async () => {
    // The MANE protein has nine extra residues after position 50, and one of them is also an Arg at position 55.
    const manePeptide = withInsertion(ACOT9_CANONICAL, 50, "CCCCRCCCC");
    installUniprot(() => new Response(`${CANONICAL_FASTA}>sp|Q9Y305-4|ACOT9_HUMAN Isoform 4\n${manePeptide}\n`));

    const { status, body } = await parse(QUERY);

    expect(status).toBe(422);
    expect(body.error.code).toBe("UNVERIFIED_RESIDUE_NUMBERING");
    expect(body.error.message).toContain("position 55 lies where");
    expect(body.error.message).toContain("NP_001032248.1:p.Arg55Ala");
    expect(body.error.message).not.toContain("Lys281Asn");
  });
});
