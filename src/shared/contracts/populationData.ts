import type { ConstraintProvenance, RegionalConstraintStatus } from "../constraintSource.ts";

export interface GnomadConstraintData {
  provenance?: ConstraintProvenance;
  qualityFlags?: string[];
  /** Retained for traceability when QC withholds the usable values; never used by the engine. */
  rawMetrics?: { missense_z: number | null; oe_mis: number | null; pli: number | null; loeuf: number | null };
  expectedCounts?: { syn: number | null; mis: number | null; lof: number | null };
  loeufPercentile?: number | null;
  regionalRelease?: string;
  regionalSourceUrl?: string;
  regionalSourceSha256?: string;
  regionalStatus?: RegionalConstraintStatus;
  missense_z: number | null;
  oe_mis: number | null;
  pli: number | null;
  loeuf?: number | null;
  /** PP2 met under the calibrated regional rule. On payloads before `pp2Code`, the retired Z/o-e proxy. */
  isPP2Constrained: boolean;
  /** Calibrated PP2 strength from the variant's regional O/E (Chao et al. v3); `null` = assessed, below the band. */
  pp2Code?: "PP2" | "PP2_Moderate" | null;
  hasRegionalData?: boolean;
  regionalConstraint?: {
    isConstrained: boolean;
    oeRatio: number | null;
    pValue: number | null;
    regionText: string | null;
  } | null;
}

export interface GnomadFrequencyData {
  maxAF: number | null;
  groupMaxAF: number | null;
  genomeAF: number | null;
  exomeAF: number | null;
  genomeAC: number | null;
  exomeAC: number | null;
  genomeAN: number | null;
  exomeAN: number | null;
  nHomozygous: number | null;
  dataset: string;
  groupMaxAFIsFallback?: boolean;
  /** The gnomAD genetic-ancestry group holding `groupMaxAF` (gnomAD r4 only). */
  groupMaxPopulation?: string | null;
  /** gnomAD's joint filtering allele frequency (FAF95) over the grpmax groups, the BA1/BS1 input. */
  faf95?: number | null;
  faf95Population?: string | null;
  /**
   * Present only on the local dbNSFP record, naming WHY it stands in for the remote gnomAD query:
   * `grace` — gnomAD did not answer within the run's 8 s grace window — or `fault` — the gnomAD
   * query failed. Three stand-in shapes used to word all the same ("did not answer in time"), and
   * one of them (a fault) was reported as a plain `ok` with no trace on the payload.
   */
  standIn?: "grace" | "fault" | null;
  /**
   * Present only when the input was a protein change that more than one nucleotide allele can
   * produce (`locusResolution.failureKind === "multiple-candidates"`). gnomAD was then read once per
   * candidate allele, and the single-allele fields above stay empty: no allele was selected.
   */
  candidates?: GnomadCandidateReading[] | null;
}

/** gnomAD's answer for ONE candidate allele of a protein-only input. */
export interface GnomadCandidateReading {
  /** The candidate's GRCh38 gnomAD id, or null when its GRCh38 position could not be verified. */
  id: string | null;
  /** The GRCh37 id the candidate was found under (MyVariant.info / dbNSFP); null when only ProtVar named it. */
  grch37Id: string | null;
  /**
   * `found` — gnomAD holds a record; `not-found` — gnomAD answered "variant not found";
   * `not-lifted` — no verified GRCh38 position, so gnomAD was not asked; `failed` — the query failed.
   */
  outcome: "found" | "not-found" | "not-lifted" | "failed";
  /** gnomAD's record for this allele when `found`. */
  frequency: Omit<GnomadFrequencyData, "candidates" | "standIn"> | null;
  /** Why the candidate has no reading, for `not-lifted` and `failed`. */
  detail?: string | null;
  /** All of Us counts for this allele from the local dbNSFP store; they can only withhold PM2 (`pm2Hold`). */
  allOfUs?: CandidateAllOfUs | null;
  /** The nucleotide change on its transcript, "ENST…:c.1138G>C", when it is known. */
  cdna?: string | null;
}

/** One candidate allele's All of Us reading, or which absence it is (the `AouLookup` vocabulary). */
export interface CandidateAllOfUs {
  localTable: "found" | "absent" | "not-installed" | "failed" | "invalid";
  frequency: AouFrequencyData | null;
}

export interface AouFrequencyData {
  aouAC: number | null;
  aouAN: number | null;
  aouHet: number | null;
  aouHom: number | null;
}
