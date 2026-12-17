import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { readStored, resolveStructureCacheDir, writeStored } from "./disk-cache.ts";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "structure-cache-"));
  process.env.STRUCTURE_CACHE_DIR = dir;
});

afterEach(() => {
  delete process.env.STRUCTURE_CACHE_DIR;
  delete process.env.STRUCTURE_CACHE_MAX_MB;
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

const files = () => fs.readdirSync(dir).sort();

describe("structure disk cache", () => {
  it("stores the text gzip-compressed and reads it back with its version", async () => {
    await writeStored("rcsb_1ABC", "etag1", "pdb", "ATOM  payload");

    expect(files()).toHaveLength(1);
    expect(files()[0]).toMatch(/^rcsb_1ABC~etag1~.*\.pdb\.gz$/);
    expect(gunzipSync(fs.readFileSync(path.join(dir, files()[0]))).toString("utf8")).toBe("ATOM  payload");
    expect(await readStored("rcsb_1ABC", "pdb")).toEqual({ text: "ATOM  payload", version: "etag1" });
  });

  it("keeps one entry per slot, the newest version", async () => {
    await writeStored("alphafold_P1", "v4", "pdb", "old");
    await writeStored("alphafold_P1", "v6", "pdb", "new");

    expect(files()).toHaveLength(1);
    expect(await readStored("alphafold_P1", "pdb")).toEqual({ text: "new", version: "v6" });
  });

  it("does not confuse slots that share a prefix", async () => {
    await writeStored("alphafold_P1", "v6", "pdb", "one");
    await writeStored("alphafold_P12", "v6", "pdb", "twelve");

    expect((await readStored("alphafold_P1", "pdb"))?.text).toBe("one");
    expect((await readStored("alphafold_P12", "pdb"))?.text).toBe("twelve");
  });

  it.each([
    ["truncated", (bytes: Buffer) => bytes.subarray(0, bytes.length - 6)],
    ["not gzip", () => Buffer.from("garbage")],
    ["valid gzip of other text", () => gzipSync("ATOM  swapped")],
  ])("discards a %s file instead of serving it", async (_label, damage) => {
    await writeStored("rcsb_1ABC", "v", "pdb", "ATOM  payload");
    const file = path.join(dir, files()[0]);
    fs.writeFileSync(file, damage(fs.readFileSync(file)));

    expect(await readStored("rcsb_1ABC", "pdb")).toBeNull();
    expect(files()).toHaveLength(0);
  });

  it("discards an entry older than 30 days, so a new upstream release is picked up", async () => {
    await writeStored("alphafold_P1", "v4", "pdb", "old");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 31 * 24 * 60 * 60 * 1000);

    expect(await readStored("alphafold_P1", "pdb")).toBeNull();
    expect(files()).toHaveLength(0);
  });

  it("evicts the least recently used entries beyond the byte cap", async () => {
    // Random-looking text so gzip cannot shrink it far: each entry is well over a third of the cap.
    const bulk = (seed: number) => Array.from({ length: 6000 }, (_, i) => ((i * 7919 + seed) % 1000).toString(36) + Math.random().toString(36).slice(2, 8)).join("");
    process.env.STRUCTURE_CACHE_MAX_MB = "0.08";
    const age = (slot: string, seconds: number) => {
      const name = files().find(f => f.startsWith(`${slot}~`))!;
      const when = new Date(Date.now() - seconds * 1000);
      fs.utimesSync(path.join(dir, name), when, when);
    };

    await writeStored("a", "v", "pdb", bulk(1));
    age("a", 300);
    await writeStored("b", "v", "pdb", bulk(2));
    age("b", 200);
    expect(await readStored("a", "pdb")).not.toBeNull(); // a read makes `a` the most recently used
    await writeStored("c", "v", "pdb", bulk(3));

    expect(files().map(f => f.split("~")[0])).toEqual(["a", "c"]);
  });

  it("never deletes a file it did not write, even when the directory is shared", async () => {
    fs.writeFileSync(path.join(dir, "audit.jsonl"), "x".repeat(4096));
    process.env.STRUCTURE_CACHE_MAX_MB = "0.0001";
    await writeStored("a", "v", "pdb", "payload");

    expect(files()).toContain("audit.jsonl");
  });

  it("ignores a slot that could leave the cache directory", async () => {
    await writeStored("../escape", "v", "pdb", "x");

    expect(files()).toHaveLength(0);
    expect(await readStored("../escape", "pdb")).toBeNull();
  });

  it("is off under test unless a directory is named, and lives under logs/ otherwise", () => {
    delete process.env.STRUCTURE_CACHE_DIR;
    expect(resolveStructureCacheDir()).toBeNull();

    vi.stubEnv("NODE_ENV", "production");
    expect(resolveStructureCacheDir()).toBe(path.join(process.cwd(), "logs", "structure_cache"));
    vi.unstubAllEnvs();
  });
});
