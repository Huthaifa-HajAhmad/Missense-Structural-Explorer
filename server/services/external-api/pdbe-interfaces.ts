/**
 * pdbe-interfaces.ts — protein–protein interface residues observed in solved PDB structures,
 * aggregated per UniProt accession by PDBe-KB.
 *
 * Endpoint: https://www.ebi.ac.uk/pdbe/graph-api/uniprot/interface_residues/{accession}
 * (PDBe aggregated API; Varadi et al., Bioinformatics 2021, 10.1093/bioinformatics/btab424).
 * The response is `{ [accession]: { data: [{ accession, name, residues: [{ startIndex, endIndex,
 * allPDBEntries, interactingPDBEntries: [{ pdbId, entityId, chainIds }] }] }] } }`, residue numbers
 * in UniProt numbering.
 *
 * Two lists per residue, and they mean different things:
 *   • `allPDBEntries`         — every structure that contains this pair of proteins;
 *   • `interactingPDBEntries` — the structures in which THIS residue is at the interface.
 * The earlier reader merged both into one partner-level set, so "Gln867 is at the interface in 8
 * solved structures" was printed for a residue at the SLC12A4 dimer interface in one of eight (7AIQ).
 * Support is now kept per residue: `support[i]` of `pdbEntries.length`.
 *
 * Absence is typed: a 404 means PDBe holds no interface for this accession ("none"); anything else
 * that fails is "error" and is never reported as "no interface".
 *
 * Three readings PDBe-KB does not separate, and the tab must (doc/INTERFACES_PPI_REVIEW.md, SOD1):
 *   • AMYLOID FIBRILS. In a fibril every chain stacks on the next, so PDBe lists most of the core as
 *     "interface" with another copy of the protein. All four entries that put SOD1 Ala5 "at the
 *     interface with the other SOD1 chain" are fibril cryo-EM structures (7VZF, 9JBO, 9JBP, 9LI1);
 *     none of the 142 native structures has it there, yet the screen drew it on the dimer seam and
 *     planned a binding-energy estimate on a fibril. Entries are classed by RCSB keyword and title,
 *     and a partner's fibril entries become their own `context: "fibril"` partner.
 *   • NON-PROTEIN PARTNERS. For a chain with no UniProt record PDBe puts a label in the accession
 *     slot and types it (`additionalData.type`: "AB" antibody or nanobody, "OTHER"). These were
 *     counted as partners ("NB1", "Other"). They are set aside like construct tags.
 *   • OTHER SPECIES. Mouse SOD1 (P08228) and yeast CCS1 (P40202) appear beside human CCS. Each
 *     partner's gene and organism come from UniProt, so an ortholog is named as one.
 */
import { LRUCache } from "lru-cache";
import { defaultCacheRegistry } from "../infra/cache.ts";
import { fetchWithRetry } from "../infra/http-client.ts";
import { sharedFlight, type SharedFlights } from "../infra/shared-flight.ts";
import { clearResidueCoverageCache, dropResidueCoverageCache, fetchResidueCoverage, unmodelledStretches, type ResidueCoverage } from "./pdbe-coverage.ts";
import { entriesModelling } from "../../../src/shared/residueCoverage.ts";

export interface PdbeInterfacePartner {
  /** Partner UniProt accession; the query's own accession for a homomeric interface. */
  accession: string;
  /** Partner name as PDBe gives it. */
  name: string;
  /** Interface residues on the QUERY protein, UniProt numbering, sorted, unique. */
  residues: number[];
  /** Interacting entries per residue (lower-case ids), same order as `residues`. */
  residueEntries: string[][];
  /** Structures that contain this pair (lower-case ids). */
  pdbEntries: string[];
  /** Set when the partner is not biological: a construct tag, a tool antibody, a chain with no UniProt record. */
  artefact: string | null;
  /**
   * "fibril": this pair as seen in amyloid fibril structures only; "crystal": this pair as seen only
   * in entries whose biological assembly is a monomer, so the contact is crystal packing; "native":
   * every other structure.
   */
  context: "native" | "fibril" | "crystal" | "peptide";
  /** UniProt gene name of the partner, when read. */
  gene: string | null;
  /** The partner's organism (UniProt common name) when it is not human; null for human or unread. */
  organism: string | null;
}

export type PdbeInterfaceLookup =
  /**
   * `entryKinds`: whether fibril entries could be told apart (RCSB answered).
   * `crystalChecked`: whether the biological-assembly check answered, so crystal-packing entries
   * could be told apart from native ones (same RCSB call).
   * `coverage`: which residues each entry models (PDBe unipdb); null when PDBe did not answer.
   */
  | { status: "ok"; partners: PdbeInterfacePartner[]; entryKinds: "ok" | "failed"; crystalChecked: boolean; peptideChecked: boolean; coverage: ResidueCoverage | null }
  | { status: "none"; partners: [] }
  | { status: "error"; partners: []; reason: string };

/**
 * Proteins fused or co-crystallised to help a structure solve. An interface with one of these is a
 * property of the construct, not of the protein's biology (NAE1 shows an interface with E. coli
 * maltose-binding protein in PDBe-KB). Matched by accession only.
 */
export const CONSTRUCT_TAGS: Record<string, string> = {
  P0AEX9: "maltose-binding protein fusion tag",
  P0AEY0: "maltose-binding protein fusion tag",
  P00720: "T4 lysozyme fusion",
  P0ABE7: "BRIL (cytochrome b562) fusion",
  P42212: "green fluorescent protein tag",
  P08515: "glutathione S-transferase tag",
  P0AA25: "thioredoxin fusion tag",
};

/** PDBe's types for a partner that is not a UniProt protein (`additionalData.type`). */
const NON_PROTEIN_TYPES: Record<string, string> = {
  AB: "antibody or nanobody, a tool binder",
  OTHER: "chain with no UniProt record",
};

const cache = new LRUCache<string, PdbeInterfaceLookup>({ max: 500, ttl: 7 * 24 * 60 * 60 * 1000 });
/** Per PDB id: true for an amyloid fibril entry. */
const fibrilCache = new LRUCache<string, boolean>({ max: 20000, ttl: 30 * 24 * 60 * 60 * 1000 });
/** Per PDB id: true when the entry's primary biological assembly is a monomer (a crystal contact). */
const crystalCache = new LRUCache<string, boolean>({ max: 20000, ttl: 30 * 24 * 60 * 60 * 1000 });
const speciesCache = new LRUCache<string, { gene: string | null; organism: string | null }>({ max: 5000, ttl: 30 * 24 * 60 * 60 * 1000 });
const flights: SharedFlights<PdbeInterfaceLookup> = new Map();
let clearEpoch = 0;

export function clearPdbeInterfaceCache(): void {
  clearEpoch += 1;
  flights.clear();
  cache.clear();
  fibrilCache.clear();
  crystalCache.clear();
  speciesCache.clear();
  clearResidueCoverageCache();
}

defaultCacheRegistry.onClear(clearPdbeInterfaceCache);

const ACCESSION_RE = /^[A-Z0-9]{6,10}(?:-\d+)?$/;

const ids = (xs: unknown): string[] =>
  Array.isArray(xs) ? xs.filter((e): e is string => typeof e === "string").map(e => e.toLowerCase()) : [];

/** Parse a PDBe interface_residues payload. Exported for tests; tolerant of missing optional keys. */
export function parsePdbeInterfaces(json: unknown, accession: string): PdbeInterfacePartner[] {
  const root = (json as Record<string, any> | null)?.[accession] ?? (json as Record<string, any> | null)?.[accession.toLowerCase()];
  const items: any[] = Array.isArray(root?.data) ? root.data : [];
  const partners: PdbeInterfacePartner[] = [];
  for (const item of items) {
    const partnerAcc = typeof item?.accession === "string" ? item.accession.trim() : "";
    if (!partnerAcc) continue;
    const byResidue = new Map<number, Set<string>>();
    const entries = new Set<string>(ids(item?.allPDBEntries));
    for (const r of Array.isArray(item?.residues) ? item.residues : []) {
      const start = Number(r?.startIndex);
      const end = Number.isFinite(Number(r?.endIndex)) ? Number(r.endIndex) : start;
      if (!Number.isInteger(start) || start < 1 || !Number.isInteger(end) || end < start || end - start > 5000) continue;
      for (const e of ids(r?.allPDBEntries)) entries.add(e);
      const interacting = (Array.isArray(r?.interactingPDBEntries) ? r.interactingPDBEntries : [])
        .map((e: any) => (typeof e?.pdbId === "string" ? e.pdbId.toLowerCase() : null))
        .filter((e: string | null): e is string => Boolean(e));
      for (const e of interacting) entries.add(e);
      for (let p = start; p <= end; p++) {
        const set = byResidue.get(p) ?? new Set<string>();
        // A residue PDBe lists without saying which entries is at the interface in at least one.
        for (const e of interacting) set.add(e);
        byResidue.set(p, set);
      }
    }
    if (byResidue.size === 0) continue;
    const residues = [...byResidue.keys()].sort((a, b) => a - b);
    const bare = partnerAcc.toUpperCase().replace(/-\d+$/, "");
    const type = typeof item?.additionalData?.type === "string" ? item.additionalData.type.toUpperCase() : null;
    // A label in the accession slot ("IG-heavy chain", "Other") is not a UniProt protein, whatever the type says.
    const nonProtein = (type ? NON_PROTEIN_TYPES[type] : undefined) ?? (ACCESSION_RE.test(bare) ? null : NON_PROTEIN_TYPES.OTHER);
    partners.push({
      accession: partnerAcc,
      name: typeof item?.name === "string" && item.name.trim() ? item.name.trim() : partnerAcc,
      residues,
      residueEntries: residues.map(r => [...byResidue.get(r)!].sort()),
      pdbEntries: [...entries].sort(),
      artefact: CONSTRUCT_TAGS[bare] ?? nonProtein,
      context: "native",
      gene: null,
      organism: null,
    });
  }
  // Biological partners first, then the best-attested interface: the reader's first row is the strongest.
  return partners.sort(
    (a, b) => Number(Boolean(a.artefact)) - Number(Boolean(b.artefact)) || b.pdbEntries.length - a.pdbEntries.length || b.residues.length - a.residues.length
  );
}

/** RCSB's reading of an entry: an amyloid fibril by keyword ("PROTEIN FIBRIL") or by title. */
export function isFibrilEntry(entry: { struct?: { title?: string | null } | null; struct_keywords?: { pdbx_keywords?: string | null } | null }): boolean {
  const keywords = entry.struct_keywords?.pdbx_keywords ?? "";
  const title = entry.struct?.title ?? "";
  // Whole words: "fibrillin" is not amyloid, and actin "filaments" are not matched at all.
  return /\bFIBRIL\b/i.test(keywords) || /\bamyloid\b|\bfibrils?\b/i.test(title);
}

/**
 * Split each partner whose structures include amyloid fibrils or crystal-packing entries into a
 * native partner and one per non-native context. Support is recounted on each side, so the native
 * denominator excludes both and a residue seen at the interface only in fibrils (or only across a
 * crystal-packing contact) leaves the native interface. Exported for tests.
 *
 * Precedence: a fibril entry is never re-classed as a crystal contact, even if its deposited
 * assembly is monomeric.
 */
// A short observed span in a long query is read as a peptide fragment.
// Precedence: fibril, crystal packing, peptide fragment, then native.
const MAX_QUERY_PEPTIDE_SPAN = 30;
const MIN_FULL_QUERY_LENGTH = 100;

export function splitEntryContexts(
  partners: PdbeInterfacePartner[],
  kinds: { fibrils: ReadonlySet<string>; crystals: ReadonlySet<string> },
  coverage: ResidueCoverage | null = null
): PdbeInterfacePartner[] {
  const peptides = new Set<string>();
  if (coverage?.length && coverage.length >= MIN_FULL_QUERY_LENGTH) {
    for (const [id, ranges] of coverage.entries) {
      if (!ranges.length) continue;
      const span = Math.max(...ranges.map(r => r[1])) - Math.min(...ranges.map(r => r[0])) + 1;
      if (span <= MAX_QUERY_PEPTIDE_SPAN) peptides.add(id);
    }
  }
  if (!kinds.fibrils.size && !kinds.crystals.size && !peptides.size) return partners;
  const isFibril = (e: string) => kinds.fibrils.has(e);
  const isCrystal = (e: string) => !isFibril(e) && kinds.crystals.has(e);
  const isPeptide = (e: string) => !isFibril(e) && !isCrystal(e) && peptides.has(e);
  const isNative = (e: string) => !isFibril(e) && !isCrystal(e) && !isPeptide(e);
  const out: PdbeInterfacePartner[] = [];
  for (const p of partners) {
    if (!p.pdbEntries.some(e => isFibril(e) || isCrystal(e) || isPeptide(e))) {
      out.push(p);
      continue;
    }
    for (const context of ["native", "fibril", "crystal", "peptide"] as const) {
      const keep = context === "fibril" ? isFibril : context === "crystal" ? isCrystal : context === "peptide" ? isPeptide : isNative;
      const pdbEntries = p.pdbEntries.filter(keep);
      if (!pdbEntries.length) continue;
      const residues: number[] = [];
      const residueEntries: string[][] = [];
      p.residues.forEach((r, i) => {
        const own = p.residueEntries[i];
        const kept = own.filter(keep);
        // A residue listed with no entry named stays native: nothing says it came from a non-native entry.
        if (kept.length || (!own.length && context === "native")) {
          residues.push(r);
          residueEntries.push(kept);
        }
      });
      if (residues.length) out.push({ ...p, context, residues, residueEntries, pdbEntries });
    }
  }
  return out;
}

const RCSB_HEADERS = { "Content-Type": "application/json", Accept: "application/json", "User-Agent": "Missense-Structural-Explorer/1.0" };

export interface EntryKinds {
  /** Entries that are amyloid fibrils (RCSB keyword or title). */
  fibrils: Set<string>;
  /** Entries whose primary biological assembly is a monomer, so any interface in them is packing. */
  crystals: Set<string>;
}

/**
 * The fibril and crystal-packing entries among `ids` (lower-case), or null when RCSB could not be
 * read. One batched GraphQL request per 400 ids carries both the entry keyword/title and the primary
 * assembly's polymer-instance count, so the crystal check adds no extra round trip.
 */
async function readEntryKinds(ids: string[], epoch: number): Promise<EntryKinds | null> {
  const localFibril = new Map<string, boolean>();
  const localCrystal = new Map<string, boolean>();
  const unknown: string[] = [];
  for (const id of ids) {
    const f = fibrilCache.get(id);
    const c = crystalCache.get(id);
    if (f !== undefined && c !== undefined) {
      localFibril.set(id, f);
      localCrystal.set(id, c);
    } else {
      unknown.push(id);
    }
  }
  for (let i = 0; i < unknown.length; i += 400) {
    const batch = unknown.slice(i, i + 400);
    const upper = batch.map(id => id.toUpperCase());
    const query =
      `{entries(entry_ids:${JSON.stringify(upper)}){rcsb_id struct{title} struct_keywords{pdbx_keywords}}` +
      ` assemblies(assembly_ids:${JSON.stringify(upper.map(id => `${id}-1`))}){rcsb_id pdbx_struct_assembly{oligomeric_details} rcsb_assembly_info{polymer_entity_instance_count}}}`;
    try {
      const res = await fetchWithRetry("https://data.rcsb.org/graphql", { method: "POST", headers: RCSB_HEADERS, body: JSON.stringify({ query }), timeout: 15000 }, 2);
      if (!res.ok) return null;
      const body: any = await res.json();
      const entries: any[] = Array.isArray(body?.data?.entries) ? body.data.entries : [];
      if (!entries.length) return null;
      const batchFibril = new Map<string, boolean>();
      for (const e of entries) if (typeof e?.rcsb_id === "string") batchFibril.set(e.rcsb_id.toLowerCase(), isFibrilEntry(e));
      // An id RCSB does not return (obsoleted) reads as native: nothing says it is a fibril.
      for (const id of batch) if (!batchFibril.has(id)) batchFibril.set(id, false);
      // The primary assembly (`-1`): a monomer means any listed interface is crystal packing.
      const assemblies: any[] = Array.isArray(body?.data?.assemblies) ? body.data.assemblies : [];
      const batchCrystal = new Map<string, boolean>();
      for (const a of assemblies) {
        if (typeof a?.rcsb_id !== "string") continue;
        const id = a.rcsb_id.toLowerCase().replace(/-\d+$/, "");
        const count = a?.rcsb_assembly_info?.polymer_entity_instance_count;
        const oligo = a?.pdbx_struct_assembly?.oligomeric_details;
        batchCrystal.set(id, count === 1 || (typeof oligo === "string" && /monomeric/i.test(oligo)));
      }
      // No assembly row, or a multi-chain assembly: not a crystal contact.
      for (const id of batch) if (!batchCrystal.has(id)) batchCrystal.set(id, false);
      for (const [id, isFibril] of batchFibril) {
        localFibril.set(id, isFibril);
        if (epoch === clearEpoch) fibrilCache.set(id, isFibril);
      }
      for (const [id, isCrystal] of batchCrystal) {
        localCrystal.set(id, isCrystal);
        if (epoch === clearEpoch) crystalCache.set(id, isCrystal);
      }
    } catch (err: any) {
      if (err?.name === "AbortError") throw err;
      return null;
    }
  }
  return {
    fibrils: new Set(ids.filter(id => localFibril.get(id))),
    crystals: new Set(ids.filter(id => localCrystal.get(id))),
  };
}

/** Gene and non-human organism per partner accession, from UniProt. An accession not read stays unnamed. */
async function readSpecies(accessions: string[], epoch: number): Promise<Map<string, { gene: string | null; organism: string | null }>> {
  const local = new Map<string, { gene: string | null; organism: string | null }>();
  const unknown: string[] = [];
  for (const a of accessions) {
    const hit = speciesCache.get(a);
    if (hit) local.set(a, hit);
    else unknown.push(a);
  }
  const batch = unknown.slice(0, 100);
  if (!batch.length) return local;
  try {
    const res = await fetchWithRetry(
      `https://rest.uniprot.org/uniprotkb/accessions?accessions=${batch.join(",")}&fields=accession,gene_primary,organism_name,organism_id&format=json`,
      { headers: { Accept: "application/json", "User-Agent": "Missense-Structural-Explorer/1.0" }, timeout: 15000 },
      2
    );
    if (!res.ok) return local;
    const body: any = await res.json();
    for (const r of Array.isArray(body?.results) ? body.results : []) {
      if (typeof r?.primaryAccession !== "string") continue;
      const taxon = Number(r?.organism?.taxonId);
      const name = r?.organism?.commonName ?? r?.organism?.scientificName;
      const entry = {
        gene: typeof r?.genes?.[0]?.geneName?.value === "string" ? r.genes[0].geneName.value : null,
        organism: taxon === 9606 || typeof name !== "string" ? null : name,
      };
      const acc = r.primaryAccession.toUpperCase();
      local.set(acc, entry);
      if (epoch === clearEpoch) speciesCache.set(acc, entry);
    }
  } catch (err: any) {
    if (err?.name === "AbortError") throw err;
  }
  return local;
}

/**
 * One partner's interface as a variant sees it: per-residue support counts, the variant's own entries,
 * and, when coverage was read, the entries that model the variant residue at all and the stretches no
 * entry of this pair models.
 */
export function observedFor(
  p: PdbeInterfacePartner,
  ownAccession: string,
  position: number | null,
  coverage: ResidueCoverage | null = null
): {
  accession: string;
  name: string;
  residues: number[];
  support: number[];
  residueEntries: string[][];
  pdbEntries: string[];
  homomeric: boolean;
  artefact: string | null;
  context: "native" | "fibril" | "crystal" | "peptide";
  gene: string | null;
  organism: string | null;
  variantAtInterface: boolean;
  variantEntries: string[];
  modelledEntries?: string[];
  unmodelled?: Array<{ start: number; end: number }>;
} {
  const own = ownAccession.toUpperCase().replace(/-\d+$/, "");
  const idx = position === null ? -1 : p.residues.indexOf(position);
  // A residue PDBe lists with no interacting entry named still counts once: it is at the interface somewhere.
  const support = p.residueEntries.map(e => Math.max(1, e.length));
  const variantEntries = idx >= 0 ? p.residueEntries[idx] : [];
  // An entry with the residue at its interface models it, whatever the coverage list says.
  const modelled = coverage && position !== null
    ? {
        modelledEntries: [...new Set([...entriesModelling(coverage.entries, p.pdbEntries, position), ...variantEntries])].sort(),
        unmodelled: unmodelledStretches(coverage, p.pdbEntries),
      }
    : {};
  return {
    accession: p.accession,
    name: p.name,
    residues: p.residues,
    support,
    residueEntries: p.residueEntries,
    pdbEntries: p.pdbEntries,
    homomeric: p.accession.toUpperCase().replace(/-\d+$/, "") === own,
    artefact: p.artefact,
    context: p.context,
    gene: p.gene,
    organism: p.organism,
    variantAtInterface: idx >= 0,
    variantEntries,
    ...modelled,
  };
}

export async function fetchPdbeInterfaces(uniprotId: string, signal?: AbortSignal): Promise<PdbeInterfaceLookup> {
  const accession = uniprotId.trim().toUpperCase();
  if (!ACCESSION_RE.test(accession)) {
    return { status: "error", partners: [], reason: "The UniProt accession is not in a form PDBe accepts." };
  }
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("This operation was aborted", "AbortError");
  }
  const hit = cache.get(accession);
  if (hit) return hit;

  try {
    return await sharedFlight(
      flights,
      accession,
      async () => {
        const epoch = clearEpoch;
        const hitInner = cache.get(accession);
        if (hitInner) return hitInner;
        const response = await fetchWithRetry(
          `https://www.ebi.ac.uk/pdbe/graph-api/uniprot/interface_residues/${accession}`,
          { headers: { Accept: "application/json", "User-Agent": "Missense-Structural-Explorer/1.0" }, timeout: 15000 }
        );
        if (response.status === 404) {
          const none: PdbeInterfaceLookup = { status: "none", partners: [] };
          if (epoch === clearEpoch) cache.set(accession, none);
          return none;
        }
        if (!response.ok) {
          return { status: "error", partners: [], reason: `PDBe answered HTTP ${response.status}.` };
        }
        const parsed = parsePdbeInterfaces(await response.json(), accession);
        if (!parsed.length) {
          const none: PdbeInterfaceLookup = { status: "none", partners: [] };
          if (epoch === clearEpoch) cache.set(accession, none);
          return none;
        }
        const bareOf = (a: string) => a.toUpperCase().replace(/-\d+$/, "");
        const [kinds, species, coverage] = await Promise.all([
          readEntryKinds([...new Set(parsed.flatMap(p => p.pdbEntries))], epoch),
          readSpecies([...new Set(parsed.filter(p => !p.artefact).map(p => bareOf(p.accession)))], epoch),
          fetchResidueCoverage(accession),
        ]);
        const named = parsed.map(p => {
          const sp = species.get(bareOf(p.accession));
          return sp ? { ...p, gene: sp.gene, organism: sp.organism } : p;
        });
        const split = splitEntryContexts(named, kinds ?? { fibrils: new Set(), crystals: new Set() }, coverage);
        // Peptide separation requires both the query protein's full length and observed residue ranges
        // for every biological native entry. If PDBe coverage failed or omitted an entry, do not claim
        // peptideChecked=true (otherwise an unchecked short peptide could pass as a native contact).
        const peptideChecked = Boolean(
          coverage &&
          (coverage.length ?? 0) > 0 &&
          split.every(p => p.artefact || p.context !== "native" || p.pdbEntries.every(id => (coverage.entries.get(id)?.length ?? 0) > 0))
        );
        const result: PdbeInterfaceLookup = {
          status: "ok",
          partners: split,
          entryKinds: kinds ? "ok" : "failed",
          crystalChecked: Boolean(kinds),
          peptideChecked,
          coverage,
        };
        // Cached only when the entry-kind, coverage, and peptide checks answered: an unchecked list
        // would hide fibrils, crystal contacts, short peptides or unmodelled residues for a week.
        // Also evict any partial coverage entry from pdbe-coverage so a retry can recover cleanly.
        if (kinds && coverage && peptideChecked && epoch === clearEpoch) cache.set(accession, result);
        else if (!peptideChecked && epoch === clearEpoch) dropResidueCoverageCache(accession);
        return result;
      },
      { signal }
    );
  } catch (err: any) {
    if (signal?.aborted || err?.name === "AbortError") throw err;
    return { status: "error", partners: [], reason: "PDBe did not answer." };
  }
}
