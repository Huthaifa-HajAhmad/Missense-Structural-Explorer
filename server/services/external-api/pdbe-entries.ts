/**
 * pdbe-entries.ts — what a binding-change estimate needs from one solved structure: its method and
 * resolution, where the variant residue sits in it (chain and AUTHOR number, which can differ from
 * UniProt numbering), and its coordinates.
 *
 *   • experiment     https://www.ebi.ac.uk/pdbe/api/pdb/entry/experiment/{id}
 *   • SIFTS mapping  https://www.ebi.ac.uk/pdbe/api/mappings/uniprot/{id}  (UniProt → entity sequence)
 *   • residues       https://www.ebi.ac.uk/pdbe/api/pdb/entry/residue_listing/{id}/chain/{chain}
 *                    (entity sequence number → author number, residue name, observed or not)
 *   • coordinates    https://files.rcsb.org/download/{ID}.pdb  (large entries exist only as mmCIF;
 *                    those answer 404 and are skipped, never converted by guesswork)
 *
 * Each lookup separates the two answers a caller must tell apart: `null` means the service ANSWERED
 * and holds nothing for this entry, and a THROW means it gave no answer at all. Both used to return
 * `null`, and the one caller (`ppi.ts`) then read an outage as "none of the solved complexes could be
 * used" and modelled one with Boltz-2 instead.
 *
 * Which reply counts as "answered and holds nothing" is PER ENDPOINT, and is a property of PDBe, not
 * a choice made here. The SIFTS mapping, the residue listing and RCSB's legacy PDB file answer 404.
 * `pdb/entry/experiment/{id}` does not: for an id it does not hold it answers HTTP 200 with `{}`
 * (checked against the live API on 2026-12-27 with `entry/experiment/0000`). So a 200 whose body does
 * not name the entry is read as an absence too, and only a status that is neither 200 nor 404 throws.
 * The looser rule is why the entry-kind, coverage and peptide checks in `ppi.ts` each refuse on their
 * own outage: this reader alone cannot tell a PDBe `{}` from a proxy's empty JSON.
 */
import { LRUCache } from "lru-cache";
import { defaultCacheRegistry, pdbCache } from "../infra/cache.ts";
import { fetchWithRetry } from "../infra/http-client.ts";
import { sharedFlight, type SharedFlights } from "../infra/shared-flight.ts";
import { readStored, writeStored } from "../structure/disk-cache.ts";
import { AMINO_ACID_3_TO_1 } from "../../../src/shared/aminoAcids.ts";

const HEADERS = { Accept: "application/json", "User-Agent": "Missense-Structural-Explorer/1.0" };
/** A coordinate file has `ATOM` records; an error page that merely mentions the word does not. */
const ATOM_RECORD = /^ATOM {2}/m;

/**
 * One call per key for every concurrent caller ("shared flight"), which is cancelled only when the
 * LAST caller waiting for it gives up. A lone caller's abort therefore still stops the download, and
 * one of several callers leaving does not fail the others.
 */
function cancellableFlights<T>() {
  const flights: SharedFlights<T> = new Map();
  const groups = new Map<string, { controller: AbortController; waiters: number }>();

  function join(key: string, signal: AbortSignal | undefined, run: (shared: AbortSignal) => Promise<T>): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const group = groups.get(key) ?? { controller: new AbortController(), waiters: 0 };
    groups.set(key, group);
    group.waiters++;

    let left = false;
    const leave = () => {
      if (left) return;
      left = true;
      signal?.removeEventListener("abort", leave);
      if (--group.waiters > 0) return;
      if (signal?.aborted) group.controller.abort(signal.reason);
      if (groups.get(key) !== group) return;
      groups.delete(key);
      // Forget a cancelled call now, so that the next caller does not join it.
      flights.delete(key);
    };
    signal?.addEventListener("abort", leave, { once: true });
    return sharedFlight(flights, key, () => run(group.controller.signal), { signal }).finally(leave);
  }

  function clear(): void {
    flights.clear();
    groups.clear();
  }

  return { join, clear };
}

const jsonCache = new LRUCache<string, any>({ max: 300, ttl: 7 * 24 * 60 * 60 * 1000 });
const jsonFlights = cancellableFlights<any | null>();
const pdbFlights = cancellableFlights<string | null>();
/** Counts clears, so that a call started before one does not put its answer back into a cache. */
let clearEpoch = 0;

/**
 * Forgets the entry readings and the calls in flight. The coordinates are in the registry's shared
 * `pdbCache`, which `clearAllCaches` empties itself (and then runs this).
 */
export function clearPdbeEntryCaches(): void {
  clearEpoch++;
  jsonCache.clear();
  jsonFlights.clear();
  pdbFlights.clear();
}

defaultCacheRegistry.registerCache("pdbeEntryJson", jsonCache, { ttlDesc: "7d" });
defaultCacheRegistry.onClear(clearPdbeEntryCaches);

/** The parsed body, `null` for a 404, and a throw for anything that is not an answer. */
async function getJson(url: string, signal?: AbortSignal): Promise<any | null> {
  const hit = jsonCache.get(url);
  if (hit !== undefined) return hit;
  return jsonFlights.join(url, signal, async shared => {
    const epoch = clearEpoch;
    const res = await fetchWithRetry(url, { headers: HEADERS, timeout: 15000, signal: shared });
    // PDBe answers 404 for an entry, mapping or chain it does not hold: an answer, and a real absence.
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`PDBe answered HTTP ${res.status} for ${new URL(url).pathname}.`);
    const body = await res.json();
    if (epoch === clearEpoch) jsonCache.set(url, body);
    return body;
  });
}

export interface EntryExperiment {
  method: string | null;
  resolution: number | null;
}

export async function fetchEntryExperiment(pdbId: string, signal?: AbortSignal): Promise<EntryExperiment | null> {
  const id = pdbId.toLowerCase();
  const body = await getJson(`https://www.ebi.ac.uk/pdbe/api/pdb/entry/experiment/${id}`, signal);
  const e = body?.[id]?.[0];
  if (!e) return null;
  const resolution = Number(e.resolution);
  return {
    method: typeof e.experimental_method === "string" ? e.experimental_method : null,
    resolution: Number.isFinite(resolution) && resolution > 0 ? resolution : null,
  };
}

export interface ResidueLocation {
  chain: string;
  authorResidue: number;
  residueName: string;
  /** One-letter code of the residue the entry has there. */
  residueLetter: string | null;
}

/**
 * Where UniProt residue `position` of `accession` sits in entry `pdbId`: the first chain that has it
 * OBSERVED (modelled, not just in the sequence) with no insertion code. Null when no chain does.
 */
export async function locateResidue(
  pdbId: string,
  accession: string,
  position: number,
  signal?: AbortSignal
): Promise<ResidueLocation | null> {
  const id = pdbId.toLowerCase();
  const acc = accession.toUpperCase().replace(/-\d+$/, "");
  const sifts = await getJson(`https://www.ebi.ac.uk/pdbe/api/mappings/uniprot/${id}`, signal);
  const segments: any[] = sifts?.[id]?.UniProt?.[acc]?.mappings ?? [];
  const candidates = segments
    .filter(m => Number(m.unp_start) <= position && position <= Number(m.unp_end) && Number.isFinite(Number(m.start?.residue_number)))
    .map(m => ({ chain: String(m.chain_id), seqNumber: position - Number(m.unp_start) + Number(m.start.residue_number) }));

  for (const c of candidates) {
    const listing = await getJson(`https://www.ebi.ac.uk/pdbe/api/pdb/entry/residue_listing/${id}/chain/${encodeURIComponent(c.chain)}`, signal);
    const residues: any[] = listing?.[id]?.molecules?.flatMap((m: any) => m.chains ?? []).flatMap((ch: any) => ch.residues ?? []) ?? [];
    const r = residues.find(x => Number(x.residue_number) === c.seqNumber);
    if (!r || !(Number(r.observed_ratio) > 0) || r.author_insertion_code || !Number.isInteger(Number(r.author_residue_number))) continue;
    const name = String(r.residue_name ?? "").toUpperCase();
    return {
      chain: c.chain,
      authorResidue: Number(r.author_residue_number),
      residueName: name,
      residueLetter: AMINO_ACID_3_TO_1[name] ?? null,
    };
  }
  return null;
}

/**
 * The entry in legacy PDB format, or null when RCSB has none to serve.
 *
 * A 404 is the answer for an entry too large for the legacy format, which exists only as mmCIF: a
 * real absence, and the caller moves to the next entry. Any other failure is RCSB not answering and
 * throws, because "this entry is mmCIF-only" and "RCSB is down" are opposite facts about the entry.
 */
export async function fetchPdbFormat(pdbId: string, signal?: AbortSignal): Promise<string | null> {
  const id = pdbId.trim().toUpperCase();
  // The key `structure-fetcher.ts` uses, so an entry one of them holds is not downloaded by the other.
  const key = `pdb_full_${id.toLowerCase()}`;
  const hit = pdbCache.get(key);
  if (hit) return hit;
  return pdbFlights.join(id, signal, shared => loadPdbFormat(id, key, shared));
}

/** From the disk cache shared with `raw-structures.ts`, else from RCSB. */
async function loadPdbFormat(id: string, key: string, signal: AbortSignal): Promise<string | null> {
  const epoch = clearEpoch;
  const remember = (text: string) => {
    if (epoch === clearEpoch) pdbCache.set(key, text);
    return text;
  };
  const stored = await readStored(`rcsb_${id}`, "pdb");
  if (stored && ATOM_RECORD.test(stored.text)) return remember(stored.text);

  const res = await fetchWithRetry(`https://files.rcsb.org/download/${id}.pdb`, { timeout: 30000, signal });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`RCSB answered HTTP ${res.status} for ${id}.pdb.`);
  const text = await res.text();
  // A 200 without ATOM records is not a coordinate file; it is a proxy or error page.
  if (!ATOM_RECORD.test(text)) throw new Error(`RCSB served ${id}.pdb with no ATOM records.`);
  // RCSB names no version; the ETag (or the date) says which revision of the file this is.
  const revision = res.headers.get("etag") ?? res.headers.get("last-modified") ?? "unversioned";
  await writeStored(`rcsb_${id}`, revision.replace(/[^A-Za-z0-9]/g, "").slice(0, 40), "pdb", text);
  return remember(text);
}
