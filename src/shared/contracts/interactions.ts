export interface StringInteractionItem {
  partner: string;
  score: number;
}

/** A UniProt feature that maps a contact with another protein ("Interaction with UBA3"). */
export interface PpiInteractionSite {
  /** UniProt feature type: "Region", "Site", "Binding site" or "Motif". */
  type: string;
  start: number;
  end: number;
  /** The feature note, verbatim. */
  description: string;
  /** Gene-like tokens after "Interaction with", when the note names any. */
  partners: string[];
  containsVariant: boolean;
}

/**
 * How IntAct records one binary interaction: the detection methods and the studies behind it.
 * UniProt's "experiments" count is assay runs, often several assay versions in ONE paper (HuRI ran
 * three yeast two-hybrid versions), so it is never shown as independent replication.
 */
export interface IntactEvidence {
  /** Detection method names as IntAct gives them ("validated two hybrid", "anti tag coimmunoprecipitation"). */
  methods: string[];
  /** Distinct PubMed ids. */
  pubmed: string[];
  /** Every method is a two-hybrid variant: a binary screen, no co-purification or structure. */
  twoHybridOnly: boolean;
  /** The partner's organism as IntAct names it ("mouse"), when it is not human. */
  organism?: string | null;
}

/** A binary interaction UniProt curates from IntAct. */
export interface PpiCuratedInteraction {
  accession: string;
  gene: string | null;
  experiments: number | null;
  /** From IntAct itself; null when IntAct was not read or lists nothing for the pair. */
  evidence?: IntactEvidence | null;
  /** UniProt's flag: the partner is from another species (mouse Hspa5 for human SOD1). */
  organismDiffer?: boolean;
}

/**
 * Interface residues seen in solved structures for one partner (PDBe-KB), with the support for each.
 *
 * `pdbEntries` are the structures that contain this pair; `support[i]` is in how many of them
 * `residues[i]` is at the interface. A residue at the interface in one of eight structures is a
 * conformation- or crystal-dependent contact, not the same evidence as one seen in all eight; the
 * screen states the fraction and never collapses it to "at the interface".
 */
export interface ObservedInterface {
  accession: string;
  name: string;
  /** Interface residues on THIS protein, UniProt numbering, sorted. */
  residues: number[];
  /** Entries in which each residue is at the interface; same order as `residues`. */
  support: number[];
  /** PDB entries per interface residue, for merging partner accessions without double counting. */
  residueEntries?: string[][];
  /** Structures that contain this pair (lower-case PDB ids). */
  pdbEntries: string[];
  homomeric: boolean;
  /**
   * Not a biological partner: a construct tag (MBP, T4 lysozyme), a tool antibody or nanobody, or a
   * chain with no UniProt record. Never counted.
   */
  artefact: string | null;
  /**
   * "fibril": the pair as seen only in amyloid fibril structures, where every chain stacks on the next;
   * "crystal": the pair as seen only in entries whose biological assembly is a monomer, so the contact
   * is crystal packing; "native": every other structure. Absent on payloads written before the split
   * (re-read, not shown).
   */
  context?: "native" | "fibril" | "crystal" | "peptide";
  /** The partner's UniProt gene name, when read. */
  gene?: string | null;
  /** The partner's organism when it is not human (UniProt common name); null for human. */
  organism?: string | null;
  variantAtInterface: boolean;
  /** Entries in which the variant residue itself is at this interface. */
  variantEntries: string[];
  /**
   * Of `pdbEntries`, those whose model has coordinates for the variant residue (PDBe unipdb). This is
   * the denominator of "not at the interface": an entry that never modelled the residue says nothing
   * about it. Absent when coverage was not read.
   */
  modelledEntries?: string[];
  /** Stretches of this protein (UniProt numbering) that no entry of this pair models. */
  unmodelled?: Array<{ start: number; end: number }>;
}

export type PpiLookupStatus = "ok" | "failed" | "skipped";

/**
 * Partners and mapped sites for one variant (`POST /api/v1/ppi/binding-affinity`).
 *
 * Every section carries its own lookup outcome: an empty list is an answer only when its lookup is
 * "ok". The binding energy change is NOT here: it needs a wild-type complex and is requested on its
 * own (`PpiBindingShift`).
 */
export interface PpiBindingData {
  status: "success" | "unavailable" | "failed";
  gene: string;
  variant: string;
  uniprotId?: string;
  /** Variant residue number, UniProt numbering; null when the variant could not be parsed. */
  position?: number | null;
  /** STRING's functional network: the query's strongest partners by combined score (legacy field). */
  stringPartners: Array<{ partner: string; score: number }>;
  /**
   * STRING partners at or above `minScore`: the physical sub-network (evidence that the proteins
   * bind) and the functional network (any association). `limit` is how many rows were asked for:
   * when a list is that long, a partner missing from it is "not among the top N", not "no association".
   */
  string?: {
    physical: Array<{ partner: string; score: number }> | null;
    functional: Array<{ partner: string; score: number }> | null;
    limit: number;
    minScore: number;
  };
  /** STRING release that answered, when STRING reported one. */
  stringVersion?: string | null;
  /** UniProt SUBUNIT text, verbatim. */
  subunitComment?: string | null;
  curatedInteractions?: PpiCuratedInteraction[];
  interactionSites?: PpiInteractionSite[];
  /** Written by the earlier service; solved interfaces are now read from `MultimerData.experimental`. */
  observedInterfaces?: unknown[];
  sequenceLength?: number | null;
  /**
   * Outcome of each independent upstream lookup, so a consumer can tell an empty answer from no
   * answer at all. Absent (a payload cached before the field existed) means unknown.
   */
  lookups?: {
    stringPartners?: "ok" | "failed";
    stringPhysical?: "ok" | "failed";
    intact?: PpiLookupStatus;
    uniprot?: PpiLookupStatus;
    pdbe?: "ok" | "none" | "failed" | "skipped";
    /** Payloads written before the UniProt sites rewrite. */
    interfaceResidues?: PpiLookupStatus;
  };
  /** Written by the earlier service, which read no Region/Site features: never rendered as an answer. */
  interfaceResidues?: Array<{ pos: number; description: string; isVariantPosition: boolean }>;
  /** Written by the earlier service, which scored the variant model as the wild type: never rendered. */
  bindingShift?: unknown;
  error?: string;
}

/**
 * Predicted change in binding energy (`POST /api/v1/ppi/binding-shift`).
 *
 * DDMut-PPI scores a substitution against a WILD-TYPE complex, and was trained on experimental
 * wild types. The wild type is therefore a SOLVED complex in which the variant residue is at the
 * interface, best resolution first; only when none exists are the chains modelled, all wild type,
 * with Boltz-2. The variant complex is never used: it already carries the substitution.
 *
 * Sign: DDMut-PPI's own convention (Zhou et al., NAR 2024): ΔΔG ≤ 0 is reduced binding affinity.
 */
export interface PpiBindingShift {
  status: "ok" | "running" | "failed" | "not-applicable";
  gene: string;
  variant: string;
  ddgBind: number | null;
  unit: "kcal/mol";
  signConvention: "negative-weakens";
  predictor: string;
  /** The wild-type complex the value was computed on. */
  wildType: {
    source: "experimental" | "boltz-2-model";
    provenance: string;
    /** Model only. */
    ipTm: number | null;
    chains: Array<{ id: string; accession: string; gene: string | null }>;
    /** Experimental only: the entry, its method and resolution, and the variant's residue there. */
    pdbId?: string | null;
    method?: string | null;
    resolution?: number | null;
    /** Chain carrying the variant, author naming. */
    chain?: string | null;
    /** The variant residue's author number in that entry (may differ from UniProt numbering). */
    authorResidue?: number | null;
  } | null;
  mutation: string | null;
  reason?: string;
}
