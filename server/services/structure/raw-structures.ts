/**
 * Raw coordinate files from RCSB and AlphaFold DB, kept on disk so a restart does not download them
 * again. Only the file exactly as published is stored: every caller filters, renumbers and validates
 * it again after reading.
 */
import { fetchWithRetry } from "../infra/http-client.ts";
import { afUrlCache, singleFlight } from "../infra/cache.ts";
import { readStored, writeStored } from "./disk-cache.ts";

/** A coordinate file has `ATOM` records; an error page that merely mentions the word does not. */
const ATOM_RECORD = /^ATOM {2}/m;

interface Download {
  pdbText: string;
  url: string;
}

export function extractAfdbVersion(urlOrId: string): string | undefined {
  if (!urlOrId || typeof urlOrId !== "string") return undefined;
  const match = urlOrId.match(/model_(v\d+)\./i);
  return match ? match[1].toLowerCase() : undefined;
}

async function readRaw(slot: string): Promise<{ text: string; version: string } | null> {
  const stored = await readStored(slot, "pdb");
  return stored && ATOM_RECORD.test(stored.text) ? stored : null;
}

async function saveRaw(slot: string, version: string, text: string): Promise<void> {
  if (ATOM_RECORD.test(text)) await writeStored(slot, version, "pdb", text);
}

/**
 * The complete RCSB entry, or `null`.
 *
 * `null` today means THREE different things: "RCSB has no legacy PDB file for this entry" (404: it
 * exists only as mmCIF, a real absence), any other 4xx, and a 200 whose body carries no ATOM records
 * — a proxy or error page. Both callers answer `null` by falling back to the AlphaFold model, so the
 * last two swap the solved structure the run had already chosen for a predicted one, and the
 * stability engines measure that. A 429 or 5xx does NOT reach the `!res.ok` test below: `fetchWithRetry`
 * retries those and throws when the retries run out, and there is no catch here, so it leaves as a
 * rejection. Tracked as issue #361 rather than changed here, because the download sits downstream of
 * the choice `fetchBestPdbStructure` makes, which does refuse an unanswered PDBe.
 */
export async function loadRcsbPdb(pdbId: string): Promise<string | null> {
  const id = pdbId.trim().toUpperCase();
  const slot = `rcsb_${id}`;
  return singleFlight(`raw_${slot}`, async () => {
    const stored = await readRaw(slot);
    if (stored) return stored.text;
    console.log(`[RCSB PDB] Fetching structure ${id} from RCSB...`);
    const res = await fetchWithRetry(`https://files.rcsb.org/download/${id}.pdb`, { timeout: 20000 });
    if (!res.ok) {
      console.warn(`[RCSB PDB] Failed to download ${id} from RCSB (status: ${res.status})`);
      return null;
    }
    const text = await res.text();
    if (!text || !text.includes("ATOM")) return null;
    // RCSB names no version; the ETag (or the date) says which revision of the file this is.
    const revision = res.headers.get("etag") ?? res.headers.get("last-modified") ?? "unversioned";
    await saveRaw(slot, revision.replace(/[^A-Za-z0-9]/g, "").slice(0, 40), text);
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

async function downloadAlphafold(uniprotId: string): Promise<Download | null> {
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
      afUrlCache.set(uniprotId, url);
      console.log(`Successfully fetched PDB from ${url} (${pdbText.length} bytes)`);
      return { pdbText, url };
    }
  }
  return null;
}

/** The AlphaFold model of a validated accession. A stored model also restores which release it is. */
export async function loadAlphafoldPdb(uniprotId: string): Promise<string | null> {
  const slot = `alphafold_${uniprotId}`;
  const stored = await readRaw(slot);
  if (stored) {
    if (stored.version !== "unversioned") {
      afUrlCache.set(uniprotId, `https://alphafold.ebi.ac.uk/files/AF-${uniprotId}-F1-model_${stored.version}.pdb`);
    }
    return stored.text;
  }
  const downloaded = await downloadAlphafold(uniprotId);
  if (!downloaded) return null;
  await saveRaw(slot, extractAfdbVersion(downloaded.url) ?? "unversioned", downloaded.pdbText);
  return downloaded.pdbText;
}
