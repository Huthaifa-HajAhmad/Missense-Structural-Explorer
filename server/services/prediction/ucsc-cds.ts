/** The fields of a UCSC `knownGene` item that describe its coding sequence (CDS). */
export interface UcscCodingItem {
  strand?: string;
  /** CDS bounds, 0-based half-open, stop codon included. Equal to each other when non-coding. */
  thickStart?: number;
  thickEnd?: number;
  /** Per exon in genomic order: reading-frame offset of its first coding base, or -1 if untranslated. */
  exonFrames?: string;
  /** Comma-separated GENCODE tags; `cds_start_NF` / `cds_end_NF` mark a CDS end that was "not found". */
  tag?: string;
}

/** The same three values Ensembl reports as a transcript's `Translation`. */
export interface CodingModel {
  cdsStart: number;
  cdsEnd: number;
  proteinLength: number;
}

/**
 * The coding model of a UCSC item, in 1-based inclusive coordinates, or null unless the item proves it
 * holds a complete CDS: both ends annotated, a whole number of codons, and a reading frame that runs
 * unbroken through the exons. Null means "ask Ensembl", so every doubt lands there.
 *
 * `exons` are 1-based inclusive, in genomic order.
 */
export function ucscCodingModel(
  item: UcscCodingItem,
  exons: Array<{ start: number; end: number }>
): CodingModel | null {
  const { thickStart, thickEnd, tag, strand } = item;
  if (typeof tag !== "string" || /cds_(start|end)_NF/.test(tag)) return null;
  if (thickStart === undefined || thickEnd === undefined || !(thickStart < thickEnd)) return null;

  const cdsStart = thickStart + 1;
  const cdsEnd = thickEnd;
  const inExon = (pos: number) => exons.some(e => pos >= e.start && pos <= e.end);
  if (!inExon(cdsStart) || !inExon(cdsEnd)) return null;

  const frames = String(item.exonFrames ?? "").split(",").filter(Boolean).map(Number);
  if (frames.length !== exons.length) return null;

  let codingBases = 0;
  const inTranscriptOrder = exons.map((exon, i) => ({ ...exon, frame: frames[i] }));
  if (strand === "-") inTranscriptOrder.reverse();
  for (const exon of inTranscriptOrder) {
    const length = Math.max(0, Math.min(exon.end, cdsEnd) - Math.max(exon.start, cdsStart) + 1);
    if (exon.frame !== (length > 0 ? codingBases % 3 : -1)) return null;
    codingBases += length;
  }

  // The last codon is the stop codon, which codes for no amino acid.
  if (codingBases % 3 !== 0 || codingBases < 6) return null;
  return { cdsStart, cdsEnd, proteinLength: codingBases / 3 - 1 };
}
