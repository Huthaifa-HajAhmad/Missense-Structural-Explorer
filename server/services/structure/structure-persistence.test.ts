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
import { clearAllCaches, defaultCacheRegistry, pdbCache } from "../infra/cache.ts";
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

  it("shares a raw RCSB entry via L1 pdbCache without re-reading disk across chains", async () => {
    const shifted = await fetchPdbFromRcsb("1ABC", "A", 1, 101);
    for (const file of stored("rcsb_1ABC~")) {
      fs.rmSync(path.join(dir, file));
    }

    const partner = await fetchPdbFromRcsb("1ABC", "B");
    const full = await fetchFullPdbEntry("1abc");

    expect(shifted).toContain("MET A   1");
    expect(partner).toContain("GLY B   1");
    expect(partner).not.toContain(" A ");
    expect(full).toBe(ENTRY);
    expect(downloads.rcsb).toBe(1);
  });

  it("promotes a raw RCSB entry from disk into L1 pdbCache after restart", async () => {
    await fetchPdbFromRcsb("1ABC", "A", 1, 101);
    restart();
    await fetchPdbFromRcsb("1ABC", "A", 1, 101);
    for (const file of stored("rcsb_1ABC~")) {
      fs.rmSync(path.join(dir, file));
    }

    const full = await fetchFullPdbEntry("1ABC");

    expect(full).toBe(ENTRY);
    expect(downloads.rcsb).toBe(1);
  });

  it("coalesces concurrent AlphaFold loads, respects cache clears, and leaves invalid HTML uncached", async () => {
    let resolveInFlight!: () => void;
    const inFlight = new Promise<void>(resolve => { resolveInFlight = resolve; });
    let releaseStale!: () => void;
    const staleGate = new Promise<void>(resolve => { releaseStale = resolve; });
    let gateFirstAlphafold = true;
    let rcsb9zzzCalls = 0;

    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes("alphafold.ebi.ac.uk/api/prediction")) {
        return Response.json([{ pdbUrl: `https://alphafold.ebi.ac.uk/files/AF-${ACCESSION}-F1-model_v6.pdb` }]);
      }
      if (url.includes("alphafold.ebi.ac.uk/files/")) {
        downloads.alphafold++;
        if (gateFirstAlphafold) {
          gateFirstAlphafold = false;
          resolveInFlight();
          await staleGate;
        } else {
          await new Promise(resolve => setTimeout(resolve, 15));
        }
        return new Response(MODEL);
      }
      if (url.includes("files.rcsb.org/download/9ZZZ.pdb")) {
        rcsb9zzzCalls++;
        if (rcsb9zzzCalls === 1) return new Response("<html>ATOM maintenance</html>");
        return new Response(ENTRY, { headers: { ETag: '"zzz-123"' } });
      }
      return new Response("not found", { status: 404 });
    }));

    const staleLoad = fetchAlphafoldPdb(ACCESSION);
    await inFlight;
    restart();
    releaseStale();
    await staleLoad;
    expect(getResolvedAlphafoldVersion(ACCESSION)).toBeUndefined();

    for (const file of fs.readdirSync(dir)) {
      fs.rmSync(path.join(dir, file));
    }
    downloads.alphafold = 0;
    const [m1, m2] = await Promise.all([
      fetchAlphafoldPdb(ACCESSION),
      fetchAlphafoldPdb(ACCESSION),
    ]);
    expect(m1).toBe(MODEL);
    expect(m2).toBe(MODEL);
    expect(downloads.alphafold).toBe(1);
    expect(getResolvedAlphafoldVersion(ACCESSION)).toBe("v6");

    await expect(fetchFullPdbEntry("9ZZZ")).rejects.toThrow(/ATOM/i);
    expect(await fetchFullPdbEntry("9ZZZ")).toBe(ENTRY);
    expect(rcsb9zzzCalls).toBe(2);
  });

  it("bounds rawRcsbCache to the remaining disk savedAt TTL", async () => {
    const ttlMs = 30 * 24 * 60 * 60 * 1000;
    await fetchPdbFromRcsb("1ABC", "A", 1, 101);
    expect(defaultCacheRegistry.getDiagnostics().rawRcsbCache).toMatchObject({ size: 1, max: 100, ttl: "30d" });
    expect(pdbCache.get("pdb_full_1abc")).toBeUndefined();

    const original = stored("rcsb_1ABC~")[0];
    const parts = original.split("~");
    parts[2] = (Date.now() - (ttlMs - 300)).toString(36);
    fs.renameSync(path.join(dir, original), path.join(dir, parts.join("~")));

    restart();
    expect(defaultCacheRegistry.getDiagnostics().rawRcsbCache?.size).toBe(0);

    await fetchPdbFromRcsb("1ABC", "A", 1, 101);
    for (const file of stored("rcsb_1ABC~")) {
      fs.rmSync(path.join(dir, file));
    }

    const partner = await fetchPdbFromRcsb("1ABC", "B");
    expect(partner).toContain("GLY B   1");
    expect(downloads.rcsb).toBe(1);

    await new Promise(resolve => setTimeout(resolve, 400));
    const refetched = await fetchFullPdbEntry("1ABC");
    expect(refetched).toBe(ENTRY);
    expect(downloads.rcsb).toBe(2);
  });

  it("never revives or caches an expired disk entry at remainingMs <= 0", async () => {
    const expiredSavedAt = Date.now() - 30 * 24 * 60 * 60 * 1000;
    await fetchPdbFromRcsb("1ABC", "A", 1, 101);
    const original = stored("rcsb_1ABC~")[0];
    const parts = original.split("~");
    parts[2] = expiredSavedAt.toString(36);
    fs.renameSync(path.join(dir, original), path.join(dir, parts.join("~")));
    restart();

    const freshEntry = ENTRY.replace("HEADER    TEST", "HEADER    FRESH");
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes("files.rcsb.org/download/1ABC.pdb")) {
        downloads.rcsb++;
        return new Response(freshEntry, { headers: { ETag: '"abc-fresh"' } });
      }
      return new Response("not found", { status: 404 });
    }));

    vi.useFakeTimers({ now: expiredSavedAt + 30 * 24 * 60 * 60 * 1000, toFake: ["Date"] });
    try {
      expect(await fetchFullPdbEntry("1ABC")).toBe(freshEntry);
      expect(downloads.rcsb).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("prevents a mid-flight cache clear during fetchAlphafoldPdb from repopulating pdbCache", async () => {
    delete process.env.STRUCTURE_CACHE_DIR;
    const staleModel = MODEL.replace("30.00", "10.00");
    let markInFlight!: () => void;
    const inFlight = new Promise<void>(resolve => { markInFlight = resolve; });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });

    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes("alphafold.ebi.ac.uk/api/prediction")) {
        return Response.json([{ pdbUrl: `https://alphafold.ebi.ac.uk/files/AF-${ACCESSION}-F1-model_v6.pdb` }]);
      }
      if (url.includes("alphafold.ebi.ac.uk/files/")) {
        downloads.alphafold++;
        if (downloads.alphafold === 1) {
          markInFlight();
          await firstGate;
          return new Response(staleModel);
        }
        return new Response(MODEL);
      }
      return new Response("not found", { status: 404 });
    }));

    const first = fetchAlphafoldPdb(ACCESSION);
    await inFlight;
    clearAllCaches(false);
    releaseFirst();

    expect(await first).toBe(staleModel);
    expect(pdbCache.get(`af_pdb_${ACCESSION}`)).toBeUndefined();
    expect(getResolvedAlphafoldVersion(ACCESSION)).toBeUndefined();

    const second = await fetchAlphafoldPdb(ACCESSION);
    expect(second).toBe(MODEL);
    expect(downloads.alphafold).toBe(2);
    expect(pdbCache.get(`af_pdb_${ACCESSION}`)).toBe(MODEL);
    expect(getResolvedAlphafoldVersion(ACCESSION)).toBe("v6");
  });

  it("bounds rawRcsbCache to 100 MiB of UTF-8 bytes and evicts the oldest entry before 100 entries", async () => {
    const pad = "é".repeat(20 * 1024 * 1024); // 40 MiB UTF-8 per entry, 20M UTF-16 code units
    const largeById = new Map<string, string>([
      ["1AA1", `${ENTRY}\nREMARK 1AA1 ${pad}`],
      ["1AA2", `${ENTRY}\nREMARK 1AA2 ${pad}`],
      ["1AA3", `${ENTRY}\nREMARK 1AA3 ${pad}`],
    ]);
    const fetched: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      const url = String(input);
      const match = url.match(/files\.rcsb\.org\/download\/([A-Z0-9]+)\.pdb$/);
      const body = match ? largeById.get(match[1]) : undefined;
      if (!match || !body) return new Response("not found", { status: 404 });
      fetched.push(match[1]);
      return new Response(body, { headers: { ETag: `"${match[1]}"` } });
    }));

    expect(Buffer.byteLength(largeById.get("1AA1")!, "utf8")).toBeGreaterThan(40 * 1024 * 1024);

    for (const id of ["1AA1", "1AA2", "1AA3"]) {
      await fetchFullPdbEntry(id);
      for (const file of stored(`rcsb_${id}~`)) {
        fs.rmSync(path.join(dir, file));
      }
    }

    const diag = defaultCacheRegistry.getDiagnostics().rawRcsbCache;
    expect(diag).toMatchObject({ size: 2, max: 100, ttl: "30d" });
    expect(diag?.calculatedSizeBytes).toBeLessThanOrEqual(100 * 1024 * 1024);
    expect(diag?.calculatedSizeBytes).toBe(
      Buffer.byteLength(largeById.get("1AA2")!, "utf8") + Buffer.byteLength(largeById.get("1AA3")!, "utf8"),
    );
    expect(fetched).toEqual(["1AA1", "1AA2", "1AA3"]);

    // Clear pdbCache (which tracks UTF-16 length) so subsequent lookups test rawRcsbCache directly.
    pdbCache.clear();
    await fetchFullPdbEntry("1AA2");
    await fetchFullPdbEntry("1AA3");
    expect(fetched).toEqual(["1AA1", "1AA2", "1AA3"]);

    await fetchFullPdbEntry("1AA1");
    expect(fetched).toEqual(["1AA1", "1AA2", "1AA3", "1AA1"]);
  });
});
