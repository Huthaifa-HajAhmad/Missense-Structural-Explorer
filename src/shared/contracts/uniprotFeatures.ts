export type UniprotFeatureType =
  | "DOMAIN" | "REGION" | "ACTIVE_SITE" | "BINDING" | "MUTAGEN" | "DISULFID" | "METAL" | "SITE"
  | (string & {});

/**
 * One evidence tag UniProt attaches to a feature: an ECO code, and where the claim comes from
 * (`PubMed` + id, `UniProtKB` + the accession it was transferred from, `PDB` + entry…). Kept because
 * the level of a site's evidence decides whether it may raise PM1: an "active site by similarity" is
 * a transfer from another protein, not an observation in this one.
 */
export interface UniprotFeatureEvidence {
  code: string;
  source?: string;
  id?: string;
}

export interface UniprotFeatureItem {
  type: UniprotFeatureType;
  description: string;
  start: number;
  end: number;
  interproId?: string;
  /** UniProt's evidence tags; absent on payloads cached before they were read, empty when none is cited. */
  evidence?: UniprotFeatureEvidence[];
  /** Natural variant / mutagenesis residue change (`L` -> `F`). */
  change?: { from: string; to: string[] };
}

/** A secondary-structure element UniProt derives from a PDB entry (Helix / Beta strand / Turn). */
export interface SecondaryStructureElement {
  kind: "helix" | "strand" | "turn";
  start: number;
  end: number;
  pdb?: string;
}

/**
 * A member-database signature match (Pfam, Gene3D, CDD, PANTHER…) on this entry's sequence, with its
 * InterPro entry when it has one. Read from UniParc's sequence features, which carry real residue
 * ranges — UniProtKB's own InterPro cross-references carry only names.
 */
export interface DomainMatch {
  database: string;
  accession: string;
  interpro: { id: string; name: string } | null;
  /**
   * InterPro entry type (`domain`, `family`, `homologous_superfamily`, `conserved_site`, `binding_site`,
   * `active_site`, `ptm`, `repeat`). Unset when InterPro did not answer or the match has no entry.
   * It, not the database name, decides whether a match is drawn as a domain or as a site motif.
   */
  entryType?: string;
  locations: Array<{ start: number; end: number }>;
}

export interface UniprotFeaturesData {
  features: UniprotFeatureItem[];
  /**
   * UniProt's single mature `Chain` (initiator Met removed, signal peptide cleaved), when the entry has exactly one.
   * Residues are numbered on the canonical sequence everywhere; this is only what turns residue 5 into the
   * processed protein's residue 4 for a reader who knows the variant from older literature (SOD1 "A4V").
   * Absent on payloads cached before it was read.
   */
  processedChain?: { start: number; end: number } | null;
  geneName?: string;
  subunitComment?: string | null;
  isMultimer?: boolean;
  sequenceLength?: number;
  interactionPartners?: Array<{ accession: string; gene: string | null; experiments: number | null }>;
  /** Swiss-Prot (reviewed) or TrEMBL; absent on payloads cached before it was read. */
  reviewed?: boolean;
  entryVersion?: number | null;
  lastAnnotationUpdate?: string | null;
  secondaryStructure?: SecondaryStructureElement[];
  /** InterPro member-database matches from UniParc; `domainMatchesStatus` says whether they were read. */
  domainMatches?: DomainMatch[];
  domainMatchesStatus?: "ok" | "error" | "unsupported";
  /** `error`: InterPro entry types were not read, so matches are routed by database convention. */
  entryTypesStatus?: "ok" | "error";
  uniparcId?: string | null;
}

export interface DisruptionPredictorResult {
  structureLabel?: string;
  /** Why the site could not be read at all; absent when it was. */
  unavailableReason?: string;
  /** AlphaFold pLDDT at the site; null when the structure was experimental (see `bFactorKind`). */
  plddt: number | null;
  /** The site Cα's raw B column, and what it holds: pLDDT or a crystallographic temperature factor. */
  bFactor?: number | null;
  bFactorKind?: "plddt" | "temperature-factor" | "unknown";
  burialStatus?: "core" | "surface" | "boundary";
  neighborCount?: number;
  rsa?: number | null;
  sasa?: number | null;
  /** Why accessibility was not measured, when the SASA step failed. */
  sasaUnavailableReason?: string;
}
