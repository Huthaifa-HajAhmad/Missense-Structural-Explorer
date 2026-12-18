/**
 * A small on-disk cache that survives a container restart: one gzip file per entry, written with a
 * temporary file and a rename, checked against its SHA-256 on every read, and held under a byte cap by
 * deleting the least recently used files.
 *
 * The file name carries everything about the entry, so there is no index file that could disagree with
 * the data: `<slot>~<version>~<saved at>~<sha256 of the text>.<pdb|json>.gz`.
 *
 * Every failure is a cache miss: the caller then fetches or computes the value again.
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";

type Extension = "pdb" | "json";

export interface StoredEntry {
  text: string;
  version: string;
}

const DEFAULT_MAX_MB = 512;
/** Older entries are fetched or computed again, so a new upstream release is picked up. */
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const SLOT = /^[A-Za-z0-9_-]+$/;
/** The files this module writes. Eviction never touches anything else that shares the directory. */
const OWN_FILE = /^\.tmp-|^[A-Za-z0-9_-]+~.*\.(pdb|json)\.gz$/;
const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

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
const discard = (file: string) => fs.promises.rm(file, { force: true }).catch(() => {});

/** The stored files of one slot, newest first. */
async function entriesOf(dir: string, slot: string, extension: Extension) {
  const names = await fs.promises.readdir(dir).catch(() => [] as string[]);
  return names
    .filter(name => name.startsWith(`${slot}~`) && name.endsWith(`.${extension}.gz`))
    .map(name => {
      const [, version, savedAt, rest] = name.split("~");
      return { file: path.join(dir, name), version, savedAt: parseInt(savedAt, 36), digest: rest?.split(".")[0] };
    })
    .sort((a, b) => b.savedAt - a.savedAt);
}

export async function readStored(slot: string, extension: Extension): Promise<StoredEntry | null> {
  const dir = resolveStructureCacheDir();
  if (!dir || !SLOT.test(slot)) return null;
  const [entry] = await entriesOf(dir, slot, extension);
  if (!entry) return null;
  if (Date.now() - entry.savedAt > MAX_AGE_MS) {
    await discard(entry.file);
    return null;
  }
  const data = await fs.promises.readFile(entry.file).then(bytes => gunzipAsync(bytes)).catch(() => null);
  if (!data || sha256(data) !== entry.digest) {
    console.warn(`[Structure Cache] Discarding a damaged entry: ${path.basename(entry.file)}`);
    await discard(entry.file);
    return null;
  }
  const now = new Date();
  await fs.promises.utimes(entry.file, now, now).catch(() => {});
  return { text: data.toString("utf8"), version: entry.version };
}

/** Delete the least recently used files until the directory fits the byte cap. */
async function prune(dir: string): Promise<void> {
  const names = (await fs.promises.readdir(dir)).filter(name => OWN_FILE.test(name));
  const stats = await Promise.all(names.map(async name => {
    const file = path.join(dir, name);
    const stat = await fs.promises.stat(file).catch(() => null);
    return stat ? { file, size: stat.size, usedAt: stat.mtimeMs } : null;
  }));
  const files = stats.filter(f => f !== null).sort((a, b) => a.usedAt - b.usedAt);
  let total = files.reduce((sum, f) => sum + f.size, 0);
  for (const f of files) {
    if (total <= maxBytes()) return;
    await discard(f.file);
    total -= f.size;
  }
}

async function replaceEntry(dir: string, slot: string, version: string, extension: Extension, text: string): Promise<void> {
  const older = await entriesOf(dir, slot, extension);
  const name = `${slot}~${version.replace(/[^A-Za-z0-9._-]/g, "")}~${Date.now().toString(36)}~${sha256(text)}.${extension}.gz`;
  const target = path.join(dir, name);
  const temporary = path.join(dir, `.tmp-${randomUUID()}`);
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(temporary, await gzipAsync(text));
  await fs.promises.rename(temporary, target);
  await Promise.all(older.filter(entry => entry.file !== target).map(entry => discard(entry.file)));
  await prune(dir);
}

/** Store `text` as the only entry of `slot`. */
export async function writeStored(slot: string, version: string, extension: Extension, text: string): Promise<void> {
  const dir = resolveStructureCacheDir();
  if (!dir || !SLOT.test(slot)) return;
  await replaceEntry(dir, slot, version, extension, text).catch((err: Error) => {
    console.warn(`[Structure Cache] Could not store ${slot}: ${err.message}`);
  });
}
