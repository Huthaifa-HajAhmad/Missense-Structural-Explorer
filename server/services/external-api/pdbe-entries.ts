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
import { fetchWithRetry } from "../infra/http-client.ts";
import { AMINO_ACID_3_TO_1 } from "../../../src/shared/aminoAcids.ts";

const HEADERS = { Accept: "application/json", "User-Agent": "Missense-Structural-Explorer/1.0" };
const jsonCache = new LRUCache<string, any>({ max: 300, ttl: 7 * 24 * 60 * 60 * 1000 });
const pdbCache = new LRUCache<string, string>({
  max: 20,
  maxSize: 80 * 1024 * 1024,
  sizeCalculation: v => v.length || 1,
  ttl: 24 * 60 * 60 * 1000,
});

/**
 * Test seam: forget the entry readings.
 *
 * Both caches are module-level and outlive `clearAllCaches` (they are not in the cache registry), so
 * one test's successful residue listing was served to the next test, which had set that very lookup
 * up to fail.
 */
export function clearPdbeEntryCaches(): void {
  jsonCache.clear();
  pdbCache.clear();
}

/** The parsed body, `null` for a 404, and a throw for anything that is not an answer. */
async function getJson(url: string, signal?: AbortSignal): Promise<any | null> {
  const hit = jsonCache.get(url);
  if (hit !== undefined) return hit;
  const res = await fetchWithRetry(url, { headers: HEADERS, timeout: 15000, signal });
  // PDBe answers 404 for an entry, mapping or chain it does not hold: an answer, and a real absence.
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`PDBe answered HTTP ${res.status} for ${new URL(url).pathname}.`);
  const body = await res.json();
  jsonCache.set(url, body);
  return body;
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
  const id = pdbId.toUpperCase();
  const hit = pdbCache.get(id);
  if (hit) return hit;
  const res = await fetchWithRetry(`https://files.rcsb.org/download/${id}.pdb`, { timeout: 30000, signal });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`RCSB answered HTTP ${res.status} for ${id}.pdb.`);
  const text = await res.text();
  // A 200 without ATOM records is not a coordinate file; it is a proxy or error page.
  if (!/^ATOM/m.test(text)) throw new Error(`RCSB served ${id}.pdb with no ATOM records.`);
  pdbCache.set(id, text);
  return text;
}
