/**
 * A small on-disk cache that survives a container restart: one gzip file per entry, written with a
 * temporary file and a rename, checked against its SHA-256 on every read, and held under a byte cap by
 * deleting the least recently used files.
 *
 * The file name carries everything about the entry, so there is no index file that could disagree with
 * the data: `<slot>~<version>~<saved at>~<sha256 of the text>.<pdb|json>.gz`. An in-memory directory
 * index avoids repeated `readdir`/`stat` scans on warm paths and rebuilds automatically when the cache
 * directory changes, `defaultCacheRegistry.clearAll()` runs, or an indexed file vanishes externally.
 *
 * Every failure is a cache miss: the caller then fetches or computes the value again.
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { defaultCacheRegistry } from "../infra/cache.ts";

type Extension = "pdb" | "json";

export interface StoredEntry {
  text: string;
  version: string;
}

interface ParsedEntry {
  key: string;
  file: string;
  version: string;
  savedAt: number;
  digest: string;
}

interface IndexedEntry extends ParsedEntry {
  size: number;
  usedAt: number;
  seq: number;
}

interface DirIndex {
  byKey: Map<string, IndexedEntry>;
  totalBytes: number;
  dirMtimeMs: number | null;
}

interface ActiveIndex {
  dir: string;
  ready: Promise<DirIndex>;
  value?: DirIndex;
}

const DEFAULT_MAX_MB = 512;
/** Older entries are fetched or computed again, so a new upstream release is picked up. */
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const STALE_TEMP_AGE_MS = 5 * 60_000;
const EXTERNAL_MTIME_SLACK_MS = 50;
const SLOT = /^[A-Za-z0-9_-]+$/;
/** The files this module writes. Eviction never touches anything else that shares the directory. */
const OWN_FILE = /^\.tmp-|^[A-Za-z0-9_-]+~.*\.(pdb|json)\.gz$/;
const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

let accessSeq = 0;
let activeIndex: ActiveIndex | null = null;
const writeChains = new Map<string, Promise<void>>();
const inFlightTemps = new Set<string>();

defaultCacheRegistry.onClear(() => {
  activeIndex = null;
});

/** `logs/` is a mounted volume in production. Tests stay off the real directory unless they name one. */
export function resolveStructureCacheDir(): string | null {
  const raw = process.env.STRUCTURE_CACHE_DIR?.trim();
  if (raw) return path.resolve(raw);
  return process.env.NODE_ENV === "test" ? null : path.join(process.cwd(), "logs", "structure_cache");
}

function maxBytes(): number {
  const configured = Number(process.env.STRUCTURE_CACHE_MAX_MB);
  return (configured > 0 ? configured : DEFAULT_MAX_MB) * 1024 * 1024;
}

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const isEnoent = (err: unknown): boolean =>
  (err as NodeJS.ErrnoException | null | undefined)?.code === "ENOENT";

async function removeFile(file: string): Promise<boolean> {
  try {
    await fs.promises.rm(file, { force: true, maxRetries: 3, retryDelay: 20 });
    return true;
  } catch (err: unknown) {
    return isEnoent(err);
  }
}

const discard = (file: string) => removeFile(file).then(() => {});

async function statDirMtime(dir: string): Promise<number | null> {
  try {
    const stat = await fs.promises.stat(dir);
    return stat.mtimeMs;
  } catch (err: unknown) {
    if (isEnoent(err)) return null;
    throw err;
  }
}

const compareLru = (a: IndexedEntry, b: IndexedEntry) =>
  (a.usedAt - b.usedAt) || (a.seq - b.seq);

const entryKey = (slot: string, extension: Extension) => `${slot}.${extension}`;

function parseEntryName(dir: string, name: string): ParsedEntry | null {
  let extension: Extension;
  if (name.endsWith(".pdb.gz")) extension = "pdb";
  else if (name.endsWith(".json.gz")) extension = "json";
  else return null;

  const stem = name.slice(0, -`.${extension}.gz`.length);
  const parts = stem.split("~");
  if (parts.length !== 4) return null;
  const [slot, version, savedAtRaw, digest] = parts;
  if (!SLOT.test(slot) || !digest) return null;
  const savedAt = parseInt(savedAtRaw, 36);
  if (!Number.isFinite(savedAt)) return null;
  return {
    key: entryKey(slot, extension),
    file: path.join(dir, name),
    version,
    savedAt,
    digest,
  };
}

function deleteEntry(index: DirIndex, key: string, entry: IndexedEntry): void {
  if (index.byKey.get(key) !== entry) return;
  index.byKey.delete(key);
  index.totalBytes = Math.max(0, index.totalBytes - entry.size);
}

async function buildIndex(dir: string): Promise<DirIndex> {
  const dirMtimeMs = await statDirMtime(dir);
  if (dirMtimeMs === null) {
    return { byKey: new Map(), totalBytes: 0, dirMtimeMs: null };
  }

  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch (err: unknown) {
    if (isEnoent(err)) {
      return { byKey: new Map(), totalBytes: 0, dirMtimeMs: null };
    }
    throw err;
  }

  const buckets = new Map<string, ParsedEntry[]>();
  const discards: Promise<void>[] = [];

  for (const name of names) {
    if (!OWN_FILE.test(name)) continue;
    if (name.startsWith(".tmp-")) {
      const file = path.join(dir, name);
      if (!inFlightTemps.has(file)) {
        discards.push(
          fs.promises
            .stat(file)
            .then((stat) => (stat.mtimeMs < Date.now() - STALE_TEMP_AGE_MS ? discard(file) : undefined))
            .catch(() => {}),
        );
      }
      continue;
    }
    const parsed = parseEntryName(dir, name);
    if (!parsed) continue;
    let list = buckets.get(parsed.key);
    if (!list) {
      list = [];
      buckets.set(parsed.key, list);
    }
    list.push(parsed);
  }

  const survivors: IndexedEntry[] = [];
  for (const bucket of buckets.values()) {
    bucket.sort((a, b) => (b.savedAt - a.savedAt) || (a.file < b.file ? 1 : a.file > b.file ? -1 : 0));
    let winner: IndexedEntry | null = null;
    for (const candidate of bucket) {
      if (winner) {
        discards.push(discard(candidate.file));
        continue;
      }
      const stat = await fs.promises.stat(candidate.file).catch(() => null);
      if (!stat) continue;
      winner = { ...candidate, size: stat.size, usedAt: stat.mtimeMs, seq: 0 };
      survivors.push(winner);
    }
  }

  if (discards.length > 0) await Promise.all(discards);

  survivors.sort(
    (a, b) =>
      (a.usedAt - b.usedAt) ||
      (a.savedAt - b.savedAt) ||
      (a.file < b.file ? -1 : a.file > b.file ? 1 : 0),
  );
  const byKey = new Map<string, IndexedEntry>();
  let totalBytes = 0;
  for (const entry of survivors) {
    entry.seq = ++accessSeq;
    byKey.set(entry.key, entry);
    totalBytes += entry.size;
  }
  return { byKey, totalBytes, dirMtimeMs };
}

function startIndex(dir: string): ActiveIndex {
  const state: ActiveIndex = {
    dir,
    ready: buildIndex(dir).then(
      (index) => {
        state.value = index;
        return index;
      },
      (err: unknown) => {
        if (activeIndex === state) activeIndex = null;
        throw err;
      },
    ),
  };
  activeIndex = state;
  return state;
}

function ensureIndexState(dir: string): ActiveIndex {
  if (!activeIndex || activeIndex.dir !== dir) {
    return startIndex(dir);
  }
  return activeIndex;
}

function ensureIndex(dir: string): Promise<DirIndex> {
  return ensureIndexState(dir).ready;
}

function rescanIndex(dir: string, staleIndex: DirIndex): Promise<DirIndex> {
  if (activeIndex && activeIndex.dir === dir && activeIndex.value !== staleIndex) {
    return activeIndex.ready;
  }
  return startIndex(dir).ready;
}

export async function readStored(slot: string, extension: Extension): Promise<StoredEntry | null> {
  const dir = resolveStructureCacheDir();
  if (!dir || !SLOT.test(slot)) return null;
  const key = entryKey(slot, extension);

  for (let attempt = 0; attempt < 2; attempt++) {
    let index: DirIndex;
    try {
      index = await ensureIndex(dir);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[Structure Cache] Could not read ${slot}: ${message}`);
      return null;
    }
    const entry = index.byKey.get(key);
    if (!entry) {
      if (attempt === 0) {
        try {
          const currentDirMtimeMs = await statDirMtime(dir);
          if (currentDirMtimeMs !== index.dirMtimeMs) {
            await rescanIndex(dir, index);
            continue;
          }
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          console.warn(`[Structure Cache] Could not read ${slot}: ${message}`);
          return null;
        }
      }
      return null;
    }

    if (Date.now() - entry.savedAt > MAX_AGE_MS) {
      deleteEntry(index, key, entry);
      await discard(entry.file);
      return null;
    }

    let rawBytes: Buffer | null = null;
    try {
      rawBytes = await fs.promises.readFile(entry.file);
    } catch (err: unknown) {
      if (isEnoent(err)) {
        if (attempt === 0) {
          if (index.byKey.get(key) === entry) {
            try {
              await rescanIndex(dir, index);
            } catch (rescanErr: unknown) {
              const message = rescanErr instanceof Error ? rescanErr.message : String(rescanErr);
              console.warn(`[Structure Cache] Could not read ${slot}: ${message}`);
              return null;
            }
          }
          continue;
        }
        deleteEntry(index, key, entry);
        return null;
      }
    }

    const data = rawBytes ? await gunzipAsync(rawBytes).catch(() => null) : null;
    if (!data || sha256(data) !== entry.digest) {
      console.warn(`[Structure Cache] Discarding a damaged entry: ${path.basename(entry.file)}`);
      deleteEntry(index, key, entry);
      await discard(entry.file);
      return null;
    }

    const nowMs = Date.now();
    entry.usedAt = nowMs;
    entry.seq = ++accessSeq;
    const now = new Date(nowMs);
    await fs.promises.utimes(entry.file, now, now).catch(() => {});
    return { text: data.toString("utf8"), version: entry.version };
  }

  return null;
}

/** Delete the least recently used files until the directory fits the byte cap. */
async function prune(index: DirIndex): Promise<void> {
  const limit = maxBytes();
  if (index.totalBytes <= limit) return;

  const candidates = [...index.byKey.values()].sort(compareLru);
  const restatted = new Set<IndexedEntry>();
  let i = 0;

  while (index.totalBytes > limit && i < candidates.length) {
    const victim = candidates[i];
    if (index.byKey.get(victim.key) !== victim) {
      i++;
      continue;
    }

    if (!restatted.has(victim)) {
      restatted.add(victim);
      const seenSeq = victim.seq;
      let stat: fs.Stats;
      try {
        stat = await fs.promises.stat(victim.file);
      } catch (err: unknown) {
        if (isEnoent(err)) {
          deleteEntry(index, victim.key, victim);
        }
        i++;
        continue;
      }
      if (index.byKey.get(victim.key) !== victim) {
        i++;
        continue;
      }
      const externalAdvance = stat.mtimeMs > victim.usedAt + EXTERNAL_MTIME_SLACK_MS;
      if (externalAdvance || victim.seq !== seenSeq) {
        if (externalAdvance) victim.usedAt = stat.mtimeMs;
        candidates.splice(i, 1);
        let insertAt = i;
        while (insertAt < candidates.length && compareLru(candidates[insertAt], victim) <= 0) {
          insertAt++;
        }
        candidates.splice(insertAt, 0, victim);
        continue;
      }
    }

    i++;
    if (await removeFile(victim.file)) {
      deleteEntry(index, victim.key, victim);
    }
  }
}

async function withWriteLock(lockKey: string, task: () => Promise<void>): Promise<void> {
  const previous = writeChains.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => gate);
  writeChains.set(lockKey, chained);
  await previous;
  try {
    await task();
  } finally {
    release();
    if (writeChains.get(lockKey) === chained) {
      writeChains.delete(lockKey);
    }
  }
}

async function replaceEntry(dir: string, slot: string, version: string, extension: Extension, text: string): Promise<void> {
  const key = entryKey(slot, extension);
  const state = ensureIndexState(dir);
  const initialIndex = await state.ready;
  const initialPrev = initialIndex.byKey.get(key);

  const compressed = await gzipAsync(text);
  const savedAt = Date.now();
  const safeVersion = version.replace(/[^A-Za-z0-9._-]/g, "");
  const digest = sha256(text);
  const name = `${slot}~${safeVersion}~${savedAt.toString(36)}~${digest}.${extension}.gz`;
  const target = path.join(dir, name);
  const temporary = path.join(dir, `.tmp-${randomUUID()}`);

  await fs.promises.mkdir(dir, { recursive: true });
  inFlightTemps.add(temporary);
  let usedAt = savedAt;
  try {
    await fs.promises.writeFile(temporary, compressed);
    usedAt = Date.now();
    const usedDate = new Date(usedAt);
    await fs.promises.utimes(temporary, usedDate, usedDate).catch(() => {});
    await fs.promises.rename(temporary, target);
  } catch (err) {
    await discard(temporary);
    throw err;
  } finally {
    inFlightTemps.delete(temporary);
  }

  const index = activeIndex === state ? initialIndex : await ensureIndex(dir);
  const prev = index.byKey.get(key);
  if (prev) index.totalBytes = Math.max(0, index.totalBytes - prev.size);
  const nextEntry: IndexedEntry = {
    key,
    file: target,
    version: safeVersion,
    savedAt,
    digest,
    size: compressed.byteLength,
    usedAt,
    seq: ++accessSeq,
  };
  index.byKey.set(key, nextEntry);
  index.totalBytes += nextEntry.size;

  if (prev && prev.file !== target) await discard(prev.file);
  if (initialPrev && initialPrev.file !== target && initialPrev.file !== prev?.file) {
    await discard(initialPrev.file);
  }
  await prune(index);
}

/** Store `text` as the only entry of `slot`. */
export async function writeStored(slot: string, version: string, extension: Extension, text: string): Promise<void> {
  const dir = resolveStructureCacheDir();
  if (!dir || !SLOT.test(slot)) return;
  const lockKey = `${dir}\u0000${entryKey(slot, extension)}`;
  await withWriteLock(lockKey, () => replaceEntry(dir, slot, version, extension, text)).catch((err: Error) => {
    console.warn(`[Structure Cache] Could not store ${slot}: ${err.message}`);
  });
}
