// ============================================================================
// 17. Shared Wire & Payload Models
// ============================================================================

export interface NearestResidue {
  name: string;
  distance: string;
  properties: string;
  role: string;
  classBadge: string;
  source?: "curated" | "computed";
}

export interface PdbHomolog {
  pdbId: string;
  /** Author chain for the matched RCSB polymer entity; absent if entity-to-chain mapping is unknown. */
  chainId?: string;
  /** RCSB search relevance score — not identity. */
  score: number;
  /** Sequence identity (%) from the alignment; null when RCSB returned no match context. */
  identity: number | null;
  /** Aligned length as % of the query; null when not reported. */
  coverage: number | null;
  title: string;
  organism: string;
  method: string;
  resolution: number | null;
  isHuman: boolean;
  unpStart?: number;
  structStart?: number;
  querySeqFrom?: number;
  querySeqTo?: number;
  /** The mapped or aligned range (`querySeqFrom`–`querySeqTo`) includes the variant position. */
  coversPosition?: boolean;
  /**
   * Whether this entry has coordinates at the variant residue (PDBe unipdb, best chain). A range that
   * covers the position can still leave it unresolved (ABCG1 Gly358 in all five entries). Absent when
   * not known: PDBe did not list the entry (a homolog of another protein) or did not answer.
   */
  modelsPosition?: boolean;
  /** How this entry was discovered: direct UniProt→PDB mapping (PDBe) or sequence search (RCSB). */
  source?: "pdbe" | "rcsb";
  /** True when PDBe directly maps this PDB entry to the queried UniProt accession. */
  directMapping?: boolean;
}

/**
 * Where the coordinates in an analysis came from.
 *
 * Single source for the strings the producers (`core-data-fetcher`, `payload-assembler`, the
 * pipeline state factory) and the reader that names the structure in the UI
 * (`ResidueEnvironmentPanel`) each used to carry their own copy of. With a copy on both sides,
 * renaming one silently degraded the other to a generic sentence; both refer here now.
 *
 * The wire format stays a free-form string — a payload from an older or newer server must not
 * fail to parse — so readers narrow with `isPdbSource` and say nothing about a source they do
 * not recognise, rather than guessing.
 */
export const PDB_SOURCE_RCSB = "RCSB PDB";

export const PDB_SOURCE_ALPHAFOLD = "AlphaFold";

export const PDB_SOURCES = [PDB_SOURCE_RCSB, PDB_SOURCE_ALPHAFOLD] as const;

export type PdbSource = (typeof PDB_SOURCES)[number];

export function isPdbSource(value: unknown): value is PdbSource {
  return typeof value === "string" && (PDB_SOURCES as readonly string[]).includes(value);
}
