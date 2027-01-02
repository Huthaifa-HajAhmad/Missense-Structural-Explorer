import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { analyzePpiBinding, analyzeBindingShift, readInteractionSites } from "./ppi.ts";
import { fetchUniprotFeatures } from "./uniprot.ts";
import { CONFIG } from "../../config.ts";
import { clearBoltzJobs, clearJapanFoldCache } from "./japanfold-client.ts";
import { clearPdbeInterfaceCache } from "./pdbe-interfaces.ts";
import { clearPdbeEntryCaches, fetchEntryExperiment, fetchPdbFormat } from "./pdbe-entries.ts";
import { fetchIntactEvidence, parseIntactMitab } from "./intact.ts";
import { clearAllCaches, defaultCacheRegistry, pdbCache } from "../infra/cache.ts";
import { resetHostStateForTests } from "../infra/http-client.ts";

it("joins an unfinished IntAct lookup and keeps the answer for a retry", async () => {
  const fetch = vi.spyOn(global, "fetch").mockImplementation(async () => new Response(""));
  try {
    const early = fetchIntactEvidence("Q12756");
    const joined = fetchIntactEvidence("Q12756", new AbortController().signal);
    expect((await Promise.all([early, joined])).map(r => r.status)).toEqual(["ok", "ok"]);
    await fetchIntactEvidence("Q12756");
    expect(fetch).toHaveBeenCalledTimes(1);
    clearAllCaches(true);
    await fetchIntactEvidence("Q12756");
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    clearAllCaches(true);
    fetch.mockRestore();
  }
});

const url = (u: any) => (typeof u === "string" ? u : u.toString());
const res = (body: unknown, status = 200) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  }) as any;

/** NAE1 (Q13564) as UniProt records it: the reference variant of the earlier tab was p.Asp116Gly. */
const NAE1_JSON = {
  entryType: "UniProtKB reviewed (Swiss-Prot)",
  primaryAccession: "Q13564",
  sequence: { length: 534 },
  comments: [
    { commentType: "SUBUNIT", texts: [{ value: "Heterodimer of UBA3 and NAE1. The complex binds NEDD8 and UBE2M. Binds APP and TP53BP2." }] },
    {
      commentType: "INTERACTION",
      interactions: [
        { interactantTwo: { uniProtKBAccession: "P05067", geneName: "APP" }, numberOfExperiments: 3 },
        { interactantTwo: { uniProtKBAccession: "Q8TBC4", geneName: "UBA3" }, numberOfExperiments: 3 },
      ],
    },
  ],
  features: [
    { type: "Region", description: "Interaction with UBA3", location: { start: { value: 331 }, end: { value: 344 } } },
    { type: "Site", description: "Interaction with UBA3", location: { start: { value: 211 }, end: { value: 211 } } },
  ],
};

/** MITAB 2.5 rows as IntAct's PSICQUIC returns them (columns 0, 1, 6 and 8 are read). */
const mitab = (a: string, b: string, method: string, pubmed: string) =>
  [`uniprotkb:${a}`, `uniprotkb:${b}`, "-", "-", "-", "-", `psi-mi:"MI:0000"(${method})`, "Author (2020)", `pubmed:${pubmed}|imex:IM-1`, "taxid:9606", "taxid:9606", "-", "-", "-", "-"].join("\t");

describe("readInteractionSites", () => {
  it("reads 'Interaction with X' regions and sites, keeps ranges, and drops ligand and catalytic features", () => {
    const sites = readInteractionSites(
      [
        { type: "Region", description: "Interaction with UBA3", start: 331, end: 344 },
        { type: "Site", description: "Interaction with UBA3", start: 211, end: 211 },
        { type: "Binding site", description: "(Ligand: ATP)", start: 90, end: 90 },
        { type: "Active site", description: "Interaction with substrate", start: 120, end: 120 },
        { type: "Region", description: "Disordered", start: 1, end: 20 },
      ],
      340
    );
    expect(sites).toEqual([
      { type: "Site", start: 211, end: 211, description: "Interaction with UBA3", partners: ["UBA3"], containsVariant: false },
      { type: "Region", start: 331, end: 344, description: "Interaction with UBA3", partners: ["UBA3"], containsVariant: true },
    ]);
  });
});

describe("parseIntactMitab", () => {
  it("gathers methods and distinct studies per partner, and flags a two-hybrid-only pair", () => {
    // SLC12A4's eight UniProt partners: three Y2H assay versions in ONE paper, not three confirmations.
    const text = [
      mitab("Q9UP95", "Q9Y2T2", "two hybrid array", "32296183"),
      mitab("Q9UP95", "Q9Y2T2", "validated two hybrid", "32296183"),
      mitab("Q9Y2T2", "Q9UP95", "two hybrid prey pooling approach", "32296183"),
      mitab("Q9UP95", "P17931", "anti tag coimmunoprecipitation", "33961781"),
    ].join("\n");
    const by = parseIntactMitab(text, "Q9UP95");
    expect(by.get("Q9Y2T2")).toEqual({
      methods: ["two hybrid array", "two hybrid prey pooling approach", "validated two hybrid"],
      pubmed: ["32296183"],
      twoHybridOnly: true,
    });
    expect(by.get("P17931")).toMatchObject({ twoHybridOnly: false, pubmed: ["33961781"] });
  });

  it("names the partner's species when IntAct records it as not human (SOD1 with mouse chromogranin A)", () => {
    const row = mitab("P00441", "P26339", "anti bait coimmunoprecipitation", "16369483").split("\t");
    row[10] = "taxid:10090(mouse)|taxid:10090(Mus musculus)";
    const by = parseIntactMitab([row.join("\t"), mitab("P00441", "P04406", "anti bait coimmunoprecipitation", "29128334")].join("\n"), "P00441");
    expect(by.get("P26339")?.organism).toBe("mouse");
    expect(by.get("P04406")).not.toHaveProperty("organism");
  });
});

describe("analyzePpiBinding", () => {
  beforeEach(() => {
    clearAllCaches(true);
    clearJapanFoldCache();
    clearPdbeInterfaceCache();
    resetHostStateForTests();
    vi.restoreAllMocks();
  });

  it("returns STRING's physical and functional lists, curated partners with IntAct evidence, and mapped sites", async () => {
    const asked: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (u: any) => {
      const s = url(u);
      asked.push(s);
      if (s.includes("string-db.org/api/json/version")) return res([{ string_version: "12.5" }]);
      if (s.includes("string-db.org")) {
        return res([
          { preferredName_A: "NAE1", preferredName_B: "UBA3", score: 0.999 },
          { preferredName_A: "NAE1", preferredName_B: "UBE2F", score: 0.976 },
          // No score: skipped, never defaulted to a band floor.
          { preferredName_A: "NAE1", preferredName_B: "NOSCORE" },
        ]);
      }
      if (s.includes("psicquic")) return res(mitab("Q13564", "P05067", "anti tag coimmunoprecipitation", "111"));
      if (s.includes("rest.uniprot.org")) return res(NAE1_JSON);
      return res({}, 500);
    });

    const result = await analyzePpiBinding("NAE1", "p.Asp116Gly", "Q13564");

    expect(result.position).toBe(116);
    expect(result.string?.physical?.map(p => p.partner)).toEqual(["UBA3", "UBE2F"]);
    expect(result.string).toMatchObject({ limit: 500, minScore: 0.15 });
    expect(result.stringVersion).toBe("12.5");
    expect(asked.some(s => s.includes("network_type=physical") && s.includes("required_score=150"))).toBe(true);
    expect(result.curatedInteractions?.find(c => c.gene === "APP")?.evidence).toMatchObject({ twoHybridOnly: false, pubmed: ["111"] });
    expect(result.curatedInteractions?.find(c => c.gene === "UBA3")?.evidence).toBeNull();
    expect(result.interactionSites?.map(s => [s.start, s.end, s.containsVariant])).toEqual([[211, 211, false], [331, 344, false]]);
    expect(result.lookups).toEqual({ stringPartners: "ok", stringPhysical: "ok", intact: "ok", uniprot: "ok" });
    // Solved interfaces are read once, by the assembly service.
    expect(result.observedInterfaces).toBeUndefined();
    expect(result).not.toHaveProperty("bindingShift");
  });

  it("reports a failed lookup as failed rather than as an empty answer", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => res({}, 500));
    const result = await analyzePpiBinding("PPIFAILGENE", "p.Ala1Val", "P99999");
    expect(result.stringPartners).toEqual([]);
    expect(result.interactionSites).toEqual([]);
    expect(result.lookups).toEqual({ stringPartners: "failed", stringPhysical: "failed", intact: "failed", uniprot: "failed" });
  });

  it("keeps a real empty answer distinct from a failure", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (u: any) => (url(u).includes("string-db.org") ? res([]) : res({}, 500)));
    const result = await analyzePpiBinding("PPIEMPTYGENE", "p.Ala1Val", "P99998");
    expect(result.string?.physical).toEqual([]);
    expect(result.lookups?.stringPhysical).toBe("ok");
  });

  it("marks the UniProt and IntAct lookups as skipped when no accession was resolved", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (u: any) =>
      url(u).includes("string-db.org") ? res([{ preferredName_A: "PPISKIPGENE", preferredName_B: "PARTNER", score: 0.9 }]) : res({}, 500)
    );
    const result = await analyzePpiBinding("PPISKIPGENE", "p.Ala1Val", undefined);
    expect(result.lookups).toEqual({ stringPartners: "ok", stringPhysical: "ok", intact: "skipped", uniprot: "skipped" });
  });

  it("degrades only IntAct to failed when IntAct exceeds the server PPI lookup budget", async () => {
    const origBudget = CONFIG.timeouts.ppiLookupBudgetMs;
    (CONFIG.timeouts as any).ppiLookupBudgetMs = 120;
    let intactAborted = false;
    try {
      vi.spyOn(globalThis, "fetch").mockImplementation((u: any, init: any) => {
        const s = url(u);
        if (s.includes("string-db.org/api/json/version")) return Promise.resolve(res([{ string_version: "12.5" }]));
        if (s.includes("string-db.org")) {
          return Promise.resolve(res([{ preferredName_A: "FGFR3", preferredName_B: "FGF1", score: 0.99 }]));
        }
        if (s.includes("rest.uniprot.org/uniprotkb")) return Promise.resolve(res(NAE1_JSON));
        if (s.includes("rest.uniprot.org/uniparc") || s.includes("interpro")) return Promise.resolve(res({}, 404));
        if (s.includes("psicquic")) {
          return new Promise((_resolve, reject) => {
            if (init?.signal?.aborted) {
              intactAborted = true;
              reject(init.signal.reason ?? new DOMException("Aborted", "AbortError"));
              return;
            }
            init?.signal?.addEventListener("abort", () => {
              intactAborted = true;
              reject(init.signal.reason ?? new DOMException("Aborted", "AbortError"));
            }, { once: true });
          });
        }
        return Promise.resolve(res({}, 500));
      });

      const result = await analyzePpiBinding("FGFR3", "p.Gly380Arg", "P22607");
      expect(intactAborted).toBe(true);
      expect(result.status).toBe("success");
      expect(result.string?.physical?.map(p => p.partner)).toEqual(["FGF1"]);
      expect(result.curatedInteractions?.map(c => c.gene)).toEqual(["APP", "UBA3"]);
      expect(result.lookups).toEqual({
        stringPartners: "ok",
        stringPhysical: "ok",
        intact: "failed",
        uniprot: "ok",
      });
    } finally {
      (CONFIG.timeouts as any).ppiLookupBudgetMs = origBudget;
    }
  });

  it("degrades STRING to failed when STRING exceeds the server PPI lookup budget while keeping UniProt and IntAct", async () => {
    const origBudget = CONFIG.timeouts.ppiLookupBudgetMs;
    (CONFIG.timeouts as any).ppiLookupBudgetMs = 120;
    let stringAborts = 0;
    try {
      vi.spyOn(globalThis, "fetch").mockImplementation((u: any, init: any) => {
        const s = url(u);
        if (s.includes("string-db.org")) {
          return new Promise((_resolve, reject) => {
            if (init?.signal?.aborted) {
              stringAborts++;
              reject(init.signal.reason ?? new DOMException("Aborted", "AbortError"));
              return;
            }
            init?.signal?.addEventListener("abort", () => {
              stringAborts++;
              reject(init.signal.reason ?? new DOMException("Aborted", "AbortError"));
            }, { once: true });
          });
        }
        if (s.includes("psicquic")) return Promise.resolve(res(mitab("P22608", "P05067", "anti tag coimmunoprecipitation", "111")));
        if (s.includes("rest.uniprot.org/uniprotkb")) return Promise.resolve(res(NAE1_JSON));
        if (s.includes("rest.uniprot.org/uniparc") || s.includes("interpro")) return Promise.resolve(res({}, 404));
        return Promise.resolve(res({}, 500));
      });

      const result = await analyzePpiBinding("FGFR3DEGRADE", "p.Gly380Arg", "P22608");
      expect(stringAborts).toBeGreaterThan(0);
      expect(result.status).toBe("success");
      expect(result.curatedInteractions?.find(c => c.gene === "APP")?.evidence).toMatchObject({ pubmed: ["111"] });
      expect(result.lookups).toEqual({
        stringPartners: "failed",
        stringPhysical: "failed",
        intact: "ok",
        uniprot: "ok",
      });
    } finally {
      (CONFIG.timeouts as any).ppiLookupBudgetMs = origBudget;
    }
  });

  it("propagates caller signal abort without cancelling a shared UniProt cache fill", async () => {
    const callerController = new AbortController();
    let resolveUniprot: ((value: any) => void) | undefined;
    let uniprotFetchAborted = false;
    let upstreamAborts = 0;
    let stringOrIntactCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation((u: any, init: any) => {
      const s = url(u);
      if (s.includes("rest.uniprot.org/uniprotkb")) {
        init?.signal?.addEventListener("abort", () => {
          uniprotFetchAborted = true;
        }, { once: true });
        return new Promise((resolve) => {
          resolveUniprot = resolve;
        });
      }
      if (s.includes("rest.uniprot.org/uniparc") || s.includes("interpro")) return Promise.resolve(res({}, 404));
      if (s.includes("string-db.org") || s.includes("psicquic")) {
        stringOrIntactCalls++;
        return new Promise((_resolve, reject) => {
          if (init?.signal?.aborted) {
            upstreamAborts++;
            reject(init.signal.reason ?? new DOMException("Aborted", "AbortError"));
            return;
          }
          init?.signal?.addEventListener("abort", () => {
            upstreamAborts++;
            reject(init.signal.reason ?? new DOMException("Aborted", "AbortError"));
          }, { once: true });
        });
      }
      return Promise.resolve(res({}, 500));
    });

    const sharedUniprotPromise = fetchUniprotFeatures("P22609");
    const ppiPromise = analyzePpiBinding("FGFR3ABORT", "p.Gly380Arg", "P22609", callerController.signal);

    await vi.waitFor(() => {
      expect(resolveUniprot).toBeTypeOf("function");
      expect(stringOrIntactCalls).toBeGreaterThan(0);
    });
    callerController.abort();

    await expect(ppiPromise).rejects.toMatchObject({ name: "AbortError" });
    expect(upstreamAborts).toBeGreaterThan(0);
    expect(uniprotFetchAborted).toBe(false);

    resolveUniprot!(res(NAE1_JSON));
    const sharedFeatures = await sharedUniprotPromise;
    expect(sharedFeatures?.sequenceLength).toBe(534);
  });

  it("settles with all lookups marked failed when STRING, UniProt, and IntAct all hang past the server budget", async () => {
    const origBudget = CONFIG.timeouts.ppiLookupBudgetMs;
    (CONFIG.timeouts as any).ppiLookupBudgetMs = 120;
    let stringOrIntactAborts = 0;
    let resolveUniprot: ((value: any) => void) | undefined;
    try {
      vi.spyOn(globalThis, "fetch").mockImplementation((u: any, init: any) => {
        const s = url(u);
        if (s.includes("rest.uniprot.org/uniprotkb")) {
          return new Promise((resolve) => {
            resolveUniprot = resolve;
          });
        }
        if (s.includes("rest.uniprot.org/uniparc") || s.includes("interpro")) return Promise.resolve(res({}, 404));
        if (s.includes("string-db.org") || s.includes("psicquic")) {
          return new Promise((_resolve, reject) => {
            if (init?.signal?.aborted) {
              stringOrIntactAborts++;
              reject(init.signal.reason ?? new DOMException("Aborted", "AbortError"));
              return;
            }
            init?.signal?.addEventListener("abort", () => {
              stringOrIntactAborts++;
              reject(init.signal.reason ?? new DOMException("Aborted", "AbortError"));
            }, { once: true });
          });
        }
        return Promise.resolve(res({}, 500));
      });

      const result = await analyzePpiBinding("FGFR3ALLHANG", "p.Gly380Arg", "P22610");
      expect(stringOrIntactAborts).toBeGreaterThan(0);
      expect(result.status).toBe("success");
      expect(result.stringPartners).toEqual([]);
      expect(result.curatedInteractions).toEqual([]);
      expect(result.interactionSites).toEqual([]);
      expect(result.lookups).toEqual({
        stringPartners: "failed",
        stringPhysical: "failed",
        intact: "failed",
        uniprot: "failed",
      });
    } finally {
      resolveUniprot?.(res({}, 500));
      (CONFIG.timeouts as any).ppiLookupBudgetMs = origBudget;
    }
  });
});

describe("analyzeBindingShift", () => {
  const WT = "M" + "A".repeat(114) + "D" + "A".repeat(20); // residue 116 is Asp
  const PARTNER = "M" + "K".repeat(60);
  const COMPLEX = "ATOM      1  N   ASP A 116      11.1  12.2  13.3  1.00 20.00           N\nATOM      2  N   LYS B  10      14.1  15.2  16.3  1.00 20.00           N";
  const SOLVED = "ATOM      1  N   ASP A 216      11.1  12.2  13.3  1.00 20.00           N";

  beforeEach(() => {
    clearAllCaches(true);
    clearJapanFoldCache();
    clearBoltzJobs();
    clearPdbeInterfaceCache();
    clearPdbeEntryCaches();
    resetHostStateForTests();
    vi.restoreAllMocks();
  });

  /** PDBe: `iface` for interface_residues (404 = no solved complex); 1abc has residue 116 at author number 216. */
  function mockServices(opts: {
    iface: unknown | 404 | 503;
    boltzBodies?: any[];
    /**
     * What RCSB answers for 1ABC.pdb. `false` is 404, the answer for an entry that exists only as
     * mmCIF. 403 is a refusal handed straight back to the reader: `fetchWithRetry` retries 429 and
     * 5xx and throws when they run out, so only a 4xx reaches `fetchPdbFormat`'s own status rule.
     */
    pdbFormat?: boolean | 403 | "no-atoms";
    coverage?: boolean | "no-length";
    /**
     * What PDBe answers for the residue listing. `false` is 503, which `fetchWithRetry` turns into a
     * throw after its retries; 403 is returned to the reader as a non-ok response instead, which is
     * the case `getJson`'s own 404-or-nothing rule decides. Both mean the same: no answer.
     */
    residueListing?: boolean | 403;
    /**
     * What RCSB's GraphQL answers about the entries. `false` is 503, which `fetchWithRetry` turns into
     * a throw: `readEntryKinds` then returns null, `entryKinds` is `"failed"`, and NO entry can be
     * told apart as an amyloid fibril or a crystal-packing contact. Default answers with neither.
     */
    entryKinds?: boolean;
    /**
     * What PDBe answers for `entry/experiment/1abc`. 403 is handed back to the reader (its own status
     * rule), 503 becomes a throw after `fetchWithRetry`'s retries. Both mean the same: no answer.
     */
    experiment?: 403 | 503;
  }) {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (u: any, init: any) => {
      const s = url(u);
      if (s.includes("Q13564.fasta")) return res(`>sp|Q13564\n${WT}\n`);
      if (s.includes("Q8TBC4.fasta")) return res(`>sp|Q8TBC4\n${PARTNER}\n`);
      if (s.includes("interface_residues")) {
        return opts.iface === 404 || opts.iface === 503 ? res({}, opts.iface) : res(opts.iface);
      }
      if (s.includes("uniprot/unipdb/Q13564")) {
        return opts.coverage === false
          ? res({}, 500)
          : res({
              Q13564: {
                ...(opts.coverage === "no-length" ? {} : { length: WT.length }),
                data: [
                  { accession: "1abc", residues: [{ startIndex: 1, endIndex: WT.length, observed: "Y" }] },
                  { accession: "2xyz", residues: [{ startIndex: 1, endIndex: WT.length, observed: "Y" }] },
                ],
              },
            });
      }
      if (s.includes("entry/experiment/1abc")) {
        if (opts.experiment) return res({}, opts.experiment);
        return res({ "1abc": [{ experimental_method: "X-ray diffraction", resolution: 2.1 }] });
      }
      if (s.includes("entry/experiment/2xyz")) return res({ "2xyz": [{ experimental_method: "X-ray diffraction", resolution: 3.4 }] });
      if (s.includes("mappings/uniprot/1abc")) return res({ "1abc": { UniProt: { Q13564: { mappings: [{ chain_id: "A", unp_start: 1, unp_end: 136, start: { residue_number: 1 } }] } } } });
      if (s.includes("residue_listing/") && s.includes("/chain/A")) {
        if (opts.residueListing === false) return res({}, 503);
        if (opts.residueListing === 403) return res({}, 403);
        if (!s.includes("residue_listing/1abc/")) return res({}, 500);
        return res({ "1abc": { molecules: [{ chains: [{ residues: [{ residue_number: 116, author_residue_number: 216, author_insertion_code: "", residue_name: "ASP", observed_ratio: 1 }] }] }] } });
      }
      if (s.includes("files.rcsb.org/download/1ABC.pdb")) {
        if (opts.pdbFormat === false) return res("", 404);
        if (opts.pdbFormat === 403) return res("", 403);
        // A 200 carrying a proxy or error page instead of coordinates.
        if (opts.pdbFormat === "no-atoms") return res("<html>Service Unavailable</html>");
        return res(SOLVED);
      }
      if (s.includes("data.rcsb.org/graphql")) {
        if (opts.entryKinds === false) return res({}, 503);
        return res({ data: { entries: [
          { rcsb_id: "1ABC", struct: { title: "NAE1 dimer" }, struct_keywords: { pdbx_keywords: "LIGASE" } },
          { rcsb_id: "2XYZ", struct: { title: "NAE1 complex" }, struct_keywords: { pdbx_keywords: "LIGASE" } },
        ] } });
      }
      // PDBe holds no UniProt mapping for this entry, so the loop moves past it without an outage.
      if (s.includes("mappings/uniprot/2xyz")) return res({}, 404);
      if (s.includes("/v1/predictions")) {
        opts.boltzBodies?.push(JSON.parse(init.body));
        return res({ status: "success", complexPdb: COMPLEX, ipTm: 0.86, pTm: 0.8, interfaceContacts: [] });
      }
      return res({}, 500);
    });
  }

  const IFACE = {
    Q13564: {
      data: [
        {
          accession: "Q8TBC4",
          name: "NEDD8-activating enzyme E1 catalytic subunit",
          allPDBEntries: ["1abc", "2xyz"],
          residues: [{ startIndex: 116, endIndex: 116, interactingPDBEntries: [{ pdbId: "2xyz" }, { pdbId: "1abc" }] }],
        },
      ],
    },
  };

  it("scores the substitution on a SOLVED complex, best resolution first, in the entry's author numbering", async () => {
    // DDMut-PPI was trained on experimental wild types; a model was used even when solved complexes existed.
    const bodies: any[] = [];
    mockServices({ iface: IFACE, boltzBodies: bodies });
    const ddmut = await import("../stability/ddmut-ppi.ts");
    const spy = vi.spyOn(ddmut, "evaluateDdmutPpi").mockResolvedValue({ status: "done", result: { ddgBind: -1.42, distanceToInterface: null, provenance: "DDMut-PPI" } });

    const shift = await analyzeBindingShift("NAE1", "p.Asp116Gly", "Q13564", []);

    expect(bodies).toHaveLength(0);
    expect(spy).toHaveBeenCalledWith(SOLVED, "A", "D216G", 20000, undefined);
    expect(shift).toMatchObject({
      status: "ok",
      ddgBind: -1.42,
      signConvention: "negative-weakens",
      mutation: "D216G",
      wildType: { source: "experimental", pdbId: "1abc", resolution: 2.1, chain: "A", authorResidue: 216 },
    });
    expect(shift).not.toHaveProperty("classification");
  });

  it("refuses to score DDMut-PPI on solved entries when PDBe coverage failed so short peptides cannot be ruled out", async () => {
    const bodies: any[] = [];
    mockServices({ iface: IFACE, boltzBodies: bodies, coverage: false });
    const ddmut = await import("../stability/ddmut-ppi.ts");
    const spy = vi.spyOn(ddmut, "evaluateDdmutPpi");
    const shift = await analyzeBindingShift("NAE1", "p.Asp116Gly", "Q13564", [
      { id: "A", accession: "Q13564" },
      { id: "B", accession: "Q8TBC4" },
    ]);
    // 2026-12-27: this asserted `not-applicable` ("Not measured" on the panel, with no retry offered),
    // which is what the app says when a check ANSWERED and did not verify the span. PDBe answering
    // nothing is an outage, and the panel now reports it as one. The refusal to score is unchanged.
    expect(shift.status).toBe("failed");
    expect(shift.reason).toMatch(/could not be read/i);
    expect(bodies).toHaveLength(0);
    expect(spy).not.toHaveBeenCalled();
  });

  it("refuses to score DDMut-PPI when PDBe coverage omits protein length so peptide spans cannot be checked", async () => {
    const bodies: any[] = [];
    mockServices({ iface: IFACE, boltzBodies: bodies, coverage: "no-length" });
    const ddmut = await import("../stability/ddmut-ppi.ts");
    const spy = vi.spyOn(ddmut, "evaluateDdmutPpi");
    const shift = await analyzeBindingShift("NAE1", "p.Asp116Gly", "Q13564", [
      { id: "A", accession: "Q13564" },
      { id: "B", accession: "Q8TBC4" },
    ]);
    expect(shift.status).toBe("not-applicable");
    expect(shift.reason).toMatch(/short peptide fragments could not be ruled out/i);
    expect(bodies).toHaveLength(0);
    expect(spy).not.toHaveBeenCalled();
  });

  it("does not estimate a binding change when solved complexes exist and none has the residue at the interface", async () => {
    mockServices({ iface: { Q13564: { data: [{ ...IFACE.Q13564.data[0], residues: [{ startIndex: 300, endIndex: 300, interactingPDBEntries: [{ pdbId: "1abc" }] }] }] } } });
    const ddmut = await import("../stability/ddmut-ppi.ts");
    const spy = vi.spyOn(ddmut, "evaluateDdmutPpi");
    const shift = await analyzeBindingShift("NAE1", "p.Asp116Gly", "Q13564", [
      { id: "A", accession: "Q13564" },
      { id: "B", accession: "Q8TBC4" },
    ]);
    expect(shift.status).toBe("not-applicable");
    expect(shift.reason).toMatch(/not at the interface in any of the 2 solved complexes/);
    expect(spy).not.toHaveBeenCalled();
  });

  it("never scores on an amyloid fibril: a residue at the interface only in fibrils gets no binding change", async () => {
    // SOD1 Ala5: the plan read "DDMut-PPI on a solved complex where Ala5 is at the interface (7VZF, 9JBO, 9JBP…)",
    // all four amyloid fibrils. A fibril is chains stacked along an axis, not a binding complex.
    vi.spyOn(globalThis, "fetch").mockImplementation(async (u: any) => {
      const s = url(u);
      if (s.includes("Q13564.fasta")) return res(`>sp|Q13564\n${WT}\n`);
      if (s.includes("interface_residues")) {
        return res({
          Q13564: {
            data: [
              {
                accession: "Q13564",
                name: "NAE1",
                residues: [
                  { startIndex: 116, endIndex: 116, interactingPDBEntries: [{ pdbId: "7fib" }] },
                  { startIndex: 120, endIndex: 120, interactingPDBEntries: [{ pdbId: "1abc" }] },
                ],
              },
            ],
          },
        });
      }
      if (s.includes("data.rcsb.org/graphql")) {
        return res({
          data: {
            entries: [
              { rcsb_id: "7FIB", struct: { title: "Amyloid fibril of NAE1" }, struct_keywords: { pdbx_keywords: "PROTEIN FIBRIL" } },
              { rcsb_id: "1ABC", struct: { title: "NAE1 dimer" }, struct_keywords: { pdbx_keywords: "LIGASE" } },
            ],
          },
        });
      }
      return res({}, 500);
    });
    const ddmut = await import("../stability/ddmut-ppi.ts");
    const spy = vi.spyOn(ddmut, "evaluateDdmutPpi");
    const shift = await analyzeBindingShift("NAE1", "p.Asp116Gly", "Q13564", []);
    expect(shift.status).toBe("not-applicable");
    expect(shift.reason).toMatch(/not at the interface in the one solved complex/);
    expect(spy).not.toHaveBeenCalled();
  });

  it("models the WILD-TYPE complex only when no solved complex exists, keeping DDMut-PPI's sign", async () => {
    // The defect this pins: the variant complex (which already carries Gly116) was sent as the wild type.
    const bodies: any[] = [];
    mockServices({ iface: 404, boltzBodies: bodies });
    const ddmut = await import("../stability/ddmut-ppi.ts");
    const spy = vi.spyOn(ddmut, "evaluateDdmutPpi").mockResolvedValue({ status: "done", result: { ddgBind: -1.42, distanceToInterface: null, provenance: "DDMut-PPI" } });

    const shift = await analyzeBindingShift("NAE1", "p.Asp116Gly", "Q13564", [
      { id: "A", accession: "Q13564", gene: "NAE1" },
      { id: "B", accession: "Q8TBC4", gene: "UBA3" },
    ]);

    expect(bodies).toHaveLength(1);
    expect(bodies[0].chains[0].sequence[115]).toBe("D");
    expect(bodies[0].chains[1].sequence).toBe(PARTNER);
    expect(spy).toHaveBeenCalledWith(COMPLEX, "A", "D116G", 20000, undefined);
    expect(shift).toMatchObject({ status: "ok", ddgBind: -1.42, mutation: "D116G", wildType: { source: "boltz-2-model", ipTm: 0.86 } });
  });

  it("refuses a variant whose reference residue does not match the sequence", async () => {
    mockServices({ iface: 404 });
    const shift = await analyzeBindingShift("NAE1", "p.Arg116Gly", "Q13564", [
      { id: "A", accession: "Q13564" },
      { id: "B", accession: "Q8TBC4" },
    ]);
    expect(shift.status).toBe("not-applicable");
    expect(shift.ddgBind).toBeNull();
  });

  it("refuses a chain A that is not the analysed protein", async () => {
    mockServices({ iface: 404 });
    const swapped = await analyzeBindingShift("NAE1", "p.Asp116Gly", "Q13564", [
      { id: "A", accession: "Q8TBC4" },
      { id: "B", accession: "Q13564" },
    ]);
    expect(swapped.status).toBe("not-applicable");
  });

  /**
   * An unreachable PDBe is not "this protein has no solved complex".
   *
   * `experimentalWildType` collapsed both into `kind: "none"`, and `analyzeBindingShift` falls through
   * from `none` to Boltz-2 — so a PDBe outage made the app MODEL a complex and report a ΔΔG_bind
   * measured on that model, in the one case its own documentation reserves for "no solved complex of
   * the protein exists". The number reaches the Energetics panel with `source: "boltz-2-model"` and
   * nothing says a solved complex was available and merely unreachable.
   */
  it("does not model a complex when PDBe could not say whether a solved one exists", async () => {
    const bodies: any[] = [];
    mockServices({ iface: 503, boltzBodies: bodies });
    const ddmut = await import("../stability/ddmut-ppi.ts");
    const spy = vi.spyOn(ddmut, "evaluateDdmutPpi");
    const shift = await analyzeBindingShift("NAE1", "p.Asp116Gly", "Q13564", [
      { id: "A", accession: "Q13564", gene: "NAE1" },
      { id: "B", accession: "Q8TBC4", gene: "UBA3" },
    ]);
    expect(shift.status, "an outage is not a finished answer").toBe("failed");
    expect(shift.reason).toMatch(/could not be read from PDBe/i);
    expect(bodies, "no complex was modelled").toHaveLength(0);
    expect(spy).not.toHaveBeenCalled();
  });

  it("does not report an unusable entry when PDBe could not say where the residue sits", async () => {
    const bodies: any[] = [];
    mockServices({ iface: IFACE, boltzBodies: bodies, residueListing: false });
    const ddmut = await import("../stability/ddmut-ppi.ts");
    const spy = vi.spyOn(ddmut, "evaluateDdmutPpi");
    const shift = await analyzeBindingShift("NAE1", "p.Asp116Gly", "Q13564", [
      { id: "A", accession: "Q13564", gene: "NAE1" },
      { id: "B", accession: "Q8TBC4", gene: "UBA3" },
    ]);
    expect(shift.status).toBe("failed");
    expect(shift.reason, "not one of the three definitive causes").not.toMatch(/only available as mmCIF/i);
    expect(bodies).toHaveLength(0);
    expect(spy).not.toHaveBeenCalled();
  });

  it("moves past an entry RCSB serves only as mmCIF, which is an answer about that entry", async () => {
    const bodies: any[] = [];
    mockServices({ iface: IFACE, boltzBodies: bodies, pdbFormat: false });
    const ddmut = await import("../stability/ddmut-ppi.ts");
    vi.spyOn(ddmut, "evaluateDdmutPpi").mockResolvedValue({ status: "done", result: { ddgBind: -1.1, distanceToInterface: null, provenance: "DDMut-PPI" } });
    const shift = await analyzeBindingShift("NAE1", "p.Asp116Gly", "Q13564", [
      { id: "A", accession: "Q13564", gene: "NAE1" },
      { id: "B", accession: "Q8TBC4", gene: "UBA3" },
    ]);
    expect(shift.status, "RCSB answered about every entry, so this is a finished search").not.toBe("failed");
    expect(bodies, "with no usable solved entry the complex is modelled, as documented").toHaveLength(1);
  });

  it("stops when RCSB refuses the entry's coordinates rather than saying it has none", async () => {
    const bodies: any[] = [];
    mockServices({ iface: IFACE, boltzBodies: bodies, pdbFormat: 403 });
    const ddmut = await import("../stability/ddmut-ppi.ts");
    const spy = vi.spyOn(ddmut, "evaluateDdmutPpi");
    const shift = await analyzeBindingShift("NAE1", "p.Asp116Gly", "Q13564", [
      { id: "A", accession: "Q13564", gene: "NAE1" },
      { id: "B", accession: "Q8TBC4", gene: "UBA3" },
    ]);
    expect(shift.status).toBe("failed");
    expect(shift.reason).toMatch(/HTTP 403/);
    expect(bodies).toHaveLength(0);
    expect(spy).not.toHaveBeenCalled();
  });

  it("treats a PDBe refusal it is handed, not thrown, as no answer either", async () => {
    // 403 is returned to `getJson` as a non-ok response: `fetchWithRetry` retries 5xx and 429 and
    // throws when they run out, but hands a 4xx straight back. Only 404 is an answer about the entry.
    const bodies: any[] = [];
    mockServices({ iface: IFACE, boltzBodies: bodies, residueListing: 403 });
    const ddmut = await import("../stability/ddmut-ppi.ts");
    const spy = vi.spyOn(ddmut, "evaluateDdmutPpi");
    const shift = await analyzeBindingShift("NAE1", "p.Asp116Gly", "Q13564", [
      { id: "A", accession: "Q13564", gene: "NAE1" },
      { id: "B", accession: "Q8TBC4", gene: "UBA3" },
    ]);
    expect(shift.status).toBe("failed");
    expect(shift.reason).toMatch(/HTTP 403/);
    expect(bodies).toHaveLength(0);
    expect(spy).not.toHaveBeenCalled();
  });

  it("does not score a solved entry when RCSB could not say whether it is an amyloid fibril", async () => {
    // Fibril stacking, crystal-packing contacts and short peptide fragments are not native binding
    // complexes, and DDMut-PPI must never be put on one. The filter that excludes them reads a
    // `context` that only RCSB's entry reading can set, so when that reading fails EVERY entry looks
    // native. The residue-coverage and peptide checks already refuse on their own outage; this one
    // did not, so an RCSB outage put DDMut-PPI on whatever the entry really is and reported the
    // result as experimental.
    const bodies: any[] = [];
    mockServices({ iface: IFACE, boltzBodies: bodies, entryKinds: false });
    const ddmut = await import("../stability/ddmut-ppi.ts");
    const spy = vi.spyOn(ddmut, "evaluateDdmutPpi");
    const shift = await analyzeBindingShift("NAE1", "p.Asp116Gly", "Q13564", []);
    expect(shift.status, "RCSB gave no answer, so nothing is known about these entries").toBe("failed");
    expect(shift.reason).toMatch(/fibril|crystal/i);
    expect(spy, "no binding change is estimated on an entry of unknown kind").not.toHaveBeenCalled();
    expect(bodies, "and the outage is not answered by modelling one instead").toHaveLength(0);
  });

  it("still scores on a solved entry once RCSB says it is neither a fibril nor a crystal contact", async () => {
    const bodies: any[] = [];
    mockServices({ iface: IFACE, boltzBodies: bodies, entryKinds: true });
    const ddmut = await import("../stability/ddmut-ppi.ts");
    const spy = vi.spyOn(ddmut, "evaluateDdmutPpi")
      .mockResolvedValue({ status: "done", result: { ddgBind: -1.42, distanceToInterface: null, provenance: "DDMut-PPI" } });
    const shift = await analyzeBindingShift("NAE1", "p.Asp116Gly", "Q13564", []);
    expect(shift).toMatchObject({ status: "ok", ddgBind: -1.42, wildType: { source: "experimental", pdbId: "1abc" } });
    expect(spy).toHaveBeenCalled();
  });

  it.each([
    ["refuses it", 403 as const],
    ["does not answer at all", 503 as const],
  ])("reports an outage, not an unusable entry, when PDBe %s for the entry's method", async (_label, status) => {
    // `fetchEntryExperiment` reads method and resolution for every candidate entry at once. Before
    // 2026-12-27 a failure there escaped `experimentalWildType` entirely, and the route's own catch
    // answered the client HTTP 400 BAD_REQUEST — "your request was malformed" for a provider outage.
    const bodies: any[] = [];
    mockServices({ iface: IFACE, boltzBodies: bodies, entryKinds: true, experiment: status });
    const ddmut = await import("../stability/ddmut-ppi.ts");
    const spy = vi.spyOn(ddmut, "evaluateDdmutPpi");
    const shift = await analyzeBindingShift("NAE1", "p.Asp116Gly", "Q13564", []);
    expect(shift.status).toBe("failed");
    expect(shift.reason).toMatch(/could not be read/i);
    expect(spy).not.toHaveBeenCalled();
    expect(bodies, "an outage is not answered by modelling a complex instead").toHaveLength(0);
  });

  it("treats a coordinate file served without ATOM records as no answer, not as an mmCIF-only entry", async () => {
    // A 200 carrying a proxy or error page is not coordinates. Reading it as "RCSB has no legacy PDB
    // file for this entry" moved the search past an entry that exists, and the body would have been
    // kept as that entry's coordinates for 24 hours.
    const bodies: any[] = [];
    mockServices({ iface: IFACE, boltzBodies: bodies, entryKinds: true, pdbFormat: "no-atoms" });
    const ddmut = await import("../stability/ddmut-ppi.ts");
    const spy = vi.spyOn(ddmut, "evaluateDdmutPpi");
    const shift = await analyzeBindingShift("NAE1", "p.Asp116Gly", "Q13564", []);
    expect(shift.status).toBe("failed");
    expect(shift.reason).toMatch(/ATOM/i);
    expect(spy).not.toHaveBeenCalled();
  });

  it.each([
    ["while the entries' methods are read", "entry/experiment/1abc"],
    ["while the residue's position is read", "mappings/uniprot/1abc"],
  ])("lets a caller's cancellation %s through instead of reporting it as a provider outage", async (_label, cancelAt) => {
    // Both entry-reading catches re-throw an `AbortError` on purpose: the caller has gone, and a
    // cancelled read is not PDBe failing. Without the re-throw the run reports `status: "failed"`
    // with a provider's name on it, which a reader would take as an outage that did not happen.
    const controller = new AbortController();
    const abort = Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (u: any) => {
      const s2 = url(u);
      if (s2.includes("Q13564.fasta")) return res(`>sp|Q13564\n${WT}\n`);
      if (s2.includes("Q8TBC4.fasta")) return res(`>sp|Q8TBC4\n${PARTNER}\n`);
      if (s2.includes("interface_residues")) return res(IFACE);
      if (s2.includes("uniprot/unipdb/Q13564")) {
        return res({ Q13564: { length: WT.length, data: [
          { accession: "1abc", residues: [{ startIndex: 1, endIndex: WT.length, observed: "Y" }] },
        ] } });
      }
      if (s2.includes("data.rcsb.org/graphql")) {
        return res({ data: { entries: [{ rcsb_id: "1ABC", struct: { title: "NAE1 dimer" }, struct_keywords: { pdbx_keywords: "LIGASE" } }] } });
      }
      // The caller cancels at whichever entry reading this case names.
      if (s2.includes(cancelAt)) { controller.abort(); throw abort; }
      if (s2.includes("entry/experiment/1abc")) return res({ "1abc": [{ experimental_method: "X-ray diffraction", resolution: 2.1 }] });
      return res({}, 500);
    });
    await expect(analyzeBindingShift("NAE1", "p.Asp116Gly", "Q13564", [], controller.signal))
      .rejects.toMatchObject({ name: "AbortError" });
  });

  it("says a DDMut-PPI job is still running rather than reporting no value", async () => {
    mockServices({ iface: IFACE });
    const ddmut = await import("../stability/ddmut-ppi.ts");
    vi.spyOn(ddmut, "evaluateDdmutPpi").mockResolvedValue({ status: "running" });
    const shift = await analyzeBindingShift("NAE1", "p.Asp116Gly", "Q13564", []);
    expect(shift.status).toBe("running");
    expect(shift.ddgBind).toBeNull();
    expect(shift.wildType?.source).toBe("experimental");
  });

  it("probes locateResidue concurrently across top entries, downloads only the first WT match immediately, and aborts slower probes", async () => {
    const startedLocate: string[] = [];
    const pdbDownloads: string[] = [];
    let threeGhiAborted = false;
    const threeIface = {
      Q13564: {
        data: [
          {
            accession: "Q8TBC4",
            name: "NEDD8-activating enzyme E1 catalytic subunit",
            allPDBEntries: ["1abc", "2def", "3ghi"],
            residues: [{ startIndex: 116, endIndex: 116, interactingPDBEntries: [{ pdbId: "3ghi" }, { pdbId: "2def" }, { pdbId: "1abc" }] }],
          },
        ],
      },
    };
    vi.spyOn(globalThis, "fetch").mockImplementation((u: any, init: any) => {
      const s = url(u);
      if (s.includes("Q13564.fasta")) return Promise.resolve(res(`>sp|Q13564\n${WT}\n`));
      if (s.includes("interface_residues")) return Promise.resolve(res(threeIface));
      if (s.includes("uniprot/unipdb/Q13564")) {
        return Promise.resolve(res({
          Q13564: {
            length: WT.length,
            data: ["1abc", "2def", "3ghi"].map(id => ({ accession: id, residues: [{ startIndex: 1, endIndex: WT.length, observed: "Y" }] })),
          },
        }));
      }
      if (s.includes("data.rcsb.org/graphql")) {
        return Promise.resolve(res({
          data: {
            entries: ["1ABC", "2DEF", "3GHI"].map(id => ({ rcsb_id: id, struct: { title: "NAE1 dimer" }, struct_keywords: { pdbx_keywords: "LIGASE" } })),
          },
        }));
      }
      if (s.includes("entry/experiment/1abc")) return Promise.resolve(res({ "1abc": [{ experimental_method: "X-ray diffraction", resolution: 2.0 }] }));
      if (s.includes("entry/experiment/2def")) return Promise.resolve(res({ "2def": [{ experimental_method: "X-ray diffraction", resolution: 2.5 }] }));
      if (s.includes("entry/experiment/3ghi")) return Promise.resolve(res({ "3ghi": [{ experimental_method: "X-ray diffraction", resolution: 3.0 }] }));
      if (s.includes("mappings/uniprot/1abc")) {
        startedLocate.push("1abc");
        return Promise.resolve(res({ "1abc": { UniProt: { Q13564: { mappings: [{ chain_id: "A", unp_start: 1, unp_end: 136, start: { residue_number: 1 } }] } } } }));
      }
      if (s.includes("residue_listing/1abc/chain/A")) {
        return Promise.resolve(res({ "1abc": { molecules: [{ chains: [{ residues: [{ residue_number: 116, author_residue_number: 216, author_insertion_code: "", residue_name: "ASP", observed_ratio: 1 }] }] }] } }));
      }
      if (s.includes("mappings/uniprot/2def")) {
        startedLocate.push("2def");
        return Promise.resolve(res({}, 503));
      }
      if (s.includes("mappings/uniprot/3ghi")) {
        startedLocate.push("3ghi");
        return new Promise((_resolve, reject) => {
          const onAbort = () => {
            threeGhiAborted = true;
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          };
          if (init?.signal?.aborted) onAbort();
          else init?.signal?.addEventListener("abort", onAbort, { once: true });
        });
      }
      if (s.includes("files.rcsb.org/download/")) {
        pdbDownloads.push(s);
        return Promise.resolve(res(SOLVED));
      }
      return Promise.resolve(res({}, 500));
    });
    const ddmut = await import("../stability/ddmut-ppi.ts");
    vi.spyOn(ddmut, "evaluateDdmutPpi").mockResolvedValue({ status: "done", result: { ddgBind: -1.42, distanceToInterface: null, provenance: "DDMut-PPI" } });

    const shift = await analyzeBindingShift("NAE1", "p.Asp116Gly", "Q13564", []);

    expect(startedLocate.sort((a, b) => a.localeCompare(b))).toEqual(["1abc", "2def", "3ghi"]);
    expect(pdbDownloads).toEqual(["https://files.rcsb.org/download/1ABC.pdb"]);
    expect(threeGhiAborted).toBe(true);
    expect(shift).toMatchObject({ status: "ok", wildType: { pdbId: "1abc" } });
  });

  it("preserves resolution-order error fidelity when 1abc is mmCIF-only (404) and 2def locateResidue failed with 503", async () => {
    const startedLocate: string[] = [];
    let threeGhiAborted = false;
    const threeIface = {
      Q13564: {
        data: [
          {
            accession: "Q8TBC4",
            name: "NEDD8-activating enzyme E1 catalytic subunit",
            allPDBEntries: ["1abc", "2def", "3ghi"],
            residues: [{ startIndex: 116, endIndex: 116, interactingPDBEntries: [{ pdbId: "3ghi" }, { pdbId: "2def" }, { pdbId: "1abc" }] }],
          },
        ],
      },
    };
    vi.spyOn(globalThis, "fetch").mockImplementation((u: any, init: any) => {
      const s = url(u);
      if (s.includes("Q13564.fasta")) return Promise.resolve(res(`>sp|Q13564\n${WT}\n`));
      if (s.includes("interface_residues")) return Promise.resolve(res(threeIface));
      if (s.includes("uniprot/unipdb/Q13564")) {
        return Promise.resolve(res({
          Q13564: {
            length: WT.length,
            data: ["1abc", "2def", "3ghi"].map(id => ({ accession: id, residues: [{ startIndex: 1, endIndex: WT.length, observed: "Y" }] })),
          },
        }));
      }
      if (s.includes("data.rcsb.org/graphql")) {
        return Promise.resolve(res({
          data: {
            entries: ["1ABC", "2DEF", "3GHI"].map(id => ({ rcsb_id: id, struct: { title: "NAE1 dimer" }, struct_keywords: { pdbx_keywords: "LIGASE" } })),
          },
        }));
      }
      if (s.includes("entry/experiment/1abc")) return Promise.resolve(res({ "1abc": [{ experimental_method: "X-ray diffraction", resolution: 2.0 }] }));
      if (s.includes("entry/experiment/2def")) return Promise.resolve(res({ "2def": [{ experimental_method: "X-ray diffraction", resolution: 2.5 }] }));
      if (s.includes("entry/experiment/3ghi")) return Promise.resolve(res({ "3ghi": [{ experimental_method: "X-ray diffraction", resolution: 3.0 }] }));
      if (s.includes("mappings/uniprot/1abc")) {
        startedLocate.push("1abc");
        return Promise.resolve(res({ "1abc": { UniProt: { Q13564: { mappings: [{ chain_id: "A", unp_start: 1, unp_end: 136, start: { residue_number: 1 } }] } } } }));
      }
      if (s.includes("residue_listing/1abc/chain/A")) {
        return Promise.resolve(res({ "1abc": { molecules: [{ chains: [{ residues: [{ residue_number: 116, author_residue_number: 216, author_insertion_code: "", residue_name: "ASP", observed_ratio: 1 }] }] }] } }));
      }
      if (s.includes("files.rcsb.org/download/1ABC.pdb")) {
        return Promise.resolve().then(() => res("", 404));
      }
      if (s.includes("mappings/uniprot/2def")) {
        startedLocate.push("2def");
        return Promise.resolve(res({}, 503));
      }
      if (s.includes("mappings/uniprot/3ghi")) {
        startedLocate.push("3ghi");
        return new Promise((_resolve, reject) => {
          const onAbort = () => {
            threeGhiAborted = true;
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          };
          if (init?.signal?.aborted) onAbort();
          else init?.signal?.addEventListener("abort", onAbort, { once: true });
        });
      }
      return Promise.resolve(res({}, 500));
    });

    const shift = await analyzeBindingShift("NAE1", "p.Asp116Gly", "Q13564", []);

    expect(startedLocate.sort((a, b) => a.localeCompare(b))).toEqual(["1abc", "2def", "3ghi"]);
    expect(threeGhiAborted).toBe(true);
    expect(shift.status).toBe("failed");
    expect(shift.reason).toMatch(/PDB 2DEF could not be read/);
  });

  it("returns not-applicable promptly on early WT sequence mismatch while interface_residues is still pending", async () => {
    let pdbeStarted = false;
    let resolvePdbe: ((value: any) => void) | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation((u: any, init: any) => {
      const s = url(u);
      if (s.includes("Q13564.fasta")) {
        return new Promise((resolve) => {
          setTimeout(() => resolve(res(`>sp|Q13564\n${WT}\n`)), 10);
        });
      }
      if (s.includes("interface_residues")) {
        pdbeStarted = true;
        return new Promise((resolve, reject) => {
          const onAbort = () => {
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          };
          resolvePdbe = (value: any) => {
            init?.signal?.removeEventListener("abort", onAbort);
            resolve(value);
          };
          if (init?.signal?.aborted) onAbort();
          else init?.signal?.addEventListener("abort", onAbort, { once: true });
        });
      }
      return Promise.resolve(res({}, 500));
    });

    try {
      const shift = await analyzeBindingShift("NAE1", "p.Arg116Gly", "Q13564", []);

      expect(pdbeStarted).toBe(true);
      expect(shift.status).toBe("not-applicable");
    } finally {
      resolvePdbe?.(res({}, 404));
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });

  it("aborts pending non-shared locateResidue lookup on early WT sequence mismatch before returning", async () => {
    let locateStarted = false;
    let locateAborted = false;
    let resolveFasta: ((value: any) => void) | undefined;
    let fastaReleased = false;
    const releaseFasta = () => {
      if (fastaReleased) return;
      fastaReleased = true;
      resolveFasta?.(res(`>sp|Q13564\n${WT}\n`));
    };
    const oneIface = {
      Q13564: {
        data: [
          {
            accession: "Q8TBC4",
            name: "NEDD8-activating enzyme E1 catalytic subunit",
            allPDBEntries: ["1abc"],
            residues: [{ startIndex: 116, endIndex: 116, interactingPDBEntries: [{ pdbId: "1abc" }] }],
          },
        ],
      },
    };
    vi.spyOn(globalThis, "fetch").mockImplementation((u: any, init: any) => {
      const s = url(u);
      if (s.includes("Q13564.fasta")) {
        if (fastaReleased) return Promise.resolve(res(`>sp|Q13564\n${WT}\n`));
        return new Promise((resolve) => {
          resolveFasta = resolve;
        });
      }
      if (s.includes("interface_residues")) return Promise.resolve(res(oneIface));
      if (s.includes("uniprotkb/accessions")) return Promise.resolve(res({ results: [] }));
      if (s.includes("uniprot/unipdb/Q13564")) {
        return Promise.resolve(res({
          Q13564: {
            length: WT.length,
            data: [{ accession: "1abc", residues: [{ startIndex: 1, endIndex: WT.length, observed: "Y" }] }],
          },
        }));
      }
      if (s.includes("data.rcsb.org/graphql")) {
        return Promise.resolve(res({
          data: {
            entries: [{ rcsb_id: "1ABC", struct: { title: "NAE1 dimer" }, struct_keywords: { pdbx_keywords: "LIGASE" } }],
          },
        }));
      }
      if (s.includes("entry/experiment/1abc")) {
        return Promise.resolve(res({ "1abc": [{ experimental_method: "X-ray diffraction", resolution: 2.0 }] }));
      }
      if (s.includes("mappings/uniprot/1abc")) {
        locateStarted = true;
        return new Promise((_resolve, reject) => {
          const onAbort = () => {
            locateAborted = true;
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          };
          if (init?.signal?.aborted) onAbort();
          else init?.signal?.addEventListener("abort", onAbort, { once: true });
          releaseFasta();
        });
      }
      return Promise.resolve(res({}, 500));
    });

    const shift = await analyzeBindingShift("NAE1", "p.Arg116Gly", "Q13564", []);

    expect(locateStarted).toBe(true);
    expect(locateAborted).toBe(true);
    expect(shift.status).toBe("not-applicable");
  });
});

describe("pdbe-entries shared cache and shared flights", () => {
  const COORDS = "ATOM      1  N   ASP A 216      11.1  12.2  13.3  1.00 20.00           N";
  const EXPERIMENT = { "9abc": [{ experimental_method: "X-ray diffraction", resolution: 2.1 }] };
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mse-pdbe-entries-"));
    vi.stubEnv("STRUCTURE_CACHE_DIR", dir);
    clearAllCaches(true);
    resetHostStateForTests();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    clearAllCaches(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** The text of each coordinate file in the disk cache, by slot name. */
  const onDisk = () =>
    Object.fromEntries(fs.readdirSync(dir).map(name => [name.split("~")[0], gunzipSync(fs.readFileSync(path.join(dir, name))).toString("utf8")]));

  /** A disk entry as `disk-cache.ts` names it: slot, version, save time and digest of the text. */
  function putOnDisk(slot: string, text: string): void {
    const digest = createHash("sha256").update(text).digest("hex");
    fs.writeFileSync(path.join(dir, `${slot}~v1~${Date.now().toString(36)}~${digest}.pdb.gz`), gzipSync(text));
  }

  /** Answers every request only when `answer` is called, and records each request's abort signal. */
  function heldFetch() {
    const signals: AbortSignal[] = [];
    const held: Array<(value: Response) => void> = [];
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((_u: any, init: any) => {
      signals.push(init.signal);
      return new Promise<Response>((resolve, reject) => {
        held.push(resolve);
        init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
      });
    });
    const answer = (value: Response) => held.splice(0).forEach(resolve => resolve(value));
    return { fetch, signals, answer };
  }

  it("publishes downloaded coordinates to the shared memory cache and to disk", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => res(COORDS));

    expect(await fetchPdbFormat("9abc")).toBe(COORDS);
    expect(pdbCache.get("pdb_full_9abc")).toBe(COORDS);
    expect(onDisk()).toEqual({ rcsb_9ABC: COORDS });

    clearAllCaches();
    expect(await fetchPdbFormat("9ABC"), "the disk copy outlives the memory cache").toBe(COORDS);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("reads coordinates another reader already holds under the shared key", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => res({}, 500));
    pdbCache.set("pdb_full_9abc", COORDS);

    expect(await fetchPdbFormat(" 9abc ")).toBe(COORDS);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("ignores a disk entry with no ATOM records", async () => {
    putOnDisk("rcsb_9ABC", "ATOMIC ENERGY: not a coordinate file");
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => res(COORDS));

    expect(await fetchPdbFormat("9ABC")).toBe(COORDS);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("refuses a 200 body that only mentions the word ATOM", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => res("ATOMIC ENERGY: service notice"));

    await expect(fetchPdbFormat("9ABC")).rejects.toThrow("no ATOM records");
    expect(pdbCache.get("pdb_full_9abc")).toBeUndefined();
    expect(onDisk()).toEqual({});
  });

  it("does not remember a 404", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => res("", 404));

    expect(await fetchPdbFormat("9ABC")).toBeNull();
    expect(await fetchPdbFormat("9ABC")).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["an entry reading", (s?: AbortSignal) => fetchEntryExperiment("9abc", s), res(EXPERIMENT), { method: "X-ray diffraction", resolution: 2.1 }],
    ["a coordinate download", (s?: AbortSignal) => fetchPdbFormat("9abc", s), res(COORDS), COORDS],
  ])("lets one of two callers of %s give up without cancelling the other", async (_label, read, answerWith, expected) => {
    const { fetch, signals, answer } = heldFetch();
    const leaving = new AbortController();
    const first = read(leaving.signal);
    const second = read(new AbortController().signal);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());

    leaving.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    expect(signals[0].aborted).toBe(false);

    answer(answerWith);
    expect(await second).toEqual(expected);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("cancels the download once every caller has given up, and starts afresh for the next one", async () => {
    const { fetch, signals, answer } = heldFetch();
    const a = new AbortController();
    const b = new AbortController();
    const first = fetchPdbFormat("9ABC", a.signal);
    const second = fetchPdbFormat("9ABC", b.signal);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));

    a.abort();
    b.abort();
    expect(signals[0].aborted).toBe(true);
    const third = fetchPdbFormat("9ABC");
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    await expect(second).rejects.toMatchObject({ name: "AbortError" });

    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    answer(res(COORDS));
    expect(await third).toBe(COORDS);
  });

  it("does not keep an entry reading that was in flight when the caches were cleared", async () => {
    const { fetch, answer } = heldFetch();
    const early = fetchEntryExperiment("9abc");
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));

    clearAllCaches();
    answer(res(EXPERIMENT));
    await early;

    expect(defaultCacheRegistry.getDiagnostics().pdbeEntryJson).toMatchObject({ size: 0, ttl: "7d" });
  });
});
