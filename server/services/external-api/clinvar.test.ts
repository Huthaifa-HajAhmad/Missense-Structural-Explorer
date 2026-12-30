import { readFileSync } from "node:fs";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { fetchClinVarData } from "./clinvar.ts";
import { clearAllCaches } from "../infra/cache.ts";
import { setBackoffScaleForTests } from "../infra/http-client.ts";
import { VCV_CNNM2_E357K } from "./clinvar-vcv.fixture.ts";

/** ClinVar's full variant record is a third request; most tests here do not exercise it. */
const noVariantRecord = (spy: { mockResolvedValue: (v: any) => unknown }) => spy.mockResolvedValue({ ok: false, status: 404 });

describe("fetchClinVarData", () => {
  beforeEach(() => {
    // Some tests below leave their fetch spy in place; start each one clean.
    vi.restoreAllMocks();
    clearAllCaches(true);
  });

  it("searches ClinVar under the current symbol, GBA1, whichever name was given", async () => {
    for (const symbol of ["GBA1", "GBA"]) {
      clearAllCaches(true);
      const fetchSpy = vi.spyOn(global, "fetch").mockResolvedValue({ ok: true, json: async () => ({ esearchresult: { idlist: [] } }) } as any);
      await fetchClinVarData(symbol, "p.Asn409Ser", { bypassSqlite: true });
      expect(new URL(String(fetchSpy.mock.calls[0][0])).searchParams.get("term")).toMatch(/^GBA1\[gene\] AND /);
      fetchSpy.mockRestore();
    }
  });

  it("should return parsed results if variant title matches (exact or mapped AA codes)", async () => {
    const mockSearchResponse = {
      esearchresult: {
        idlist: ["12345"]
      }
    };

    const mockSummaryResponse = {
      result: {
        uids: ["12345"],
        "12345": {
          title: "NM_000277.3(PAH):c.1224C>T (p.Arg408Trp)",
          germline_classification: {
            description: "Pathogenic",
            last_evaluated: "2023-01-01",
            review_status: "practice guideline",
            trait_set: [{ trait_name: "Phenylketonuria", trait_xrefs: [
              { db_source: 'MONDO', db_id: 'MONDO:0009861' },
              { db_source: 'OMIM', db_id: '261600' },
              { db_source: 'UnknownSource', db_id: 'raw-identifier' }
            ] }]
          },
          allele_freq_set: [
            { source: "gnomAD", value: "0.0005" }
          ]
        }
      }
    };

    const fetchSpy = vi.spyOn(global, "fetch");
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: async () => mockSearchResponse
    } as any);
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: async () => mockSummaryResponse
    } as any);

    noVariantRecord(fetchSpy);

    const res = await fetchClinVarData("PAH", "p.Arg408Trp");
    expect(res.classification).toBe("Pathogenic");
    expect(res.conditionsRead).toBe("summary-only");
    expect(res.trait).toBe("Phenylketonuria");
    expect(res.conditions).toEqual([{ label: 'Phenylketonuria', xrefs: [
      { source: 'MONDO', id: 'MONDO:0009861' },
      { source: 'OMIM', id: '261600' },
      { source: 'UnknownSource', id: 'raw-identifier' }
    ] }]);
    expect(res.uid).toBe("12345");
    expect(res.alleleFrequencies[0].value).toBe("0.0005");

    fetchSpy.mockRestore();
  });

  it("re-asks NCBI when its own fast 500 page says the fault is transient", async () => {
    /**
     * The reported failure: "[Service] ClinVar Clinical Interpretation (NCBI E-Utilities): error"
     * for GATA4 p.Ser159Cys. NCBI answered esearch with its 500 HTML page ("this could be a
     * transient problem, please try the query again") in a few hundred milliseconds; the generic
     * fast-refusal rule read that as a policy verdict and gave up after one attempt, although the
     * very next call succeeded.
     */
    setBackoffScaleForTests(0);
    const fetchSpy = vi.spyOn(global, "fetch");
    try {
      fetchSpy.mockResolvedValueOnce({ ok: false, status: 500, headers: { get: () => null } } as any);
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ esearchresult: { idlist: ["12345"] } })
      } as any);
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          result: {
            uids: ["12345"],
            "12345": {
              title: "NM_000277.3(PAH):c.1224C>T (p.Arg408Trp)",
              germline_classification: {
                description: "Pathogenic",
                review_status: "practice guideline"
              }
            }
          }
        })
      } as any);
      noVariantRecord(fetchSpy);

      const res = await fetchClinVarData("PAH", "p.Arg408Trp");

      expect(String(fetchSpy.mock.calls[0][0])).toContain("esearch.fcgi");
      expect(String(fetchSpy.mock.calls[1][0])).toContain("esearch.fcgi");
      expect(res.classification).toBe("Pathogenic");
      expect(res.uid).toBe("12345");
    } finally {
      setBackoffScaleForTests(1);
      fetchSpy.mockRestore();
    }
  });

  it("still reports an error when every attempt meets that page", async () => {
    setBackoffScaleForTests(0);
    const fetchSpy = vi.spyOn(global, "fetch");
    try {
      // An honest failure, not a "not found": a ClinVar outage is not a measured absence.
      fetchSpy.mockResolvedValue({ ok: false, status: 500, headers: { get: () => null } } as any);

      await expect(fetchClinVarData("GATA4", "p.Ser159Cys")).rejects.toThrow(/after 3 attempts \(last status 500\)/);
      expect(fetchSpy.mock.calls.length).toBe(3);
    } finally {
      setBackoffScaleForTests(1);
      fetchSpy.mockRestore();
    }
  });

  it("should not match and return default response if title doesn't match clean variant", async () => {
    const mockSearchResponse = {
      esearchresult: {
        idlist: ["67890"]
      }
    };

    const mockSummaryResponse = {
      result: {
        uids: ["67890"],
        "67890": {
          title: "NM_000277.3(PAH):c.1000G>A (p.Ala123Val)",
          germline_classification: {
            description: "Benign"
          }
        }
      }
    };

    const fetchSpy = vi.spyOn(global, "fetch");
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: async () => mockSearchResponse
    } as any);
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: async () => mockSummaryResponse
    } as any);

    const res = await fetchClinVarData("PAH", "p.Arg408Trp");
    expect(res.classification).toBe("Not found in ClinVar");
    expect(res.uid).toBeNull();

    fetchSpy.mockRestore();
  });

  it("should support direct search by Variation ID or VCV ID", async () => {
    const mockSummaryResponse = {
      result: {
        uids: ["98765"],
        "98765": {
          title: "NM_000277.3(PAH):c.1224C>T (p.Arg408Trp)",
          germline_classification: {
            description: "Pathogenic",
            last_evaluated: "2023-01-01",
            review_status: "practice guideline",
            trait_set: [{ trait_name: "Phenylketonuria" }]
          },
          allele_freq_set: []
        }
      }
    };

    const fetchSpy = vi.spyOn(global, "fetch");
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: async () => mockSummaryResponse
    } as any);

    noVariantRecord(fetchSpy);

    const res = await fetchClinVarData("PAH", "VCV000098765");
    expect(res.classification).toBe("Pathogenic");
    expect(res.uid).toBe("98765");

    /**
     * A number the caller already holds is not a search: the id goes straight to esummary, which
     * is the endpoint that stays healthy when esearch's index degrades. So the FIRST and only
     * record lookup is the summary call, and esearch is never consulted.
     */
    expect(String(fetchSpy.mock.calls[0][0])).toContain("/esummary.fcgi?db=clinvar&id=98765");
    expect(fetchSpy.mock.calls.some(([url]) => String(url).includes("esearch.fcgi"))).toBe(false);

    fetchSpy.mockRestore();
  });

  it("answers a zero-padded ID at its unpadded summary key", async () => {
    const fetchSpy = vi.spyOn(global, "fetch");
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        result: {
          uids: ["2582078"],
          "2582078": {
            title: "NM_001308093.3(GATA4):c.476C>G (p.Ser159Cys)",
            germline_classification: {
              description: "Uncertain significance",
              review_status: "criteria provided, multiple submitters, no conflicts"
            }
          }
        }
      })
    } as any);
    noVariantRecord(fetchSpy);

    // VCV0002582078 → key the summary does not exist under unpadded values.
    const res = await fetchClinVarData("GATA4", "VCV0002582078");

    expect(String(fetchSpy.mock.calls[0][0])).toContain("id=2582078");
    expect(res.uid).toBe("2582078");
    expect(res.classification).toBe("Uncertain significance");

    fetchSpy.mockRestore();
  });

  it("reads a nonexistent Variation ID as an absence, not a record", async () => {
    /**
     * esummary refuses an unknown id as a 200 with an `error` body — measured live:
     * `{"uid":"999999999","error":"cannot get document summary"}`. Passing that through as the
     * entry would mint a `uid`-bearing record whose classification is "Unknown"; it must be the
     * same "Not found" an empty esearch idlist produces, and equally short-lived.
     */
    setBackoffScaleForTests(0);
    const fetchSpy = vi.spyOn(global, "fetch");
    try {
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          result: {
            uids: ["999999999"],
            "999999999": { uid: "999999999", error: "cannot get document summary" }
          }
        })
      } as any);

      const res = await fetchClinVarData("PAH", "999999999");

      expect(res.uid).toBeNull();
      expect(res.classification).toBe("Not found in ClinVar");
    } finally {
      setBackoffScaleForTests(1);
      fetchSpy.mockRestore();
    }
  });
  describe("PS1 support (another record with the same amino-acid change)", () => {
    const entry = (cdna: string, description: string) => ({
      title: `NM_000277.3(PAH):${cdna} (p.Arg408Trp)`,
      germline_classification: { description, last_evaluated: "2023-01-01", review_status: "criteria provided, single submitter", trait_set: [] },
      allele_freq_set: [],
    });
    const run = async (otherDescription: string, options?: { originalNotation?: string }) => {
      const fetchSpy = vi.spyOn(global, "fetch");
      fetchSpy.mockResolvedValueOnce({ ok: true, json: async () => ({ esearchresult: { idlist: ["1", "2"] } }) } as any);
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ result: { uids: ["1", "2"], "1": entry("c.1222C>T", "Uncertain significance"), "2": entry("c.1224C>T", otherDescription) } }),
      } as any);
      noVariantRecord(fetchSpy);
      return fetchClinVarData("PAH", "p.Arg408Trp", options);
    };

    it("a Conflicting record is not an established pathogenic one", async () => {
      const res = await run("Conflicting interpretations of pathogenicity", { originalNotation: "c.1222C>T" });
      expect(res.hasOtherPathogenicVariantSameAA).toBe(false);
    });

    it("a Pathogenic / Likely pathogenic record at a different nucleotide change is, when the queried nucleotide allele is established", async () => {
      const res = await run("Pathogenic/Likely pathogenic", { originalNotation: "c.1222C>T" });
      expect(res.hasOtherPathogenicVariantSameAA).toBe(true);
    });

    it("does NOT award PS1 on a protein-only query when no nucleotide allele is established", async () => {
      const res = await run("Pathogenic/Likely pathogenic");
      expect(res.hasOtherPathogenicVariantSameAA).toBe(false);
    });

    it("does NOT award PS1 when coding HGVS notation cannot be parsed (strict HGVS match required)", async () => {
      const fetchSpy = vi.spyOn(global, "fetch");
      fetchSpy.mockResolvedValueOnce({ ok: true, json: async () => ({ esearchresult: { idlist: ["1", "2"] } }) } as any);
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          result: {
            uids: ["1", "2"],
            "1": { title: "PAH p.Arg408Trp", germline_classification: { description: "Uncertain significance" } },
            "2": { title: "NM_000277.3(PAH):c.1224C>T (p.Arg408Trp)", germline_classification: { description: "Pathogenic" } },
          },
        }),
      } as any);
      noVariantRecord(fetchSpy);
      const res = await fetchClinVarData("PAH", "p.Arg408Trp");
      expect(res.hasOtherPathogenicVariantSameAA).toBe(false);
    });
  });

  describe("exact-allele binding (FGFR3 p.Gly380Arg: G>A is 16327, G>C is 16328)", () => {
    const entry = (cdna: string, spdi: string, description = "Pathogenic") => ({
      title: `NM_000142.5(FGFR3):${cdna} (p.Gly380Arg)`,
      variation_set: [{ canonical_spdi: spdi }],
      germline_classification: { description, last_evaluated: "2026-06-23", review_status: "x", trait_set: [] },
      allele_freq_set: [],
    });
    const both = () => {
      const spy = vi.spyOn(global, "fetch");
      spy.mockResolvedValueOnce({ ok: true, json: async () => ({ esearchresult: { idlist: ["16328", "16327"] } }) } as any);
      spy.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ result: { uids: ["16328", "16327"],
          "16328": entry("c.1138G>C", "NC_000004.12:1804391:G:C"),
          "16327": entry("c.1138G>A", "NC_000004.12:1804391:G:A") } }),
      } as any);
      noVariantRecord(spy);
      return spy;
    };

    it("returns the record of the requested alternate allele, whatever the search order", async () => {
      both();
      const a = await fetchClinVarData("FGFR3", "p.Gly380Arg", { coordinate: { chrom: "4", pos: 1804392, ref: "G", alt: "A", assembly: "GRCh38" } });
      expect(a.uid).toBe("16327");
      clearAllCaches(true);
      both();
      const c = await fetchClinVarData("FGFR3", "p.Gly380Arg", { coordinate: { chrom: "4", pos: 1804392, ref: "G", alt: "C", assembly: "GRCh38" } });
      expect(c.uid).toBe("16328");
    });

    it("does not share a cache entry between the two alleles", async () => {
      both();
      await fetchClinVarData("FGFR3", "p.Gly380Arg", { coordinate: { chrom: "4", pos: 1804392, ref: "G", alt: "C", assembly: "GRCh38" } });
      clearAllCaches(false);
      both();
      const a = await fetchClinVarData("FGFR3", "p.Gly380Arg", { coordinate: { chrom: "4", pos: 1804392, ref: "G", alt: "A", assembly: "GRCh38" } });
      expect(a.uid).toBe("16327");
    });

    it("withholds a record that states a different allele rather than showing it", async () => {
      both();
      const t = await fetchClinVarData("FGFR3", "p.Gly380Arg", { coordinate: { chrom: "4", pos: 1804392, ref: "G", alt: "T", assembly: "GRCh38" } });
      expect(t.uid).toBeNull();
      expect(t.classification).toBe("Not found in ClinVar");
    });
  });

  it("rejects a direct Variation/VCV lookup whose ClinVar gene mismatches the queried gene", async () => {
    const fetchSpy = vi.spyOn(global, "fetch");
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        result: {
          uids: ["13961"],
          "13961": {
            title: "NM_004333.6(BRAF):c.1799T>A (p.Val600Glu)",
            genes: [{ symbol: "BRAF" }],
            germline_classification: { description: "Pathogenic" },
          },
        },
      }),
    } as any);
    const res = await fetchClinVarData("PAH", "VCV000013961");
    expect(res.uid).toBeNull();
    expect(res.classification).toBe("Not found in ClinVar");
    fetchSpy.mockRestore();
  });

  describe("conditions from the full variant record", () => {
    const search = { esearchresult: { idlist: ["192324"] } };
    // The summary lists only the condition behind the aggregate classification: "not provided".
    const summary = { result: { uids: ["192324"], "192324": {
      title: "NM_017649.5(CNNM2):c.1069G>A (p.Glu357Lys)",
      germline_classification: { description: "Pathogenic", last_evaluated: "2026-06-28", review_status: "criteria provided, multiple submitters, no conflicts",
        trait_set: [{ trait_name: "not provided", trait_xrefs: [{ db_source: "MedGen", db_id: "C3661900" }] }] },
      allele_freq_set: [],
    } } };
    const mock = (vcv: unknown) => {
      const spy = vi.spyOn(global, "fetch");
      spy.mockResolvedValueOnce({ ok: true, json: async () => search } as any);
      spy.mockResolvedValueOnce({ ok: true, json: async () => summary } as any);
      spy.mockResolvedValueOnce(vcv as any);
      return spy;
    };

    it("lists every condition, with its own record, when the variant record is read", async () => {
      const spy = mock({ ok: true, text: async () => VCV_CNNM2_E357K });
      const res = await fetchClinVarData("CNNM2", "p.Glu357Lys");
      expect(res.conditionsRead).toBe("full-record");
      expect(res.conditions?.map(c => c.label)).toEqual(["Hypomagnesemia, seizures, and intellectual disability 1", "not provided"]);
      expect(res.conditions?.[0].record).toMatchObject({ accession: "RCV000172914", classification: "Pathogenic", inAggregate: false });
      expect(spy.mock.calls[2][0]).toContain("efetch.fcgi?db=clinvar&rettype=vcv&is_variationid=true&from_esearch=true&id=192324");
      spy.mockRestore();
    });

    it("falls back to the summary conditions and says so when the variant record cannot be read", async () => {
      const spy = mock({ ok: false, status: 404 });
      const res = await fetchClinVarData("CNNM2", "p.Glu357Lys");
      expect(res.classification).toBe("Pathogenic");
      expect(res.conditionsRead).toBe("summary-only");
      expect(res.conditions).toEqual([{ label: "not provided", xrefs: [{ source: "MedGen", id: "C3661900" }] }]);
      spy.mockRestore();
    });

    it("falls back the same way when the variant record request throws, is cut off, or is not XML we can read", async () => {
      const cutOff = VCV_CNNM2_E357K.slice(0, VCV_CNNM2_E357K.indexOf("</VariationArchive>"));
      for (const vcv of [
        { ok: true, text: async () => "<html>maintenance</html>" },
        { ok: true, text: async () => cutOff },
        { ok: true, text: async () => { throw new Error("socket closed"); } },
      ]) {
        clearAllCaches(true);
        const spy = mock(vcv);
        expect((await fetchClinVarData("CNNM2", "p.Glu357Lys")).conditionsRead).toBe("summary-only");
        spy.mockRestore();
      }
    });

    it("counts a complete record with no conditions as read, not as a failure", async () => {
      const spy = mock({ ok: true, text: async () => "<ClinVarResult-Set><VariationArchive><ClassifiedRecord><ConditionList></ConditionList></ClassifiedRecord></VariationArchive></ClinVarResult-Set>" });
      const res = await fetchClinVarData("CNNM2", "p.Glu357Lys");
      expect(res.conditionsRead).toBe("full-record");
      expect(res.conditions).toEqual([]);
      spy.mockRestore();
    });

    it("makes one short attempt at the variant record and does not retry it, so a failing endpoint cannot stall ClinVar", async () => {
      const spy = mock({ ok: false, status: 500 });
      const res = await fetchClinVarData("CNNM2", "p.Glu357Lys");
      expect(res.conditionsRead).toBe("summary-only");
      expect(spy).toHaveBeenCalledTimes(3);
      spy.mockRestore();
    });

    it("keeps a full answer in the cache, and a summary-only one only briefly", async () => {
      const full = mock({ ok: true, text: async () => VCV_CNNM2_E357K });
      await fetchClinVarData("CNNM2", "p.Glu357Lys");
      const calls = full.mock.calls.length;
      await fetchClinVarData("CNNM2", "p.Glu357Lys");
      expect(full.mock.calls.length).toBe(calls);
      full.mockRestore();

      // Summary-only: held in memory for a few minutes (a burst does not repeat the failing request), but
      // never written to the week-long store, so a later process tries the full record again.
      clearAllCaches(true);
      const partial = mock({ ok: false, status: 404 });
      await fetchClinVarData("CNNM2", "p.Glu357Lys");
      const before = partial.mock.calls.length;
      expect((await fetchClinVarData("CNNM2", "p.Glu357Lys")).conditionsRead).toBe("summary-only");
      expect(partial.mock.calls.length).toBe(before);
      clearAllCaches(false);
      partial.mockResolvedValueOnce({ ok: true, json: async () => search } as any);
      partial.mockResolvedValueOnce({ ok: true, json: async () => summary } as any);
      partial.mockResolvedValueOnce({ ok: true, text: async () => VCV_CNNM2_E357K } as any);
      expect((await fetchClinVarData("CNNM2", "p.Glu357Lys")).conditionsRead).toBe("full-record");
      partial.mockRestore();
    });

    it("rejects empty stripped VCV IDs and frameshift false matches like p.Arg158Glnfs*5", async () => {
      clearAllCaches(true);
      const zeroVcv = await fetchClinVarData("PAH", "VCV0000");
      expect(zeroVcv.classification).toBe("Not found in ClinVar");
      expect(zeroVcv.uid).toBeNull();

      const spy = vi.spyOn(global, "fetch");
      spy.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ esearchresult: { idlist: ["777"] } })
      } as any);
      spy.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          result: {
            uids: ["777"],
            "777": {
              title: "NM_000277.3(PAH):c.473del (p.Arg158Glnfs*5)",
              germline_classification: { description: "Pathogenic" }
            }
          }
        })
      } as any);
      const fsMismatch = await fetchClinVarData("PAH", "p.Arg158Gln");
      expect(fsMismatch.classification).toBe("Not found in ClinVar");
      expect(fsMismatch.uid).toBeNull();
      spy.mockRestore();
    });
  });

  describe("L1 singleFlight summary cache and 2-tier per-matchedId VCV conditions cache", () => {
    const vcvXmlFor = (variationId: string, accession: string, rcvAccession: string, conditionName: string, omimId: string) =>
      `<?xml version="1.0" encoding="UTF-8" ?>
<ClinVarResult-Set><VariationArchive VariationID="${variationId}" Accession="${accession}">
  <ClassifiedRecord>
    <RCVList>
      <RCVAccession Title="${conditionName}" Accession="${rcvAccession}" Version="3">
        <ClassifiedConditionList TraitSetID="101">
          <ClassifiedCondition DB="OMIM" ID="${omimId}">${conditionName}</ClassifiedCondition>
        </ClassifiedConditionList>
        <RCVClassifications>
          <GermlineClassification>
            <ReviewStatus>criteria provided, multiple submitters, no conflicts</ReviewStatus>
            <Description DateLastEvaluated="2026-06-23" SubmissionCount="5">Pathogenic</Description>
          </GermlineClassification>
        </RCVClassifications>
      </RCVAccession>
    </RCVList>
    <ConditionList>
      <TraitSet ID="101" Type="Disease" ContributesToAggregateClassification="true">
        <Trait ID="201" Type="Disease">
          <Name><ElementValue Type="Preferred">${conditionName}</ElementValue></Name>
          <XRef ID="${omimId}" DB="OMIM"/>
        </Trait>
      </TraitSet>
    </ConditionList>
  </ClassifiedRecord>
</VariationArchive></ClinVarResult-Set>`;

    const fgfr3SummaryPayload = {
      result: {
        uids: ["16327", "16328"],
        "16327": {
          title: "NM_000142.5(FGFR3):c.1138G>A (p.Gly380Arg)",
          obj_type: "single nucleotide variant",
          genes: [{ symbol: "FGFR3" }],
          variation_set: [{ canonical_spdi: "NC_000004.12:1804391:G:A" }],
          germline_classification: {
            description: "Pathogenic",
            last_evaluated: "2026-06-23",
            review_status: "reviewed by expert panel",
            trait_set: [{ trait_name: "Achondroplasia", trait_xrefs: [{ db_source: "OMIM", db_id: "100800" }] }]
          },
          allele_freq_set: []
        },
        "16328": {
          title: "NM_000142.5(FGFR3):c.1138G>C (p.Gly380Arg)",
          obj_type: "single nucleotide variant",
          genes: [{ symbol: "FGFR3" }],
          variation_set: [{ canonical_spdi: "NC_000004.12:1804391:G:C" }],
          germline_classification: {
            description: "Pathogenic",
            last_evaluated: "2026-06-20",
            review_status: "criteria provided, multiple submitters, no conflicts",
            trait_set: [{ trait_name: "Achondroplasia", trait_xrefs: [{ db_source: "OMIM", db_id: "100800" }] }]
          },
          allele_freq_set: []
        }
      }
    };

    it("reuses L1 summary and VCV conditions on protein search -> share-link coordinate follow-up with 0 extra NCBI calls", async () => {
      const vcv16327 = vcvXmlFor("16327", "VCV000016327", "RCV000017899", "Achondroplasia", "100800");
      const fetchSpy = vi.spyOn(global, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes("esearch.fcgi")) {
          return { ok: true, status: 200, json: async () => ({ esearchresult: { idlist: ["16327", "16328"] } }) } as any;
        }
        if (url.includes("esummary.fcgi")) {
          return { ok: true, status: 200, json: async () => fgfr3SummaryPayload } as any;
        }
        if (url.includes("efetch.fcgi") && url.includes("id=16327")) {
          return { ok: true, status: 200, text: async () => vcv16327 } as any;
        }
        return { ok: false, status: 404 } as any;
      });

      const proteinRes = await fetchClinVarData("FGFR3", "p.Gly380Arg");
      expect(proteinRes.uid).toBe("16327");
      expect(proteinRes.conditionsRead).toBe("full-record");
      expect(proteinRes.hasOtherPathogenicVariantSameAA).toBe(false);
      expect(fetchSpy).toHaveBeenCalledTimes(3);

      const coordRes = await fetchClinVarData("FGFR3", "p.Gly380Arg", {
        originalNotation: "Chr4(GRCh38):g.1804392G>A",
        coordinate: { chrom: "4", pos: 1804392, ref: "G", alt: "A", assembly: "GRCh38" }
      });
      expect(coordRes.uid).toBe("16327");
      expect(coordRes.conditionsRead).toBe("full-record");
      expect(coordRes.hasOtherPathogenicVariantSameAA).toBe(true);
      expect(coordRes.otherSameAaRecord?.uid).toBe("16328");
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    });

    it("coalesces concurrent codon-sibling esearch + esummary via singleFlight while preserving allele-bound classifications and PS1", async () => {
      const vcv16327 = vcvXmlFor("16327", "VCV000016327", "RCV000017899", "Achondroplasia", "100800");
      const vcv16328 = vcvXmlFor("16328", "VCV000016328", "RCV000017900", "Achondroplasia", "100800");
      let esearchCalls = 0;
      let esummaryCalls = 0;
      vi.spyOn(global, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes("esearch.fcgi")) {
          esearchCalls += 1;
          await new Promise(r => setTimeout(r, 10));
          return { ok: true, status: 200, json: async () => ({ esearchresult: { idlist: ["16327", "16328"] } }) } as any;
        }
        if (url.includes("esummary.fcgi")) {
          esummaryCalls += 1;
          await new Promise(r => setTimeout(r, 10));
          return { ok: true, status: 200, json: async () => fgfr3SummaryPayload } as any;
        }
        if (url.includes("efetch.fcgi") && url.includes("id=16327")) {
          return { ok: true, status: 200, text: async () => vcv16327 } as any;
        }
        if (url.includes("efetch.fcgi") && url.includes("id=16328")) {
          return { ok: true, status: 200, text: async () => vcv16328 } as any;
        }
        return { ok: false, status: 404 } as any;
      });

      const [ga, gc, gt] = await Promise.all([
        fetchClinVarData("FGFR3", "p.Gly380Arg", {
          coordinate: { chrom: "4", pos: 1804392, ref: "G", alt: "A", assembly: "GRCh38" }
        }),
        fetchClinVarData("FGFR3", "p.Gly380Arg", {
          coordinate: { chrom: "4", pos: 1804392, ref: "G", alt: "C", assembly: "GRCh38" }
        }),
        fetchClinVarData("FGFR3", "p.Gly380Arg", {
          coordinate: { chrom: "4", pos: 1804392, ref: "G", alt: "T", assembly: "GRCh38" }
        })
      ]);

      expect(esearchCalls).toBe(1);
      expect(esummaryCalls).toBe(1);

      expect(ga.uid).toBe("16327");
      expect(ga.classification).toBe("Pathogenic");
      expect(ga.reviewStatus).toBe("reviewed by expert panel");
      expect(ga.hasOtherPathogenicVariantSameAA).toBe(true);
      expect(ga.otherSameAaRecord?.uid).toBe("16328");

      expect(gc.uid).toBe("16328");
      expect(gc.classification).toBe("Pathogenic");
      expect(gc.reviewStatus).toBe("criteria provided, multiple submitters, no conflicts");
      expect(gc.hasOtherPathogenicVariantSameAA).toBe(true);
      expect(gc.otherSameAaRecord?.uid).toBe("16327");

      expect(gt.uid).toBeNull();
      expect(gt.classification).toBe("Not found in ClinVar");
      expect(gt.hasOtherPathogenicVariantSameAA).toBe(true);
      expect(gt.otherSameAaRecord?.uid).toBe("16327");
    });

    it("persists per-matchedId VCV conditions across modes in L2 SQLite and isolates cached conditions from caller mutation", async () => {
      const cnnm2Summary = {
        result: {
          uids: ["192324"],
          "192324": {
            title: "NM_017649.5(CNNM2):c.1069G>A (p.Glu357Lys)",
            genes: [{ symbol: "CNNM2" }],
            germline_classification: {
              description: "Pathogenic",
              last_evaluated: "2026-06-28",
              review_status: "criteria provided, multiple submitters, no conflicts",
              trait_set: [{ trait_name: "not provided", trait_xrefs: [{ db_source: "MedGen", db_id: "C3661900" }] }]
            },
            allele_freq_set: []
          }
        }
      };
      let esummaryCalls = 0;
      let efetchCalls = 0;
      vi.spyOn(global, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes("esearch.fcgi")) {
          return { ok: true, status: 200, json: async () => ({ esearchresult: { idlist: ["192324"] } }) } as any;
        }
        if (url.includes("esummary.fcgi")) {
          esummaryCalls += 1;
          return { ok: true, status: 200, json: async () => cnnm2Summary } as any;
        }
        if (url.includes("efetch.fcgi")) {
          efetchCalls += 1;
          return { ok: true, status: 200, text: async () => VCV_CNNM2_E357K } as any;
        }
        return { ok: false, status: 404 } as any;
      });

      const res1 = await fetchClinVarData("CNNM2", "p.Glu357Lys");
      expect(res1.uid).toBe("192324");
      expect(res1.conditionsRead).toBe("full-record");
      expect(efetchCalls).toBe(1);

      // Mutate returned conditions array/xrefs; neither L1 VCV cache nor L2 SQLite may be poisoned.
      res1.conditions![0].xrefs.push({ source: "MUTATED", id: "999" });

      const l1Check = await fetchClinVarData("CNNM2", "192324", { bypassSqlite: true });
      expect(efetchCalls).toBe(1);
      expect(l1Check.conditions?.some(c => c.xrefs.some(x => x.source === "MUTATED"))).toBe(false);

      clearAllCaches(false);
      esummaryCalls = 0;
      efetchCalls = 0;

      const res2 = await fetchClinVarData("CNNM2", "VCV000192324");
      expect(esummaryCalls).toBe(1);
      expect(efetchCalls).toBe(0);
      expect(res2.uid).toBe("192324");
      expect(res2.conditionsRead).toBe("full-record");
      expect(res2.conditions?.map(c => c.label)).toEqual([
        "Hypomagnesemia, seizures, and intellectual disability 1",
        "not provided"
      ]);
      expect(res2.conditions?.some(c => c.xrefs.some(x => x.source === "MUTATED"))).toBe(false);
    });

    it("never persists failed (500 or truncated/non-XML) VCV responses to L1 or L2 so a later notation retries efetch and upgrades to full-record", async () => {
      const cnnm2Summary = {
        result: {
          uids: ["192324"],
          "192324": {
            title: "NM_017649.5(CNNM2):c.1069G>A (p.Glu357Lys)",
            genes: [{ symbol: "CNNM2" }],
            germline_classification: {
              description: "Pathogenic",
              last_evaluated: "2026-06-28",
              review_status: "criteria provided, multiple submitters, no conflicts",
              trait_set: [{ trait_name: "not provided", trait_xrefs: [{ db_source: "MedGen", db_id: "C3661900" }] }]
            },
            allele_freq_set: []
          }
        }
      };
      let esearchCalls = 0;
      let efetchCalls = 0;
      const vcvResponses: Array<() => any> = [
        () => ({ ok: false, status: 500 }),
        () => ({ ok: true, status: 200, text: async () => "<html>maintenance</html>" }),
        () => ({ ok: true, status: 200, text: async () => VCV_CNNM2_E357K })
      ];
      vi.spyOn(global, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes("esearch.fcgi")) {
          esearchCalls += 1;
          return { ok: true, status: 200, json: async () => ({ esearchresult: { idlist: ["192324"] } }) } as any;
        }
        if (url.includes("esummary.fcgi")) {
          return { ok: true, status: 200, json: async () => cnnm2Summary } as any;
        }
        if (url.includes("efetch.fcgi")) {
          const next = vcvResponses[efetchCalls] ?? (() => ({ ok: false, status: 500 }));
          efetchCalls += 1;
          return next();
        }
        return { ok: false, status: 404 } as any;
      });

      // 1. HTTP 500 VCV failure degrades to summary-only and is not persisted in VCV L1/L2.
      const res500 = await fetchClinVarData("CNNM2", "p.Glu357Lys");
      expect(res500.conditionsRead).toBe("summary-only");
      expect(efetchCalls).toBe(1);

      // 2. Different notation resolving to same matchedId reuses summary L1 (0 extra esearch) but retries efetch;
      //    non-XML response also degrades to summary-only without persisting.
      const resBadXml = await fetchClinVarData("CNNM2", "p.Glu357Lys", {
        originalNotation: "NM_017649.5:c.1069G>A"
      });
      expect(esearchCalls).toBe(1);
      expect(resBadXml.conditionsRead).toBe("summary-only");
      expect(efetchCalls).toBe(2);

      // 3. Subsequent notation resolving to 192324 retries efetch again and upgrades to full-record.
      const resUpgraded = await fetchClinVarData("CNNM2", "VCV000192324");
      expect(resUpgraded.conditionsRead).toBe("full-record");
      expect(efetchCalls).toBe(3);

      // 4. Upgraded VCV record is now persisted in L2 SQLite across L1 clears.
      clearAllCaches(false);
      const resFromL2 = await fetchClinVarData("CNNM2", "192324");
      expect(resFromL2.conditionsRead).toBe("full-record");
      expect(efetchCalls).toBe(3);
    });

    it.each([
      {
        name: "omits a sibling UID",
        incompleteSummary: {
          result: {
            uids: ["16327"],
            "16327": fgfr3SummaryPayload.result["16327"]
          }
        }
      },
      {
        name: "returns a record-level error for a sibling UID",
        incompleteSummary: {
          result: {
            uids: ["16327", "16328"],
            "16327": fgfr3SummaryPayload.result["16327"],
            "16328": { uid: "16328", error: "cannot get document summary" }
          }
        }
      }
    ])("does not cache an incomplete ESummary in summaryL1Cache when it $name so a follow-up retries and succeeds", async ({ incompleteSummary }) => {
      const vcv16327 = vcvXmlFor("16327", "VCV000016327", "RCV000017899", "Achondroplasia", "100800");
      const vcv16328 = vcvXmlFor("16328", "VCV000016328", "RCV000017900", "Achondroplasia", "100800");
      let esearchCalls = 0;
      let esummaryCalls = 0;
      vi.spyOn(global, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes("esearch.fcgi")) {
          esearchCalls += 1;
          return { ok: true, status: 200, json: async () => ({ esearchresult: { idlist: ["16327", "16328"] } }) } as any;
        }
        if (url.includes("esummary.fcgi")) {
          esummaryCalls += 1;
          const payload = esummaryCalls === 1 ? incompleteSummary : fgfr3SummaryPayload;
          return { ok: true, status: 200, json: async () => payload } as any;
        }
        if (url.includes("efetch.fcgi") && url.includes("id=16327")) {
          return { ok: true, status: 200, text: async () => vcv16327 } as any;
        }
        if (url.includes("efetch.fcgi") && url.includes("id=16328")) {
          return { ok: true, status: 200, text: async () => vcv16328 } as any;
        }
        return { ok: false, status: 404 } as any;
      });

      const first = await fetchClinVarData("FGFR3", "p.Gly380Arg", {
        coordinate: { chrom: "4", pos: 1804392, ref: "G", alt: "A", assembly: "GRCh38" }
      });
      expect(first.uid).toBe("16327");
      expect(first.hasOtherPathogenicVariantSameAA).toBe(false);
      expect(esearchCalls).toBe(1);
      expect(esummaryCalls).toBe(1);

      const followUp = await fetchClinVarData("FGFR3", "p.Gly380Arg", {
        coordinate: { chrom: "4", pos: 1804392, ref: "G", alt: "C", assembly: "GRCh38" }
      });
      expect(esearchCalls).toBe(2);
      expect(esummaryCalls).toBe(2);
      expect(followUp.uid).toBe("16328");
      expect(followUp.classification).toBe("Pathogenic");
      expect(followUp.hasOtherPathogenicVariantSameAA).toBe(true);
      expect(followUp.otherSameAaRecord?.uid).toBe("16327");
    });

    it("declares clinvarVcvCache with a 7-day TTL matching its VCV cache lifetime", () => {
      const source = readFileSync(new URL("./clinvar.ts", import.meta.url), "utf8");
      const block = source.match(/const\s+clinvarVcvCache\s*=\s*new\s+LRUCache[\s\S]*?\}\);/);
      expect(block, "clinvarVcvCache declaration should exist in clinvar.ts").not.toBeNull();
      expect(block![0]).toMatch(/ttl:\s*7\s*\*\s*24\s*\*\s*60\s*\*\s*60\s*\*\s*1000\b/);
    });
  });
});
