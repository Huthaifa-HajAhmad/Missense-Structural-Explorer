import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { clearP2RankStructureCache, findBindingPocket, pocketCache, readPocketDescriptorVolume } from "./runner";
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
