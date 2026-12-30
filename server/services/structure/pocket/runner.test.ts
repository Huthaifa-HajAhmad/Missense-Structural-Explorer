import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  clearP2RankStructureCache,
  findBindingPocket,
  pocketCache,
  pocketResultCacheKey,
  readPocketDescriptorVolume,
  selectP2RankProfile,
} from "./runner";
import { _setP2RankCommandRunner } from "./p2rank.ts";

/** The P2Rank launcher this host reports; null stands for a PATH install, whose release is unknown. */
let launcher: string | null = null;
vi.mock("./java-detector.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./java-detector.ts")>()),
  discoverJavaHome: vi.fn(async () => ""),
  checkP2RankCapability: vi.fn(async () => ({ path: launcher })),
}));

/**
 * P2Rank only writes a real per-pocket volume into its
 * `-export_pocket_descriptors` output, and that export's file name and column set
 * are documented outside the bundled distribution. The reader therefore discovers
 * both, and these tests pin the contract that matters: it returns a number only
 * when it found one, and null otherwise, so the caller never publishes an invented
 * volume in cubic Ångströms.
 */

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "p2rank-descriptors-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeDescriptor(name: string, contents: string) {
  fs.writeFileSync(path.join(dir, name), contents, "utf8");
}

describe("readPocketDescriptorVolume", () => {
  it("reads the volume of the matching pocket from the descriptor export", () => {
    writeDescriptor(
      "wt.pdb_pocket_descriptors.csv",
      ["rank,volume,sphericity", "1,412.5,0.62", "2,88.0,0.31"].join("\n")
    );

    expect(readPocketDescriptorVolume(dir, 1)).toBe(412.5);
    expect(readPocketDescriptorVolume(dir, 2)).toBe(88);
  });

  it("finds the file by pattern rather than a hard-coded name", () => {
    // The export's exact file name is not documented in the bundle, so the reader
    // must tolerate the variants P2Rank might use.
    writeDescriptor("wt.pdb_pocket-descriptor_export.csv", ["id,Volume(A3)", "3,275"].join("\n"));
    expect(readPocketDescriptorVolume(dir, 3)).toBe(275);
  });

  it("returns null when there is no descriptor export at all", () => {
    expect(readPocketDescriptorVolume(dir, 1)).toBeNull();
  });

  it("returns null when the export has no volume column", () => {
    writeDescriptor("wt.pdb_pocket_descriptors.csv", ["rank,sphericity", "1,0.62"].join("\n"));
    expect(readPocketDescriptorVolume(dir, 1)).toBeNull();
  });

  it("returns null when the requested pocket is absent instead of using another row", () => {
    writeDescriptor("wt.pdb_pocket_descriptors.csv", ["rank,volume", "1,412.5"].join("\n"));
    expect(readPocketDescriptorVolume(dir, 7)).toBeNull();
  });

  it("ignores non-positive and unparseable values", () => {
    writeDescriptor("wt.pdb_pocket_descriptors.csv", ["rank,volume", "1,0", "2,not-a-number"].join("\n"));
    expect(readPocketDescriptorVolume(dir, 1)).toBeNull();
    expect(readPocketDescriptorVolume(dir, 2)).toBeNull();
  });

  it("returns null for a missing directory rather than throwing", () => {
    expect(readPocketDescriptorVolume(path.join(dir, "nope"), 1)).toBeNull();
  });

  it("reads the volume of the matching pocket from a gzipped .csv.gz descriptor export (#328)", () => {
    fs.writeFileSync(
      path.join(dir, "wt.pdb_pocket_descriptors.csv.gz"),
      zlib.gzipSync(["rank,volume,sphericity", "1,872.64,0.62", "2,575.424,0.31"].join("\n")),
    );

    expect(readPocketDescriptorVolume(dir, 1)).toBe(872.64);
    expect(readPocketDescriptorVolume(dir, 2)).toBe(575.424);
  });

  it("returns null without throwing when a .csv.gz descriptor export is corrupt", () => {
    fs.writeFileSync(path.join(dir, "wt.pdb_pocket_descriptors.csv.gz"), Buffer.from("not-valid-gzip"));
    expect(readPocketDescriptorVolume(dir, 1)).toBeNull();
  });
});

describe("structure-wide P2Rank results persist across a restart", () => {
  const PDB = [1, 2, 3]
    .map(i => `ATOM  ${String(i).padStart(5)}  CA  ALA A${String(i).padStart(4)}    ${(i * 3.8).toFixed(3).padStart(8)}   0.000   0.000  1.00 90.00           C`)
    .join("\n");
  const PREDICTIONS = [
    "name,rank,score,probability,sas_points,surf_atoms,center_x,center_y,center_z,residue_ids,surf_atom_ids",
    "pocket1,1,12.5,0.71,40,20,4.0,0.0,0.0,A_1 A_2,1 2",
  ].join("\n");

  let runs: number;
  let jobDir: string;

  beforeEach(() => {
    runs = 0;
    launcher = path.join("tools", "p2rank", "p2rank_2.6-alpha", "prank");
    process.env.STRUCTURE_CACHE_DIR = path.join(dir, "cache");
    jobDir = path.join(dir, "job");
    _setP2RankCommandRunner(async (_cmd, args) => {
      runs++;
      const out = args[args.indexOf("-o") + 1];
      fs.writeFileSync(path.join(out, "wt.pdb_predictions.csv"), PREDICTIONS);
      fs.writeFileSync(path.join(out, "wt.pdb_pocket_descriptors.csv"), "rank,volume\n1,412.5");
      return "";
    });
    restart();
  });

  afterEach(() => {
    delete process.env.STRUCTURE_CACHE_DIR;
    _setP2RankCommandRunner(null);
    restart();
  });

  function restart() {
    pocketCache.clear();
    clearP2RankStructureCache();
  }

  const find = (residue: number, chain = "A") => findBindingPocket(PDB, residue, jobDir, chain);

  it("answers with the same pocket, volume and provenance without running P2Rank again", async () => {
    const first = await find(1);
    restart();
    const second = await find(1);

    expect(first).toMatchObject({ status: "success", pocketScore: 71, pocketVolume: 413, computeProvenance: { computedOn: "server" } });
    expect(second).toEqual(first);
    expect(runs).toBe(1);
  });

  it("serves another residue of the same structure from the stored pockets", async () => {
    await find(1);
    restart();

    expect((await find(2)).status).toBe("success");
    expect(runs).toBe(1);
  });

  it("runs again for another P2Rank release", async () => {
    await find(1);
    restart();
    launcher = path.join("tools", "p2rank", "p2rank_2.7", "prank");
    await find(1);

    expect(runs).toBe(2);
  });

  it("stores nothing when the release is unknown", async () => {
    launcher = null;
    await find(1);
    restart();
    await find(1);

    expect(runs).toBe(2);
  });

  it("treats corrupt or malformed stored P2Rank JSON as a cache miss and recomputes cleanly", async () => {
    const first = await find(1);
    const cacheDir = process.env.STRUCTURE_CACHE_DIR!;
    const existing = fs.readdirSync(cacheDir).find((f) => f.endsWith(".json.gz"))!;
    expect(existing).toBeTruthy();

    for (const payload of ["{not-valid-json", JSON.stringify({ pockets: "not-an-array", volumesById: {} })]) {
      const slot = existing.split("~")[0];
      const digest = createHash("sha256").update(payload).digest("hex");
      for (const f of fs.readdirSync(cacheDir)) fs.rmSync(path.join(cacheDir, f));
      fs.writeFileSync(
        path.join(cacheDir, `${slot}~p2rank_2.6-alpha~${(Date.now() + 1000).toString(36)}~${digest}.json.gz`),
        zlib.gzipSync(payload),
      );
      restart();

      const recovered = await find(1);
      expect(recovered).toEqual(first);
    }

    expect(runs).toBe(3);
    // The third run replaced the malformed entry with valid JSON, so another restart hits the cache.
    restart();
    expect(await find(1)).toEqual(first);
    expect(runs).toBe(3);
  });

  it("persists measured volumes read from P2Rank 2.6-alpha .csv.gz descriptor exports (#328)", async () => {
    _setP2RankCommandRunner(async (_cmd, args) => {
      runs++;
      const out = args[args.indexOf("-o") + 1];
      fs.writeFileSync(path.join(out, "wt.pdb_predictions.csv"), PREDICTIONS);
      fs.writeFileSync(
        path.join(out, "wt.pdb_pocket_descriptors.csv.gz"),
        zlib.gzipSync("rank,volume\n1,872.64\n"),
      );
      return "";
    });

    const first = await find(1);
    restart();
    const second = await find(1);

    expect(first).toMatchObject({
      status: "success",
      pocketVolume: 873,
      provenance: { engine: "p2rank", volumeSource: "measured" },
    });
    expect(second).toEqual(first);
    expect(runs).toBe(1);
  });
});

describe("single-pass pocket site lookup, header-bounded profile & O(K) centroid (R3-TRIM-05)", () => {
  const formatCa = (
    serial: number,
    resName: string,
    chain: string,
    resSeq: number,
    x: number,
    altLoc = " ",
    record = "ATOM  ",
    bFactor = 90
  ) =>
    `${record}${String(serial).padStart(5)}  CA ${altLoc}${resName} ${chain}${String(resSeq).padStart(4)}    ${x.toFixed(3).padStart(8)}   0.000   0.000  1.00${bFactor.toFixed(2).padStart(6)}           C`;

  let jobDir: string;
  let runs: number;
  let predictionsCsv: string;

  beforeEach(() => {
    delete process.env.P2RANK_CONFIG_PROFILE;
    delete process.env.STRUCTURE_CACHE_DIR;
    launcher = null;
    runs = 0;
    jobDir = path.join(dir, "job-r3-trim-05");
    predictionsCsv = [
      "name,rank,score,probability,sas_points,surf_atoms,center_x,center_y,center_z,residue_ids,surf_atom_ids",
      "pocket1,1,12.5,0.71,40,20,4.0,3.0,0.0,A_1 A_2,1 2",
    ].join("\n");
    _setP2RankCommandRunner(async (_cmd, args) => {
      runs++;
      const out = args[args.indexOf("-o") + 1];
      fs.writeFileSync(path.join(out, "wt.pdb_predictions.csv"), predictionsCsv);
      fs.writeFileSync(path.join(out, "wt.pdb_pocket_descriptors.csv"), "rank,volume\n1,412.5");
      return "";
    });
    pocketCache.clear();
    clearP2RankStructureCache();
  });

  afterEach(() => {
    delete process.env.P2RANK_CONFIG_PROFILE;
    delete process.env.STRUCTURE_CACHE_DIR;
    _setP2RankCommandRunner(null);
    pocketCache.clear();
    clearP2RankStructureCache();
  });

  it("parses pdbText only once per findBindingPocket call and preserves full 64-hex SHA-256 cache keys", async () => {
    const multiLinePdb = [
      formatCa(1, "ALA", "A", 1, 0),
      formatCa(2, "ALA", "A", 2, 4),
      formatCa(3, "ALA", "A", 3, 8),
    ].join("\n");

    await findBindingPocket(multiLinePdb, 1, jobDir, "A");
    expect(runs).toBe(1);

    const splitSpy = vi.spyOn(String.prototype, "split");
    let res2;
    let pdbSplits: unknown[] = [];
    try {
      res2 = await findBindingPocket(multiLinePdb, 2, jobDir, "A");
      pdbSplits = splitSpy.mock.instances.filter((s) => s === multiLinePdb);
    } finally {
      splitSpy.mockRestore();
    }

    expect(pdbSplits).toHaveLength(1);
    expect(runs).toBe(1);
    expect(pocketResultCacheKey(multiLinePdb, 2, "A")).toMatch(/^[0-9a-f]{64}_2_A_alphafold$/);
    expect(res2).toMatchObject({
      status: "success",
      pocketDistance: 2,
      cavityCentreDistance: 3,
    });
    expect(res2.pocketResidues.map((r: { index: number; distance: number }) => ({ index: r.index, distance: r.distance }))).toEqual([
      { index: 2, distance: 0 },
      { index: 1, distance: 4 },
    ]);
  });

  it("bounds selectP2RankProfile to the header before the first ATOM or HETATM record", () => {
    expect(
      selectP2RankProfile("ATOM      1  CA  ALA A   1       0.000   0.000   0.000  1.00 90.00           C\n")
    ).toBe("alphafold");
    expect(
      selectP2RankProfile("HETATM    1  CA  MSE A   1       0.000   0.000   0.000  1.00 90.00          SE\n")
    ).toBe("alphafold");

    const xrayLf =
      "HEADER    HYDROLASE\nEXPDTA    X-RAY DIFFRACTION\nATOM      1  CA  ALA A   1       0.000   0.000   0.000  1.00 20.00           C\n";
    expect(selectP2RankProfile(xrayLf)).toBe("default");
    expect(selectP2RankProfile(xrayLf.replace(/\n/g, "\r\n"))).toBe("default");

    const fakeLateExpdta =
      "HEADER    MODEL\nATOM      1  CA  ALA A   1       0.000   0.000   0.000  1.00 90.00           C\nEXPDTA    X-RAY DIFFRACTION\n";
    expect(selectP2RankProfile(fakeLateExpdta)).toBe("alphafold");
  });

  it("requires a CA atom for locateVariantSite while preserving HETATM MSE parity (blank and altLoc A)", async () => {
    const pdbWithWater = [
      formatCa(1, "ALA", "A", 1, 0),
      "HETATM    9  O   HOH A  99      10.000   0.000   0.000  1.00 20.00           O",
    ].join("\n");
    const waterRes = await findBindingPocket(pdbWithWater, 99, jobDir, "A");
    expect(waterRes.status).toBe("none_detected");
    expect(runs).toBe(0);

    const pdbWithMse = [
      formatCa(1, "ALA", "A", 1, 0),
      "HETATM    2  CA  MSE A   2       3.800   0.000   0.000  1.00 50.00           C",
    ].join("\n");
    const mseRes = await findBindingPocket(pdbWithMse, 2, jobDir, "A");
    expect(mseRes.status).toBe("success");

    pocketCache.clear();
    clearP2RankStructureCache();
    const pdbWithMseAltA = [
      formatCa(1, "ALA", "A", 1, 0),
      "HETATM    2  CA AMSE A   2       3.800   0.000   0.000  1.00 50.00           C",
    ].join("\n");
    const mseAltARes = await findBindingPocket(pdbWithMseAltA, 2, jobDir, "A");
    expect(mseAltARes.status).toBe("success");
  });

  it("deduplicates duplicate residueKeys when computing pocketCentroidDistance", async () => {
    const asymmetricPdb = [
      formatCa(1, "ALA", "A", 1, 0),
      formatCa(2, "ALA", "A", 2, 10),
      formatCa(3, "ALA", "A", 3, 25),
    ].join("\n");

    predictionsCsv = [
      "name,rank,score,probability,sas_points,surf_atoms,center_x,center_y,center_z,residue_ids,surf_atom_ids",
      "pocket1,1,12.5,0.71,40,20,5.0,0.0,0.0,A_1 A_2,1 2",
    ].join("\n");
    const uniqueRes = await findBindingPocket(asymmetricPdb, 3, jobDir, "A");

    pocketCache.clear();
    clearP2RankStructureCache();
    predictionsCsv = [
      "name,rank,score,probability,sas_points,surf_atoms,center_x,center_y,center_z,residue_ids,surf_atom_ids",
      "pocket1,1,12.5,0.71,40,20,5.0,0.0,0.0,A_1 A_1 A_1 A_2,1 2",
    ].join("\n");
    const dupRes = await findBindingPocket(asymmetricPdb, 3, jobDir, "A");

    expect(uniqueRes.status).toBe("success");
    expect(dupRes.status).toBe("success");
    expect(uniqueRes.pocketDistance).toBe(20);
    expect(dupRes.pocketDistance).toBe(uniqueRes.pocketDistance);
    expect(dupRes.pocketResidues).toEqual(uniqueRes.pocketResidues);
  });

  it("accumulates pocketCentroidDistance in PDB file order regardless of residueKeys order", async () => {
    const pdb = [
      formatCa(1, "ALA", "A", 1, 1.001),
      formatCa(2, "ALA", "A", 2, 3.000),
      formatCa(3, "ALA", "A", 3, 5.014),
      formatCa(4, "ALA", "A", 4, 0),
    ].join("\n");

    predictionsCsv = [
      "name,rank,score,probability,sas_points,surf_atoms,center_x,center_y,center_z,residue_ids,surf_atom_ids",
      "pocket1,1,12.5,0.71,40,20,3.0,0.0,0.0,A_1 A_2 A_3,1 2 3",
    ].join("\n");
    const forwardRes = await findBindingPocket(pdb, 4, jobDir, "A");

    pocketCache.clear();
    clearP2RankStructureCache();
    predictionsCsv = [
      "name,rank,score,probability,sas_points,surf_atoms,center_x,center_y,center_z,residue_ids,surf_atom_ids",
      "pocket1,1,12.5,0.71,40,20,3.0,0.0,0.0,A_3 A_2 A_1,1 2 3",
    ].join("\n");
    const reversedRes = await findBindingPocket(pdb, 4, jobDir, "A");

    expect(forwardRes.status).toBe("success");
    expect(reversedRes.status).toBe("success");
    expect(forwardRes.pocketDistance).toBe(3.01);
    expect(reversedRes.pocketDistance).toBe(forwardRes.pocketDistance);
  });

  it("avoids repeated O(N) scans of atoms across multiple preindexed pocketCentroidDistance calls", async () => {
    type GeometryAtom = { resSeq: number; resName: string; name: string; chain: string; x: number; y: number; z: number };
    type PocketCentroidDistanceFn = (
      residueKeys: string[],
      atoms: GeometryAtom[],
      mut: { x: number; y: number; z: number },
      preindexed?: ReadonlyMap<string, GeometryAtom[]>,
    ) => number | null;
    const geoPath = "./geometry.ts";
    const { pocketCentroidDistance } = (await import(geoPath)) as { pocketCentroidDistance: PocketCentroidDistanceFn };

    const rawAtoms: GeometryAtom[] = Array.from({ length: 200 }, (_, i) => ({
      resSeq: i + 1,
      resName: "ALA",
      name: "CA",
      chain: "A",
      x: (i + 1) * 1.5,
      y: 0,
      z: 0,
    }));
    const preindexed = new Map<string, GeometryAtom[]>();
    for (const atom of rawAtoms) {
      preindexed.set(`${atom.chain}_${atom.resSeq}`, [atom]);
    }

    let elementReads = 0;
    let iteratorCalls = 0;
    const proxyAtoms = new Proxy(rawAtoms, {
      get(target, prop, receiver) {
        if (prop === Symbol.iterator) {
          iteratorCalls++;
        } else if (typeof prop === "string" && /^\d+$/.test(prop)) {
          elementReads++;
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const mut = { x: 0, y: 0, z: 0 };
    const pockets = [
      ["A_1", "A_2"],
      ["A_50", "A_51"],
      ["A_100", "A_101"],
      ["A_150", "A_151"],
      ["A_199", "A_200"],
    ];

    let readsAfterFirstCall = 0;
    for (let i = 0; i < pockets.length; i++) {
      const actual = pocketCentroidDistance(pockets[i], proxyAtoms, mut, preindexed);
      const expected = pocketCentroidDistance(pockets[i], rawAtoms, mut);
      expect(Object.is(actual, expected)).toBe(true);
      if (i === 0) {
        readsAfterFirstCall = elementReads;
      }
    }

    expect(elementReads).toBeLessThanOrEqual(rawAtoms.length);
    expect(elementReads).toBe(readsAfterFirstCall);
    expect(iteratorCalls).toBeLessThanOrEqual(1);
  });

  it("keeps preindexed pocketCentroidDistance bit-exact in PDB file order for reversed keys and falls back on in-place mutation", async () => {
    type GeometryAtom = { resSeq: number; resName: string; name: string; chain: string; x: number; y: number; z: number };
    type PocketCentroidDistanceFn = (
      residueKeys: string[],
      atoms: GeometryAtom[],
      mut: { x: number; y: number; z: number },
      preindexed?: ReadonlyMap<string, GeometryAtom[]>,
    ) => number | null;
    const geoPath = "./geometry.ts";
    const { pocketCentroidDistance } = (await import(geoPath)) as { pocketCentroidDistance: PocketCentroidDistanceFn };

    const atoms: GeometryAtom[] = [
      { resSeq: 1, resName: "ALA", name: "CA", chain: "A", x: 1.001, y: 0, z: 0 },
      { resSeq: 2, resName: "ALA", name: "CA", chain: "A", x: 3.0, y: 0, z: 0 },
      { resSeq: 3, resName: "ALA", name: "CA", chain: "A", x: 5.014, y: 0, z: 0 },
    ];
    const preindexed = new Map<string, GeometryAtom[]>([
      ["A_1", [atoms[0]]],
      ["A_2", [atoms[1]]],
      ["A_3", [atoms[2]]],
    ]);
    const mut = { x: 0, y: 0, z: 0 };

    const reversedPreindexed = pocketCentroidDistance(["A_3", "A_2", "A_1"], atoms, mut, preindexed);
    const reversedUnindexed = pocketCentroidDistance(["A_3", "A_2", "A_1"], atoms, mut);
    expect(reversedPreindexed).toBe(3.01);
    expect(Object.is(reversedPreindexed, reversedUnindexed)).toBe(true);

    const dupPreindexed = pocketCentroidDistance(["A_3", "A_1", "A_3", "A_2"], atoms, mut, preindexed);
    expect(Object.is(dupPreindexed, reversedUnindexed)).toBe(true);

    const appendedAtom: GeometryAtom = { resSeq: 4, resName: "ALA", name: "CA", chain: "A", x: 9.0, y: 0, z: 0 };
    atoms.push(appendedAtom);
    preindexed.set("A_4", [appendedAtom]);

    const mutatedPreindexed = pocketCentroidDistance(["A_4", "A_1"], atoms, mut, preindexed);
    const mutatedUnindexed = pocketCentroidDistance(["A_4", "A_1"], atoms, mut);
    expect(mutatedPreindexed).toBe(5);
    expect(Object.is(mutatedPreindexed, mutatedUnindexed)).toBe(true);
  });
});
