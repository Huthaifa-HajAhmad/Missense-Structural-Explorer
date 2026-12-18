/**
 * Records captured from the two live sources on 2026-12-17, trimmed to the fields the resolver reads.
 * `ucsc` is one `knownGene` item (0-based, half-open); `ensembl` is `/lookup/id?expand=1` for the same
 * transcript (1-based, inclusive).
 */
export const HBB = {
  chrom: "11",
  ucsc: {
    name: "ENST00000335295.4", chrom: "chr11", strand: "-", chromStart: 5225463, chromEnd: 5227071,
    thickStart: 5225597, thickEnd: 5227021, blockCount: 3, blockSizes: "263,223,142,", chromStarts: "0,1113,1466,",
    exonFrames: "0,2,0,", tag: "CAGE_supported_TSS,CCDS,Ensembl_canonical,GENCODE_Primary,MANE_Select,basic",
  },
  ensembl: {
    id: "ENST00000335295", version: 4, strand: -1, seq_region_name: "11",
    Translation: { start: 5225598, end: 5227021, length: 147 },
    Exon: [
      { id: "ENSE00001829867", start: 5226930, end: 5227071 },
      { id: "ENSE00001057381", start: 5226577, end: 5226799 },
      { id: "ENSE00001600613", start: 5225464, end: 5225726 },
    ],
  },
};

export const GZF1 = {
  chrom: "20",
  ucsc: {
    name: "ENST00000338121.10", chrom: "chr20", strand: "+", chromStart: 23362181, chromEnd: 23373062,
    thickStart: 23364383, thickEnd: 23370441, blockCount: 6, blockSizes: "56,1385,95,168,158,2972,",
    chromStarts: "0,2181,4821,6580,7402,7909,", exonFrames: "-1,0,2,1,1,0,",
    tag: "CCDS,Ensembl_canonical,GENCODE_Primary,MANE_Select,basic",
  },
  ensembl: {
    id: "ENST00000338121", version: 10, strand: 1, seq_region_name: "20",
    Translation: { start: 23364384, end: 23370441, length: 711 },
    Exon: [
      { id: "ENSE00001025751", start: 23362182, end: 23362237 },
      { id: "ENSE00001472702", start: 23364363, end: 23365747 },
      { id: "ENSE00003471644", start: 23367003, end: 23367097 },
      { id: "ENSE00003502293", start: 23368762, end: 23368929 },
      { id: "ENSE00000859463", start: 23369584, end: 23369741 },
      { id: "ENSE00001355277", start: 23370091, end: 23373062 },
    ],
  },
};
