/**
 * Raw coordinate files from RCSB and AlphaFold DB, kept on disk so a restart does not download them
 * again. Only the file exactly as published is stored: every caller filters, renumbers and validates
 * it again after reading.
 */
import fs from "node:fs";
import { LRUCache } from "lru-cache";
import { fetchWithRetry } from "../infra/http-client.ts";
import { afUrlCache, defaultCacheRegistry, singleFlight } from "../infra/cache.ts";
import { readStored, resolveStructureCacheDir, writeStored } from "./disk-cache.ts";

/** A coordinate file has `ATOM` records; an error page that merely mentions the word does not. */
const ATOM_RECORD = /^ATOM {2}/m;
const RAW_RCSB_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const rawRcsbCache = new LRUCache<string, string>({
  max: 100,
  maxSize: 100 * 1024 * 1024,
  sizeCalculation: (value) => Math.max(1, Buffer.byteLength(value, "utf8")),
  ttl: RAW_RCSB_TTL_MS,
});
defaultCacheRegistry.registerCache("rawRcsbCache", rawRcsbCache, { ttlDesc: "30d" });

let rawClearEpoch = 0;
defaultCacheRegistry.onClear(() => {
  rawClearEpoch += 1;
  rawRcsbCache.clear();
});

export function getRawStructureClearEpoch(): number {
  return rawClearEpoch;
}

interface Download {
  pdbText: string;
  url: string;
}

export function extractAfdbVersion(urlOrId: string): string | undefined {
  if (!urlOrId || typeof urlOrId !== "string") return undefined;
  const match = urlOrId.match(/model_(v\d+)\./i);
  return match ? match[1].toLowerCase() : undefined;
}

async function readNewestDiskSavedAt(dir: string, slot: string): Promise<number | null> {
  const names = await fs.promises.readdir(dir).catch(() => [] as string[]);
  let newest: number | null = null;
  for (const name of names) {
    if (!name.startsWith(`${slot}~`) || !name.endsWith(".pdb.gz")) continue;
    const [, , rawSavedAt] = name.split("~");
    const savedAt = Number.parseInt(rawSavedAt ?? "", 36);
    if (Number.isFinite(savedAt) && (newest === null || savedAt > newest)) {
      newest = savedAt;
    }
  }
  return newest;
}

async function readRaw(slot: string): Promise<{ text: string; version: string; remainingMs: number | null } | null> {
  const dir = resolveStructureCacheDir();
  const stored = await readStored(slot, "pdb");
  if (!stored || !ATOM_RECORD.test(stored.text)) return null;
  const savedAt = dir ? await readNewestDiskSavedAt(dir, slot) : null;
  const remainingMs = savedAt === null ? null : RAW_RCSB_TTL_MS - (Date.now() - savedAt);
  if (remainingMs !== null && remainingMs <= 0) return null;
  return { ...stored, remainingMs };
}

async function saveRaw(slot: string, version: string, text: string): Promise<void> {
  if (ATOM_RECORD.test(text)) await writeStored(slot, version, "pdb", text);
}

/**
 * The complete RCSB entry, or `null` when RCSB answers HTTP 404 (entry exists only as mmCIF or does
 * not exist). Non-404 HTTP errors (403, 5xx, 429) and HTTP 200 bodies lacking real `ATOM  ` records
 * throw so callers never mistake an outage or proxy error page for a missing solved structure (#361).
 */
export async function loadRcsbPdb(pdbId: string): Promise<string | null> {
  const id = pdbId.trim().toUpperCase();
  const slot = `rcsb_${id}`;
  if (resolveStructureCacheDir() !== null) {
    const cached = rawRcsbCache.get(id);
    if (cached && ATOM_RECORD.test(cached)) return cached;
  }

  return singleFlight(`raw_${slot}`, async () => {
    const epoch = rawClearEpoch;
    if (resolveStructureCacheDir() !== null) {
      const cachedAgain = rawRcsbCache.get(id);
      if (cachedAgain && ATOM_RECORD.test(cachedAgain)) return cachedAgain;
    }

    const stored = await readRaw(slot);
    if (stored) {
      if (epoch === rawClearEpoch && resolveStructureCacheDir() !== null && stored.remainingMs !== null && stored.remainingMs > 0) {
        rawRcsbCache.set(id, stored.text, { ttl: stored.remainingMs });
      }
      return stored.text;
    }
    console.log(`[RCSB PDB] Fetching structure ${id} from RCSB...`);
    const res = await fetchWithRetry(`https://files.rcsb.org/download/${id}.pdb`, { timeout: 20000 });
    if (res.status === 404) {
      console.log(`[RCSB PDB] Entry ${id} has no legacy PDB file on RCSB (404).`);
      return null;
    }
    if (!res.ok) {
      throw new Error(`RCSB returned HTTP ${res.status} for ${id}.`);
    }
    const text = await res.text();
    if (!text || !ATOM_RECORD.test(text)) {
      throw new Error(`RCSB response for ${id} contained no valid ATOM records.`);
    }
    // RCSB names no version; the ETag (or the date) says which revision of the file this is.
    const revision = res.headers.get("etag") ?? res.headers.get("last-modified") ?? "unversioned";
    await saveRaw(slot, revision.replace(/[^A-Za-z0-9]/g, "").slice(0, 40), text);
    if (ATOM_RECORD.test(text) && epoch === rawClearEpoch && resolveStructureCacheDir() !== null) {
      rawRcsbCache.set(id, text);
    }
    return text;
  });
}

/** The body of a coordinate URL when it answers with atoms. */
async function tryPdbUrl(url: string, userAgent: string): Promise<string | null> {
  try {
    const res = await fetchWithRetry(url, { headers: { "User-Agent": userAgent, "Accept": "*/*" }, timeout: 15000 });
    if (!res.ok) return null;
    const text = await res.text();
    return text && text.includes("ATOM") ? text : null;
  } catch (fetchErr) {
    console.warn(`Fetch error for url ${url}:`, fetchErr);
    return null;
  }
}

/** The model URL the EBI API reports: "" when it could not say, null when AlphaFold DB has no entry. */
async function lookupAlphafoldUrl(uniprotId: string): Promise<string | null> {
  try {
    const response = await fetchWithRetry(`https://alphafold.ebi.ac.uk/api/prediction/${uniprotId}`, {
      headers: { "User-Agent": "Missense-Structural-Explorer/1.0 (bioinformatics-app)", "Accept": "application/json" },
      timeout: 15000
    });
    if (response.status === 404) {
      console.log(`[AlphaFold] UniProt ID ${uniprotId} returned 404 from EBI. Skipping candidate brute-force.`);
      return null;
    }
    if (!response.ok) return "";
    const data = await response.json() as any;
    const url: string = (Array.isArray(data) && data.find((item: any) => item.pdbUrl)?.pdbUrl) || "";
    if (url) console.log(`Found official PDB URL from EBI API: ${url}`);
    return url;
  } catch (apiErr) {
    console.warn("AlphaFold API prediction lookup failed:", apiErr);
    return "";
  }
}

async function downloadAlphafold(uniprotId: string, epoch: number): Promise<Download | null> {
  const cachedUrl = afUrlCache.get(uniprotId);
  if (cachedUrl) {
    const pdbText = await tryPdbUrl(cachedUrl, "Missense-Structural-Explorer/1.0");
    if (pdbText) return { pdbText, url: cachedUrl };
  }

  // 1. Try querying EBI AlphaFold API first to find correct URL
  const apiUrl = await lookupAlphafoldUrl(uniprotId);
  if (apiUrl === null) return null;

  // 2. Build candidate URLs to try in order (M-4): the reported one, then v6 down to v1
  const versioned = ["v6", "v4", "v3", "v2", "v1"].map(v => `https://alphafold.ebi.ac.uk/files/AF-${uniprotId}-F1-model_${v}.pdb`);
  for (const url of new Set([apiUrl, ...versioned].filter(Boolean))) {
    console.log(`Proxy attempting to fetch PDB from: ${url}`);
    const pdbText = await tryPdbUrl(url, "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36");
    if (pdbText) {
      if (epoch === rawClearEpoch) {
        afUrlCache.set(uniprotId, url);
      }
      console.log(`Successfully fetched PDB from ${url} (${pdbText.length} bytes)`);
      return { pdbText, url };
    }
  }
  return null;
}

/** The AlphaFold model of a validated accession. A stored model also restores which release it is. */
export async function loadAlphafoldPdb(uniprotId: string): Promise<string | null> {
  const slot = `alphafold_${uniprotId}`;
  return singleFlight(`raw_${slot}`, async () => {
    const epoch = rawClearEpoch;
    const stored = await readRaw(slot);
    if (stored) {
      if (stored.version !== "unversioned" && epoch === rawClearEpoch) {
        afUrlCache.set(uniprotId, `https://alphafold.ebi.ac.uk/files/AF-${uniprotId}-F1-model_${stored.version}.pdb`);
      }
      return stored.text;
    }
    const downloaded = await downloadAlphafold(uniprotId, epoch);
    if (!downloaded) return null;
    await saveRaw(slot, extractAfdbVersion(downloaded.url) ?? "unversioned", downloaded.pdbText);
    return downloaded.pdbText;
  });
}
