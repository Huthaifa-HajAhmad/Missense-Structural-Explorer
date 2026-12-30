import { describe, it, expect, vi, afterEach } from "vitest";
import {
  MAX_ALIGNMENT_LENGTH,
  alignNeedlemanWunsch,
  clearSiftsEntryCache,
  extractPdbChainSequence,
  querySiftsChains,
  renumberChainToUniprot,
  resolvePdbCoordinatesDeterministically,
  type PdbChainExtraction
} from "./sequence-aligner.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearSiftsEntryCache();
});

describe("Deterministic Sequence Aligner (Needleman-Wunsch & Coordinate Validation)", () => {
  const samplePdb = [
    "ATOM      1  N   MET A   1      11.104  13.205   3.120  1.00 20.00           N",
    "ATOM      2  CA  MET A   1      12.500  13.500   3.500  1.00 20.00           C",
    "ATOM      3  N   ALA A   2      13.104  14.205   4.120  1.00 20.00           N",
    "ATOM      4  CA  ALA A   2      14.500  14.500   4.500  1.00 20.00           C",
    "ATOM      5  N   PRO A   3      15.104  15.205   5.120  1.00 20.00           N",
    "ATOM      6  CA  PRO A   3      16.500  15.500   5.500  1.00 20.00           C",
    "TER       7      PRO A   3                                                  ",
    "END"
  ].join("\n");

  const shiftedPdb = [
    "ATOM      1  N   MET A  10      11.104  13.205   3.120  1.00 20.00           N",
    "ATOM      2  CA  MET A  10      12.500  13.500   3.500  1.00 20.00           C",
    "ATOM      3  N   ALA A  11      13.104  14.205   4.120  1.00 20.00           N",
    "ATOM      4  CA  ALA A  11      14.500  14.500   4.500  1.00 20.00           C",
    "ATOM      5  N   PRO A  12      15.104  15.205   5.120  1.00 20.00           N",
    "ATOM      6  CA  PRO A  12      16.500  15.500   5.500  1.00 20.00           C",
    "TER       7      PRO A  12                                                  ",
    "END"
  ].join("\n");

  it("extracts unique amino acids and sequence from PDB ATOM lines", () => {
    const extraction = extractPdbChainSequence(samplePdb, "A");
    expect(extraction.sequence).toBe("MAP");
    expect(extraction.residues.length).toBe(3);
    expect(extraction.residues[0].resSeq).toBe(1);
    expect(extraction.residues[0].resName1).toBe("M");
    expect(extraction.residues[1].resName1).toBe("A");
    expect(extraction.residues[2].resName1).toBe("P");
  });

  it("aligns shifted PDB sequence to UniProt canonical reference using Needleman-Wunsch", () => {
    const extraction = extractPdbChainSequence(shiftedPdb, "A");
    const uniprotSequence = "MAPTVR"; // First 3 are MAP
    const alignment = alignNeedlemanWunsch(extraction, uniprotSequence);

    expect(alignment.identity).toBeGreaterThan(0.4);
    // UniProt pos 1 maps to Pdb residue 10 (M)
    const res1 = alignment.uniprotPosToPdbResidueMap.get(1);
    expect(res1).toBeDefined();
    expect(res1?.resSeq).toBe(10);
    expect(res1?.resName1).toBe("M");

    // UniProt pos 2 maps to Pdb residue 11 (A)
    const res2 = alignment.uniprotPosToPdbResidueMap.get(2);
    expect(res2).toBeDefined();
    expect(res2?.resSeq).toBe(11);
    expect(res2?.resName1).toBe("A");
  });

  it("successfully resolves coordinates when residue identity matches expected wild-type", async () => {
    const result = await resolvePdbCoordinatesDeterministically({
      pdbId: "1XYZ",
      chainId: "A",
      rawPdbText: shiftedPdb,
      uniprotAccession: "P12345",
      uniprotSequence: "MAPTVR",
      targetPos: 2, // Ala at pos 2
      expectedWt1: "A"
    });

    expect(result.valid).toBe(true);
    expect(result.source).toBe("needleman_wunsch");
    expect(result.pdbText).toBeDefined();
    expect(result.pdbText).toContain("ALA A   2"); // Rewritten coordinate to match UniProt numbering
  });

  it("rejects coordinate resolution and triggers AlphaFold fallback on wild-type mismatch (No Heuristics)", async () => {
    const result = await resolvePdbCoordinatesDeterministically({
      pdbId: "1XYZ",
      chainId: "A",
      rawPdbText: shiftedPdb,
      uniprotAccession: "P12345",
      uniprotSequence: "MAPTVR",
      targetPos: 2,
      expectedWt1: "V" // Expecting Val, but PDB has Ala!
    });

    expect(result.valid).toBe(false);
    expect(result.source).toBe("alphafold_fallback");
    expect(result.pdbText).toBeNull();
    expect(result.reason).toContain("failed sequence validation");
  });
});

/**
 * Per-residue renumbering.
 *
 * The resolver used one shift, taken at the variant's position, for the whole chain. A construct
 * with an engineered insertion, a deletion or a tag was then numbered right only on the site's
 * segment. These fixtures carry a three-residue insertion (GGG) between two UniProt segments.
 */
const THREE: Record<string, string> = {
  A: "ALA", R: "ARG", N: "ASN", D: "ASP", C: "CYS", Q: "GLN", E: "GLU", G: "GLY", H: "HIS", I: "ILE",
  L: "LEU", K: "LYS", M: "MET", F: "PHE", P: "PRO", S: "SER", T: "THR", W: "TRP", Y: "TYR", V: "VAL",
};
const UNIPROT = "MKTAYIAKQRQISFVKSHFSRQ"; // 22 aa

function atomLine(record: "ATOM  " | "HETATM", serial: number, res: string, chain: string, seq: number, atom = "CA"): string {
  return (
    record + String(serial).padStart(5) + " " + (" " + atom).padEnd(4) + " " + res.padStart(3) + " " + chain +
    String(seq).padStart(4) + "    " + (seq * 1.1).toFixed(3).padStart(8) + "   0.000   0.000  1.00 30.00           C"
  );
}

/** UniProt 1–10, then GGG (not in UniProt), then UniProt 11–22; author numbers run 1–25 without a break. */
function insertionChain(): string {
  const seq = UNIPROT.slice(0, 10) + "GGG" + UNIPROT.slice(10);
  return [...seq].map((aa, i) => atomLine("ATOM  ", i + 1, THREE[aa], "A", i + 1)).join("\n");
}

const namesAt = (text: string, pos: number) =>
  text.split("\n").filter(l => (l.startsWith("ATOM") || l.startsWith("HETATM")) && Number(l.slice(22, 26)) === pos).map(l => l.slice(17, 20).trim());

describe("renumberChainToUniprot", () => {
  it("numbers each residue from the map, drops unmapped residues, waters and other chains, and moves a colliding ligand", () => {
    const text = [
      "HEADER    TEST",
      atomLine("ATOM  ", 1, "HIS", "A", -1), // tag
      atomLine("ATOM  ", 2, "HIS", "A", 0), // tag
      atomLine("ATOM  ", 3, "MET", "A", 1),
      atomLine("ATOM  ", 4, "LYS", "A", 2),
      atomLine("ATOM  ", 5, "GLY", "A", 3), // insertion
      atomLine("HETATM", 6, "MSE", "A", 4),
      atomLine("ATOM  ", 7, "THR", "A", 5),
      atomLine("ATOM  ", 8, "ALA", "B", 1), // partner chain
      atomLine("HETATM", 9, "NAD", "A", 21, "C1"), // collides with UniProt 21 once renumbered
      atomLine("HETATM", 10, " ZN", "A", 301, "ZN"),
      atomLine("HETATM", 11, "HOH", "A", 401, "O"),
      "CONECT    9   10",
      "END",
    ].join("\n");
    const map = new Map<string, number>([["1|", 20], ["2|", 21], ["4|", 22], ["5|", 23]]);
    const result = renumberChainToUniprot(text, "A", map)!;
    expect(namesAt(result.pdbText, 20)).toEqual(["MET"]);
    expect(namesAt(result.pdbText, 21)).toEqual(["LYS"]);
    expect(namesAt(result.pdbText, 22)).toEqual(["MSE"]);
    expect(namesAt(result.pdbText, 23)).toEqual(["THR"]);
    expect(result.unmappedResidues).toBe(3); // two tag residues and the insertion
    expect(result.pdbText).not.toMatch(/ HIS | GLY |ALA B|HOH|CONECT/);
    expect(namesAt(result.pdbText, 9000)).toEqual(["NAD"]);
    expect(namesAt(result.pdbText, 301)).toEqual(["ZN"]);
    expect(result.pdbText).toContain("HEADER    TEST");
  });

  it("refuses a UniProt number the PDB format cannot hold", () => {
    expect(renumberChainToUniprot(atomLine("ATOM  ", 1, "MET", "A", 1), "A", new Map([["1|", 12000]]))).toBeNull();
  });

  it("drops ANISOU/SIGATM/SIGUIJ instead of leaving them at the authors' numbering", () => {
    const text = [
      atomLine("ATOM  ", 1, "MET", "A", 1),
      "ANISOU    1  CA  MET A   1      1000   1000   1000   1000   1000   1000       C",
      "SIGATM    1  CA  MET A   1      0.10   0.10   0.10   0.10   0.10   0.10       C",
      "SIGUIJ    1  CA  MET A   1      0.10   0.10   0.10   0.10   0.10   0.10       C",
      "END",
    ].join("\n");
    const result = renumberChainToUniprot(text, "A", new Map([["1|", 5]]))!;
    expect(namesAt(result.pdbText, 5)).toEqual(["MET"]);
    expect(result.pdbText).not.toMatch(/ANISOU|SIGATM|SIGUIJ/);
  });
});

describe("resolvePdbCoordinatesDeterministically — insertions", () => {
  it("numbers both sides of an insertion from the alignment, not from one shift at the site", async () => {
    // "1XYZ" skips the SIFTS tier, so the alignment tier decides.
    const result = await resolvePdbCoordinatesDeterministically({
      pdbId: "1XYZ", chainId: "A", rawPdbText: insertionChain(), uniprotAccession: "P12345",
      uniprotSequence: UNIPROT, targetPos: 15, expectedWt1: UNIPROT[14],
    });
    expect(result.valid).toBe(true);
    expect(result.source).toBe("needleman_wunsch");
    // Before the insertion: one shift taken at 15 would have put these three residues off by three.
    expect(namesAt(result.pdbText!, 2)).toEqual([THREE[UNIPROT[1]]]);
    expect(namesAt(result.pdbText!, 10)).toEqual([THREE[UNIPROT[9]]]);
    expect(namesAt(result.pdbText!, 15)).toEqual([THREE[UNIPROT[14]]]);
    expect(namesAt(result.pdbText!, 22)).toEqual([THREE[UNIPROT[21]]]);
    expect(result.unmappedResidues).toBe(3);
  });

  it("numbers both segments of a two-segment SIFTS mapping", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: any) => {
      if (String(url).includes("pdbe/api/mappings/uniprot/9zze")) {
        return new Response(JSON.stringify({
          "9zze": { UniProt: { P12345: { mappings: [
            { chain_id: "A", unp_start: 1, unp_end: 10, start: { author_residue_number: 1 }, end: { author_residue_number: 10 } },
            { chain_id: "A", unp_start: 11, unp_end: 22, start: { author_residue_number: 14 }, end: { author_residue_number: 25 } },
          ] } } },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    }));
    const result = await resolvePdbCoordinatesDeterministically({
      pdbId: "9ZZE", chainId: "A", rawPdbText: insertionChain(), uniprotAccession: "P12345",
      uniprotSequence: UNIPROT, targetPos: 15, expectedWt1: UNIPROT[14],
    });
    expect(result.valid).toBe(true);
    expect(result.source).toBe("sifts");
    expect(namesAt(result.pdbText!, 2)).toEqual([THREE[UNIPROT[1]]]);
    expect(namesAt(result.pdbText!, 15)).toEqual([THREE[UNIPROT[14]]]);
    expect(namesAt(result.pdbText!, 22)).toEqual([THREE[UNIPROT[21]]]);
    expect(result.unmappedResidues).toBe(3);
  });

  it("reads a selenomethionine as Met when aligning", () => {
    const text = [atomLine("ATOM  ", 1, "LYS", "A", 1), atomLine("HETATM", 2, "MSE", "A", 2), atomLine("ATOM  ", 3, "THR", "A", 3)].join("\n");
    expect(extractPdbChainSequence(text, "A").sequence).toBe("KMT");
  });
});

function makeExtraction(sequence: string): PdbChainExtraction {
  return {
    sequence,
    residues: [...sequence].map((resName1, i) => ({
      resSeq: i + 1,
      insCode: "",
      resName3: THREE[resName1.toUpperCase()] ?? "UNK",
      resName1
    }))
  };
}

function makeHomomerPdb(chains: readonly string[], seq: string, offset = 100): string {
  const lines: string[] = ["HEADER    HOMOMER TEST"];
  let serial = 1;
  for (const chain of chains) {
    for (let i = 0; i < seq.length; i++) {
      lines.push(atomLine("ATOM  ", serial++, THREE[seq[i]], chain, offset + i + 1));
    }
    lines.push(`TER   ${String(serial++).padStart(5)}      ${THREE[seq[seq.length - 1]]} ${chain}${String(offset + seq.length).padStart(4)}                                                  `);
  }
  lines.push("END");
  return lines.join("\n");
}

function siftsPayload(pdbId: string, accession: string, chains: readonly string[], unpStart: number, unpEnd: number, authStart: number) {
  return {
    [pdbId.toLowerCase()]: {
      UniProt: {
        [accession]: {
          mappings: chains.map(chain_id => ({
            chain_id,
            unp_start: unpStart,
            unp_end: unpEnd,
            start: { author_residue_number: authStart },
            end: { author_residue_number: authStart + (unpEnd - unpStart) }
          }))
        }
      }
    }
  };
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

function atomLineWithIns(
  record: "ATOM  " | "HETATM",
  serial: number,
  res: string,
  chain: string,
  seq: number,
  insCode = " ",
  atom = "CA"
): string {
  return (
    record + String(serial).padStart(5) + " " + (" " + atom).padEnd(4) + " " + res.padStart(3) + " " + chain +
    String(seq).padStart(4) + insCode + "   " + (seq * 1.1).toFixed(3).padStart(8) + "   0.000   0.000  1.00 30.00           C"
  );
}

describe("SIFTS coalescing, error hygiene, and cache clearing", () => {
  it("coalesces concurrent 4-chain homomer SIFTS lookups into a single fetch", async () => {
    const chains = ["A", "B", "C", "D"] as const;
    const fourChainHomomerPdb = makeHomomerPdb(chains, UNIPROT, 100);
    const gate = createDeferred<void>();
    const payload = siftsPayload("9ZZF", "P12345", chains, 1, UNIPROT.length, 101);
    const fetchMock = vi.fn(async () => {
      await gate.promise;
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const pending = Promise.all(
      chains.map(chainId =>
        resolvePdbCoordinatesDeterministically({
          pdbId: "9ZZF",
          chainId,
          rawPdbText: fourChainHomomerPdb,
          uniprotAccession: "P12345",
          uniprotSequence: UNIPROT,
          targetPos: 15,
          expectedWt1: UNIPROT[14]
        })
      )
    );

    await Promise.resolve();
    gate.resolve();
    const results = await pending;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    for (const result of results) {
      expect(result.valid).toBe(true);
      expect(result.source).toBe("sifts");
      expect(result.mappedResSeq).toBe(15);
    }
  });

  it("caches HTTP 404 as empty result without re-fetching", async () => {
    const fetchMock = vi.fn(async () => new Response("not found", { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);

    expect(await querySiftsChains("9ZZG", "P12345")).toEqual([]);
    expect(await querySiftsChains("9ZZG", "P12345")).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not cache HTTP 503, HTTP 403, or egress-refusal errors and recovers on the next call", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let step = 0;
    const okResponse = (pdbId: string) =>
      new Response(JSON.stringify(siftsPayload(pdbId, "P12345", ["A"], 1, 10, 1)), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      step++;
      if (target.endsWith("/9zzi")) {
        return step === 1 ? new Response("unavailable", { status: 503 }) : okResponse("9zzi");
      }
      if (target.endsWith("/9zzj")) {
        return step === 3 ? new Response("forbidden", { status: 403 }) : okResponse("9zzj");
      }
      if (target.endsWith("/9zzk")) {
        if (step === 5) throw Object.assign(new Error("busy"), { code: "EGRESS_WAIT_EXCEEDED" });
        return okResponse("9zzk");
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    // 503 followed immediately by 200 so the per-host circuit breaker resets instead of tripping.
    expect(await querySiftsChains("9ZZI", "P12345")).toBeNull();
    expect(await querySiftsChains("9ZZI", "P12345")).toEqual([{ chainId: "A", unpStart: 1, unpEnd: 10 }]);

    expect(await querySiftsChains("9ZZJ", "P12345")).toBeNull();
    expect(await querySiftsChains("9ZZJ", "P12345")).toEqual([{ chainId: "A", unpStart: 1, unpEnd: 10 }]);

    expect(await querySiftsChains("9ZZK", "P12345")).toBeNull();
    expect(await querySiftsChains("9ZZK", "P12345")).toEqual([{ chainId: "A", unpStart: 1, unpEnd: 10 }]);

    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it("prevents an in-flight SIFTS fetch from repopulating the cache after clearSiftsEntryCache()", async () => {
    const gate = createDeferred<void>();
    const started = createDeferred<void>();
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls++;
      if (calls === 1) {
        started.resolve();
        await gate.promise;
        return new Response(JSON.stringify(siftsPayload("9ZZH", "P12345", ["A"], 1, 10, 1)), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      return new Response(JSON.stringify(siftsPayload("9ZZH", "P12345", ["B"], 5, 20, 5)), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const inflight = querySiftsChains("9ZZH", "P12345");
    await started.promise;
    clearSiftsEntryCache();
    gate.resolve();

    expect(await inflight).toEqual([{ chainId: "A", unpStart: 1, unpEnd: 10 }]);
    expect(await querySiftsChains("9ZZH", "P12345")).toEqual([{ chainId: "B", unpStart: 5, unpEnd: 20 }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["null body", null],
    ["array body", []],
    ["empty object", {}],
    ["missing entry key", { other: { UniProt: {} } }],
    ["null entry value", { "9zzm": null }],
    ["array entry value", { "9zzm": [] }],
    ["string entry value", { "9zzm": "bad" }],
    ["number entry value", { "9zzm": 42 }],
    ["boolean entry value", { "9zzm": true }]
  ])("does not cache malformed HTTP 200 SIFTS payload (%s) and retries on the next call", async (_label, badPayload) => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls++;
      const body = calls === 1 ? badPayload : siftsPayload("9ZZM", "P12345", ["A"], 1, 10, 1);
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    expect(await querySiftsChains("9ZZM", "P12345")).toBeNull();
    expect(await querySiftsChains("9ZZM", "P12345")).toEqual([{ chainId: "A", unpStart: 1, unpEnd: 10 }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("alignNeedlemanWunsch parity & regressions", () => {
  it("handles boundary dimensions and MAX_ALIGNMENT_LENGTH guard", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});

    for (const [a, b] of [["", "MKWVT"], ["MKWVT", ""]] as const) {
      const res = alignNeedlemanWunsch(makeExtraction(a), b);
      expect(res.alignedPdb).toBe("");
      expect(res.alignedUniprot).toBe("");
      expect(Object.is(res.score, 0)).toBe(true);
      expect(res.identity).toBe(0);
      expect(res.pdbIndexToUniprotPosMap.size).toBe(0);
      expect(res.uniprotPosToPdbResidueMap.size).toBe(0);
    }

    const match1 = alignNeedlemanWunsch(makeExtraction("W"), "W");
    expect(match1.alignedPdb).toBe("W");
    expect(match1.alignedUniprot).toBe("W");
    expect(Object.is(match1.score, 11)).toBe(true);

    const mismatch1 = alignNeedlemanWunsch(makeExtraction("W"), "D");
    expect(mismatch1.alignedPdb).toBe("W");
    expect(mismatch1.alignedUniprot).toBe("D");
    expect(Object.is(mismatch1.score, -4)).toBe(true);

    const oneByFive = alignNeedlemanWunsch(makeExtraction("W"), "AAWAA");
    expect(oneByFive.alignedPdb).toBe("--W--");
    expect(oneByFive.alignedUniprot).toBe("AAWAA");
    // Leading "--" (-10 + 2*-1 = -12) + W/W (11) + trailing "--" (-12) = -13
    expect(Object.is(oneByFive.score, -13)).toBe(true);

    const fiveByOne = alignNeedlemanWunsch(makeExtraction("AAWAA"), "W");
    expect(fiveByOne.alignedPdb).toBe("AAWAA");
    expect(fiveByOne.alignedUniprot).toBe("--W--");
    expect(Object.is(fiveByOne.score, -13)).toBe(true);

    const overGuard = alignNeedlemanWunsch(makeExtraction("A".repeat(MAX_ALIGNMENT_LENGTH + 1)), "ACDEFGHIKL");
    expect(overGuard.alignedPdb).toBe("");
    expect(overGuard.alignedUniprot).toBe("");
    expect(Object.is(overGuard.score, 0)).toBe(true);
    expect(overGuard.pdbIndexToUniprotPosMap.size).toBe(0);
    expect(overGuard.uniprotPosToPdbResidueMap.size).toBe(0);
  });

  it("does not leak row-0 currM[0] === 0 on leading multi-residue deletions or insertions", () => {
    const leadingDel = alignNeedlemanWunsch(makeExtraction("MKWVTFISLL"), "ISLL");
    expect(leadingDel.alignedPdb).toBe("MKWVTFISLL");
    expect(leadingDel.alignedUniprot).toBe("------ISLL");
    // gapOpen (-10) + 6 * gapExtend (-1) + (I=4 + S=4 + L=4 + L=4) = 0
    expect(Object.is(leadingDel.score, 0)).toBe(true);

    const leadingDelNonZero = alignNeedlemanWunsch(makeExtraction("MKWVTFWC"), "WC");
    expect(leadingDelNonZero.alignedPdb).toBe("MKWVTFWC");
    expect(leadingDelNonZero.alignedUniprot).toBe("------WC");
    // gapOpen (-10) + 6 * gapExtend (-1) + (W=11 + C=9) = 4
    expect(Object.is(leadingDelNonZero.score, 4)).toBe(true);

    const leadingIns = alignNeedlemanWunsch(makeExtraction("ISLL"), "MKWVTFISLL");
    expect(leadingIns.alignedPdb).toBe("------ISLL");
    expect(leadingIns.alignedUniprot).toBe("MKWVTFISLL");
    expect(Object.is(leadingIns.score, 0)).toBe(true);
  });

  it("preserves float32 sub-1e-4 ties and terminal-state precedence (M > X > Y)", () => {
    const go = -0.00003;
    const ge = -0.00002;
    const expectedSub1e4 = Math.fround(Math.fround(go + ge) + 4);

    const subDel = alignNeedlemanWunsch(makeExtraction("AA"), "A", go, ge);
    expect(Object.is(subDel.score, expectedSub1e4)).toBe(true);
    expect(subDel.alignedPdb).toBe("AA");
    expect(subDel.alignedUniprot).toBe("-A");

    const subIns = alignNeedlemanWunsch(makeExtraction("A"), "AA", go, ge);
    expect(Object.is(subIns.score, expectedSub1e4)).toBe(true);
    expect(subIns.alignedPdb).toBe("-A");
    expect(subIns.alignedUniprot).toBe("AA");

    const sub3x2 = alignNeedlemanWunsch(makeExtraction("AAA"), "AA", go, ge);
    expect(Object.is(sub3x2.score, Math.fround(expectedSub1e4 + 4))).toBe(true);

    // Terminal X === Y > M tie: at (2,2), M = -2, X = 0, Y = 0 -> X wins over Y.
    // X(2,2) consumes s1[1]='A' vs '-' -> M(1,2) 'I' vs 'I' -> Y(0,1) '-' vs 'A'.
    const xyTie = alignNeedlemanWunsch(makeExtraction("IA"), "AI", -1, -1);
    expect(Object.is(xyTie.score, 0)).toBe(true);
    expect(xyTie.alignedPdb).toBe("-IA");
    expect(xyTie.alignedUniprot).toBe("AI-");

    // Terminal M === X tie -> M wins over X.
    const mxTie = alignNeedlemanWunsch(makeExtraction("AA"), "A", 0, 0);
    expect(Object.is(mxTie.score, 4)).toBe(true);
    expect(mxTie.alignedPdb).toBe("AA");
    expect(mxTie.alignedUniprot).toBe("-A");

    // Terminal M === Y tie -> M wins over Y.
    const myTie = alignNeedlemanWunsch(makeExtraction("A"), "AA", 0, 0);
    expect(Object.is(myTie.score, 4)).toBe(true);
    expect(myTie.alignedPdb).toBe("-A");
    expect(myTie.alignedUniprot).toBe("AA");
  });

  it("maps lowercase, ambiguous, stop, unknown, and non-ASCII characters accurately", () => {
    // M=5, K=5, T=5, A=4 -> 19
    expect(Object.is(alignNeedlemanWunsch(makeExtraction("mkta"), "MKTA").score, 19)).toBe(true);
    // B/b=4, Z/z=4, X/x=-1 -> 7
    expect(Object.is(alignNeedlemanWunsch(makeExtraction("BZX"), "bzx").score, 7)).toBe(true);
    // Stop '*' scores +1 against '*' and -4 against 'A'
    expect(Object.is(alignNeedlemanWunsch(makeExtraction("*"), "*").score, 1)).toBe(true);
    expect(Object.is(alignNeedlemanWunsch(makeExtraction("*"), "A").score, -4)).toBe(true);
    // Unknown U/O/? map to X (X vs X = -1, X vs A = 0, X vs R = -1)
    expect(Object.is(alignNeedlemanWunsch(makeExtraction("UO?"), "XXX").score, -3)).toBe(true);
    expect(Object.is(alignNeedlemanWunsch(makeExtraction("UO?"), "AAA").score, 0)).toBe(true);
    expect(Object.is(alignNeedlemanWunsch(makeExtraction("UO?"), "RRR").score, -3)).toBe(true);
    // Non-ASCII '\u00A0' must map to X (score 0 vs A, -1 vs R, -1 vs itself), never coerce to A (+4)
    expect(Object.is(alignNeedlemanWunsch(makeExtraction("\u00A0"), "A").score, 0)).toBe(true);
    expect(Object.is(alignNeedlemanWunsch(makeExtraction("\u00A0"), "R").score, -1)).toBe(true);
    expect(Object.is(alignNeedlemanWunsch(makeExtraction("\u00A0"), "\u00A0").score, -1)).toBe(true);
  });
});

describe("extractPdbChainSequence & renumberChainToUniprot zero-split edge cases", () => {
  it("produces identical results across LF and CRLF line endings including trailing empty lines", () => {
    const lines = [
      "HEADER    CRLF TEST",
      "ATO",
      "ATOM",
      "ATOM      1  CA  MET ",
      "ATOM      1  CA  MET A",
      atomLineWithIns("ATOM  ", 1, "HIS", "A", -1),
      atomLineWithIns("ATOM  ", 2, "MET", "A", 10, "A"),
      atomLineWithIns("ATOM  ", 3, "ALA", "A", 10, "B"),
      atomLineWithIns("HETATM", 4, "MSE", "A", 11),
      "TER       5      MSE A  11                                                  ",
      "TER       6      ALA A  99                                                  ",
      "ANISOU    2  CA  MET A  10      1000   1000   1000   1000   1000   1000       C",
      "SIGATM    2  CA  MET A  10      0.10   0.10   0.10   0.10   0.10   0.10       C",
      "SIGUIJ    2  CA  MET A  10      0.10   0.10   0.10   0.10   0.10   0.10       C",
      "CONECT    2    3",
      atomLineWithIns("HETATM", 7, "ATP", "A", 21),
      atomLineWithIns("HETATM", 8, "GDP", "A", 22),
      atomLineWithIns("HETATM", 9, " ZN", "A", 9000, " ", "ZN"),
      atomLineWithIns("HETATM", 10, "HOH", "A", 401, " ", "O"),
      "END",
      ""
    ];
    const lf = lines.join("\n");
    const crlf = lines.join("\r\n");

    expect(extractPdbChainSequence(crlf, "A")).toEqual(extractPdbChainSequence(lf, "A"));
    expect(extractPdbChainSequence(lf, "A").sequence).toBe("HMAM");
    expect(extractPdbChainSequence(lf, "A").residues.map(r => `${r.resSeq}${r.insCode}`)).toEqual([
      "-1", "10A", "10B", "11"
    ]);

    const map = new Map<string, number>([["-1|", 20], ["10|A", 21], ["10|B", 22], ["11|", 23]]);
    const renLf = renumberChainToUniprot(lf, "A", map)!;
    const renCrlf = renumberChainToUniprot(crlf, "A", map)!;

    expect(renCrlf.unmappedResidues).toBe(renLf.unmappedResidues);
    expect(renCrlf.pdbText.replace(/\r\n/g, "\n")).toBe(renLf.pdbText);
    expect(renCrlf.pdbText.endsWith("\r\n")).toBe(true);
    expect(renLf.pdbText.endsWith("\n")).toBe(true);
    expect(renLf.pdbText).toContain("HEADER    CRLF TEST");
    expect(renLf.pdbText).toContain("ATO");
    expect(renLf.pdbText).toContain("TER       5      MSE A  23");
    expect(renLf.pdbText).not.toContain("TER       6");
    expect(renLf.pdbText).not.toMatch(/ANISOU|SIGATM|SIGUIJ|CONECT|HOH/);
    expect(namesAt(renLf.pdbText, 9000)).toEqual(["ZN"]);
    expect(namesAt(renLf.pdbText, 9001)).toEqual(["ATP"]);
    expect(namesAt(renLf.pdbText, 9002)).toEqual(["GDP"]);
  });

  it("handles numeric, lowercase, blank, and 2-char chain IDs without bitmask or prefix collisions", () => {
    const pdb = [
      "HEADER    CHAIN IDS",
      atomLineWithIns("ATOM  ", 1, "GLY", "0", 1),
      atomLineWithIns("ATOM  ", 2, "SER", "a", 1),
      atomLineWithIns("ATOM  ", 3, "VAL", " ", 1),
      "ATOM      4  CA  TRP AA  1       1.100   0.000   0.000  1.00 30.00           C",
      "ANISOU    4  CA  TRP AA  1      1000   1000   1000   1000   1000   1000       C",
      "CONECT    1    2",
      "END"
    ].join("\n");

    expect(extractPdbChainSequence(pdb, "0").sequence).toBe("G");
    expect(extractPdbChainSequence(pdb, "a").sequence).toBe("S");
    expect(extractPdbChainSequence(pdb, "A").sequence).toBe("S");
    expect(extractPdbChainSequence(pdb, " ").sequence).toBe("");
    expect(extractPdbChainSequence(pdb, "").sequence).toBe("");
    expect(extractPdbChainSequence(pdb, "AA").sequence).toBe("");

    // Two-character chainId "AA" must not match chain "A", yet metadata lines are preserved and dropped records removed.
    const renAA = renumberChainToUniprot(pdb, "AA", new Map([["1|", 5]]))!;
    expect(renAA.unmappedResidues).toBe(0);
    expect(renAA.pdbText).toBe("HEADER    CHAIN IDS\nEND");

    const ren0 = renumberChainToUniprot(pdb, "0", new Map([["1|", 7]]))!;
    expect(namesAt(ren0.pdbText, 7)).toEqual(["GLY"]);
    expect(ren0.pdbText).not.toMatch(/SER|VAL|TRP|ANISOU|CONECT/);
  });
});
