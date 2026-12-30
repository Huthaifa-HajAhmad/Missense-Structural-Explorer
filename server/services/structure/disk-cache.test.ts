import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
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
  vi.restoreAllMocks();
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

  it("performs zero readdir or stat calls on warm reads and under-cap writes", async () => {
    await writeStored("seed", "v0", "pdb", "ATOM  seed");
    const readdirSpy = vi.spyOn(fs.promises, "readdir");
    const statSpy = vi.spyOn(fs.promises, "stat");

    const writes: Array<[string, string, string]> = [
      ...Array.from({ length: 10 }, (_, i): [string, string, string] => [`slot_${i}`, "v1", `ATOM  ${i}`]),
      ["slot_0", "v2", "ATOM  0-updated"],
      ["slot_1", "v2", "ATOM  1-updated"],
    ];
    for (const [slot, version, text] of writes) {
      await writeStored(slot, version, "pdb", text);
    }

    const expected = new Map<string, { text: string; version: string }>(
      writes.map(([slot, version, text]) => [slot, { text, version }]),
    );
    for (let i = 0; i < 8; i++) {
      expect(await readStored(`slot_${i}`, "pdb")).toEqual(expected.get(`slot_${i}`));
    }

    expect(readdirSpy).toHaveBeenCalledTimes(0);
    expect(statSpy).toHaveBeenCalledTimes(0);

    // Sync dirMtimeMs once after local writes, then verify steady-state misses only stat(dir) without readdir.
    expect(await readStored("miss_0", "pdb")).toBeNull();
    readdirSpy.mockClear();
    statSpy.mockClear();

    for (let i = 1; i < 4; i++) {
      expect(await readStored(`miss_${i}`, "pdb")).toBeNull();
    }

    expect(readdirSpy).toHaveBeenCalledTimes(0);
    expect(statSpy).toHaveBeenCalledTimes(3);
  });

  it("rescans once on ENOENT when an entry is replaced externally without clearing caches", async () => {
    await writeStored("p2rank_slot", "p2rank_2.6-alpha", "json", JSON.stringify({ pockets: [], volumesById: {} }));
    const warnSpy = vi.spyOn(console, "warn");
    const readdirSpy = vi.spyOn(fs.promises, "readdir");

    fs.rmSync(path.join(dir, files()[0]));
    const externalPayload = JSON.stringify({ pockets: [{ rank: 1 }], volumesById: { 1: 420 } });
    const digest = createHash("sha256").update(externalPayload).digest("hex");
    const externalName = `p2rank_slot~p2rank_2.6-alpha~${(Date.now() + 1000).toString(36)}~${digest}.json.gz`;
    fs.writeFileSync(path.join(dir, externalName), gzipSync(externalPayload));

    const recovered = await readStored("p2rank_slot", "json");
    expect(recovered).toEqual({ text: externalPayload, version: "p2rank_2.6-alpha" });
    expect(warnSpy.mock.calls.flat().join(" ")).not.toMatch(/Discarding a damaged entry/);
    expect(readdirSpy).toHaveBeenCalledTimes(1);

    const replacement = JSON.stringify({ pockets: [], volumesById: {} });
    await writeStored("p2rank_slot", "p2rank_2.7", "json", replacement);
    expect(await readStored("p2rank_slot", "json")).toEqual({ text: replacement, version: "p2rank_2.7" });
    expect(files()).toHaveLength(1);
    expect(readdirSpy).toHaveBeenCalledTimes(1);
  });

  it("serializes concurrent writes to the same slot without leaving duplicate or temp files", async () => {
    await Promise.all([
      writeStored("same_slot", "v1", "pdb", "ATOM  first"),
      writeStored("same_slot", "v2", "pdb", "ATOM  second"),
    ]);

    expect(files()).toHaveLength(1);
    expect(files()[0]).toMatch(/^same_slot~v[12]~.*\.pdb\.gz$/);
    const onDisk = gunzipSync(fs.readFileSync(path.join(dir, files()[0]))).toString("utf8");
    expect((await readStored("same_slot", "pdb"))?.text).toBe(onDisk);
  });

  it("breaks same-ms LRU ties with monotonic sequence and honors external utimes advances", async () => {
    const deterministicBulk = (seed: number) =>
      Array.from({ length: 1000 }, (_, i) => createHash("sha256").update(`${seed}:${i}`).digest("hex")).join("");
    process.env.STRUCTURE_CACHE_MAX_MB = "0.08";

    const fixedNow = 1_700_000_000_000;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(fixedNow);
    vi.spyOn(Date, "now").mockReturnValue(fixedNow);

    await writeStored("a", "v", "pdb", deterministicBulk(1));
    await writeStored("b", "v", "pdb", deterministicBulk(2));
    expect(await readStored("a", "pdb")).not.toBeNull();

    const statSpy = vi.spyOn(fs.promises, "stat");
    await writeStored("c", "v", "pdb", deterministicBulk(3));
    expect(files().map((f) => f.split("~")[0])).toEqual(["a", "c"]);
    expect(statSpy).toHaveBeenCalledTimes(1);

    const aFile = path.join(dir, files().find((f) => f.startsWith("a~"))!);
    const future = new Date(fixedNow + 5_000);
    fs.utimesSync(aFile, future, future);
    statSpy.mockClear();

    await writeStored("d", "v", "pdb", deterministicBulk(4));
    expect(files().map((f) => f.split("~")[0])).toEqual(["a", "d"]);
    expect(statSpy).toHaveBeenCalledTimes(2);
  });

  it("does not poison activeIndex on non-ENOENT readdir errors and recovers on the next call", async () => {
    const payload = "ATOM  recovered";
    const digest = createHash("sha256").update(payload).digest("hex");
    const fileName = `recover_slot~v1~${Date.now().toString(36)}~${digest}.pdb.gz`;
    fs.writeFileSync(path.join(dir, fileName), gzipSync(payload));

    const realReaddir = fs.promises.readdir.bind(fs.promises);
    const readdirSpy = vi.spyOn(fs.promises, "readdir").mockImplementationOnce(async () => {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    }).mockImplementation((...args) => realReaddir(...args));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await readStored("recover_slot", "pdb")).toBeNull();
    expect(await readStored("recover_slot", "pdb")).toEqual({ text: payload, version: "v1" });
    expect(readdirSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects index build on transient EIO during writeStored without poisoning activeIndex", async () => {
    const payload = "ATOM  existing";
    const digest = createHash("sha256").update(payload).digest("hex");
    const fileName = `existing_slot~v1~${Date.now().toString(36)}~${digest}.pdb.gz`;
    fs.writeFileSync(path.join(dir, fileName), gzipSync(payload));

    const realReaddir = fs.promises.readdir.bind(fs.promises);
    const readdirSpy = vi.spyOn(fs.promises, "readdir").mockImplementationOnce(async () => {
      throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    }).mockImplementation((...args) => realReaddir(...args));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await writeStored("new_slot", "v1", "pdb", "ATOM  new");
    expect(warnSpy.mock.calls.flat().join(" ")).toMatch(/Could not store new_slot.*EIO/);
    expect(files()).toEqual([fileName]);

    expect(await readStored("existing_slot", "pdb")).toEqual({ text: payload, version: "v1" });
    expect(readdirSpy).toHaveBeenCalledTimes(2);
  });

  it("rescans on a byKey miss when the cache directory mtime changes externally", async () => {
    expect(await readStored("external_slot", "pdb")).toBeNull();

    const readdirSpy = vi.spyOn(fs.promises, "readdir");
    expect(await readStored("still_missing", "pdb")).toBeNull();
    expect(readdirSpy).toHaveBeenCalledTimes(0);

    const beforeMtime = fs.statSync(dir).mtimeMs;
    const payload = "ATOM  external";
    const digest = createHash("sha256").update(payload).digest("hex");
    const externalName = `external_slot~v3~${Date.now().toString(36)}~${digest}.pdb.gz`;
    fs.writeFileSync(path.join(dir, externalName), gzipSync(payload));
    if (fs.statSync(dir).mtimeMs === beforeMtime) {
      const bumped = new Date(beforeMtime + 1000);
      fs.utimesSync(dir, bumped, bumped);
    }

    expect(await readStored("external_slot", "pdb")).toEqual({ text: payload, version: "v3" });
    expect(readdirSpy).toHaveBeenCalledTimes(1);

    expect(await readStored("another_miss", "pdb")).toBeNull();
    expect(readdirSpy).toHaveBeenCalledTimes(1);
  });

  it("keeps victim bytes accounted for in prune when rm fails with a non-ENOENT error", async () => {
    const deterministicBulk = (seed: number) =>
      Array.from({ length: 1000 }, (_, i) => createHash("sha256").update(`${seed}:${i}`).digest("hex")).join("");
    process.env.STRUCTURE_CACHE_MAX_MB = "0.08";

    const fixedNow = 1_700_000_000_000;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(fixedNow);

    await writeStored("a", "v", "pdb", deterministicBulk(1));
    await writeStored("b", "v", "pdb", deterministicBulk(2));

    const aFile = path.join(dir, files().find((f) => f.startsWith("a~"))!);
    const realRm = fs.promises.rm.bind(fs.promises);
    const rmSpy = vi.spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
      if (String(target) === aFile) {
        throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
      }
      return realRm(target, options);
    });

    await writeStored("c", "v", "pdb", deterministicBulk(3));
    expect(files().map((f) => f.split("~")[0])).toEqual(["a", "c"]);

    rmSpy.mockRestore();
    await writeStored("d", "v", "pdb", deterministicBulk(4));
    expect(files().map((f) => f.split("~")[0])).toEqual(["c", "d"]);
  });

  it("subtracts victim bytes in prune when rm reports ENOENT", async () => {
    const deterministicBulk = (seed: number) =>
      Array.from({ length: 1000 }, (_, i) => createHash("sha256").update(`${seed}:${i}`).digest("hex")).join("");
    process.env.STRUCTURE_CACHE_MAX_MB = "0.08";

    const fixedNow = 1_700_000_000_000;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(fixedNow);

    await writeStored("x", "v", "pdb", deterministicBulk(1));
    await writeStored("y", "v", "pdb", deterministicBulk(2));

    const xFile = path.join(dir, files().find((f) => f.startsWith("x~"))!);
    const realRm = fs.promises.rm.bind(fs.promises);
    const rmSpy = vi.spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
      if (String(target) === xFile) {
        throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
      }
      return realRm(target, options);
    });

    await writeStored("z", "v", "pdb", deterministicBulk(3));
    expect(rmSpy).toHaveBeenCalledTimes(1);
    expect(String(rmSpy.mock.calls[0]?.[0])).toBe(xFile);
    expect(await readStored("y", "pdb")).not.toBeNull();
  });

  it("leaves fresh foreign .tmp- files untouched while removing stale ones older than 5 minutes", async () => {
    const now = Date.now();
    const freshTmp = path.join(dir, ".tmp-fresh-sibling");
    const staleTmp = path.join(dir, ".tmp-stale-orphan");
    fs.writeFileSync(freshTmp, "in-flight");
    fs.writeFileSync(staleTmp, "abandoned");

    const freshTime = new Date(now - 60_000);
    const staleTime = new Date(now - 6 * 60_000);
    fs.utimesSync(freshTmp, freshTime, freshTime);
    fs.utimesSync(staleTmp, staleTime, staleTime);

    expect(await readStored("trigger_scan", "pdb")).toBeNull();

    expect(files()).toContain(".tmp-fresh-sibling");
    expect(files()).not.toContain(".tmp-stale-orphan");
  });

  it("treats ENOENT on a missing cache directory as empty without warning and detects later external creation", async () => {
    const missingDir = path.join(dir, "not-created-yet");
    process.env.STRUCTURE_CACHE_DIR = missingDir;
    const warnSpy = vi.spyOn(console, "warn");

    expect(await readStored("late_slot", "pdb")).toBeNull();
    expect(warnSpy).toHaveBeenCalledTimes(0);

    fs.mkdirSync(missingDir, { recursive: true });
    const payload = "ATOM  created-externally";
    const digest = createHash("sha256").update(payload).digest("hex");
    const fileName = `late_slot~v1~${Date.now().toString(36)}~${digest}.pdb.gz`;
    fs.writeFileSync(path.join(missingDir, fileName), gzipSync(payload));

    expect(await readStored("late_slot", "pdb")).toEqual({ text: payload, version: "v1" });
    expect(warnSpy).toHaveBeenCalledTimes(0);
  });
});
