import { describe, it, expect } from "vitest";
import { fetchGnomadGeneConstraint } from "./gnomad.ts";
import { getConstraintIndex, indexConstraintSnapshot, type ConstraintRow, type ConstraintSnapshot, type RegionalRow } from "./constraint-snapshot.ts";
import { CONSTRAINT_RELEASE, REGIONAL_CONSTRAINT_RELEASE } from "../../../src/shared/constraintSource.ts";
const row: ConstraintRow = { gene: "TEST", geneId: "ENSG00000000001", transcriptId: "ENST00000000001", transcriptVersion: "1", canonical: true, mane: true,
  missense_z: 3.13, oe_mis: 0.26, pli: 0.98, loeuf: 0.26, percentile: 5, flags: [], expected: { syn: 20, mis: 100, lof: 10 } };
const region: RegionalRow = { transcriptId: row.transcriptId, chrom: "1", start: 100, end: 200, oe: 0.5, p: 1e-6, highCoverage: true };
const coordinate = { chrom: "1", pos: 150, ref: "A", alt: "T", assembly: "GRCh38" as const };
function index(overrides: Partial<ConstraintRow> = {}, regions = [region], rows?: ConstraintRow[]) {
  return indexConstraintSnapshot({ schema: 1, release: CONSTRAINT_RELEASE, regionalRelease: REGIONAL_CONSTRAINT_RELEASE,
    sourceSha256: "test", regionalSha256: "test", rows: rows ?? [{ ...row, ...overrides }], regions });
}
function fetch(overrides: Partial<ConstraintRow> = {}, regions = [region], options: Record<string, any> = {}) {
  return fetchGnomadGeneConstraint("TEST", 999, { index: index(overrides, regions), transcriptId: row.transcriptId, coordinate, ...options });
}
describe("pinned gnomAD gene and regional constraint", () => {
  it("retains raw gene values; gene Z and o/e no longer decide PP2", async () => {
    expect(await fetch({ missense_z: 3.086, loeuf: 0.349 })).toMatchObject({ missense_z: 3.086, loeuf: 0.349 });
    // Z 1.0 and o/e 0.9 failed the retired proxy; the interval's O/E 0.5 is in the calibrated PP2 band.
    expect(await fetch({ missense_z: 1.0, oe_mis: 0.9 })).toMatchObject({ pp2Code: "PP2", isPP2Constrained: true });
  });
  it.each([[0.36, "PP2_Moderate"], [0.59, "PP2"], [0.6, null]])("reads PP2 from the interval O/E %s with Chao et al. v3's edges", async (oe, code) => {
    expect(await fetch({}, [{ ...region, oe: oe as number }])).toMatchObject({ pp2Code: code, isPP2Constrained: code !== null });
  });
  it("reads PP2 from a nonsignificant interval too: the calibration uses the O/E, not the breakpoint p", async () => {
    expect(await fetch({}, [{ ...region, p: 0.2 }])).toMatchObject({ regionalStatus: "nonsignificant", pp2Code: "PP2" });
  });
  it("gives no PP2 without a QC-passing interval at a verified locus", async () => {
    expect(await fetch({}, [{ ...region, highCoverage: false }])).toMatchObject({ pp2Code: null, isPP2Constrained: false });
    expect(await fetch({}, [region], { coordinate: null })).toMatchObject({ pp2Code: null, isPP2Constrained: false });
  });
  it("records separate pinned releases and exact transcript provenance", async () => {
    expect(await fetch()).toMatchObject({ provenance: { release: "4.1.2", assembly: "GRCh38", transcriptId: row.transcriptId, selection: "matched" }, regionalRelease: "4.1.1", regionalStatus: "measured" });
  });
  it("uses a unique MANE reference while withholding mismatched regional evidence", async () => {
    expect(await fetch({}, [region], { transcriptId: "ENST99999999999" })).toMatchObject({ provenance: { selection: "mane-select" }, regionalStatus: "transcript-mismatch", regionalConstraint: null });
  });
  it("withholds regional evidence for a different transcript version", async () => {
    expect(await fetch({}, [region], { transcriptId: `${row.transcriptId}.2` })).toMatchObject({ provenance: { selection: "mane-select" }, regionalStatus: "transcript-mismatch" });
  });
  it("requires a verified genomic identity, ignoring protein residue numbers", async () => {
    expect(await fetch({}, [region], { coordinate: null })).toMatchObject({ regionalStatus: "unverified-locus", regionalConstraint: null });
    expect(await fetch({}, [region], { transcriptId: null })).toMatchObject({ regionalStatus: "unverified-locus" });
    expect(await fetch({}, [region], { coordinate: { ...coordinate, assembly: "GRCh37" } })).toMatchObject({ regionalStatus: "unverified-locus" });
  });
  it.each([100, 200])("matches inclusive endpoint %s", async pos => {
    expect(await fetch({}, [region], { coordinate: { ...coordinate, pos } })).toMatchObject({ regionalStatus: "measured" });
  });
  it("withholds a locus outside released intervals", async () => {
    expect(await fetch({}, [region], { coordinate: { ...coordinate, pos: 201 } })).toMatchObject({ regionalStatus: "outside-region", regionalConstraint: null });
  });
  it("refuses ambiguous overlapping intervals", async () => {
    expect(await fetch({}, [region, { ...region, start: 150 }])).toMatchObject({ regionalStatus: "invalid-data", regionalConstraint: null });
  });
  it("requires explicit passed coverage QC", async () => {
    expect(await fetch({}, [{ ...region, highCoverage: false }])).toMatchObject({ regionalStatus: "failed-qc", regionalConstraint: null });
  });
  it.each([-1, NaN, Infinity, 1.1, ""])("rejects invalid p value %s", async p => {
    expect(await fetch({}, [{ ...region, p: p as number }])).toMatchObject({ regionalStatus: "invalid-data", regionalConstraint: null });
  });
  it("preserves a nonsignificant match", async () => {
    expect(await fetch({}, [{ ...region, p: 0.05 }])).toMatchObject({ regionalStatus: "nonsignificant", regionalConstraint: { isConstrained: false, pValue: 0.05, oeRatio: 0.5 } });
  });
  it("does not call nondepleted regions constrained", async () => {
    expect(await fetch({}, [{ ...region, oe: 1.2 }])).toMatchObject({ regionalStatus: "nonsignificant", regionalConstraint: { isConstrained: false } });
  });
  it.each([{ flags: ["low_coverage"] }, { expected: { syn: 0, mis: 100, lof: 10 } }])("withholds flagged or uncalibrated gene metrics", async overrides => {
    expect(await fetch(overrides)).toMatchObject({ missense_z: null, loeuf: null, pli: null, isPP2Constrained: false, regionalStatus: "failed-qc" });
  });
  it("selects the sole protein-coding transcript when it is neither MANE nor canonical", async () => {
    const sole = await fetchGnomadGeneConstraint("TEST", null, { index: index({}, [], [{ ...row, mane: false, canonical: false }]) });
    expect(sole).toMatchObject({ missense_z: row.missense_z, provenance: { selection: "sole-transcript" } });
  });
  it("refuses genuinely ambiguous transcript identity without throwing, and reports a missing gene as null", async () => {
    const two = [{ ...row, mane: false, canonical: false }, { ...row, mane: false, canonical: false, transcriptId: "ENST00000000002", geneId: "ENSG00000000002" }];
    expect(await fetchGnomadGeneConstraint("TEST", null, { index: index({}, [], two) })).toBeNull();
    expect(await fetchGnomadGeneConstraint("ABSENT", null, { index: index() })).toBeNull();
  });
  it("matches regional intervals for a lowercase contig", async () => {
    expect(await fetch({}, [{ ...region, chrom: "X" }], { coordinate: { ...coordinate, chrom: "chrx" } })).toMatchObject({ regionalStatus: "measured" });
  });
  it("checks actual packaged v4.1.2 scores and corrected bins", async () => {
    const bundled = getConstraintIndex();
    expect(bundled.snapshot.rows.length).toBeGreaterThan(80000);
    expect(await fetchGnomadGeneConstraint("BRCA1")).toMatchObject({ missense_z: 1.7336, loeuf: 0.92759, loeufPercentile: 51, provenance: { release: "4.1.2", transcriptId: "ENST00000357654" } });
    expect(bundled.snapshot.rows.some(r => r.percentile === 99)).toBe(true);
  });
});

describe("columnar constraint snapshot index", () => {
  function makeSnapshot(rows: ConstraintRow[], regions: RegionalRow[] = [region]): ConstraintSnapshot {
    return {
      schema: 1,
      release: CONSTRAINT_RELEASE,
      regionalRelease: REGIONAL_CONSTRAINT_RELEASE,
      sourceSha256: "src-sha",
      regionalSha256: "reg-sha",
      rows,
      regions,
    };
  }

  it("exposes lazy enumerable own getters for snapshot.rows and snapshot.regions without mutating the input snapshot", () => {
    const inputSnapshot = makeSnapshot([row], [region]);
    const idx = indexConstraintSnapshot(inputSnapshot);

    expect(idx.snapshot).not.toBe(inputSnapshot);
    expect(typeof Object.getOwnPropertyDescriptor(inputSnapshot, "rows")?.get).toBe("undefined");
    expect(typeof Object.getOwnPropertyDescriptor(inputSnapshot, "regions")?.get).toBe("undefined");

    const rowsDesc = Object.getOwnPropertyDescriptor(idx.snapshot, "rows");
    expect(rowsDesc?.enumerable).toBe(true);
    expect(typeof rowsDesc?.get).toBe("function");

    const regionsDesc = Object.getOwnPropertyDescriptor(idx.snapshot, "regions");
    expect(regionsDesc?.enumerable).toBe(true);
    expect(typeof regionsDesc?.get).toBe("function");

    expect(Array.isArray(idx.snapshot.rows)).toBe(true);
    expect(Array.isArray(idx.snapshot.regions)).toBe(true);
    expect(Object.keys(idx.snapshot)).toContain("rows");
    expect(Object.keys(idx.snapshot)).toContain("regions");

    const heldRows = idx.snapshot.rows;
    const secondRows = idx.snapshot.rows;
    expect(heldRows[0] === secondRows[0]).toBe(true);
    expect(heldRows[0]).toBe(secondRows[0]);

    const heldRegions = idx.snapshot.regions;
    const secondRegions = idx.snapshot.regions;
    expect(heldRegions[0] === secondRegions[0]).toBe(true);
    expect(heldRegions[0]).toBe(secondRegions[0]);

    expect(JSON.parse(JSON.stringify(idx.snapshot))).toEqual(inputSnapshot);
    expect(structuredClone(idx.snapshot)).toEqual(inputSnapshot);
  });

  it("prevents Ensembl ID int32 overflow collisions and preserves non-11-digit and custom IDs", () => {
    // 99999999999 | 0 === 1215752191 in JS bitwise coercion.
    const lowTx = "ENST01215752191";
    const overflowTx = "ENST99999999999";
    const lowRow: ConstraintRow = { ...row, gene: "LOW", geneId: "ENSG01215752191", transcriptId: lowTx };
    const lowRegion: RegionalRow = { ...region, transcriptId: lowTx, start: 10, end: 20 };

    const onlyLow = indexConstraintSnapshot(makeSnapshot([lowRow], [lowRegion]));
    expect(onlyLow.transcripts.has(overflowTx)).toBe(false);
    expect(onlyLow.transcripts.get(overflowTx)).toBeUndefined();
    expect(onlyLow.regions.has(overflowTx)).toBe(false);
    expect(onlyLow.regions.get(overflowTx)).toBeUndefined();
    expect(onlyLow.transcripts.get(lowTx)).toEqual(lowRow);
    expect(onlyLow.regions.get(lowTx)).toEqual([lowRegion]);

    const rows: ConstraintRow[] = [
      lowRow,
      { ...row, gene: "OVERFLOW", geneId: "ENSG99999999999", transcriptId: overflowTx, missense_z: 1.5 },
      { ...row, gene: "TEN_DIGIT", geneId: "ENSG0000012345", transcriptId: "ENST0000012345", missense_z: 2.1 },
      { ...row, gene: "SHORT", geneId: "ENSG12", transcriptId: "ENST12", missense_z: 2.2 },
      { ...row, gene: "ZERO", geneId: "ENSG00000000000", transcriptId: "ENST00000000000", missense_z: 0.1 },
      { ...row, gene: "INT32_MAX", geneId: "ENSG02147483647", transcriptId: "ENST02147483647", missense_z: 0.2 },
      { ...row, gene: "INT32_MAX_PLUS_1", geneId: "ENSG02147483648", transcriptId: "ENST02147483648", missense_z: 0.3 },
      { ...row, gene: "CUSTOM", geneId: "CUSTOM_GENE", transcriptId: "NM_007294.4", missense_z: 0.4 },
    ];
    const regions: RegionalRow[] = [
      lowRegion,
      { ...region, transcriptId: overflowTx, start: 30, end: 40 },
      { ...region, transcriptId: "ENST0000012345", start: 50, end: 60 },
      { ...region, transcriptId: "ENST12", start: 70, end: 80 },
      { ...region, transcriptId: "ENST00000000000", start: 90, end: 100 },
      { ...region, transcriptId: "ENST02147483647", start: 110, end: 120 },
      { ...region, transcriptId: "ENST02147483648", start: 130, end: 140 },
      { ...region, transcriptId: "NM_007294.4", start: 150, end: 160 },
    ];
    const both = indexConstraintSnapshot(makeSnapshot(rows, regions));

    expect(both.transcripts.has("ENST00000000012")).toBe(false);
    expect(both.regions.has("ENST00000000012")).toBe(false);
    for (const expectedRow of rows) {
      expect(both.transcripts.get(expectedRow.transcriptId)).toEqual(expectedRow);
    }
    for (const expectedRegion of regions) {
      expect(both.regions.get(expectedRegion.transcriptId)).toEqual([expectedRegion]);
    }
  });

  it("preserves non-number odd fields, large genomic coordinates, and special numeric values bit-exactly", () => {
    const specialRow: ConstraintRow = {
      ...row,
      gene: "SPECIAL",
      transcriptId: "ENST00000000010",
      missense_z: -0,
      oe_mis: 0,
      pli: Number.NaN,
      loeuf: Number.POSITIVE_INFINITY,
      percentile: Number.NEGATIVE_INFINITY,
      expected: { syn: null, mis: -0, lof: Number.POSITIVE_INFINITY },
    };
    const oddConstraintRow: ConstraintRow = {
      ...row,
      gene: "ODD",
      transcriptId: "ENST00000000011",
      canonical: "yes" as unknown as boolean,
      missense_z: undefined as unknown as number | null,
    };
    const oddRegion: RegionalRow = {
      ...region,
      transcriptId: "ENST00000000010",
      start: 3_000_000_001,
      end: 4_294_967_311,
      p: "" as unknown as number,
      highCoverage: "no" as unknown as boolean,
    };
    const idx = indexConstraintSnapshot(makeSnapshot([specialRow, oddConstraintRow], [oddRegion]));

    const gotSpecial = idx.transcripts.get("ENST00000000010")!;
    expect(Object.is(gotSpecial.missense_z, -0)).toBe(true);
    expect(Object.is(gotSpecial.oe_mis, 0)).toBe(true);
    expect(Number.isNaN(gotSpecial.pli)).toBe(true);
    expect(gotSpecial.loeuf).toBe(Number.POSITIVE_INFINITY);
    expect(gotSpecial.percentile).toBe(Number.NEGATIVE_INFINITY);
    expect(gotSpecial.expected.syn).toBeNull();
    expect(Object.is(gotSpecial.expected.mis, -0)).toBe(true);
    expect(gotSpecial.expected.lof).toBe(Number.POSITIVE_INFINITY);

    const gotOdd = idx.transcripts.get("ENST00000000011")!;
    expect(gotOdd.canonical).toBe("yes");
    expect(gotOdd.missense_z).toBeUndefined();

    const gotReg = idx.regions.get("ENST00000000010")![0];
    expect(gotReg.start).toBe(3_000_000_001);
    expect(gotReg.end).toBe(4_294_967_311);
    expect(gotReg.p).toBe("");
    expect(gotReg.highCoverage).toBe("no");
  });

  it("preserves mixed-case row.gene in encounter order and isolates mutations on returned rows and arrays", () => {
    const r1: ConstraintRow = { ...row, gene: "C22orf31", transcriptId: "ENST00000000021", flags: ["f1"], expected: { syn: 10, mis: 20, lof: 5 } };
    const rMid: ConstraintRow = { ...row, gene: "BRCA1", transcriptId: "ENST00000000022", flags: [] };
    const r2: ConstraintRow = { ...row, gene: "C22orf31", transcriptId: "ENST00000000023", flags: ["f2"], expected: { syn: 30, mis: 40, lof: 6 } };
    const reg: RegionalRow = { ...region, transcriptId: r1.transcriptId, oe: 0.42 };
    const idx = indexConstraintSnapshot(makeSnapshot([r1, rMid, r2], [reg]));

    // Mutate inputs after indexing.
    r1.flags.push("input_after");
    r1.expected.syn = 111;

    const gotGenes = idx.genes.get("C22ORF31")!;
    expect(gotGenes.map(r => r.transcriptId)).toEqual(["ENST00000000021", "ENST00000000023"]);
    expect(gotGenes.map(r => r.gene)).toEqual(["C22orf31", "C22orf31"]);
    expect(gotGenes[0].flags).toEqual(["f1"]);
    expect(gotGenes[0].expected.syn).toBe(10);

    // Mutate returned gene array, row, transcript row, and region array.
    gotGenes.push(rMid);
    gotGenes[0].flags.push("x");
    gotGenes[0].expected.syn = 999;
    gotGenes[0].gene = "MUTATED";

    const gotTx = idx.transcripts.get(r1.transcriptId)!;
    gotTx.flags.push("y");

    const gotRegs = idx.regions.get(r1.transcriptId)!;
    gotRegs.push({ ...reg, start: 999 });
    gotRegs[0].oe = 999;

    const rereadGenes = idx.genes.get("C22ORF31")!;
    expect(rereadGenes.map(r => r.transcriptId)).toEqual(["ENST00000000021", "ENST00000000023"]);
    expect(rereadGenes[0].gene).toBe("C22orf31");
    expect(rereadGenes[0].flags).toEqual(["f1"]);
    expect(rereadGenes[0].expected.syn).toBe(10);
    expect(idx.transcripts.get(r1.transcriptId)!.flags).toEqual(["f1"]);
    expect(idx.regions.get(r1.transcriptId)!).toEqual([reg]);
  });

  it("round-trips unknown, unordered, duplicate, and comma-containing flags with mutation isolation", () => {
    const inputFlags = ["dup", "custom_flag", "dup"];
    const r1: ConstraintRow = { ...row, transcriptId: "ENST00000000031", flags: inputFlags };
    const r2: ConstraintRow = { ...row, transcriptId: "ENST00000000032", flags: ["a,b", "c"] };
    const r3: ConstraintRow = { ...row, transcriptId: "ENST00000000033", flags: ["a", "b,c"] };
    const idx = indexConstraintSnapshot(makeSnapshot([r1, r2, r3], []));

    inputFlags.push("mutated_after_index");

    const got1 = idx.transcripts.get("ENST00000000031")!;
    expect(got1.flags).toEqual(["dup", "custom_flag", "dup"]);
    got1.flags.push("x");
    expect(idx.transcripts.get("ENST00000000031")!.flags).toEqual(["dup", "custom_flag", "dup"]);
    expect(idx.transcripts.get("ENST00000000032")!.flags).toEqual(["a,b", "c"]);
    expect(idx.transcripts.get("ENST00000000033")!.flags).toEqual(["a", "b,c"]);
  });

  it("throws the exact duplicate transcript error for standard and overflow Ensembl IDs", () => {
    expect(() => indexConstraintSnapshot(makeSnapshot([row, { ...row, gene: "OTHER" }], [])))
      .toThrowError(`Duplicate constraint transcript ${row.transcriptId}`);
    const overflowTx = "ENST99999999999";
    expect(() => indexConstraintSnapshot(makeSnapshot(
      [{ ...row, transcriptId: overflowTx }, { ...row, gene: "OTHER", transcriptId: overflowTx }],
      [],
    ))).toThrowError(`Duplicate constraint transcript ${overflowTx}`);
  });

  it("implements the full Map contract and nodejs.util.inspect.custom on genes, transcripts, and regions", () => {
    const r1: ConstraintRow = { ...row, gene: "ALPHA", transcriptId: "ENST00000000041" };
    const r2: ConstraintRow = { ...row, gene: "BETA", transcriptId: "ENST00000000042" };
    const reg1: RegionalRow = { ...region, transcriptId: r1.transcriptId, start: 10, end: 20 };
    const reg2: RegionalRow = { ...region, transcriptId: r2.transcriptId, start: 30, end: 40 };
    const idx = indexConstraintSnapshot(makeSnapshot([r1, r2], [reg1, reg2]));

    const inspectSym = Symbol.for("nodejs.util.inspect.custom");
    const cases: Array<{
      name: string;
      map: Map<string, any>;
      expectedKeys: string[];
      extraKey: string;
      extraVal: any;
      replacementVal: any;
    }> = [
      { name: "genes", map: idx.genes, expectedKeys: ["ALPHA", "BETA"], extraKey: "GAMMA", extraVal: [r1], replacementVal: [r2] },
      { name: "transcripts", map: idx.transcripts, expectedKeys: [r1.transcriptId, r2.transcriptId], extraKey: "ENST00000000043", extraVal: r1, replacementVal: r2 },
      { name: "regions", map: idx.regions, expectedKeys: [r1.transcriptId, r2.transcriptId], extraKey: "ENST00000000043", extraVal: [reg1], replacementVal: [reg2] },
    ];

    for (const c of cases) {
      const m = c.map;
      expect(m, c.name).toBeInstanceOf(Map);
      expect(m.size, c.name).toBe(2);
      expect(m.has(c.expectedKeys[0]), c.name).toBe(true);
      expect(m.has("MISSING_KEY"), c.name).toBe(false);
      expect(m.get("MISSING_KEY"), c.name).toBeUndefined();

      expect(Array.from(m.keys()), c.name).toEqual(c.expectedKeys);
      expect(Array.from(m.values()), c.name).toHaveLength(2);
      expect(Array.from(m.entries()).map(([k]) => k), c.name).toEqual(c.expectedKeys);
      expect([...m].map(([k]) => k), c.name).toEqual(c.expectedKeys);

      const seen: Array<[string, any]> = [];
      const customThis = { tag: c.name };
      m.forEach(function (this: typeof customThis, val, key, self) {
        expect(this).toBe(customThis);
        expect(self).toBe(m);
        seen.push([key, val]);
      }, customThis);
      expect(seen.map(([k]) => k), c.name).toEqual(c.expectedKeys);

      const customInspect = (m as unknown as Record<symbol, unknown>)[inspectSym];
      expect(typeof customInspect, c.name).toBe("function");
      const formatted = String((customInspect as () => unknown).call(m));
      expect(formatted, c.name).toContain(c.expectedKeys[0]);

      // Overwrite existing key: preserves size and encounter order.
      expect(m.set(c.expectedKeys[0], c.replacementVal), c.name).toBe(m);
      expect(m.size, c.name).toBe(2);
      expect(m.get(c.expectedKeys[0]), c.name).toEqual(c.replacementVal);
      expect(Array.from(m.keys()), c.name).toEqual(c.expectedKeys);

      // Add new key: increments size and appends at end.
      m.set(c.extraKey, c.extraVal);
      expect(m.size, c.name).toBe(3);
      expect(Array.from(m.keys()), c.name).toEqual([...c.expectedKeys, c.extraKey]);

      // Delete missing, delete existing twice, then delete + re-set moves key to end.
      expect(m.delete("MISSING_KEY"), c.name).toBe(false);
      expect(m.delete(c.expectedKeys[0]), c.name).toBe(true);
      expect(m.size, c.name).toBe(2);
      expect(m.has(c.expectedKeys[0]), c.name).toBe(false);
      expect(m.delete(c.expectedKeys[0]), c.name).toBe(false);
      m.set(c.expectedKeys[0], c.extraVal);
      expect(m.size, c.name).toBe(3);
      expect(Array.from(m.keys()), c.name).toEqual([c.expectedKeys[1], c.extraKey, c.expectedKeys[0]]);

      // Clear and insert after clear.
      m.clear();
      expect(m.size, c.name).toBe(0);
      expect(m.has(c.expectedKeys[1]), c.name).toBe(false);
      expect([...m], c.name).toEqual([]);
      m.set(c.extraKey, c.extraVal);
      expect(m.size, c.name).toBe(1);
      expect(m.get(c.extraKey), c.name).toEqual(c.extraVal);
    }
  });

  it("keeps ColumnarMap internal state private with no own backing-field properties", () => {
    const r1: ConstraintRow = { ...row, gene: "ALPHA", transcriptId: "ENST00000000051" };
    const reg1: RegionalRow = { ...region, transcriptId: r1.transcriptId, start: 10, end: 20 };
    const idx = indexConstraintSnapshot(makeSnapshot([r1], [reg1]));

    for (const name of ["genes", "transcripts", "regions"] as const) {
      const m = idx[name] as Map<string, any>;
      expect(Reflect.ownKeys(m), name).toEqual([]);
      for (const field of ["backend", "cleared", "deleted", "overrides", "appended"]) {
        expect(field in m, `${name}.${field}`).toBe(false);
        expect((m as unknown as Record<string, unknown>)[field], `${name}.${field}`).toBeUndefined();
      }
    }
  });

  it.each(["keys", "values", "entries"] as const)("stops %s() immediately when clear() is called mid-iteration", (method) => {
    const r1: ConstraintRow = { ...row, gene: "ALPHA", transcriptId: "ENST00000000051" };
    const r2: ConstraintRow = { ...row, gene: "BETA", transcriptId: "ENST00000000052" };
    const r3: ConstraintRow = { ...row, gene: "GAMMA", transcriptId: "ENST00000000053" };
    const reg1: RegionalRow = { ...region, transcriptId: r1.transcriptId, start: 10, end: 20 };
    const reg2: RegionalRow = { ...region, transcriptId: r2.transcriptId, start: 30, end: 40 };
    const reg3: RegionalRow = { ...region, transcriptId: r3.transcriptId, start: 50, end: 60 };

    const specs: Array<{ name: "genes" | "transcripts" | "regions"; firstKey: string; extraKey: string; extraVal: any }> = [
      { name: "genes", firstKey: "ALPHA", extraKey: "DELTA", extraVal: [r1] },
      { name: "transcripts", firstKey: r1.transcriptId, extraKey: "ENST00000000054", extraVal: r1 },
      { name: "regions", firstKey: r1.transcriptId, extraKey: "ENST00000000054", extraVal: [reg1] },
    ];

    for (const s of specs) {
      const m = indexConstraintSnapshot(makeSnapshot([r1, r2, r3], [reg1, reg2, reg3]))[s.name] as Map<string, any>;
      m.set(s.extraKey, s.extraVal);
      const seen: unknown[] = [];
      for (const item of m[method]()) {
        seen.push(item);
        m.clear();
      }
      expect(seen, `${s.name}.${method}`).toHaveLength(1);
      if (method === "keys") expect(seen, `${s.name}.keys`).toEqual([s.firstKey]);
      if (method === "entries") expect((seen as Array<[string, unknown]>).map(([k]) => k), `${s.name}.entries`).toEqual([s.firstKey]);
    }
  });

  it.each(["keys", "values", "entries", "forEach"] as const)(
    "clears appended entries in place during %s() to match native Map semantics",
    (method) => {
      const r1: ConstraintRow = { ...row, gene: "ALPHA", transcriptId: "ENST00000000061" };
      const rowX: ConstraintRow = { ...row, gene: "APPENDED_X", transcriptId: "ENST00000000062" };
      const rowY: ConstraintRow = { ...row, gene: "APPENDED_Y", transcriptId: "ENST00000000063" };
      const rowZ: ConstraintRow = { ...row, gene: "APPENDED_Z", transcriptId: "ENST00000000064" };

      const collect = (m: Map<string, ConstraintRow>, onX: () => void): string[] => {
        const visited: string[] = [];
        const record = (key: string) => {
          visited.push(key);
          if (key === "APPENDED_X") onX();
        };
        if (method === "keys") {
          for (const key of m.keys()) record(key);
        } else if (method === "values") {
          for (const val of m.values()) record(val.gene);
        } else if (method === "entries") {
          for (const [key] of m.entries()) record(key);
        } else {
          m.forEach((_val, key) => record(key));
        }
        return visited;
      };

      const makeMaps = () => {
        const columnar = indexConstraintSnapshot(makeSnapshot([r1], [])).transcripts;
        const native = new Map<string, ConstraintRow>([[r1.transcriptId, r1]]);
        for (const m of [columnar, native]) {
          m.set("APPENDED_X", rowX);
          m.set("APPENDED_Y", rowY);
        }
        return { columnar, native };
      };

      // Case 1: clear() when visiting APPENDED_X must stop before APPENDED_Y.
      const clearOnly = makeMaps();
      const expectedClear = collect(clearOnly.native, () => clearOnly.native.clear());
      const actualClear = collect(clearOnly.columnar, () => clearOnly.columnar.clear());
      expect(actualClear).toEqual(expectedClear);
      expect(actualClear).not.toContain("APPENDED_Y");

      // Case 2: clear() followed by set("APPENDED_Z", rowZ) must visit APPENDED_Z and not APPENDED_Y.
      const clearAndSet = makeMaps();
      const expectedClearAndSet = collect(clearAndSet.native, () => {
        clearAndSet.native.clear();
        clearAndSet.native.set("APPENDED_Z", rowZ);
      });
      const actualClearAndSet = collect(clearAndSet.columnar, () => {
        clearAndSet.columnar.clear();
        clearAndSet.columnar.set("APPENDED_Z", rowZ);
      });
      expect(actualClearAndSet).toEqual(expectedClearAndSet);
      expect(actualClearAndSet).toContain("APPENDED_Z");
      expect(actualClearAndSet).not.toContain("APPENDED_Y");
    },
  );
});
