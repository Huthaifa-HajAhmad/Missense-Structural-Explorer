import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  fetchAlphafoldPdb,
  fetchBestPdbStructure,
  fetchFullPdbEntry,
  fetchPdbFromRcsb,
  fetchVerifiedExperimentalChain,
  getResolvedAlphafoldVersion,
} from "./structure-fetcher.ts";
import { predictStructuralDisruption } from "./pocket/disruption.ts";
import { clearAllCaches } from "../infra/cache.ts";
import { AnalysisDatabase } from "../infra/analysis-db.ts";
import { uniprotSeqCache } from "../external-api/uniprot.ts";
import { clearResidueCoverageCache } from "../external-api/pdbe-coverage.ts";

// SASA runs in Python; a value derived from the input shows whether two runs saw the same coordinates.
vi.mock("./sasa-runner.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sasa-runner.ts")>()),
  executeSasaEval: vi.fn(async (pdbText: string) => ({
    status: "success", resName: "VAL", resId: 15, sasa: pdbText.length, maxSasa: 174, rsa: 0.1, burialStatus: "core", sse: "c",
  })),
}));

const ACCESSION = "P12345";
const SEQUENCE = "MKTAYIAKQRQISFVKSHFSRQ"; // residue 15 is V
const THREE: Record<string, string> = {
  A: "ALA", R: "ARG", N: "ASN", D: "ASP", C: "CYS", Q: "GLN", E: "GLU", G: "GLY", H: "HIS", I: "ILE",
  L: "LEU", K: "LYS", M: "MET", F: "PHE", P: "PRO", S: "SER", T: "THR", W: "TRP", Y: "TYR", V: "VAL",
};

/** One residue's backbone: the chain selection rule only accepts a site with all four atoms. */
function residueLines(residue: string, chain: string, seq: number): string[] {
  return ["N", "CA", "C", "O"].map((atom, i) =>
    "ATOM  " + String(seq * 4 + i).padStart(5) + "  " + atom.padEnd(3) + " " + residue + " " + chain +
    String(seq).padStart(4) + "    " + (seq * 3.8 + i).toFixed(3).padStart(8) + "   0.000   0.000  1.00 30.00           " + atom[0],
  );
}

/** Chain A authored from residue 101 (shift -100), a partner chain B, and an ANISOU record. */
const ENTRY = [
  "HEADER    TEST",
  ...[...SEQUENCE].flatMap((aa, i) => residueLines(THREE[aa], "A", i + 101)),
  "ANISOU    1  CA  MET A 101     1000   1000   1000   1000   1000   1000       C",
  ...residueLines("GLY", "B", 1),
  "END",
].join("\n");
const MODEL = [...SEQUENCE].flatMap((aa, i) => residueLines(THREE[aa], "A", i + 1)).join("\n") + "\nEND";

let dir: string;
let downloads: { rcsb: number; alphafold: number };

/** A container restart: every in-memory cache is gone, the disk directory stays. */
function restart(): void {
  clearAllCaches(false);
  uniprotSeqCache.clear();
  clearResidueCoverageCache();
  AnalysisDatabase.resetInstance(":memory:");
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "structure-persist-"));
  process.env.STRUCTURE_CACHE_DIR = dir;
  restart();
  downloads = { rcsb: 0, alphafold: 0 };
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url.includes(`uniprotkb/${ACCESSION}.fasta`)) return new Response(`>sp|${ACCESSION}|T\n${SEQUENCE}\n`);
    if (url.includes(`best_structures/${ACCESSION}`)) {
      return Response.json({ [ACCESSION]: [{ pdb_id: "1abc", chain_id: "A", unp_start: 1, unp_end: 22, start: 101, resolution: 1.5, coverage: 1 }] });
    }
    if (url.includes("files.rcsb.org/download/1ABC.pdb")) {
      downloads.rcsb++;
      return new Response(ENTRY, { headers: { ETag: '"abc-123"' } });
    }
    if (url.includes("alphafold.ebi.ac.uk/api/prediction")) {
      return Response.json([{ pdbUrl: `https://alphafold.ebi.ac.uk/files/AF-${ACCESSION}-F1-model_v6.pdb` }]);
    }
    if (url.includes("alphafold.ebi.ac.uk/files/")) {
      downloads.alphafold++;
      return new Response(MODEL);
    }
    return new Response("not found", { status: 404 });
  }));
});

afterEach(() => {
  delete process.env.STRUCTURE_CACHE_DIR;
  vi.unstubAllGlobals();
  fs.rmSync(dir, { recursive: true, force: true });
});

const stored = (prefix: string) => fs.readdirSync(dir).filter(f => f.startsWith(prefix));

describe("structures persist across a restart", () => {
  it("chooses the same experimental chain and processes it identically without a second download", async () => {
    const choose = async () => {
      const mapping = await fetchBestPdbStructure(ACCESSION, 15);
      const chain = await fetchVerifiedExperimentalChain("1abc", "A", ACCESSION, 15, 1, 101);
      const disruption = await predictStructuralDisruption(chain!.pdbText, 15, "A", "experimental");
      return { mapping, chain, disruption };
    };
    const before = await choose();
    restart();
    const after = await choose();

    expect(before.mapping).toMatchObject({ pdbId: "1abc", chainId: "A" });
    expect(before.chain!.pdbText).not.toMatch(/ANISOU| B /);
    expect(after).toEqual(before);
    expect(downloads.rcsb).toBe(1);
    expect(stored("rcsb_1ABC~abc123~")).toHaveLength(1);
  });

  it("keeps the raw entry, so each context filters and renumbers it again", async () => {
    const shifted = await fetchPdbFromRcsb("1ABC", "A", 1, 101);
    restart();
    const partner = await fetchPdbFromRcsb("1ABC", "B");
    restart();
    const full = await fetchFullPdbEntry("1abc");
    const again = await fetchPdbFromRcsb("1ABC", "A", 1, 101);

    expect(shifted).toContain("MET A   1");
    expect(partner).toContain("GLY B   1");
    expect(partner).not.toContain(" A ");
    expect(full).toBe(ENTRY);
    expect(again).toBe(shifted);
    expect(downloads.rcsb).toBe(1);
  });

  it("still refuses a stored entry whose wild type does not match", async () => {
    await fetchPdbFromRcsb("1ABC", "A");
    restart();
    const refused = await fetchPdbFromRcsb("1ABC", "A", 1, 101, { uniprotId: ACCESSION, sequence: SEQUENCE, pos: 15, expectedWt1: "W" });

    expect(refused).toBeNull();
    expect(downloads.rcsb).toBe(1);
  });

  it("downloads again when the stored file is damaged", async () => {
    const first = await fetchFullPdbEntry("1ABC");
    fs.writeFileSync(path.join(dir, stored("rcsb_1ABC~")[0]), "damaged");
    restart();

    expect(await fetchFullPdbEntry("1ABC")).toBe(first);
    expect(downloads.rcsb).toBe(2);
  });

  it("serves the AlphaFold model with the same release version and no second download", async () => {
    const first = await fetchAlphafoldPdb(ACCESSION);
    expect(getResolvedAlphafoldVersion(ACCESSION)).toBe("v6");
    restart();
    expect(getResolvedAlphafoldVersion(ACCESSION)).toBeUndefined();

    expect(await fetchAlphafoldPdb(ACCESSION)).toBe(first);
    expect(getResolvedAlphafoldVersion(ACCESSION)).toBe("v6");
    expect(downloads.alphafold).toBe(1);
    expect(stored(`alphafold_${ACCESSION}~v6~`)).toHaveLength(1);
  });

  it("does not persist a response without coordinate records", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>ATOM maintenance</html>")));
    await expect(fetchFullPdbEntry("9ZZZ")).rejects.toThrow(/ATOM/i);

    expect(fs.readdirSync(dir)).toHaveLength(0);
  });
});
