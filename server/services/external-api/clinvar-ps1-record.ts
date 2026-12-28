/**
 * clinvar-ps1-record.ts — which ClinVar record, if any, supports PS1.
 *
 * PS1 reads: "the same amino acid change as a variant already ESTABLISHED as pathogenic, reached by a
 * different nucleotide change" (Richards et al. 2015). Four things must hold, and the old rule checked
 * only the first:
 *
 *   1. a DIFFERENT nucleotide change from the one being analysed, proven rather than assumed;
 *   2. the record asserts **Pathogenic**, not merely "Likely pathogenic", which is by definition not
 *      established;
 *   3. the assertion is not qualified as **low penetrance** or as a **risk allele**. A low-penetrance
 *      allele does cause disease, but many carriers never develop it; a risk allele only raises
 *      susceptibility. Either way the variant being analysed does not inherit that weaker claim, so it
 *      is not what PS1's Strong weight was written for;
 *   4. the record carries at least **one ClinVar review star**, meaning somebody stated the criteria
 *      they used. A zero-star record ("no assertion criteria provided") is a claim with no shown work.
 *
 * Without 2 to 4, a single unreviewed submission at another allele of the same residue awarded Strong
 * pathogenic evidence. Records that fail 2, 3 or 4 are still returned, marked `counted: false`, so the
 * reason PS1 was not applied can be shown instead of the criterion appearing or vanishing in silence.
 *
 * The caller in `clinvar.ts` has already narrowed the candidates to the same amino acid change; this
 * module never checks the protein change itself.
 */
import { REFSEQ_CHROMOSOME_ACCESSIONS } from "../../../src/shared/assembly.ts";
import { assertsPathogenic, classifyClinvar, clinvarReviewStars, type ClinvarStars } from "../../../src/shared/clinvarClassification.ts";

/** The least a record must be reviewed for PS1 to lean on it: one star, i.e. criteria were stated. */
const PS1_MIN_STARS = 1;

export interface NormalizedSpdi {
  contig: string;
  pos0: number;
  del: string;
  ins: string;
}

/** RefSeq GRCh38 chromosome accession → contig name. */
function contigOfRefSeq(accession: string): string | null {
  return (REFSEQ_CHROMOSOME_ACCESSIONS.GRCh38 as Record<string, string | undefined>)[accession.trim().toUpperCase()] ?? null;
}

function trimSpdiPadding(contig: string, pos0: number, delRaw: string, insRaw: string): NormalizedSpdi | null {
  if (!Number.isInteger(pos0) || pos0 < 0) return null;
  let del = delRaw.toUpperCase();
  let ins = insRaw.toUpperCase();
  if (!/^[ACGT]*$/.test(del) || !/^[ACGT]*$/.test(ins)) return null;
  if (del.length === 0 && ins.length === 0) return null;
  let pos = pos0;
  while (del.length > 0 && ins.length > 0 && del[del.length - 1] === ins[ins.length - 1]) {
    del = del.slice(0, -1);
    ins = ins.slice(0, -1);
  }
  while (del.length > 0 && ins.length > 0 && del[0] === ins[0]) {
    del = del.slice(1);
    ins = ins.slice(1);
    pos += 1;
  }
  if (del === ins) return null;
  return { contig, pos0: pos, del, ins };
}

export function parseCanonicalSpdi(raw: string | null | undefined): NormalizedSpdi | null {
  if (!raw) return null;
  const parts = raw.trim().split(":");
  if (parts.length !== 4) return null;
  const [seq, posStr, del, ins] = parts;
  if (!/^\d+$/.test(posStr)) return null;
  const contig = contigOfRefSeq(seq);
  if (!contig) return null;
  return trimSpdiPadding(contig, Number.parseInt(posStr, 10), del, ins);
}

export function normalizeCoordinateToSpdi(coord: {
  chrom: string;
  pos: number;
  ref: string;
  alt: string;
  assembly?: string | null;
}): NormalizedSpdi | null {
  if ((coord.assembly ?? "GRCh38") !== "GRCh38") return null;
  if (!Number.isInteger(coord.pos) || coord.pos < 1) return null;
  const rawChrom = coord.chrom.replace(/^chr/i, "").toUpperCase();
  const contig = rawChrom === "M" ? "MT" : rawChrom;
  if (!/^(?:[1-9]|1\d|2[0-2]|X|Y|MT)$/.test(contig)) return null;
  return trimSpdiPadding(contig, coord.pos - 1, coord.ref, coord.alt);
}

export function sameNormalizedSpdi(a: NormalizedSpdi, b: NormalizedSpdi): boolean {
  return a.contig === b.contig && a.pos0 === b.pos0 && a.del === b.del && a.ins === b.ins;
}

const COMBINATION_OBJ_TYPES = new Set([
  "haplotype",
  "genotype",
  "compound heterozygote",
  "diplotype",
  "phase unknown",
  "distinct chromosomes",
]);

const SINGLE_ALLELE_OBJ_TYPES = new Set([
  "single nucleotide variant",
  "snv",
  "deletion",
  "insertion",
  "indel",
  "delins",
  "duplication",
  "tandem duplication",
  "microsatellite",
  "inversion",
]);

/**
 * True only when a ClinVar ESummary represents a single allele rather than a combination record
 * (haplotype, genotype, compound heterozygote, diplotype, multi-element variation_set, etc.) (#354).
 */
export function isSingleAlleleClinvarEntry(
  entry: { obj_type?: string | null; variation_set?: ReadonlyArray<unknown> },
  title = "",
): boolean {
  if (Array.isArray(entry.variation_set) && entry.variation_set.length > 1) return false;
  if (/;\s*|\bc\.\[|\bp\.\[/i.test(title)) return false;
  const objType = (entry.obj_type ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  if (COMBINATION_OBJ_TYPES.has(objType)) return false;
  if (objType !== "") return SINGLE_ALLELE_OBJ_TYPES.has(objType);
  return (entry.variation_set?.length ?? 0) <= 1;
}

interface ParsedSnv { kind: "snv"; pos: number; ref: string; alt: string }
interface ParsedExplicitDelIns { kind: "explicit"; start: number; del: string; ins: string }
interface ParsedBlindDelIns { kind: "blind"; start: number; end: number; ins: string }

function parseCodingChange(raw: string): ParsedSnv | ParsedExplicitDelIns | ParsedBlindDelIns | null {
  const s = raw.trim().toLowerCase();
  const snv = /^c\.(\d+)([acgt])>([acgt])$/.exec(s);
  if (snv) {
    if (snv[2].toLowerCase() === snv[3].toLowerCase()) return null;
    return { kind: "snv", pos: Number.parseInt(snv[1], 10), ref: snv[2].toUpperCase(), alt: snv[3].toUpperCase() };
  }
  const explicit = /^c\.(\d+)(?:_(\d+))?del([acgt]+)ins([acgt]+)$/.exec(s);
  if (explicit) {
    const start = Number.parseInt(explicit[1], 10);
    const end = explicit[2] ? Number.parseInt(explicit[2], 10) : start;
    const delRaw = explicit[3].toUpperCase();
    const insRaw = explicit[4].toUpperCase();
    if (end - start + 1 !== delRaw.length || delRaw.length !== insRaw.length) return null;
    const trimmed = trimSpdiPadding("tx", start - 1, delRaw, insRaw);
    return trimmed ? { kind: "explicit", start: trimmed.pos0 + 1, del: trimmed.del, ins: trimmed.ins } : null;
  }
  const blind = /^c\.(\d+)(?:_(\d+))?delins([acgt]+)$/.exec(s);
  if (blind) {
    const start = Number.parseInt(blind[1], 10);
    const end = blind[2] ? Number.parseInt(blind[2], 10) : start;
    if (end < start || blind[3].length !== end - start + 1) return null;
    return { kind: "blind", start, end, ins: blind[3].toUpperCase() };
  }
  return null;
}

/**
 * Transcript-only distinctness check used only when comparable genomic SPDIs are unavailable (#342).
 * Refuses ambiguous blind `delins` replacements that cannot be proven distinct without the reference codon.
 */
function areTranscriptChangesUnambiguouslyDistinct(aRaw: string, bRaw: string): boolean {
  if (aRaw.trim().toLowerCase() === bRaw.trim().toLowerCase()) return false;
  const a = parseCodingChange(aRaw);
  const b = parseCodingChange(bRaw);
  if (!a || !b) return false;
  if (a.kind !== "blind" && b.kind !== "blind") {
    const na = a.kind === "snv" ? { start: a.pos, del: a.ref, ins: a.alt } : { start: a.start, del: a.del, ins: a.ins };
    const nb = b.kind === "snv" ? { start: b.pos, del: b.ref, ins: b.alt } : { start: b.start, del: b.del, ins: b.ins };
    return na.start !== nb.start || na.del !== nb.del || na.ins !== nb.ins;
  }
  if (a.kind === "blind" && b.kind === "blind") {
    if (a.end < b.start || b.end < a.start) return true;
    if (a.start === b.start && a.end === b.end) return a.ins !== b.ins;
    return false;
  }
  const compareBlind = (blind: ParsedBlindDelIns, other: ParsedSnv | ParsedExplicitDelIns): boolean => {
    if (other.kind !== "snv") return false;
    if (other.pos < blind.start || other.pos > blind.end) return true;
    if (blind.ins.length !== blind.end - blind.start + 1) return false;
    return blind.ins[other.pos - blind.start] !== other.alt;
  };
  return a.kind === "blind" ? compareBlind(a, b as ParsedSnv | ParsedExplicitDelIns) : compareBlind(b as ParsedBlindDelIns, a);
}

export interface Ps1Candidate {
  id: string;
  cleanTitle: string;
  entry: {
    obj_type?: string | null;
    germline_classification?: { description?: string; review_status?: string };
    variation_set?: Array<{ canonical_spdi?: string }>;
  };
}

/** What PS1 found at this residue: the strongest other record, and whether it qualifies. */
export interface Ps1Record {
  uid: string;
  classification: string;
  reviewStatus: string;
  stars: ClinvarStars;
  /** True only when every PS1 condition held. The criterion is recorded from this and nothing else. */
  counted: boolean;
  /** Plain-English reason it did not count. Empty when it did. */
  reason: string;
}

export interface Ps1Selection {
  /** The analysed allele's own coding notation, needed for transcript-only fallback proof. */
  matchedCoding: string | null;
  matchedTranscript: { full: string; base: string } | null;
  matchedSpdis: string[];
  /** Optional pre-normalized GRCh38 SPDI(s) for novel alleles or matched entries lacking summary SPDI. */
  matchedNormalizedSpdis?: NormalizedSpdi[];
  /** Matched ClinVar Variation ID, or `null` when the queried allele itself is absent from ClinVar (#342). */
  matchedId: string | null;
  codingOf: (title: string) => string | null;
  transcriptOf: (text: string) => { full: string; base: string } | null;
  spdisOf: (entry: Ps1Candidate["entry"]) => string[];
}

function matchedSpdisOf(sel: Ps1Selection): NormalizedSpdi[] {
  const out: NormalizedSpdi[] = [...(sel.matchedNormalizedSpdis ?? [])];
  for (const raw of sel.matchedSpdis) {
    const parsed = parseCanonicalSpdi(raw);
    if (parsed && !out.some(existing => sameNormalizedSpdi(existing, parsed))) out.push(parsed);
  }
  return out;
}

function isDistinctAllele(other: Ps1Candidate, sel: Ps1Selection, mineSpdis: NormalizedSpdi[]): boolean {
  const rawOtherSpdis = sel.spdisOf(other.entry);
  const otherSpdis = rawOtherSpdis.map(parseCanonicalSpdi).filter((s): s is NormalizedSpdi => s !== null);
  if (mineSpdis.length > 0 && otherSpdis.length > 0) {
    return !mineSpdis.some(m => otherSpdis.some(o => sameNormalizedSpdi(m, o)));
  }
  if (sel.matchedSpdis.length > 0 && rawOtherSpdis.length > 0) {
    const normMine = new Set(sel.matchedSpdis.map(s => s.trim().toUpperCase()));
    if (rawOtherSpdis.some(s => normMine.has(s.trim().toUpperCase()))) return false;
  }
  if (!sel.matchedCoding) return false;
  const otherCoding = sel.codingOf(other.cleanTitle);
  if (!otherCoding) return false;
  const otherTranscript = sel.transcriptOf(other.cleanTitle);
  if (
    !sel.matchedTranscript || !otherTranscript ||
    !sel.matchedTranscript.full.includes(".") || sel.matchedTranscript.full !== otherTranscript.full
  ) {
    return false;
  }
  return areTranscriptChangesUnambiguouslyDistinct(sel.matchedCoding, otherCoding);
}

/**
 * Strongest first.
 *
 * A record that qualifies always outranks one that does not, however well reviewed the other is.
 * Ranking by stars alone let a two-star "Likely pathogenic" beat a one-star "Pathogenic", so PS1 was
 * withheld while the evidence for it sat in the same list. Among records that are all near misses, more
 * stars wins, and an asserted Pathogenic beats a Likely pathogenic, so the note names the closest one.
 */
function strength(record: Ps1Record): number {
  return (record.counted ? 100 : 0) + record.stars * 2 + (assertsPathogenic(record.classification) ? 1 : 0);
}

function judge(candidate: Ps1Candidate): Ps1Record {
  const classification = candidate.entry.germline_classification?.description ?? "";
  const reviewStatus = candidate.entry.germline_classification?.review_status ?? "";
  const stars = clinvarReviewStars(reviewStatus);
  // ClinVar qualifiers that describe a weaker claim than the established-pathogenic one PS1 rests on.
  // Both are matched as a PHRASE, not a whole string, because ClinVar aggregates them in several
  // spellings — "Pathogenic, low penetrance", "Pathogenic/Pathogenic, low penetrance" and
  // "Pathogenic/Likely pathogenic/Pathogenic, low penetrance" all carry a plain Pathogenic assertion
  // alongside the qualifier, and the owner's decision refuses the qualifier wherever it appears.
  const weaker = /low[\s-]+penetrance/i.test(classification)
    ? "a low-penetrance allele is a different clinical claim from the one PS1 rests on"
    : /risk\s+allele/i.test(classification)
      ? "a risk allele raises susceptibility rather than establishing the change as causative"
      : null;
  const reason = !assertsPathogenic(classification)
    ? `ClinVar classifies it "${classification || "without a germline classification"}", and PS1 needs a record established as Pathogenic`
    : weaker
      ? `ClinVar classifies it "${classification}", and ${weaker}`
      : stars < PS1_MIN_STARS
        // Zero stars means either that nobody stated their criteria or that ClinVar used a phrase the
        // star table does not know, so the reason quotes the status rather than asserting which it was.
        ? `ClinVar shows it at ${stars} review stars, its review status being "${reviewStatus || "(none given)"}", and PS1 needs at least one`
        : "";
  return { uid: candidate.id, classification, reviewStatus, stars, counted: reason === "", reason };
}

/**
 * The strongest other record at this residue, or null when there is none to speak of.
 *
 * Only records that are pathogenic-leaning at all are considered: a benign or uncertain record at the
 * same residue says nothing about PS1 and is not worth reporting as a near miss either.
 */
export function selectPs1Record(candidates: Ps1Candidate[], sel: Ps1Selection): Ps1Record | null {
  const mineSpdis = matchedSpdisOf(sel);
  const hasTranscriptProof = Boolean(sel.matchedCoding && sel.matchedTranscript?.full.includes("."));
  if (mineSpdis.length === 0 && !hasTranscriptProof) return null;
  const considered = candidates
    .filter(c => sel.matchedId === null || c.id !== sel.matchedId)
    .filter(c => isSingleAlleleClinvarEntry(c.entry, c.cleanTitle))
    .filter(c => classifyClinvar(c.entry.germline_classification?.description) === "plp")
    .filter(c => isDistinctAllele(c, sel, mineSpdis))
    .map(judge);
  if (considered.length === 0) return null;
  return considered.reduce((best, next) => (strength(next) > strength(best) ? next : best));
}
