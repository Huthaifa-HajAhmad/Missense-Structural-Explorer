import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../infra/http-client.ts", () => ({ fetchWithRetry: vi.fn() }));

import { fetchWithRetry } from "../infra/http-client.ts";
import { fetchProtVarCoordinateMapping } from "./protvar.ts";
import { GRCH37_AS_GRCH38, PAH_WRONG_REFERENCE } from "./protvar-mapping.fixture.ts";

const json = (body: unknown, status = 200) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as any;

/** Shape taken from the live endpoint (GET /ProtVar/api/mapping?q=17-7675088-C-T, TP53 R175H). */
const mapping = (genes: Array<{ geneName: string; isoforms: Array<Record<string, unknown>> }>, coordinate = "17-7675088-C-T") => {
  const [chromosome, position, refBase, altBase] = coordinate.split("-");
  const allele = { chromosome, position: Number(position), refBase, altBase };
  return {
    content: {
      inputs: [
        { inputStr: coordinate, type: "GENOMIC", messages: [] as unknown[], ...allele, isLiftedFrom37: null as boolean | null, derivedGenomicVariants: [{ ...allele, genes }] },
      ],
      messages: [] as unknown[],
    },
  };
};
const canonical = { accession: "P04637", canonical: true, isoformPosition: 175, refAA: "Arg", variantAA: "His", consequences: "missense" };

describe("fetchProtVarCoordinateMapping", () => {
  beforeEach(() => vi.mocked(fetchWithRetry).mockReset());

  it("reads the canonical isoform's missense change and ignores other isoforms", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValueOnce(
      json(mapping([{ geneName: "TP53", isoforms: [canonical, { ...canonical, accession: "P04637-2", canonical: false, isoformPosition: 136 }] }]))
    );
    expect(await fetchProtVarCoordinateMapping("chr17", 7675088, "c", "t")).toEqual({
      status: "found", gene: "TP53", accession: "P04637", position: 175, wt: "R", mut: "H",
    });
    expect(vi.mocked(fetchWithRetry).mock.calls[0][0]).toContain("q=17-7675088-C-T&assembly=GRCh38");
  });

  it("treats a change that is synonymous on the canonical protein as absent, not as an answer", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValueOnce(json(mapping([{ geneName: "UGT2B7", isoforms: [{ ...canonical, variantAA: "Arg" }] }], "4-69098595-A-C")));
    expect(await fetchProtVarCoordinateMapping("4", 69098595, "A", "C")).toMatchObject({ status: "absent" });
  });

  it("chooses no gene when two genes read the coordinate", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValueOnce(
      json(mapping([
        { geneName: "OVA", isoforms: [{ ...canonical, accession: "Q00001", isoformPosition: 5 }] },
        { geneName: "OVB", isoforms: [{ ...canonical, accession: "Q00002", isoformPosition: 7 }] },
      ], "5-20-A-G"))
    );
    expect(await fetchProtVarCoordinateMapping("5", 20, "A", "G")).toMatchObject({
      status: "absent",
      reason: expect.stringContaining("more than one gene"),
    });
  });

  it.each([
    ["12-102840493-T-A", PAH_WRONG_REFERENCE],
    ["17-7577120-C-T", GRCH37_AS_GRCH38],
  ])("refuses %s, where ProtVar silently put the genome's reference base in", async (coordinate, payload) => {
    const [chrom, pos, ref, alt] = coordinate.split("-");
    vi.mocked(fetchWithRetry).mockResolvedValueOnce(json(payload));
    expect(await fetchProtVarCoordinateMapping(chrom, Number(pos), ref, alt)).toEqual({
      status: "absent",
      reason: expect.stringContaining("does not match the UniProt sequence"),
    });
  });

  type Payload = ReturnType<typeof mapping>;
  it.each<[string, (body: Payload) => void]>([
    ["a warning on the whole answer", b => { b.content.messages.push({ type: "WARN", text: "x" }); }],
    ["a top-level message", b => { Object.assign(b, { messages: [{ type: "ERROR", text: "x" }] }); }],
    ["a warning on the input", b => { b.content.inputs[0].messages.push({ type: "WARN", text: "x" }); }],
    ["a lift from GRCh37", b => { b.content.inputs[0].isLiftedFrom37 = true; }],
    ["another input position", b => { b.content.inputs[0].position = 7675089; }],
    ["another input chromosome", b => { b.content.inputs[0].chromosome = "16"; }],
    ["another reference base on the derived variant", b => { b.content.inputs[0].derivedGenomicVariants[0].refBase = "G"; }],
    ["another alternate base on the derived variant", b => { b.content.inputs[0].derivedGenomicVariants[0].altBase = "A"; }],
    ["a second derived variant at another position", b => {
      const derived = b.content.inputs[0].derivedGenomicVariants;
      derived.push({ ...derived[0], position: 1 });
    }],
  ])("refuses an answer with %s", async (_label, damage) => {
    const body = mapping([{ geneName: "TP53", isoforms: [canonical] }]);
    damage(body);
    vi.mocked(fetchWithRetry).mockResolvedValueOnce(json(body));
    expect(await fetchProtVarCoordinateMapping("17", 7675088, "C", "T")).toMatchObject({ status: "absent" });
  });

  it("throws on an HTTP failure, since an outage is not a fact about the variant", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValueOnce(json({}, 503));
    await expect(fetchProtVarCoordinateMapping("17", 7675088, "C", "T")).rejects.toThrow("503");
  });
});
