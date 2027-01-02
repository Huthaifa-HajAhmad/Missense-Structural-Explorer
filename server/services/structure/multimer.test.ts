import { describe, it, expect, vi, beforeEach } from "vitest";
import { analyzeMultimerStructure, clearNonGeneTokensCache, importMultimerModel } from "./multimer.ts";
import { clearBoltzJobs, clearJapanFoldCache } from "../external-api/japanfold-client.ts";
import { clearPdbeInterfaceCache } from "../external-api/pdbe-interfaces.ts";
import { clearResidueCoverageCache } from "../external-api/pdbe-coverage.ts";
import { clearAllCaches, defaultCacheRegistry } from "../infra/cache.ts";

/**
 * The assembly service against UniProt's REAL response shape (SUBUNIT text at `texts`). The previous
 * tests mocked `note.texts` — the parser's own wrong path — so they passed while every protein in
 * production read as a monomer.
 */

// A 120-residue sequence with Asp at 116 (NAE1 p.Asp116Gly's reference residue).
const SELF_SEQ = "M".padEnd(115, "A") + "D" + "AAAA";
const PARTNER_SEQ = "M".padEnd(80, "K");

type Routes = {
  subunit?: string | null;
  interactions?: Array<{ accession: string; gene: string }>;
  pdbe?: unknown | 404;
  /** PDBe `unipdb` body (observed residue ranges per entry); absent answers 404. */
  unipdb?: unknown;
  boltz?: unknown | null;
  /** HTTP status for the Boltz-2 submit when it is not a model (202 with a job, 413, 503 …). */
  boltzStatus?: number;
  /** Bodies the job's results URL answers, in order. */
  jobPolls?: unknown[];
};

function mockNet(routes: Routes) {
  const calls: string[] = [];
  const res = (body: unknown, status = 200) =>
    ({
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => body,
      text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
    }) as any;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any, init?: any) => {
    const url = String(typeof input === "string" ? input : input?.url);
    calls.push(url);
    if (url.includes("rest.uniprot.org/uniprotkb/Q13564.json")) {
      return res({
        entryType: "UniProtKB reviewed (Swiss-Prot)",
        primaryAccession: "Q13564",
        genes: [{ geneName: { value: "NAE1" } }],
        sequence: { length: SELF_SEQ.length },
        comments: [
          ...(routes.subunit ? [{ commentType: "SUBUNIT", texts: [{ value: routes.subunit }] }] : []),
          ...(routes.interactions
            ? [{
                commentType: "INTERACTION",
                interactions: routes.interactions.map(p => ({
                  interactantOne: { uniProtKBAccession: "Q13564" },
                  interactantTwo: { uniProtKBAccession: p.accession, geneName: p.gene },
                  numberOfExperiments: 5,
                })),
              }]
            : []),
        ],
        features: [],
      });
    }
    if (url.includes("Q13564.fasta")) return res(`>Q13564\n${SELF_SEQ}`);
    if (url.includes("Q8TBC4.fasta")) return res(`>Q8TBC4\n${PARTNER_SEQ}`);
    if (url.includes("uniprot/unipdb")) return routes.unipdb ? res(routes.unipdb) : res({}, 404);
    if (url.includes("interface_residues")) {
      return routes.pdbe === 404 || routes.pdbe === undefined ? res({}, 404) : res(routes.pdbe);
    }
    if (url.includes("/v1/predictions")) {
      if (routes.boltzStatus) return res(routes.boltz ?? {}, routes.boltzStatus);
      return routes.boltz ? res(routes.boltz) : res({}, 503);
    }
    if (url.includes("/v1/jobs/")) {
      const next = routes.jobPolls?.shift();
      return next ? res(next) : res({ status: "running" });
    }
    if (url.includes("uniprotkb/search")) return res({ results: [] });
    return res({}, 404);
  });
  return calls;
}

describe("analyzeMultimerStructure", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearAllCaches(true);
    clearJapanFoldCache();
    clearPdbeInterfaceCache();
    clearResidueCoverageCache();
    clearBoltzJobs();
    clearNonGeneTokensCache();
  });

  it("reads the assembly without starting a model unless one is asked for", async () => {
    // The pipeline asks on every analysis; a GPU job per variant nobody opened is the cost this pins.
    const calls = mockNet({ subunit: "Homodimer.", boltz: { complexPdb: "ATOM", ipTm: 0.7, pTm: 0.7, interfaceContacts: [] } });
    const res = await analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564");
    expect(res.status).toBe("not-requested");
    expect(res.chains?.map(c => c.id)).toEqual(["A", "B"]);
    expect(calls.some(u => u.includes("/v1/predictions"))).toBe(false);
  });

  it("reads NAE1's SUBUNIT record as a heterodimer with UBA3 and, on request, models it with the partner's sequence", async () => {
    const calls = mockNet({
      subunit: "Heterodimer of UBA3 and NAE1. The complex binds NEDD8 and UBE2M. Binds APP and TP53BP2",
      interactions: [{ accession: "Q8TBC4", gene: "UBA3" }],
      boltz: { complexPdb: "ATOM", ipTm: 0.86, pTm: 0.8, interfaceContacts: [{ resA: 116, resB: 40, distance: 3.2 }, { resA: 90, resB: 12, distance: 4.0 }] },
    });
    const res = await analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564", undefined, { model: true });
    expect(res.status).toBe("success");
    expect(res.assembly?.kind).toBe("heteromer");
    expect(res.assembly?.partners).toEqual([{ gene: "UBA3", accession: "Q8TBC4", resolvedBy: "interaction" }]);
    expect(res.chains?.map(c => [c.id, c.accession, c.carriesVariant])).toEqual([["A", "Q13564", true], ["B", "Q8TBC4", false]]);
    expect(res.variantAtInterface).toBe(true);
    expect(calls.some(u => u.includes("Q8TBC4.fasta"))).toBe(true);
    // The mutant chain carries Gly at 116; the partner is untouched.
    const body = JSON.parse(
      (vi.mocked(globalThis.fetch).mock.calls.find(c => String(c[0]).includes("/v1/predictions"))![1] as any).body
    );
    expect(body.chains[0].sequence[115]).toBe("G");
    expect(body.chains[1].sequence).toBe(PARTNER_SEQ);
  });

  it("never calls a protein with no SUBUNIT record a monomer", async () => {
    mockNet({ subunit: null });
    const res = await analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564");
    expect(res.status).toBe("not-modelled");
    expect(res.notModelledReason).toBe("unstated");
    expect(res.assembly?.kind).toBe("unstated");
  });

  it("returns monomeric only for a stated monomer, without calling the model", async () => {
    const calls = mockNet({ subunit: "Monomer." });
    const res = await analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564");
    expect(res.status).toBe("monomeric");
    expect(calls.some(u => u.includes("/v1/predictions"))).toBe(false);
  });

  it("does not model a heterodimer whose partner cannot be resolved, and says why", async () => {
    mockNet({ subunit: "Heterodimer with UBA3." });
    const res = await analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564");
    expect(res.status).toBe("not-modelled");
    expect(res.notModelledReason).toBe("heteromer-partner");
  });

  it("refuses more chains than it models instead of labelling a partial ring as the assembly", async () => {
    const calls = mockNet({ subunit: "Homohexamer." });
    const res = await analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564");
    expect(res.status).toBe("not-modelled");
    expect(res.notModelledReason).toBe("too-many-chains");
    expect(res.oligomericState).toBe("Homohexamer");
    expect(calls.some(u => u.includes("/v1/predictions"))).toBe(false);
  });

  it("refuses to model a variant whose reference residue is not in the sequence", async () => {
    mockNet({ subunit: "Homodimer." });
    const res = await analyzeMultimerStructure("NAE1", "p.Arg116Gly", "Q13564");
    expect(res.status).toBe("not-modelled");
    expect(res.notModelledReason).toBe("reference-mismatch");
  });

  it("places the variant at a homodimer interface only when the residue itself is in a contact", async () => {
    mockNet({
      subunit: "Homodimer.",
      boltz: { complexPdb: "ATOM", ipTm: 0.7, pTm: 0.7, interfaceContacts: [{ resA: 113, resB: 20, distance: 3.5 }, { resA: 118, resB: 21, distance: 3.9 }] },
    });
    const near = await analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564", undefined, { model: true });
    expect(near.status).toBe("success");
    // ±2 and ±3 in sequence: the old rule (±4) called this "directly disrupts".
    expect(near.variantAtInterface).toBe(false);
  });

  it("reports a provider failure as failed with its HTTP status, not as a monomer or absence", async () => {
    mockNet({ subunit: "Homodimer.", boltz: null });
    const res = await analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564", undefined, { model: true });
    expect(res.status).toBe("failed");
    expect(res.failure).toMatchObject({ kind: "http", httpStatus: 503 });
    expect(res.error).toBe("Boltz-2 answered HTTP 503.");
    expect(res.assembly?.label).toBe("Homodimer");
  });

  it("keeps a rejection apart from a fault, with the service's own words", async () => {
    mockNet({ subunit: "Homodimer.", boltzStatus: 413, boltz: { detail: "Too many tokens" } });
    const res = await analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564", undefined, { model: true });
    expect(res.failure).toMatchObject({ kind: "rejected", httpStatus: 413, detail: "Too many tokens" });
    expect(res.error).toBe("Boltz-2 refused this complex (HTTP 413). Too many tokens.");
  });

  it("follows a submitted job instead of reading a 202 as no model, and resumes it on the next call", async () => {
    // The old client read a 202 as "no model" and gave up at 60 s: a false negative for every large complex.
    const calls = mockNet({ subunit: "Homodimer.", boltzStatus: 202, boltz: { id: "job-1" }, jobPolls: [{ status: "running" }] });
    const first = await analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564", undefined, { model: true, waitMs: 30 });
    expect(first).toMatchObject({ status: "running", jobId: "job-1" });
    const submits = () => calls.filter(u => u.includes("/v1/predictions")).length;
    expect(submits()).toBe(1);

    vi.restoreAllMocks();
    const again = mockNet({ subunit: "Homodimer.", jobPolls: [{ status: "completed", complexPdb: "ATOM", ipTm: 0.82, pTm: 0.8, interfaceContacts: [{ resA: 116, resB: 116, distance: 3.1 }] }] });
    const second = await analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564", undefined, { model: true, waitMs: 5000 });
    expect(second.status).toBe("success");
    expect(second.variantAtInterface).toBe(true);
    // Resumed, never submitted twice.
    expect(again.some(u => u.includes("/v1/predictions"))).toBe(false);
  });

  it("adds solved-structure interfaces with per-residue support, and flags construct tags", async () => {
    mockNet({
      subunit: "Monomer.",
      pdbe: {
        Q13564: {
          data: [
            {
              accession: "Q8TBC4", name: "NEDD8-activating enzyme E1 catalytic subunit", allPDBEntries: ["1r4m", "1yov"],
              residues: [
                { startIndex: 114, endIndex: 115, interactingPDBEntries: [{ pdbId: "1r4m" }, { pdbId: "1yov" }] },
                { startIndex: 116, endIndex: 116, interactingPDBEntries: [{ pdbId: "1yov" }] },
                { startIndex: 117, endIndex: 118, interactingPDBEntries: [{ pdbId: "1r4m" }, { pdbId: "1yov" }] },
              ],
            },
            { accession: "P0AEX9", name: "Maltose-binding periplasmic protein", allPDBEntries: ["9zzz"], residues: [{ startIndex: 116, endIndex: 116, interactingPDBEntries: [{ pdbId: "9zzz" }] }] },
            { accession: "P12345", name: "Other", residues: [{ startIndex: 10, endIndex: 12 }] },
          ],
        },
      },
    });
    const res = await analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564");
    expect(res.experimental?.status).toBe("ok");
    const uba3 = res.experimental!.partners.find(p => p.accession === "Q8TBC4")!;
    expect(uba3.variantAtInterface).toBe(true);
    expect(uba3.residues).toEqual([114, 115, 116, 117, 118]);
    expect(uba3.pdbEntries).toEqual(["1r4m", "1yov"]);
    // 116 is at the interface in one of the two structures, not "in 2 solved structures".
    expect(uba3.support).toEqual([2, 2, 1, 2, 2]);
    expect(uba3.variantEntries).toEqual(["1yov"]);
    expect(uba3.artefact).toBeNull();
    const mbp = res.experimental!.partners.find(p => p.accession === "P0AEX9")!;
    expect(mbp.artefact).toBe("maltose-binding protein fusion tag");
    expect(res.experimental!.partners.find(p => p.accession === "P12345")!.variantAtInterface).toBe(false);
  });

  // Audit F2: other views count structures at residues other than the variant, so the payload keeps the
  // ranges each entry models; only the entries the partners list, to keep the stored payload small.
  it("stores the residues each partner entry models, and no other entry's", async () => {
    const observed = (id: string, ranges: Array<[number, number, "Y" | "N"]>) => ({
      accession: id, dataType: "bestChain",
      residues: ranges.map(([startIndex, endIndex, flag]) => ({ startIndex, endIndex, observed: flag })),
    });
    mockNet({
      subunit: "Monomer.",
      pdbe: { Q13564: { data: [{ accession: "Q8TBC4", name: "UBA3", allPDBEntries: ["1r4m", "1yov"], residues: [{ startIndex: 116, endIndex: 116, interactingPDBEntries: [{ pdbId: "1yov" }] }] }] } },
      unipdb: { Q13564: { length: 120, data: [observed("1yov", [[1, 120, "Y"]]), observed("1r4m", [[1, 60, "Y"], [61, 120, "N"]]), observed("9abc", [[1, 120, "Y"]])] } },
    });
    const res = await analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564");
    expect(res.experimental?.coverageChecked).toBe(true);
    expect(res.experimental?.coverage).toEqual({ "1r4m": [[1, 60]], "1yov": [[1, 120]] });
  });

  it("types a PDBe 404 as no interface, and anything else as an error", async () => {
    mockNet({ subunit: "Monomer.", pdbe: 404 });
    const res = await analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564");
    expect(res.experimental?.status).toBe("none");
  });

  it("leaves no unhandled rejection when the PDBe read is aborted while the UniProt reads fail", async () => {
    // The PDBe read starts first and is awaited last. An abort that failed the UniProt reads
    // ahead of it used to leave its AbortError with no handler, which exits the Node process.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const controller = new AbortController();
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any) => {
        const url = String(typeof input === "string" ? input : input?.url);
        if (url.includes("interface_residues")) {
          // Settles after the UniProt reads have already failed.
          await new Promise(r => setTimeout(r, 20));
          controller.abort();
          throw new DOMException("aborted", "AbortError");
        }
        throw new Error("UniProt unreachable");
      });
      await analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564", controller.signal).catch(() => undefined);
      await new Promise(r => setTimeout(r, 100));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

/** One ATOM line, columns as the PDB format defines them. */
function atomLine(serial: number, name: string, resName: string, chain: string, resSeq: number, x: number, y: number, z: number): string {
  return `ATOM  ${String(serial).padStart(5)} ${name.padStart(4)} ${resName.padStart(3)} ${chain}${String(resSeq).padStart(4)}    ${x.toFixed(3).padStart(8)}${y.toFixed(3).padStart(8)}${z.toFixed(3).padStart(8)}  1.00 90.00           C`;
}

/**
 * A complete model of the assembly: chain A numbered 1..120 (GLY at 116 — the mutant this variant
 * asks for — unless `wildType`), chain B 1..80. The two chains sit on parallel ladders 10 Å apart so
 * exactly one residue pair is within the 4.5 Å cutoff: A's `residueNumber` against B's residue 40.
 *
 * Complete chains on purpose: the import checks that chain A is the construct the job folded, and a
 * one-residue stub cannot satisfy that check.
 */
function importedModel({
  gap = 3.2,
  residueNumber = 116,
  partner = true,
  extraChain = false,
  lengthA = 120,
  wildType = false,
  numberOffset = 0,
}: {
  gap?: number;
  residueNumber?: number;
  partner?: boolean;
  extraChain?: boolean;
  lengthA?: number;
  wildType?: boolean;
  numberOffset?: number;
} = {}): string {
  const lines: string[] = [];
  let serial = 1;
  for (let i = 1; i <= lengthA; i += 1) {
    const resName = i === residueNumber ? (wildType ? "ASP" : "GLY") : "ALA";
    lines.push(atomLine(serial++, "CA", resName, "A", i + numberOffset, 10 * i, 0, 0));
  }
  // The partner chain hangs off one column of A: its residue 40 sits `gap` Å from A's `residueNumber`,
  // and each neighbour is 10 Å further away, so exactly one residue pair is inside the cutoff.
  for (const chain of partner ? (extraChain ? ["B", "C"] : ["B"]) : []) {
    const sign = chain === "C" ? -1 : 1;
    for (let j = 1; j <= 80; j += 1) {
      lines.push(atomLine(serial++, "CA", "ALA", chain, j, 10 * residueNumber, sign * (gap + 10 * (j - 40)), 0));
    }
  }
  return lines.join("\n");
}

describe("LocalFold hand-off", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearAllCaches(true);
    clearJapanFoldCache();
    clearPdbeInterfaceCache();
    clearBoltzJobs();
    clearNonGeneTokensCache();
  });

  it("hands the same chains over as an AlphaFold 3 job, without starting a provider job", async () => {
    // The free path: no job is submitted anywhere, and the file folds in the reader's browser.
    const calls = mockNet({ subunit: "Homodimer." });
    const res = await analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564", undefined, { handoff: true });
    expect(res.status).toBe("not-requested");
    expect(res.handoff?.url).toBe("https://localfold.org/?model=boltz2");
    expect(res.handoff?.residues).toBe(SELF_SEQ.length * 2);
    expect(res.handoff?.tooLarge).toBe(false);

    const job = JSON.parse(res.handoff!.jobJson);
    expect(job[0].dialect).toBe("alphafold3");
    expect(job[0].version).toBe(2);
    expect(job[0].sequences.map((s: any) => s.protein.id)).toEqual([["A"], ["B"]]);
    // Chain A is the mutant; B is the wild type. A merged `count: 2` would fold the wild type twice.
    expect(job[0].sequences[0].protein.sequence[115]).toBe("G");
    expect(job[0].sequences[1].protein.sequence).toBe(SELF_SEQ);
    expect(calls.some(u => u.includes("/v1/predictions"))).toBe(false);
  });

  it("hands a heterodimer the partner's sequence, not the variant chain's", async () => {
    // The homodimer test cannot see this: there B legitimately IS the self sequence. The branch that
    // resolves a partner's FASTA is the one a merged job would break.
    mockNet({
      subunit: "Heterodimer of UBA3 and NAE1.",
      interactions: [{ accession: "Q8TBC4", gene: "UBA3" }],
    });
    const res = await analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564", undefined, { handoff: true });
    const job = JSON.parse(res.handoff!.jobJson);
    expect(job[0].sequences[0].protein.sequence[115]).toBe("G");
    expect(job[0].sequences[1].protein.sequence).toBe(PARTNER_SEQ);
    expect(res.handoff!.residues).toBe(SELF_SEQ.length + PARTNER_SEQ.length);
  });

  it("does not carry a hand-off unless it is asked for", async () => {
    mockNet({ subunit: "Homodimer." });
    const res = await analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564");
    expect(res.handoff).toBeUndefined();
  });
});

describe("importMultimerModel", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearAllCaches(true);
    clearJapanFoldCache();
    clearPdbeInterfaceCache();
    clearBoltzJobs();
    clearNonGeneTokensCache();
  });

  it("reads a LocalFold model back, measuring contacts and naming the machine", async () => {
    const calls = mockNet({ subunit: "Homodimer." });
    const pdb = importedModel();
    const res = await importMultimerModel("NAE1", "p.Asp116Gly", "Q13564", pdb);
    expect(res.status).toBe("success");
    expect(res.provenance).toBe("Boltz-2 via LocalFold (browser)");
    expect(res.complexPdb).toBe(pdb);
    // The PDB carries no confidence scores, so none is invented.
    expect(res.ipTm).toBeNull();
    expect(res.pTm).toBeNull();
    expect(res.interfaceContacts).toEqual([{ resA: 116, resB: 40, distance: 3.2 }]);
    expect(res.variantAtInterface).toBe(true);
    expect(calls.some(u => u.includes("/v1/predictions"))).toBe(false);
  });

  it("refuses a monomer fold and names the chains the assembly folds", async () => {
    mockNet({ subunit: "Homodimer." });
    const res = await importMultimerModel("NAE1", "p.Asp116Gly", "Q13564", importedModel({ partner: false }));
    expect(res.status).toBe("failed");
    expect(res.error).toMatch(/folds A, B/);
    expect(res.interfaceContacts).toEqual([]);
  });

  it("refuses a model of a different construct rather than reporting no contact", async () => {
    mockNet({ subunit: "Homodimer." });
    // The wild type's own fold: residue 116 is Asp, and this job asked for Gly.
    const res = await importMultimerModel("NAE1", "p.Asp116Gly", "Q13564", importedModel({ wildType: true }));
    expect(res.status).toBe("failed");
    expect(res.error).toMatch(/asked for G/);
    expect(res.interfaceContacts).toEqual([]);
  });

  it("refuses a model whose chain A is numbered from somewhere else", async () => {
    mockNet({ subunit: "Homodimer." });
    const res = await importMultimerModel("NAE1", "p.Asp116Gly", "Q13564", importedModel({ numberOffset: 200 }));
    expect(res.status).toBe("failed");
    expect(res.error).toMatch(/no residue 116/);
  });

  it("refuses a chain A of the wrong length", async () => {
    mockNet({ subunit: "Homodimer." });
    const res = await importMultimerModel("NAE1", "p.Asp116Gly", "Q13564", importedModel({ lengthA: 119 }));
    expect(res.status).toBe("failed");
    expect(res.error).toMatch(/119 residues; this chain has 120/);
  });

  it("refuses a file that also holds a chain the assembly did not fold", async () => {
    // A contact with a third chain would be printed as a contact with the modelled partner: the
    // contact type names no chain.
    mockNet({ subunit: "Homodimer." });
    const res = await importMultimerModel("NAE1", "p.Asp116Gly", "Q13564", importedModel({ extraChain: true }));
    expect(res.status).toBe("failed");
    expect(res.error).toMatch(/also holds chain C/);
  });

  it("refuses a variant whose position cannot be read, instead of accepting an unchecked model", async () => {
    mockNet({ subunit: "Homodimer." });
    const res = await importMultimerModel("NAE1", "not-a-variant", "Q13564", importedModel());
    expect(res.status).toBe("failed");
    expect(res.error).toMatch(/no residue position/);
  });

  it("says an mmCIF file is not read, instead of reading an empty interface", async () => {
    mockNet({ subunit: "Homodimer." });
    const res = await importMultimerModel("NAE1", "p.Asp116Gly", "Q13564", "data_test\n#\nATOM 1 N MET A 1 1.0 2.0 3.0\n");
    expect(res.status).toBe("failed");
    expect(res.error).toMatch(/mmCIF/);
  });

  it("will not read a complex for a protein UniProt states as a monomer", async () => {
    mockNet({ subunit: "Monomer." });
    const res = await importMultimerModel("NAE1", "p.Asp116Gly", "Q13564", importedModel());
    expect(res.status).toBe("monomeric");
    expect(res.error).toMatch(/monomer/);
    // Nothing was imported, so the payload must not claim a LocalFold model.
    expect(res.provenance).not.toMatch(/LocalFold/);
  });
});

/**
 * A UniProt failure must not throw away a PDBe answer that already arrived.
 *
 * The two reads run side by side: UniProt's SUBUNIT record says what the protein assembles into, PDBe's
 * interface list says which solved entries put this residue at a contact. The failed path used to
 * discard the second along with the first, so an interface the run had already measured vanished
 * whenever UniProt had a bad minute. The fix was shipped without a test; two reviewers deleted it and
 * the whole suite stayed green.
 */
describe("analyzeMultimerStructure — one source failing does not erase the other", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearAllCaches(true);
    clearPdbeInterfaceCache();
    clearResidueCoverageCache();
    clearNonGeneTokensCache();
  });

  it("keeps the PDBe interface list when the UniProt entry read fails", async () => {
    const body = (b: unknown, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => b,
      text: async () => (typeof b === "string" ? b : JSON.stringify(b)),
    }) as any;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any) => {
      const url = String(typeof input === "string" ? input : input?.url);
      // UniProt is down for the entry read, which is what sends `planMultimer` into its catch.
      if (url.includes("rest.uniprot.org/uniprotkb/Q13564.json")) return body({ error: "busy" }, 503);
      if (url.includes("interface_residues")) {
        return body({ Q13564: { data: [{
          accession: "Q8TBC4", name: "UBA3", allPDBEntries: ["1yov"],
          residues: [{ startIndex: 116, endIndex: 116, interactingPDBEntries: [{ pdbId: "1yov" }] }],
        }] } });
      }
      if (url.includes("uniprot/unipdb")) {
        return body({ Q13564: { length: 120, data: [{ accession: "1yov", dataType: "bestChain", residues: [{ startIndex: 1, endIndex: 120, observed: "Y" }] }] } });
      }
      if (url.includes("Q13564.fasta")) return body(`>Q13564\n${SELF_SEQ}`);
      return body({}, 404);
    });

    const res = await analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564");
    expect(res.experimental, "PDBe answered; its answer is still true").toBeTruthy();
    expect(res.experimental?.status).toBe("ok");
    expect(res.experimental?.partners.map(p => p.accession)).toContain("Q8TBC4");
  });
});

function makeJsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  } as any;
}

function makeUniprotEntry(
  acc: string,
  gene: string,
  subunit: string,
  interactions: Array<{ accession: string; gene: string }> = []
) {
  return {
    entryType: "UniProtKB reviewed (Swiss-Prot)",
    primaryAccession: acc,
    genes: [{ geneName: { value: gene } }],
    sequence: { length: SELF_SEQ.length },
    comments: [
      { commentType: "SUBUNIT", texts: [{ value: subunit }] },
      ...(interactions.length > 0
        ? [{
            commentType: "INTERACTION",
            interactions: interactions.map(p => ({
              interactantOne: { uniProtKBAccession: acc },
              interactantTwo: { uniProtKBAccession: p.accession, geneName: p.gene },
              numberOfExperiments: 5,
            })),
          }]
        : []),
    ],
    features: [],
  };
}

function searchSymbolOf(url: string): string {
  const m = /gene_exact%3A([^+&]+)|gene_exact:([^+&]+)/i.exec(url);
  return decodeURIComponent(m?.[1] ?? m?.[2] ?? "").toUpperCase();
}

describe("R13-TRIM-01 partner overlap and non-gene token negative cache", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    clearAllCaches(true);
    clearJapanFoldCache();
    clearPdbeInterfaceCache();
    clearResidueCoverageCache();
    clearBoltzJobs();
    clearNonGeneTokensCache();
  });

  it("registers multimerNonGeneTokens (24h, max 500) and skips repeat searches on definitive null until TTL expires", async () => {
    const baseNow = performance.now();
    let offsetMs = 0;
    const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => baseNow + offsetMs);
    try {
      const diag = defaultCacheRegistry.getDiagnostics().multimerNonGeneTokens;
      expect(diag).toMatchObject({ max: 500, ttl: "24h" });

      let e1Searches = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any) => {
        const url = String(typeof input === "string" ? input : input?.url);
        if (url.includes("rest.uniprot.org/uniprotkb/Q13564.json")) {
          return makeJsonResponse(makeUniprotEntry("Q13564", "NAE1", "Heterodimer of UBA3 and NAE1 (E1).", [{ accession: "Q8TBC4", gene: "UBA3" }]));
        }
        if (url.includes("Q13564.fasta")) return makeJsonResponse(`>Q13564\n${SELF_SEQ}`);
        if (url.includes("Q8TBC4.fasta")) return makeJsonResponse(`>Q8TBC4\n${PARTNER_SEQ}`);
        if (url.includes("uniprotkb/search")) {
          if (searchSymbolOf(url) === "E1") e1Searches++;
          return makeJsonResponse({ results: [] });
        }
        return makeJsonResponse({}, 404);
      });

      const first = await analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564");
      expect(first.assembly?.partners).toEqual([{ gene: "UBA3", accession: "Q8TBC4", resolvedBy: "interaction" }]);
      expect(e1Searches).toBe(1);
      expect(defaultCacheRegistry.getDiagnostics().multimerNonGeneTokens.size).toBe(1);

      defaultCacheRegistry.uniprotFeaturesCache.clear();
      const second = await analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564");
      expect(second.assembly?.partners).toEqual([{ gene: "UBA3", accession: "Q8TBC4", resolvedBy: "interaction" }]);
      expect(e1Searches).toBe(1);

      // Advance past the 24h TTL (waiting past lru-cache's 1ms ttlResolution debounce): E1 must be searched again.
      offsetMs = 24 * 60 * 60 * 1000 + 1000;
      await new Promise(r => setTimeout(r, 10));
      await analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564");
      expect(e1Searches).toBe(2);
    } finally {
      perfSpy.mockRestore();
    }
  });

  it("never negative-caches HTTP 503, HTTP 429, network throws, or undefined primaryAccession", async () => {
    const outcomes: Array<{ label: string; respond: () => any }> = [
      { label: "503", respond: () => makeJsonResponse({}, 503) },
      { label: "429", respond: () => makeJsonResponse({}, 429) },
      { label: "network", respond: () => Promise.reject(new Error("ECONNRESET")) },
      { label: "undefined", respond: () => makeJsonResponse({ results: [{}] }) },
    ];

    for (let idx = 0; idx < outcomes.length; idx++) {
      vi.useFakeTimers();
      try {
        clearAllCaches(true);
        clearNonGeneTokensCache();
        const outcome = outcomes[idx];
        const acc = `Q1356${4 + idx}`;
        let attempt = 0;
        let recovered = false;

        vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any) => {
          const url = String(typeof input === "string" ? input : input?.url);
          if (url.includes(`rest.uniprot.org/uniprotkb/${acc}.json`)) {
            return makeJsonResponse(makeUniprotEntry(acc, "NAE1", "Heterodimer with UBA3."));
          }
          if (url.includes(`${acc}.fasta`)) return makeJsonResponse(`>${acc}\n${SELF_SEQ}`);
          if (url.includes("Q8TBC4.fasta")) return makeJsonResponse(`>Q8TBC4\n${PARTNER_SEQ}`);
          if (url.includes("uniprotkb/search")) {
            attempt++;
            if (!recovered) return outcome.respond();
            return makeJsonResponse({ results: [{ primaryAccession: "Q8TBC4" }] });
          }
          return makeJsonResponse({}, 404);
        });

        const firstPromise = analyzeMultimerStructure("NAE1", "p.Asp116Gly", acc);
        await vi.runAllTimersAsync();
        const first = await firstPromise;
        // No answer is not "no partner": a not-modelled verdict would be kept as a fact about the
        // protein, while a failure is retried on the next visit.
        expect(first.status, `${outcome.label} must fail, not report an unresolved partner`).toBe("failed");
        expect(first.notModelledReason).toBeUndefined();
        expect(first.chains).toBeUndefined();
        expect(defaultCacheRegistry.getDiagnostics().multimerNonGeneTokens.size, `${outcome.label} must not negative-cache`).toBe(0);

        const attemptsBefore = attempt;
        recovered = true;
        const secondPromise = analyzeMultimerStructure("NAE1", "p.Asp116Gly", acc);
        await vi.runAllTimersAsync();
        const second = await secondPromise;
        expect(attempt, `${outcome.label} must re-query after recovery`).toBeGreaterThan(attemptsBefore);
        expect(second.assembly?.partners).toEqual([{ gene: "UBA3", accession: "Q8TBC4", resolvedBy: "swissprot" }]);
        expect(second.chains?.map(c => c.id)).toEqual(["A", "B"]);
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it("prefers curated interactionPartners even when the symbol was previously negative-cached", async () => {
    let uba3Searches = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any) => {
      const url = String(typeof input === "string" ? input : input?.url);
      if (url.includes("rest.uniprot.org/uniprotkb/Q13564.json")) {
        return makeJsonResponse(makeUniprotEntry("Q13564", "NAE1", "Heterodimer with UBA3."));
      }
      if (url.includes("rest.uniprot.org/uniprotkb/P99999.json")) {
        return makeJsonResponse(makeUniprotEntry("P99999", "NAE1", "Heterodimer with UBA3.", [{ accession: "Q8TBC4", gene: "UBA3" }]));
      }
      if (url.includes("Q13564.fasta") || url.includes("P99999.fasta")) return makeJsonResponse(`>SELF\n${SELF_SEQ}`);
      if (url.includes("Q8TBC4.fasta")) return makeJsonResponse(`>Q8TBC4\n${PARTNER_SEQ}`);
      if (url.includes("uniprotkb/search")) {
        if (searchSymbolOf(url) === "UBA3") uba3Searches++;
        return makeJsonResponse({ results: [] });
      }
      return makeJsonResponse({}, 404);
    });

    const first = await analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564");
    expect(first.notModelledReason).toBe("heteromer-partner");
    expect(uba3Searches).toBe(1);
    expect(defaultCacheRegistry.getDiagnostics().multimerNonGeneTokens.size).toBe(1);

    const second = await analyzeMultimerStructure("NAE1", "p.Asp116Gly", "P99999");
    expect(second.status).toBe("not-requested");
    expect(second.assembly?.partners).toEqual([{ gene: "UBA3", accession: "Q8TBC4", resolvedBy: "interaction" }]);
    expect(second.chains?.map(c => c.id)).toEqual(["A", "B"]);
    expect(uba3Searches).toBe(1);
  });

  it("clears nonGeneTokens on clearAllCaches() and protects against stale in-flight writes via clear epoch", async () => {
    let releaseSearch!: () => void;
    let searchStarted!: () => void;
    const startedPromise = new Promise<void>(r => { searchStarted = r; });
    const releasePromise = new Promise<void>(r => { releaseSearch = r; });
    let e1Searches = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any) => {
      const url = String(typeof input === "string" ? input : input?.url);
      if (url.includes("rest.uniprot.org/uniprotkb/Q13564.json")) {
        return makeJsonResponse(makeUniprotEntry("Q13564", "NAE1", "Heterodimer of UBA3 and NAE1 (E1).", [{ accession: "Q8TBC4", gene: "UBA3" }]));
      }
      if (url.includes("Q13564.fasta")) return makeJsonResponse(`>Q13564\n${SELF_SEQ}`);
      if (url.includes("Q8TBC4.fasta")) return makeJsonResponse(`>Q8TBC4\n${PARTNER_SEQ}`);
      if (url.includes("uniprotkb/search")) {
        e1Searches++;
        if (e1Searches === 1) {
          searchStarted();
          await releasePromise;
        }
        return makeJsonResponse({ results: [] });
      }
      return makeJsonResponse({}, 404);
    });

    const inFlight = analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564");
    await startedPromise;
    // Clear mid-flight so the settling search carries a stale clear epoch.
    clearNonGeneTokensCache();
    releaseSearch();
    await inFlight;

    expect(defaultCacheRegistry.getDiagnostics().multimerNonGeneTokens.size).toBe(0);

    // Next call must re-search E1 and populate the cache.
    await analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564");
    expect(e1Searches).toBe(2);
    expect(defaultCacheRegistry.getDiagnostics().multimerNonGeneTokens.size).toBe(1);

    // clearAllCaches(true) must also flush multimerNonGeneTokens.
    clearAllCaches(true);
    expect(defaultCacheRegistry.getDiagnostics().multimerNonGeneTokens.size).toBe(0);
  });

  it("resolves partners concurrently in deterministic order while isolating failures, excluding self, and deduplicating accessions", async () => {
    const delays: Record<string, number> = {
      SLC7A5: 50,
      SELFGENE: 10,
      FAIL503: 5,
      SLC7A8: 30,
      DUPGENE: 5,
      SLC7A11: 10,
    };
    const accessions: Record<string, string> = {
      SLC7A5: "Q01650",
      SELFGENE: "q13564",
      SLC7A8: "Q9UHI5",
      DUPGENE: "q9uhi5",
      SLC7A11: "Q9UPY5",
    };
    const started: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any) => {
      const url = String(typeof input === "string" ? input : input?.url);
      if (url.includes("rest.uniprot.org/uniprotkb/Q13564.json")) {
        return makeJsonResponse(makeUniprotEntry("Q13564", "NAE1", "Heterodimer with SLC7A5, SELFGENE, FAIL503, SLC7A8, DUPGENE or SLC7A11."));
      }
      if (url.includes("Q13564.fasta")) return makeJsonResponse(`>Q13564\n${SELF_SEQ}`);
      if (url.includes("uniprotkb/search")) {
        const sym = searchSymbolOf(url);
        started.push(sym);
        await new Promise(r => setTimeout(r, delays[sym] ?? 1));
        if (sym === "FAIL503") return makeJsonResponse({}, 503);
        const acc = accessions[sym];
        return makeJsonResponse(acc ? { results: [{ primaryAccession: acc }] } : { results: [] });
      }
      return makeJsonResponse({}, 404);
    });

    const res = await analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564");
    expect(started).toEqual(["SLC7A5", "SELFGENE", "FAIL503", "SLC7A8", "DUPGENE", "SLC7A11"]);
    expect(res.assembly?.partners).toEqual([
      { gene: "SLC7A5", accession: "Q01650", resolvedBy: "swissprot" },
      { gene: "SLC7A8", accession: "Q9UHI5", resolvedBy: "swissprot" },
      { gene: "SLC7A11", accession: "Q9UPY5", resolvedBy: "swissprot" },
    ]);
    // FAIL503 must not have been negative-cached.
    expect(defaultCacheRegistry.getDiagnostics().multimerNonGeneTokens.size).toBe(0);
  });

  it("overlaps partnerTask and partner FASTA prefetch with pending PDBe without refetching FASTA", async () => {
    let releasePdbe!: () => void;
    const pdbeGate = new Promise<void>(r => { releasePdbe = r; });
    let partnerFastaCalls = 0;
    let searchDoneBeforePdbe = false;
    let fastaDoneBeforePdbe = false;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any) => {
      const url = String(typeof input === "string" ? input : input?.url);
      if (url.includes("interface_residues")) {
        await pdbeGate;
        return makeJsonResponse({}, 404);
      }
      if (url.includes("rest.uniprot.org/uniprotkb/Q13564.json")) {
        return makeJsonResponse(makeUniprotEntry("Q13564", "NAE1", "Heterodimer with UBA3."));
      }
      if (url.includes("Q13564.fasta")) return makeJsonResponse(`>Q13564\n${SELF_SEQ}`);
      if (url.includes("uniprotkb/search")) {
        searchDoneBeforePdbe = true;
        return makeJsonResponse({ results: [{ primaryAccession: "Q8TBC4" }] });
      }
      if (url.includes("Q8TBC4.fasta")) {
        partnerFastaCalls++;
        fastaDoneBeforePdbe = true;
        return makeJsonResponse(`>Q8TBC4\n${PARTNER_SEQ}`);
      }
      return makeJsonResponse({}, 404);
    });

    const pending = analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564");
    for (let i = 0; i < 20 && !fastaDoneBeforePdbe; i++) {
      await new Promise(r => setTimeout(r, 5));
    }
    expect(searchDoneBeforePdbe).toBe(true);
    expect(fastaDoneBeforePdbe).toBe(true);
    releasePdbe();

    const res = await pending;
    expect(res.status).toBe("not-requested");
    expect(partnerFastaCalls).toBe(1);
    expect(res.chains?.map(c => c.accession)).toEqual(["Q13564", "Q8TBC4"]);
  });

  it("still upgrades a stated monomer to Homodimer (solved construct) when PDBe reports a solved homomer", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any) => {
      const url = String(typeof input === "string" ? input : input?.url);
      if (url.includes("rest.uniprot.org/uniprotkb/Q13564.json")) {
        return makeJsonResponse(makeUniprotEntry("Q13564", "NAE1", "Monomer."));
      }
      if (url.includes("Q13564.fasta")) return makeJsonResponse(`>Q13564\n${SELF_SEQ}`);
      if (url.includes("interface_residues")) {
        return makeJsonResponse({
          Q13564: {
            data: [{
              accession: "Q13564",
              name: "NAE1",
              allPDBEntries: ["1yov"],
              residues: [{ startIndex: 116, endIndex: 116, interactingPDBEntries: [{ pdbId: "1yov" }] }],
            }],
          },
        });
      }
      return makeJsonResponse({}, 404);
    });

    const res = await analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564");
    expect(res.status).toBe("not-requested");
    expect(res.assembly?.kind).toBe("homomer");
    expect(res.oligomericState).toBe("Homodimer (solved construct)");
    expect(res.chains?.map(c => c.id)).toEqual(["A", "B"]);
  });

  it("skips partner FASTA prefetch on reference-mismatch or empty self sequence while keeping resolved partners", async () => {
    for (const mode of ["mismatch", "empty-self"] as const) {
      clearAllCaches(true);
      clearNonGeneTokensCache();
      let partnerFastaCalls = 0;

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any) => {
        const url = String(typeof input === "string" ? input : input?.url);
        if (url.includes("rest.uniprot.org/uniprotkb/Q13564.json")) {
          return makeJsonResponse(makeUniprotEntry("Q13564", "NAE1", "Heterodimer with UBA3.", [{ accession: "Q8TBC4", gene: "UBA3" }]));
        }
        if (url.includes("Q13564.fasta")) {
          return mode === "empty-self" ? makeJsonResponse({}, 404) : makeJsonResponse(`>Q13564\n${SELF_SEQ}`);
        }
        if (url.includes("Q8TBC4.fasta")) {
          partnerFastaCalls++;
          return makeJsonResponse(`>Q8TBC4\n${PARTNER_SEQ}`);
        }
        return makeJsonResponse({}, 404);
      });

      const variant = mode === "mismatch" ? "p.Arg116Gly" : "p.Asp116Gly";
      const res = await analyzeMultimerStructure("NAE1", variant, "Q13564");
      expect(res.status).toBe("not-modelled");
      expect(res.notModelledReason).toBe(mode === "mismatch" ? "reference-mismatch" : "no-sequence");
      expect(res.assembly?.partners).toEqual([{ gene: "UBA3", accession: "Q8TBC4", resolvedBy: "interaction" }]);
      expect(partnerFastaCalls).toBe(0);
    }
  });

  it("does not launch partnerTask after abort fires during the initial UniProt reads", async () => {
    const controller = new AbortController();
    let partnerSearchCalls = 0;
    let partnerFastaCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any) => {
      const url = String(typeof input === "string" ? input : input?.url);
      if (url.includes("interface_residues")) return makeJsonResponse({}, 404);
      if (url.includes("rest.uniprot.org/uniprotkb/Q13564.json")) {
        controller.abort(new DOMException("aborted", "AbortError"));
        return makeJsonResponse(makeUniprotEntry("Q13564", "NAE1", "Heterodimer with UBA3."));
      }
      if (url.includes("Q13564.fasta")) return makeJsonResponse(`>Q13564\n${SELF_SEQ}`);
      if (url.includes("uniprotkb/search")) {
        partnerSearchCalls++;
        return makeJsonResponse({ results: [{ primaryAccession: "Q8TBC4" }] });
      }
      if (url.includes("Q8TBC4.fasta")) {
        partnerFastaCalls++;
        return makeJsonResponse(`>Q8TBC4\n${PARTNER_SEQ}`);
      }
      return makeJsonResponse({}, 404);
    });

    await expect(analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564", controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(partnerSearchCalls).toBe(0);
    expect(partnerFastaCalls).toBe(0);
  });

  it.each([
    { idx: 0, label: "empty object", body: {}, expectedError: /malformed/i },
    { idx: 1, label: "null results", body: { results: null }, expectedError: /malformed/i },
    { idx: 2, label: "missing primaryAccession", body: { results: [{}] }, expectedError: /primaryAccession/i },
  ])("throws on malformed HTTP 200 UniProt search response ($label) and does not negative-cache the token", async ({ idx, label, body, expectedError }) => {
    clearAllCaches(true);
    clearNonGeneTokensCache();
    const gene = `MALF${idx}`;
    const acc = `Q1357${idx}`;
    let searchCalls = 0;
    let recovered = false;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any) => {
      const url = String(typeof input === "string" ? input : input?.url);
      if (url.includes(`rest.uniprot.org/uniprotkb/${acc}.json`)) {
        return makeJsonResponse(makeUniprotEntry(acc, "NAE1", `Heterodimer with ${gene}.`));
      }
      if (url.includes(`${acc}.fasta`)) return makeJsonResponse(`>${acc}\n${SELF_SEQ}`);
      if (url.includes("Q8TBC4.fasta")) return makeJsonResponse(`>Q8TBC4\n${PARTNER_SEQ}`);
      if (url.includes("uniprotkb/search")) {
        searchCalls++;
        return recovered ? makeJsonResponse({ results: [{ primaryAccession: "Q8TBC4" }] }) : makeJsonResponse(body);
      }
      return makeJsonResponse({}, 404);
    });

    const first = await analyzeMultimerStructure("NAE1", "p.Asp116Gly", acc);
    expect(first.status, `${label} must fail, not report an unresolved partner`).toBe("failed");
    expect(first.notModelledReason).toBeUndefined();
    expect(first.chains).toBeUndefined();
    expect(
      errorSpy.mock.calls.some(args => args.some(a => a instanceof Error && expectedError.test(a.message))),
      `${label} must throw inside resolveGeneToUniprot`
    ).toBe(true);
    expect(defaultCacheRegistry.getDiagnostics().multimerNonGeneTokens.size, `${label} must not negative-cache`).toBe(0);

    const callsBeforeRetry = searchCalls;
    recovered = true;
    const second = await analyzeMultimerStructure("NAE1", "p.Asp116Gly", acc);
    expect(searchCalls, `${label} must retry on next call`).toBeGreaterThan(callsBeforeRetry);
    expect(second.assembly?.partners).toEqual([{ gene, accession: "Q8TBC4", resolvedBy: "swissprot" }]);
  });

  it("skips partner FASTA prefetch when signal aborts before fetchUniprotSequence(solePartnerAcc)", async () => {
    const controller = new AbortController();
    let partnerSearchCalls = 0;
    let partnerFastaCalls = 0;
    let settlePendingPdbe: (() => void) | undefined;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any, init?: any) => {
      const url = String(typeof input === "string" ? input : input?.url);
      if (url.includes("interface_residues")) {
        const sig: AbortSignal | undefined = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        return await new Promise<Response>((_, reject) => {
          let settled = false;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const finish = () => {
            if (settled) return;
            settled = true;
            if (timer !== undefined) clearTimeout(timer);
            reject(new DOMException("aborted", "AbortError"));
          };
          settlePendingPdbe = finish;
          // Settle after a brief delay so partnerTask resumes past resolvePartners with signal.aborted === true.
          const onAbort = () => {
            timer = setTimeout(finish, 20);
          };
          if (sig?.aborted) {
            onAbort();
            return;
          }
          sig?.addEventListener("abort", onAbort, { once: true });
        });
      }
      if (url.includes("rest.uniprot.org/uniprotkb/Q13564.json")) {
        return makeJsonResponse(makeUniprotEntry("Q13564", "NAE1", "Heterodimer with UBA3."));
      }
      if (url.includes("Q13564.fasta")) return makeJsonResponse(`>Q13564\n${SELF_SEQ}`);
      if (url.includes("uniprotkb/search")) {
        partnerSearchCalls++;
        controller.abort(new DOMException("aborted", "AbortError"));
        return makeJsonResponse({ results: [{ primaryAccession: "Q8TBC4" }] });
      }
      if (url.includes("Q8TBC4.fasta")) {
        partnerFastaCalls++;
        return makeJsonResponse(`>Q8TBC4\n${PARTNER_SEQ}`);
      }
      return makeJsonResponse({}, 404);
    });

    try {
      await expect(analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564", controller.signal)).rejects.toMatchObject({
        name: "AbortError",
      });
      expect(partnerSearchCalls).toBe(1);
      expect(partnerFastaCalls).toBe(0);
    } finally {
      settlePendingPdbe?.();
    }
  });

  it("rejects with AbortError and never fetches partner FASTA when aborted while resolveGeneToUniprot is pending after fast PDBe", async () => {
    const controller = new AbortController();
    let searchStarted!: () => void;
    let releaseSearch!: () => void;
    const searchStartedPromise = new Promise<void>(r => { searchStarted = r; });
    const searchGate = new Promise<void>(r => { releaseSearch = r; });
    let partnerSearchCalls = 0;
    let partnerFastaCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any) => {
      const url = String(typeof input === "string" ? input : input?.url);
      if (url.includes("interface_residues")) {
        return makeJsonResponse({}, 404);
      }
      if (url.includes("rest.uniprot.org/uniprotkb/Q13564.json")) {
        return makeJsonResponse(makeUniprotEntry("Q13564", "NAE1", "Heterodimer with UBA3."));
      }
      if (url.includes("Q13564.fasta")) return makeJsonResponse(`>Q13564\n${SELF_SEQ}`);
      if (url.includes("uniprotkb/search")) {
        partnerSearchCalls++;
        searchStarted();
        await searchGate;
        return makeJsonResponse({ results: [{ primaryAccession: "Q8TBC4" }] });
      }
      if (url.includes("Q8TBC4.fasta")) {
        partnerFastaCalls++;
        return makeJsonResponse(`>Q8TBC4\n${PARTNER_SEQ}`);
      }
      return makeJsonResponse({}, 404);
    });

    const pending = analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564", controller.signal);
    await searchStartedPromise;
    controller.abort(new DOMException("aborted", "AbortError"));
    releaseSearch();

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(partnerSearchCalls).toBe(1);
    expect(partnerFastaCalls).toBe(0);
  });
});

describe("a partner lookup with no answer is an outage, not a missing partner", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    clearAllCaches(true);
    clearJapanFoldCache();
    clearPdbeInterfaceCache();
    clearResidueCoverageCache();
    clearBoltzJobs();
    clearNonGeneTokensCache();
  });

  /** The primary entry and sequence always answer; only the partner reads are scripted. */
  const runWith = async (
    subunit: string,
    interactions: Array<{ accession: string; gene: string }>,
    partner: { search?: (symbol: string) => any; fasta?: () => any }
  ) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any) => {
      const url = String(typeof input === "string" ? input : input?.url);
      if (url.includes("rest.uniprot.org/uniprotkb/Q13564.json")) {
        return makeJsonResponse(makeUniprotEntry("Q13564", "NAE1", subunit, interactions));
      }
      if (url.includes("Q13564.fasta")) return makeJsonResponse(`>Q13564\n${SELF_SEQ}`);
      if (url.includes("Q8TBC4.fasta")) return partner.fasta ? partner.fasta() : makeJsonResponse(`>Q8TBC4\n${PARTNER_SEQ}`);
      if (url.includes("uniprotkb/search")) {
        return partner.search ? partner.search(searchSymbolOf(url)) : makeJsonResponse({ results: [] });
      }
      return makeJsonResponse({}, 404);
    });
    vi.useFakeTimers();
    try {
      const pending = analyzeMultimerStructure("NAE1", "p.Asp116Gly", "Q13564");
      await vi.runAllTimersAsync();
      const res = await pending;
      const counted = warn.mock.calls.some((args: unknown[]) => String(args[0]).includes("multimer_uniprot_outage_masked_total=1"));
      return { res, counted };
    } finally {
      vi.useRealTimers();
    }
  };

  it.each([
    { label: "HTTP 503", respond: () => makeJsonResponse({}, 503) },
    { label: "HTTP 429", respond: () => makeJsonResponse({}, 429) },
    { label: "a network error", respond: () => Promise.reject(new Error("ECONNRESET")) },
  ])("fails a curated heterodimer whose partner sequence read got $label", async ({ respond }: { respond: () => unknown }) => {
    const { res, counted } = await runWith("Heterodimer of UBA3 and NAE1.", [{ accession: "Q8TBC4", gene: "UBA3" }], { fasta: respond });
    expect(res.status).toBe("failed");
    expect(res.notModelledReason).toBeUndefined();
    expect(res.error).toBeTruthy();
    expect(counted).toBe(true);
  });

  it("still says the partner is missing when UniProt answers that the partner entry does not exist", async () => {
    const { res, counted } = await runWith(
      "Heterodimer of UBA3 and NAE1.",
      [{ accession: "Q8TBC4", gene: "UBA3" }],
      { fasta: () => makeJsonResponse("not found", 404) }
    );
    expect(res.status).toBe("not-modelled");
    expect(res.notModelledReason).toBe("heteromer-partner");
    expect(counted).toBe(false);
  });

  it("does not model the one partner that answered when the other named partner's lookup got no answer", async () => {
    // "with UBA3 or FAILX" names two partners and is not guessed between. With FAILX unread, the
    // list looked like one partner and UBA3 was folded as if it were the only one.
    const { res, counted } = await runWith("Heterodimer with UBA3 or FAILX.", [], {
      search: symbol => symbol === "UBA3" ? makeJsonResponse({ results: [{ primaryAccession: "Q8TBC4" }] }) : makeJsonResponse({}, 503),
    });
    expect(res.status).toBe("failed");
    expect(res.chains).toBeUndefined();
    expect(counted).toBe(true);
  });
});
