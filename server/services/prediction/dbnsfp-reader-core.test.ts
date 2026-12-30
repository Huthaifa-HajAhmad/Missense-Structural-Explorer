import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import {
  computeGeneNumbering,
  denseRowidSpan,
  deriveGeneNumbering,
  NUMBERING_GROUPS_SQL,
  readAndAggregateLandscapeRows,
  readLandscapeRows,
} from "./dbnsfp-reader-core.ts";
import { aggregateLandscape } from "./landscape-aggregate.ts";

/**
 * A minus-strand gene: rows are ingested in genomic order, so rowid order is the REVERSE of residue
 * order. Residue 10 has two SNVs that make the same substitution (Arg→Gln) with different AlphaMissense
 * scores; `aggregateLandscape` keeps the first one it meets, so a rowid-order read that was not put back
 * into index order would change the aggregate.
 */
function minusStrandStore(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE variant_scores (gene TEXT NOT NULL, chr TEXT, pos_genomic INTEGER, transcript TEXT, aaref TEXT, aaalt TEXT,
    pos INTEGER, ref TEXT, alt TEXT, aa_change TEXT, revel REAL, alphamissense REAL, gerp REAL, phylop REAL, transcript_basis TEXT);
    CREATE INDEX idx_gene_pos ON variant_scores (gene, pos);
    CREATE INDEX idx_variant_scores_gene_pos_ref_alt ON variant_scores (gene, pos, ref, alt);`);
  const ins = db.prepare(`INSERT INTO variant_scores (gene, chr, pos_genomic, transcript, aaref, aaalt, pos, ref, alt, aa_change, revel, alphamissense, gerp, phylop, transcript_basis)
    VALUES (?, '2', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1.0, 2.0, ?)`);
  // genomic ascending == residue descending
  const rows: Array<[number, string, string, number, string, string, string, number, number, string]> = [
    [1000, "ENST1", "R", 12, "C", "T", "p.Arg12Trp", 0.4, 0.70, "mane"],
    [1001, "ENST1", "R", 12, "G", "A", "p.Arg12Gln", 0.3, 0.60, "mane"],
    [1003, "ENST1", "R", 10, "G", "A", "p.Arg10Gln", 0.2, 0.95, "mane"], // same substitution as the next row,
    [1004, "ENST1", "R", 10, "C", "A", "p.Arg10Gln", 0.1, 0.15, "mane"], // different SNV and score
    [1006, "ENST9", "R", 10, "C", "T", "p.Arg10Trp", 0.9, 0.99, "single"], // another isoform: filtered out
    [1009, "ENST1", "K", 7, "A", "G", "p.Lys7Arg", 0.5, 0.50, "mane"],
  ];
  for (const [g, tx, wt, pos, ref, alt, ch, revel, am, basis] of rows) {
    ins.run("MINUS", g, tx, wt, ch.slice(-3) === "Gln" ? "Q" : ch.slice(-3) === "Trp" ? "W" : "R", pos, ref, alt, ch, revel, am, basis);
  }
  return db;
}

describe("dbnsfp-reader-core: a whole-gene read through the rowid range", () => {
  it("is taken for a densely stored gene", () => {
    const db = minusStrandStore();
    expect(denseRowidSpan(db, "MINUS")).toEqual({ lo: 1, hi: 6, rows: 6 });
    expect(denseRowidSpan(db, "ABSENT")).toBeNull();
  });

  it("returns the same numbering as the index GROUP BY", () => {
    const db = minusStrandStore();
    const viaIndex = deriveGeneNumbering(db.prepare(NUMBERING_GROUPS_SQL).all("MINUS") as any);
    expect(computeGeneNumbering(db, "MINUS")).toEqual(viaIndex);
    expect(viaIndex).toEqual({ transcript: "ENST1", basis: "mane" });
  });

  it("returns the same rows, in the same order, and the same aggregate as the index read", () => {
    const db = minusStrandStore();
    const policy = () => null;
    const numbering = computeGeneNumbering(db, "MINUS");
    const viaRange = readLandscapeRows(db, "MINUS", undefined, undefined, numbering, policy, "auto")!;
    const viaIndex = readLandscapeRows(db, "MINUS", undefined, undefined, numbering, policy, "index")!;
    expect(viaRange).toEqual(viaIndex);
    expect(viaRange.candidates.map(c => c.readings[0].pos)).toEqual([7, 10, 10, 12, 12]);
    const opts = { start: 1, end: viaRange.maxPos, sequence: null, choice: { transcript: viaRange.transcript, basis: viaRange.transcriptBasis } };
    const agg = aggregateLandscape(viaRange.candidates, opts);
    expect(agg).toEqual(aggregateLandscape(viaIndex.candidates, opts));
    // Index order puts ref C before G at residue 10, so the C>A SNV's score is the one kept.
    expect(agg.positions.find(p => p.residx === 10)?.substitutions?.find(s => s.alt === "Q")?.am).toBe(0.15);
  });

  it("derives the numbering from the range read itself when none is known, identically", () => {
    const db = minusStrandStore();
    const derived = readLandscapeRows(db, "MINUS", undefined, undefined, null, () => null)!;
    expect(derived.numbering).toEqual(computeGeneNumbering(db, "MINUS"));
  });

  it("preserves NULL transcript_basis rows and whole-gene maxPos parity when transcript push-down is active", () => {
    const db = minusStrandStore();
    const ins = db.prepare(`INSERT INTO variant_scores (gene, chr, pos_genomic, transcript, aaref, aaalt, pos, ref, alt, aa_change, revel, alphamissense, gerp, phylop, transcript_basis)
      VALUES (?, '2', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1.0, 2.0, ?)`);
    // Row with NULL transcript_basis and an excluded transcript extending past position 12.
    ins.run("MINUS", 1012, "ENST_UNBASIS", "A", "V", 5, "C", "T", "p.Ala5Val", 0.2, 0.3, null);
    ins.run("MINUS", 1015, "ENST9", "K", "E", 25, "A", "G", "p.Lys25Glu", 0.9, 0.95, "single");

    const numbering = { transcript: "ENST1", basis: "mane" as const };
    const auto1 = readLandscapeRows(db, "MINUS", undefined, undefined, numbering, () => null, "auto")!;
    const auto2 = readLandscapeRows(db, "MINUS", undefined, undefined, numbering, () => null, "auto")!;
    const viaIndex = readLandscapeRows(db, "MINUS", undefined, undefined, numbering, () => null, "index")!;

    expect(auto1).toEqual(viaIndex);
    expect(auto2).toEqual(viaIndex);
    expect(auto1.maxPos).toBe(25);
    expect(auto1.candidates.some(c => c.readings[0].pos === 5 && c.readings[0].transcript === "ENST_UNBASIS")).toBe(true);
    expect(auto1.candidates.some(c => c.readings[0].pos === 25)).toBe(false);
  });
});

describe("dbnsfp-reader-core: readAndAggregateLandscapeRows fused array-mode parity & guardrails", () => {
  it("matches readLandscapeRows + aggregateLandscape with minus-strand (ref, alt, _rid) tie-breaking and derived numbering", () => {
    const db = minusStrandStore();
    const policy = () => null;
    const numbering = computeGeneNumbering(db, "MINUS");
    const viaRange = readLandscapeRows(db, "MINUS", undefined, undefined, numbering, policy, "auto")!;
    const opts = { start: 1, end: viaRange.maxPos, sequence: null };
    const expected = {
      ...viaRange,
      candidates: [],
      aggregated: aggregateLandscape(viaRange.candidates, {
        ...opts,
        choice: { transcript: viaRange.transcript, basis: viaRange.transcriptBasis },
      }),
    };

    const fusedAuto = readAndAggregateLandscapeRows(db, "MINUS", undefined, undefined, numbering, policy, opts, "auto");
    const fusedIndex = readAndAggregateLandscapeRows(db, "MINUS", undefined, undefined, numbering, policy, opts, "index");
    const fusedDerived = readAndAggregateLandscapeRows(db, "MINUS", undefined, undefined, null, policy, opts, "auto");

    expect(fusedAuto).toStrictEqual(expected);
    expect(fusedIndex).toStrictEqual(expected);
    expect(fusedDerived).toStrictEqual(expected);
    expect(fusedAuto?.candidates).toStrictEqual([]);
    const q10 = fusedAuto?.aggregated.positions.find(p => p.residx === 10)?.substitutions?.find(s => s.alt === "Q");
    expect(q10).toStrictEqual({ alt: "Q", am: 0.15, revel: 0.2, revelSnvs: [0.1, 0.2] });
  });

  it("preserves NULL transcript_basis rows and excluded higher-pos maxPos when transcript push-down is active", () => {
    const db = minusStrandStore();
    const ins = db.prepare(`INSERT INTO variant_scores (gene, chr, pos_genomic, transcript, aaref, aaalt, pos, ref, alt, aa_change, revel, alphamissense, gerp, phylop, transcript_basis)
      VALUES (?, '2', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1.0, 2.0, ?)`);
    ins.run("MINUS", 1012, "ENST_UNBASIS", "A", "V", 5, "C", "T", "p.Ala5Val", 0.2, 0.3, null);
    ins.run("MINUS", 1015, "ENST9", "K", "E", 25, "A", "G", "p.Lys25Glu", 0.9, 0.95, "single");

    const numbering = { transcript: "ENST1", basis: "mane" as const };
    const policy = () => null;
    const raw = readLandscapeRows(db, "MINUS", undefined, undefined, numbering, policy, "auto")!;
    const expected = {
      ...raw,
      candidates: [],
      aggregated: aggregateLandscape(raw.candidates, {
        start: 1,
        end: raw.maxPos,
        sequence: null,
        choice: { transcript: raw.transcript, basis: raw.transcriptBasis },
      }),
    };

    const fusedAuto = readAndAggregateLandscapeRows(db, "MINUS", undefined, undefined, numbering, policy, { start: 1, sequence: null }, "auto");
    const fusedIndex = readAndAggregateLandscapeRows(db, "MINUS", undefined, undefined, numbering, policy, { start: 1, sequence: null }, "index");

    expect(fusedAuto).toStrictEqual(expected);
    expect(fusedIndex).toStrictEqual(expected);
    expect(fusedAuto?.maxPos).toBe(25);
    expect(fusedAuto?.transcript).toBeNull();
    expect(fusedAuto?.aggregated.positions.find(p => p.residx === 5)?.substitutions).toStrictEqual([
      { alt: "V", am: 0.3, revel: 0.2, revelSnvs: [0.2] },
    ]);
    expect(fusedAuto?.aggregated.positions.find(p => p.residx === 25)?.revelCount).toBe(0);
  });

  it("drops NULL transcript rows during aggregation when sibling rows establish a single non-empty transcript", () => {
    const db = minusStrandStore();
    const ins = db.prepare(`INSERT INTO variant_scores (gene, chr, pos_genomic, transcript, aaref, aaalt, pos, ref, alt, aa_change, revel, alphamissense, gerp, phylop, transcript_basis)
      VALUES (?, '2', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1.0, 2.0, ?)`);
    ins.run("MINUS", 1013, null, "R", "G", 10, "T", "G", "p.Arg10Gly", 0.88, 0.77, null);

    const numbering = { transcript: "ENST1", basis: "mane" as const };
    const policy = () => null;
    const raw = readLandscapeRows(db, "MINUS", undefined, undefined, numbering, policy, "auto")!;
    const expected = {
      ...raw,
      candidates: [],
      aggregated: aggregateLandscape(raw.candidates, {
        start: 1,
        end: raw.maxPos,
        sequence: null,
        choice: { transcript: raw.transcript, basis: raw.transcriptBasis },
      }),
    };

    const fused = readAndAggregateLandscapeRows(db, "MINUS", undefined, undefined, numbering, policy, { start: 1, sequence: null }, "auto");
    expect(fused).toStrictEqual(expected);
    expect(fused?.transcript).toBe("ENST1");
    expect(fused?.aggregated.positions.find(p => p.residx === 10)?.substitutions?.some(s => s.alt === "G")).toBe(false);
  });

  it("supports narrower aggregate windows on whole-gene reads and lazy aa_change fallback", () => {
    const db = minusStrandStore();
    const ins = db.prepare(`INSERT INTO variant_scores (gene, chr, pos_genomic, transcript, aaref, aaalt, pos, ref, alt, aa_change, revel, alphamissense, gerp, phylop, transcript_basis)
      VALUES (?, '2', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1.5, 2.5, ?)`);
    ins.run("MINUS", 1002, "ENST1", null, null, 11, "G", "A", "p.Arg11His", 0.65, 0.55, "mane");

    const policy = () => null;
    const sequence = "RRRRRRRRRRK";
    const raw = readLandscapeRows(db, "MINUS", undefined, undefined, null, policy, "auto")!;
    const expected = {
      ...raw,
      candidates: [],
      aggregated: aggregateLandscape(raw.candidates, {
        start: 10,
        end: 11,
        sequence,
        choice: { transcript: raw.transcript, basis: raw.transcriptBasis },
      }),
    };

    const fused = readAndAggregateLandscapeRows(db, "MINUS", undefined, undefined, null, policy, { start: 10, end: 11, sequence }, "auto");
    expect(fused).toStrictEqual(expected);
    expect(fused?.maxPos).toBe(12);
    expect(fused?.aggregated.positions.map(p => p.residx)).toStrictEqual([10, 11]);
    expect(fused?.aggregated.positions[1].substitutions).toStrictEqual([
      { alt: "H", am: 0.55, revel: 0.65, revelSnvs: [0.65] },
    ]);
    expect(fused?.aggregated.positions[1].refMismatch).toBe(true);
    expect(fused?.aggregated.qualityFlags).toStrictEqual(["ref-mismatch:1"]);
  });

  it("handles end < start and non-finite bounds cleanly and prevents NULL pos from aliasing byPos[0]", () => {
    const db = minusStrandStore();
    const ins = db.prepare(`INSERT INTO variant_scores (gene, chr, pos_genomic, transcript, aaref, aaalt, pos, ref, alt, aa_change, revel, alphamissense, gerp, phylop, transcript_basis)
      VALUES (?, '2', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 3.0, 4.0, ?)`);
    ins.run("MINUS", 1020, "ENST1", "M", "V", null, "A", "G", "p.Met1Val", 0.99, 0.99, "mane");

    const numbering = { transcript: "ENST1", basis: "mane" as const };
    const policy = () => null;
    const raw = readLandscapeRows(db, "MINUS", undefined, undefined, numbering, policy, "auto")!;

    for (const bad of [
      { start: 10, end: 5, sequence: null },
      { start: Number.NaN, end: 5, sequence: null },
      { start: 1, end: Number.POSITIVE_INFINITY, sequence: null },
    ]) {
      expect(aggregateLandscape(raw.candidates, {
        start: bad.start,
        end: bad.end,
        sequence: bad.sequence,
        choice: { transcript: raw.transcript, basis: raw.transcriptBasis },
      })).toStrictEqual({ positions: [], qualityFlags: [] });

      const fusedBad = readAndAggregateLandscapeRows(db, "MINUS", undefined, undefined, numbering, policy, bad, "auto");
      expect(fusedBad).toStrictEqual({
        candidates: [],
        maxPos: raw.maxPos,
        transcript: raw.transcript,
        transcriptBasis: raw.transcriptBasis,
        numbering: raw.numbering,
        aggregated: { positions: [], qualityFlags: [] },
      });
    }

    const expectedNullPos = {
      ...raw,
      candidates: [],
      aggregated: aggregateLandscape(raw.candidates, {
        start: 0,
        end: 12,
        sequence: null,
        choice: { transcript: raw.transcript, basis: raw.transcriptBasis },
      }),
    };
    const fusedNullPos = readAndAggregateLandscapeRows(db, "MINUS", undefined, undefined, numbering, policy, { start: 0, end: 12, sequence: null }, "auto");
    expect(fusedNullPos).toStrictEqual(expectedNullPos);
    expect(fusedNullPos?.aggregated.positions[0]).toMatchObject({
      residx: 0,
      aaref: null,
      revelCount: 0,
      amCount: 0,
      substitutions: [],
    });
  });

  it("falls back cleanly for legacy schema, missing setReturnArrays, and multi-alias genes", () => {
    // Legacy schema (pre-aaref/aaalt/transcript/transcript_basis)
    const legacyDb = minusStrandStore();
    legacyDb.exec(`
      ALTER TABLE variant_scores DROP COLUMN aaref;
      ALTER TABLE variant_scores DROP COLUMN aaalt;
      ALTER TABLE variant_scores DROP COLUMN transcript;
      ALTER TABLE variant_scores DROP COLUMN transcript_basis;
    `);
    const legacyPolicy = () => "mane";
    const legacyRaw = readLandscapeRows(legacyDb, "MINUS", undefined, undefined, null, legacyPolicy, "auto")!;
    const legacyExpected = {
      ...legacyRaw,
      candidates: [],
      aggregated: aggregateLandscape(legacyRaw.candidates, {
        start: 1,
        end: legacyRaw.maxPos,
        sequence: null,
        choice: { transcript: legacyRaw.transcript, basis: legacyRaw.transcriptBasis },
      }),
    };
    expect(readAndAggregateLandscapeRows(legacyDb, "MINUS", undefined, undefined, null, legacyPolicy, { start: 1, sequence: null }, "auto"))
      .toStrictEqual(legacyExpected);

    // StatementSync without setReturnArrays (Node 22.5-22.15)
    const noArraysDb = minusStrandStore();
    const origPrepare = noArraysDb.prepare.bind(noArraysDb);
    noArraysDb.prepare = ((sql: string) => {
      const stmt = origPrepare(sql);
      Object.defineProperty(stmt, "setReturnArrays", { value: undefined, configurable: true });
      return stmt;
    }) as typeof noArraysDb.prepare;
    const noArraysNum = computeGeneNumbering(noArraysDb, "MINUS");
    const noArraysRaw = readLandscapeRows(noArraysDb, "MINUS", undefined, undefined, noArraysNum, () => null, "auto")!;
    const noArraysExpected = {
      ...noArraysRaw,
      candidates: [],
      aggregated: aggregateLandscape(noArraysRaw.candidates, {
        start: 1,
        end: noArraysRaw.maxPos,
        sequence: null,
        choice: { transcript: noArraysRaw.transcript, basis: noArraysRaw.transcriptBasis },
      }),
    };
    expect(readAndAggregateLandscapeRows(noArraysDb, "MINUS", undefined, undefined, noArraysNum, () => null, { start: 1, sequence: null }, "auto"))
      .toStrictEqual(noArraysExpected);
    expect(readAndAggregateLandscapeRows(noArraysDb, "MINUS", undefined, undefined, noArraysNum, () => null, { start: 1, sequence: null }, "index"))
      .toStrictEqual(noArraysExpected);

    // Multi-alias merge (stored.length > 1)
    const aliasDb = minusStrandStore();
    const ins = aliasDb.prepare(`INSERT INTO variant_scores (gene, chr, pos_genomic, transcript, aaref, aaalt, pos, ref, alt, aa_change, revel, alphamissense, gerp, phylop, transcript_basis)
      VALUES (?, '1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1.0, 2.0, ?)`);
    ins.run("GBA", 155235252, "ENST00000368373", "N", "S", 409, "G", "A", "p.Asn409Ser", 0.81, 0.79, "mane");
    ins.run("GBA1", 155235255, "ENST00000368373", "S", "N", 410, "C", "T", "p.Ser410Asn", 0.92, 0.94, "mane");
    const aliasNum = computeGeneNumbering(aliasDb, "GBA1");
    const aliasRaw = readLandscapeRows(aliasDb, "GBA1", undefined, undefined, aliasNum, () => null, "auto")!;
    const aliasExpected = {
      ...aliasRaw,
      candidates: [],
      aggregated: aggregateLandscape(aliasRaw.candidates, {
        start: 409,
        end: aliasRaw.maxPos,
        sequence: null,
        choice: { transcript: aliasRaw.transcript, basis: aliasRaw.transcriptBasis },
      }),
    };
    expect(readAndAggregateLandscapeRows(aliasDb, "GBA1", undefined, undefined, aliasNum, () => null, { start: 409, sequence: null }, "auto"))
      .toStrictEqual(aliasExpected);
  });
});
