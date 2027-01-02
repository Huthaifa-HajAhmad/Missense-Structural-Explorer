/**
 * tool-bundles.ts — the team's FoldX bundle, as the admin uploaded it (plan decision 6, WP-F2).
 *
 * FoldX is licensed software. The owner's position (decision 6) is research use within a small team, so by
 * default the admin uploads the licensed zip ONCE per platform and every paired computer installs it with no
 * action from its owner. The owner can revoke at any time: the stored bundle is deleted, the version
 * changes to "none", and each computer erases its copy at its next contact.
 *
 * Layout, OUTSIDE the web root and never derived from a request (the platform is checked against an
 * allow-list before it becomes a path segment):
 *
 *   <TOOL_BUNDLES_DIR>/foldx/manifest.json           {generation, platforms:{win32:{version,sha256,…}}}
 *   <TOOL_BUNDLES_DIR>/foldx/<platform>/<version>.zip
 *
 * `generation` only ever increases (each upload and each revoke), so a version number is never reused: a
 * computer that sees a different number than the one it installed acts on it, whatever the change was.
 * The manifest is written by rename, so a reader sees the old one or the new one, never half of either.
 * Every change reads and rewrites it under the account database's write lock (`inTransaction`), because two
 * server processes share this folder during a deploy and one would otherwise overwrite the other's change.
 *
 * A replaced zip stays for 15 minutes, so a download that had just looked it up can still open it. Only
 * revoking deletes at once.
 */
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { inTransaction } from "../../auth/store.ts";
import { isFoldxPlatform, type FoldxPlatform } from "./foldx-archive.ts";

export interface FoldxBundleInfo {
  platform: FoldxPlatform;
  /** The bundle's version as computers see it: the generation at upload, as a string. */
  version: string;
  sha256: string;
  sizeBytes: number;
  /** The FoldX program's own file name inside the zip (it carries the build's date). */
  binaryName: string;
  /** The build's last working day, from its name, when it has one. */
  expiry: string | null;
  uploadedBy: string;
  uploadedAt: number;
  /** When the uploading admin confirmed the licence permits sharing it with the team. */
  licenceConfirmedAt: number;
}

interface Manifest {
  generation: number;
  platforms: Partial<Record<FoldxPlatform, FoldxBundleInfo>>;
}

const PLATFORMS = ["win32", "linux", "darwin"] as const satisfies readonly FoldxPlatform[];

/** How long a replaced zip is kept for downloads that already started. */
const REPLACED_ZIP_KEEP_MS = 15 * 60 * 1000;
/** An upload file untouched for this long belongs to an upload that died with its process. */
const UPLOAD_KEEP_MS = 30 * 60 * 1000;

/** Deletions waiting for their 15 minutes, so that revoking can drop them. */
const pendingDeletions = new Set<NodeJS.Timeout>();

export function toolBundlesDir(): string {
  if (process.env.TOOL_BUNDLES_DIR) return process.env.TOOL_BUNDLES_DIR;
  return path.join(process.cwd(), "data", "tool-bundles");
}

function foldxDir(): string {
  return path.join(toolBundlesDir(), "foldx");
}

function uploadsDir(): string {
  return path.join(foldxDir(), ".uploads");
}

function manifestPath(): string {
  return path.join(foldxDir(), "manifest.json");
}

function readManifest(): Manifest {
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath(), "utf8"));
    if (parsed && typeof parsed.generation === "number" && parsed.platforms && typeof parsed.platforms === "object") return parsed;
  } catch {
    /* none yet, or unreadable: no bundle */
  }
  return { generation: 0, platforms: {} };
}

function writeManifest(m: Manifest): void {
  fs.mkdirSync(foldxDir(), { recursive: true });
  const tmp = `${manifestPath()}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, JSON.stringify(m, null, 2));
  fs.renameSync(tmp, manifestPath());
}

/** The bundle a computer on `platform` should have, or null for none (never uploaded, or revoked). */
export function foldxBundleFor(platform: string): FoldxBundleInfo | null {
  if (!isFoldxPlatform(platform)) return null;
  const info = readManifest().platforms[platform];
  if (!info) return null;
  // A manifest entry without its file (a restore that missed the zip) is treated as no bundle.
  return fs.existsSync(foldxBundlePath(info)) ? info : null;
}

/** What the admin page lists: one row per platform with a bundle. */
export function listFoldxBundles(): FoldxBundleInfo[] {
  const m = readManifest();
  return Object.values(m.platforms).filter((b): b is FoldxBundleInfo => Boolean(b) && fs.existsSync(foldxBundlePath(b!)));
}

/** Server-chosen path of a bundle's zip. Never built from request text other than the allow-listed platform. */
export function foldxBundlePath(info: Pick<FoldxBundleInfo, "platform" | "version">): string {
  if (!isFoldxPlatform(info.platform) || !/^\d+$/.test(info.version)) throw new Error("Invalid bundle reference.");
  return path.join(foldxDir(), info.platform, `${info.version}.zip`);
}

/** Deletes the entries of `dir` last changed at or before `cutoff`, except `keep`. */
function removeUntouchedSince(dir: string, cutoff: number, keep?: string): void {
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    // Another process may have removed it since the folder was listed.
    const stat = name === keep ? undefined : fs.statSync(file, { throwIfNoEntry: false });
    if (stat && Math.floor(stat.mtimeMs) <= cutoff) fs.rmSync(file, { force: true, recursive: true });
  }
}

/** Call with the write lock held. */
function removeLeftovers(m: Manifest, now: number): void {
  removeUntouchedSince(uploadsDir(), now - UPLOAD_KEEP_MS);
  // Generation 0 means no readable manifest: which zip is current is unknown, so none is deleted.
  if (m.generation === 0) return;
  for (const p of PLATFORMS) {
    const current = m.platforms[p];
    removeUntouchedSince(path.join(foldxDir(), p), now - REPLACED_ZIP_KEEP_MS, current && `${current.version}.zip`);
  }
}

/**
 * Deletes zips replaced more than 15 minutes ago and uploads abandoned more than 30 minutes ago. The agent
 * routes' housekeeping calls it, for files whose own timer was lost when a process stopped.
 */
export function sweepFoldxBundleFiles(now = Date.now()): void {
  if (!fs.existsSync(foldxDir())) return;
  inTransaction(() => removeLeftovers(readManifest(), now));
}

function deleteReplacedZipLater(replacedAt: number): void {
  const timer = setTimeout(() => {
    pendingDeletions.delete(timer);
    try {
      sweepFoldxBundleFiles(replacedAt + REPLACED_ZIP_KEEP_MS);
    } catch (err: any) {
      // An error thrown in a timer would stop the server. Housekeeping tries again.
      console.warn("[tool-bundles] Could not delete a replaced FoldX bundle:", err?.message ?? err);
    }
  }, REPLACED_ZIP_KEEP_MS);
  timer.unref?.();
  pendingDeletions.add(timer);
}

/**
 * Store a checked zip as the new bundle for `platform`. `tempFile` is moved, not copied. The version it
 * replaces is deleted 15 minutes later. Returns the new entry.
 */
export function storeFoldxBundle(input: {
  platform: FoldxPlatform;
  tempFile: string;
  sha256: string;
  sizeBytes: number;
  binaryName: string;
  expiry: string | null;
  uploadedBy: string;
  now: number;
}): FoldxBundleInfo {
  const { info, replaced } = inTransaction(() => {
    const m = readManifest();
    const info: FoldxBundleInfo = {
      platform: input.platform,
      version: String(m.generation + 1),
      sha256: input.sha256,
      sizeBytes: input.sizeBytes,
      binaryName: input.binaryName,
      expiry: input.expiry,
      uploadedBy: input.uploadedBy,
      uploadedAt: input.now,
      licenceConfirmedAt: input.now,
    };
    const target = foldxBundlePath(info);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(input.tempFile, target);
    const next: Manifest = { generation: m.generation + 1, platforms: { ...m.platforms, [input.platform]: info } };
    writeManifest(next);
    const old = m.platforms[input.platform];
    const replaced = old !== undefined && fs.existsSync(foldxBundlePath(old));
    // The file's modified time now records when it was replaced; its 15 minutes count from there.
    if (replaced) fs.utimesSync(foldxBundlePath(old), input.now / 1000, input.now / 1000);
    removeLeftovers(next, input.now);
    return { info, replaced };
  });
  if (replaced) deleteReplacedZipLater(input.now);
  return info;
}

/**
 * Remove FoldX from the team: delete every stored bundle, replaced or current, and every upload in progress,
 * and move the generation on, so each computer's installed version no longer matches and it erases its copy.
 * Returns how many platforms had a bundle.
 */
export function revokeFoldxBundles(): number {
  const had = inTransaction(() => {
    const m = readManifest();
    for (const dir of [...PLATFORMS.map((p) => path.join(foldxDir(), p)), uploadsDir()]) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    writeManifest({ generation: m.generation + 1, platforms: {} });
    return Object.keys(m.platforms).length;
  });
  for (const timer of pendingDeletions) clearTimeout(timer);
  pendingDeletions.clear();
  return had;
}

/** A private temp path for an upload in progress, inside the bundles folder (same disk, so the move is a rename). */
export function newUploadTempPath(): string {
  fs.mkdirSync(uploadsDir(), { recursive: true });
  return path.join(uploadsDir(), `${Date.now()}-${crypto.randomBytes(6).toString("hex")}.zip`);
}
