export type AminoAcid1 =
  | "A" | "R" | "N" | "D" | "C"
  | "Q" | "E" | "G" | "H" | "I"
  | "L" | "K" | "M" | "F" | "P"
  | "S" | "T" | "W" | "Y" | "V";

export const AMINO_ACID_1_TO_3: Record<string, string> = {
  "A": "ALA", "R": "ARG", "N": "ASN", "D": "ASP", "C": "CYS",
  "Q": "GLN", "E": "GLU", "G": "GLY", "H": "HIS", "I": "ILE",
  "L": "LEU", "K": "LYS", "M": "MET", "F": "PHE", "P": "PRO",
  "S": "SER", "T": "THR", "W": "TRP", "Y": "TYR", "V": "VAL"
};

export function isCanonicalAminoAcid1(code: string): code is AminoAcid1 {
  return Object.prototype.hasOwnProperty.call(AMINO_ACID_1_TO_3, code);
}

export const AMINO_ACID_1_TO_3_TITLE: Record<string, string> = {
  "A": "Ala", "R": "Arg", "N": "Asn", "D": "Asp", "C": "Cys",
  "Q": "Gln", "E": "Glu", "G": "Gly", "H": "His", "I": "Ile",
  "L": "Leu", "K": "Lys", "M": "Met", "F": "Phe", "P": "Pro",
  "S": "Ser", "T": "Thr", "W": "Trp", "Y": "Tyr", "V": "Val"
};

export const AMINO_ACID_FULL_NAME: Record<string, string> = {
  "A": "Alanine", "R": "Arginine", "N": "Asparagine", "D": "Aspartate", "C": "Cysteine",
  "Q": "Glutamine", "E": "Glutamate", "G": "Glycine", "H": "Histidine", "I": "Isoleucine",
  "L": "Leucine", "K": "Lysine", "M": "Methionine", "F": "Phenylalanine", "P": "Proline",
  "S": "Serine", "T": "Threonine", "W": "Tryptophan", "Y": "Tyrosine", "V": "Valine"
};

/** Title-case names only ("Arg"), for sources whose spelling must match exactly. */
export const AMINO_ACID_TITLE_3_TO_1: Record<string, string> = {
  "Ala": "A", "Arg": "R", "Asn": "N", "Asp": "D", "Cys": "C",
  "Gln": "Q", "Glu": "E", "Gly": "G", "His": "H", "Ile": "I",
  "Leu": "L", "Lys": "K", "Met": "M", "Phe": "F", "Pro": "P",
  "Ser": "S", "Thr": "T", "Trp": "W", "Tyr": "Y", "Val": "V"
};

export const AMINO_ACID_3_TO_1: Record<string, string> = {
  "ALA": "A", "ARG": "R", "ASN": "N", "ASP": "D", "CYS": "C",
  "GLN": "Q", "GLU": "E", "GLY": "G", "HIS": "H", "ILE": "I",
  "LEU": "L", "LYS": "K", "MET": "M", "PHE": "F", "PRO": "P",
  "SER": "S", "THR": "T", "TRP": "W", "TYR": "Y", "VAL": "V",
  ...AMINO_ACID_TITLE_3_TO_1,
};

export const CLINVAR_AA_MAP: Record<string, string> = {
  "ala": "a", "arg": "r", "asn": "n", "asp": "d", "cys": "c",
  "gln": "q", "glu": "e", "gly": "g", "his": "h", "ile": "i",
  "leu": "l", "lys": "k", "met": "m", "phe": "f", "pro": "p",
  "ser": "s", "thr": "t", "trp": "w", "tyr": "y", "val": "v"
};
