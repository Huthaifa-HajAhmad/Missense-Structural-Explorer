/**
 * Live `GET /ProtVar/api/mapping` answers, trimmed to the fields this app reads.
 *
 * Both submitted coordinates name a reference base the genome does not have. ProtVar does not refuse
 * them: it puts the genome's own base in, answers for that other change, and only adds a warning.
 */
const WARNING = (base: string, genome: string) => ({
  type: "WARN",
  text: `User input reference allele (${base}) does not match the UniProt sequence (${genome}) at the genomic location.`,
});

function substituted(
  input: { chromosome: string; position: number; refBase: string; altBase: string },
  derived: { refBase: string; altBase: string },
  gene: { geneName: string; accession: string; isoformPosition: number; refAA: string; variantAA: string }
) {
  const { geneName, ...isoform } = gene;
  return {
    content: {
      inputs: [
        {
          type: "GENOMIC",
          messages: [WARNING(input.refBase, derived.refBase)],
          derivedGenomicVariants: [
            {
              chromosome: input.chromosome,
              position: input.position,
              ...derived,
              genes: [{ geneName, isoforms: [{ ...isoform, canonical: true, consequences: "missense" }] }],
            },
          ],
          ...input,
          isLiftedFrom37: null,
        },
      ],
      messages: [],
    },
    assembly: "GRCh38",
  };
}

/** `12-102840493-T-A`: ProtVar swaps T for G and reports PAH p.Arg408Trp. */
export const PAH_WRONG_REFERENCE = substituted(
  { chromosome: "12", position: 102840493, refBase: "T", altBase: "A" },
  { refBase: "G", altBase: "A" },
  { geneName: "PAH", accession: "P00439", isoformPosition: 408, refAA: "Arg", variantAA: "Trp" }
);

/** `17-7577120-C-T` is GRCh37 TP53 p.Arg273His; read as GRCh38 ProtVar reports EIF4A1 p.Lys193Asn. */
export const GRCH37_AS_GRCH38 = substituted(
  { chromosome: "17", position: 7577120, refBase: "C", altBase: "T" },
  { refBase: "G", altBase: "T" },
  { geneName: "EIF4A1", accession: "P60842", isoformPosition: 193, refAA: "Lys", variantAA: "Asn" }
);
