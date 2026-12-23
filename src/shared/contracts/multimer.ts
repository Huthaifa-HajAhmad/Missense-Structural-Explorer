import type { ObservedInterface } from "./interactions.ts";

/**
 * Quaternary assembly for one variant (`POST /api/v1/structure/multimer`).
 *
 * `status` separates the four answers a curator must not confuse: a model was built ("success"),
 * the curated record states a monomer ("monomeric"), this app does not model what the record states
 * ("not-modelled", with `notModelledReason`), and the provider failed ("failed", with `error`).
 * "No SUBUNIT record" is "not-modelled"/"unstated" — never "monomeric".
 */
export type MultimerStatus = "success" | "monomeric" | "not-modelled" | "failed" | "not-requested" | "running";

/**
 * Why a complex prediction returned no model. Kept apart because they mean different things to a
 * reader: a timeout or a network fault is worth trying again; a rejection is a property of the input.
 */
export interface MultimerModelFailure {
  kind: "timeout" | "http" | "rejected" | "network" | "no-model" | "job-failed";
  httpStatus?: number | null;
  detail?: string | null;
}

export type MultimerNotModelledReason =
  | "unstated"
  | "interactions-only"
  | "complex"
  | "heteromer-partner"
  | "heteromer-stoichiometry"
  | "too-many-chains"
  | "reference-mismatch"
  | "no-sequence";

export interface MultimerAssemblyPartner {
  gene: string;
  accession: string | null;
  /** Where the accession came from: UniProt's curated INTERACTION list, or a reviewed human gene search. */
  resolvedBy: "interaction" | "swissprot" | null;
}

export interface MultimerAssemblyRecord {
  kind: "monomer" | "homomer" | "heteromer" | "complex" | "interactions-only" | "unstated";
  label: string;
  copies: number | null;
  homoAssumed: boolean;
  sentence: string | null;
  alsoStated: string[];
  partners: MultimerAssemblyPartner[];
  /** UniProt's evidence qualifier on the deciding sentence ("Probable", "By similarity"), verbatim. */
  qualifier?: string | null;
  /** Every assembly statement in the record, in order, each with its own qualifier. */
  statements?: SubunitStatementRecord[];
}

export interface SubunitStatementRecord {
  kind: "monomer" | "homomer" | "heteromer" | "complex";
  label: string;
  qualifier: string | null;
  sentence: string;
  partnerGenes: string[];
  /** A partner named as a family, not a gene ("other K-Cl cotransporters"); never resolved by guessing. */
  family: string | null;
}

export interface MultimerChain {
  id: string;
  accession: string;
  gene: string | null;
  length: number;
  carriesVariant: boolean;
}

export type MultimerExperimentalPartner = ObservedInterface;

export interface MultimerExperimentalInterfaces {
  status: "ok" | "none" | "error";
  reason?: string;
  partners: MultimerExperimentalPartner[];
  /** "failed": RCSB was not read, so amyloid fibril entries could not be told apart from native ones. */
  entryKinds?: "ok" | "failed";
  /** True when the biological-assembly check answered, so crystal-packing entries were told apart. */
  crystalChecked?: boolean;
  /** True when short query fragments were separated from native interfaces. */
  peptideChecked?: boolean;
  /** True when PDBe said which residues each entry models; false when it did not answer. */
  coverageChecked?: boolean;
  /**
   * Residue ranges (UniProt numbering) each entry of `partners` has coordinates for, keyed by
   * lower-case PDB id (PDBe unipdb, best chain). Views that count structures at residues other than
   * the variant divide by the entries that model that residue (`entriesModelling`). Absent when
   * `coverageChecked` is false; an entry PDBe did not list is absent too.
   */
  coverage?: Record<string, Array<[number, number]>>;
}

/**
 * The LocalFold hand-off: what the browser needs to fold this complex on the reader's own GPU.
 *
 * There is no endpoint behind localfold.org — Boltz-2 runs in the page, on WebGPU — so the app cannot
 * call it. What it can do is hand over the job and read the model back: this payload is the job file,
 * the page to open it on, and the size that decides whether a browser can finish it.
 */
export interface MultimerHandoff {
  /** localfold.org with Boltz-2 preselected (`?model=boltz2`). */
  url: string;
  /** Suggested name for the saved job file. */
  filename: string;
  /** AlphaFold 3 job JSON in the open-source dialect — what LocalFold's own job loader reads. */
  jobJson: string;
  /** Residues across every chain: what decides whether a browser can hold the fold. */
  residues: number;
  /** Past what a browser fold is expected to finish. Said, never used to refuse the hand-off. */
  tooLarge: boolean;
}

export interface MultimerData {
  status: MultimerStatus;
  gene: string;
  uniprotId: string;
  /** Display word for the stated assembly ("Homodimer", "Heterodimer", "Monomer", "Not stated"). */
  oligomericState: string;
  /** Chains actually submitted to the model (1 when nothing was modelled). */
  chainCount: number;
  chainIds: string[];
  complexPdb: string | null;
  ipTm: number | null;
  pTm: number | null;
  /** As the provider returned them: `resA` on chain A (the variant's chain), `resB` on a partner. */
  interfaceContacts: Array<{ resA: number; resB: number; distance: number }>;
  provenance: string;
  subunitComment?: string | null;
  error?: string;
  assembly?: MultimerAssemblyRecord;
  chains?: MultimerChain[];
  notModelledReason?: MultimerNotModelledReason;
  /** The variant's residue number on chain A; null when it could not be parsed. */
  variantPosition?: number | null;
  /** True when the variant residue itself makes a contact in the model; null with no model. */
  variantAtInterface?: boolean | null;
  experimental?: MultimerExperimentalInterfaces;
  /** Why the model is missing, when it was requested and did not come back. */
  failure?: MultimerModelFailure | null;
  /** Provider job still running (status "running"): ask again and the server resumes it. */
  jobId?: string | null;
  /** Present when the caller asked for it: the job to fold this complex in the reader's browser. */
  handoff?: MultimerHandoff;
}
