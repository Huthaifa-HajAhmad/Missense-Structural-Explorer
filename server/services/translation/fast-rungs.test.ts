import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveCoordinate } from "./coordinate-resolver.ts";
import { fastVepBackfillEnabled } from "./fast-rungs.ts";
import { clearAllCaches } from "../infra/cache.ts";
import { resetHostStateForTests } from "../infra/http-client.ts";
import { setLocalDbnsfpForTesting } from "../prediction/dbnsfp_local.ts";
import { GRCH37_AS_GRCH38, PAH_WRONG_REFERENCE } from "../external-api/protvar-mapping.fixture.ts";

const json = (body: unknown, status = 200) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) }) as any;
const text = (body: string) => ({ ok: true, status: 200, text: async () => body }) as any;

/** A store holding one MANE-numbered row for one gene. */
function storeWith(row: { gene: string; chr: string; pos: number; transcript: string; wt: string; mut: string; residue: number; ref: string; alt: string }) {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE variant_scores (gene TEXT, chr TEXT, pos_genomic INTEGER, transcript TEXT, aaref TEXT,
      aaalt TEXT, pos INTEGER, ref TEXT, alt TEXT, aa_change TEXT, transcript_basis TEXT);
    CREATE TABLE gene_numbering (gene TEXT PRIMARY KEY, transcript TEXT, basis TEXT NOT NULL);
  `);
  db.prepare("INSERT INTO variant_scores VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'mane')")
    .run(row.gene, row.chr, row.pos, row.transcript, row.wt, row.mut, row.residue, row.ref, row.alt);
  db.prepare("INSERT INTO gene_numbering VALUES (?, ?, 'mane')").run(row.gene, row.transcript);
  return db;
}

const TP53_ROW = { gene: "TP53", chr: "17", pos: 7675088, transcript: "ENST00000269305", wt: "R", mut: "H", residue: 175, ref: "C", alt: "T" };
const TP53_ENTRY = {
  genes: [{ geneName: { value: "TP53" } }],
  uniProtKBCrossReferences: [{ database: "Ensembl", id: "ENST00000269305.9", isoformId: "P04637-1" }],
};
const vepAnswer = (hgvsp = "ENSP00000269305.4:p.Arg175His") => [
  {
    seq_region_name: "17",
    start: 7675088,
    allele_string: "C/T",
    transcript_consequences: [
      {
        transcript_id: "ENST00000269305",
        mane_select: "NM_000546.6",
        hgvsp,
        hgvsc: "ENST00000269305.9:c.524G>A",
        uniprot_isoform: ["P04637-1"],
        gene_symbol: "TP53",
        swissprot: ["P04637.1"],
        consequence_terms: ["missense_variant", "splice_region_variant"],
      },
    ],
  },
];

let db: DatabaseSync | null;
let urls: string[];

function serve(route: (url: string) => unknown) {
  vi.spyOn(global, "fetch").mockImplementation(async (url: any) => {
    urls.push(String(url));
    const answer = route(String(url));
    if (answer === undefined) throw new Error(`Unexpected call: ${String(url)}`);
    return answer as any;
  });
}

function openStore(next: DatabaseSync | null) {
  db = next;
  setLocalDbnsfpForTesting(next);
}

beforeEach(() => {
  clearAllCaches(true);
  resetHostStateForTests();
  urls = [];
  vi.stubEnv("COORDINATE_LOCAL_LADDER", "on");
  openStore(null);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setLocalDbnsfpForTesting(undefined);
  db?.close();
});

describe("a wrong reference base ends in VEP's refusal, never in ProtVar's substituted answer", () => {
  it.each([
    ["12-102840493-T-A", PAH_WRONG_REFERENCE, "G"],
    ["17-7577120-C-T", GRCH37_AS_GRCH38, "G"],
  ])("%s", async (notation, protvar, genomeBase) => {
    serve((u) => {
      if (u.includes("ProtVar/api/mapping")) return json(protvar);
      if (u.includes("rest.ensembl.org/vep")) {
        return json({ error: `Reference allele extracted from the position (${genomeBase}) does not match reference allele given by HGVS notation` }, 400);
      }
      if (u.includes("variantvalidator.org")) return json({ flag: "warning" });
      return undefined;
    });

    await expect(resolveCoordinate(notation, "GRCh38")).rejects.toMatchObject({
      kind: "reference_mismatch",
      attempts: expect.arrayContaining([
        expect.objectContaining({ provider: "protvar", ok: false }),
        expect.objectContaining({ provider: "ensembl-vep", failureKind: "reference_mismatch" }),
      ]),
    });
  });
});

describe("the fast rung's window covers its UniProt lookups", () => {
  it.each(["rest.uniprot.org/uniprotkb/search", "rest.uniprot.org/uniprotkb/P04637.json"])(
    "gives up on a hanging %s after 3s and falls through to VEP",
    async (hanging) => {
      openStore(storeWith(TP53_ROW));
      let release!: () => void;
      const never = new Promise<void>((resolve) => (release = resolve));
      serve((u) => {
        if (u.includes(hanging)) return never.then(() => json({}, 404));
        if (u.includes("uniprotkb/search")) return json({ results: [{ primaryAccession: "P04637" }] });
        if (u.includes("ProtVar/api/mapping")) return json({ content: { inputs: [] } });
        if (u.includes("rest.ensembl.org/vep")) return json(vepAnswer());
        return undefined;
      });

      vi.useFakeTimers();
      try {
        const startedAt = Date.now();
        const pending = resolveCoordinate("chr17:g.7675088C>T", "GRCh38");
        await vi.advanceTimersByTimeAsync(3_100);
        const outcome = await pending;
        release();

        expect(Date.now() - startedAt).toBeLessThan(5_000);
        expect(outcome.consequence.provider).toBe("ensembl-vep");
        expect(outcome.attempts[0]).toMatchObject({ provider: "local-dbnsfp", ok: false, reason: expect.stringContaining("window") });
      } finally {
        release();
        vi.useRealTimers();
      }
    },
    10_000
  );
});

describe("a single-sequence entry is proven locally (PAH P00439 names no isoform)", () => {
  const PAH_SEQUENCE = `${"M".repeat(407)}R${"A".repeat(44)}`;

  function servePah(ensemblSequence: string) {
    openStore(storeWith({ gene: "PAH", chr: "12", pos: 102840493, transcript: "ENST00000553106", wt: "R", mut: "W", residue: 408, ref: "G", alt: "A" }));
    serve((u) => {
      if (u.includes("uniprotkb/P00439.json")) {
        return json({
          genes: [{ geneName: { value: "PAH" } }],
          uniProtKBCrossReferences: [{ database: "Ensembl", id: "ENST00000553106.6", properties: [{ key: "ProteinId", value: "ENSP00000448059.1" }] }],
        });
      }
      if (u.includes("rest.ensembl.org/sequence/id/ENSP00000448059")) return json({ seq: ensemblSequence, version: 1 });
      if (u.includes("uniprotkb/P00439.fasta")) return text(`>sp|P00439|PH4H_HUMAN\n${PAH_SEQUENCE}\n`);
      if (u.includes("ProtVar/api/mapping")) return json({ content: { inputs: [] } });
      if (u.includes("rest.ensembl.org/vep")) return json(vepAnswer());
      return undefined;
    });
  }

  it("serves local-dbnsfp when the Ensembl protein has the canonical sequence", async () => {
    servePah(PAH_SEQUENCE);
    const outcome = await resolveCoordinate("12-102840493-G-A", "GRCh38");

    expect(outcome.consequence.provider).toBe("local-dbnsfp");
    expect(outcome.numbering).toMatchObject({ status: "canonical", canonicalAccession: "P00439" });
    expect(outcome.numbering?.consequence.hgvsp).toBe("p.Arg408Trp");
    expect(urls.some((u) => u.includes("/vep/") || u.includes("ProtVar"))).toBe(false);
  });

  it("stays a miss when the sequences differ", async () => {
    servePah(`${PAH_SEQUENCE}K`);
    const outcome = await resolveCoordinate("12-102840493-G-A", "GRCh38");
    expect(outcome.consequence.provider).toBe("ensembl-vep");
  });
});

describe("a fast-rung answer says what it lacks, and VEP fills it in later", () => {
  const serveTp53 = (vep: () => unknown) => {
    openStore(storeWith(TP53_ROW));
    serve((u) => {
      if (u.includes("uniprotkb/search")) return json({ results: [{ primaryAccession: "P04637" }] });
      if (u.includes("uniprotkb/P04637.json")) return json(TP53_ENTRY);
      if (u.includes("rest.ensembl.org/vep")) return vep();
      return undefined;
    });
  };
  const resolve = () => resolveCoordinate("chr17:g.7675088C>T", "GRCh38");
  const vepCalls = () => urls.filter((u) => u.includes("/vep/")).length;

  it("lists the missing annotations and asks VEP nothing under tests", async () => {
    serveTp53(() => json(vepAnswer()));
    expect(fastVepBackfillEnabled()).toBe(false);

    expect((await resolve()).missingAnnotations).toEqual(["hgvsc", "splice_consequence"]);
    expect((await resolve()).missingAnnotations).toEqual(["hgvsc", "splice_consequence"]);
    expect(vepCalls()).toBe(0);
  });

  it("answers at once, then serves VEP's full annotation from the cache", async () => {
    vi.stubEnv("COORDINATE_FAST_VEP_BACKFILL", "on");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    serveTp53(() => gate.then(() => json(vepAnswer())));

    expect((await resolve()).consequence.provider).toBe("local-dbnsfp");
    release();

    await vi.waitFor(async () => expect((await resolve()).consequence.provider).toBe("ensembl-vep"));
    const warmed = await resolve();
    expect(warmed.cacheHit).toBe(true);
    expect(warmed.missingAnnotations).toBeUndefined();
    expect(warmed.consequence.transcript_consequences[0].hgvsc).toBe("ENST00000269305.9:c.524G>A");
    expect(vepCalls()).toBe(1);
  });

  it("keeps the served reading when VEP reports another protein change", async () => {
    vi.stubEnv("COORDINATE_FAST_VEP_BACKFILL", "on");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    serveTp53(() => json(vepAnswer("ENSP00000269305.4:p.Arg176His")));

    await resolve();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining("another protein change")));

    const again = await resolve();
    expect(again.consequence.provider).toBe("local-dbnsfp");
    expect(again.numbering?.consequence.hgvsp).toBe("p.Arg175His");
  });
});
