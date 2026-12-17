"""Unit tests for the coordinate-resolver concordance harness and adjudication rules."""
import unittest

import scripts.resolver_concordance as rc


class TestInputClassificationAndEligibility(unittest.TestCase):
    def test_classifies_grch38_snv_as_eligible(self):
        v = {"chr": "12", "pos_genomic": 102851753, "ref": "C", "alt": "T", "assembly": "GRCh38"}
        self.assertEqual(rc.classify_input(v), "grch38_snv")
        self.assertTrue(rc.is_local_ladder_eligible(v))

    def test_classifies_cdna_notations_and_bypasses_local_ladder(self):
        cases = [
            ({"notation": "NM_000546.6:c.524G>A"}, "cdna_refseq"),
            ({"notation": "ENST00000269305.9:c.524G>A"}, "cdna_ensembl"),
            ({"notation": "TP53:c.524G>A"}, "cdna_gene"),
        ]
        for v, expected in cases:
            self.assertEqual(rc.classify_input(v), expected)
            self.assertFalse(rc.is_local_ladder_eligible(v))
            res = rc.evaluate_local_strict_mane(v)
            self.assertIsNone(res["answer"])
            self.assertEqual(res["defer_reason"], f"ineligible_input:{expected}")

    def test_classifies_indels_and_mnvs_as_ineligible(self):
        indel = {"chr": "7", "pos_genomic": 117559590, "ref": "ATCT", "alt": "A", "assembly": "GRCh38"}
        mnv = {"chr": "7", "pos_genomic": 140753335, "ref": "CA", "alt": "TT", "assembly": "GRCh38"}
        hgvs_delins = {"notation": "chr7:g.140753335_140753336delinsTT", "assembly": "GRCh38"}
        for v in (indel, mnv, hgvs_delins):
            self.assertEqual(rc.classify_input(v), "indel_mnv")
            self.assertFalse(rc.is_local_ladder_eligible(v))
            self.assertIsNone(rc.evaluate_local_strict_mane(v)["answer"])

    def test_classifies_grch37_snv_as_ineligible(self):
        v = {"chr": "17", "pos_genomic": 7578406, "ref": "C", "alt": "T", "assembly": "GRCh37"}
        self.assertEqual(rc.classify_input(v), "grch37_snv")
        self.assertFalse(rc.is_local_ladder_eligible(v))
        res = rc.evaluate_local_strict_mane(v)
        self.assertIsNone(res["answer"])
        self.assertEqual(res["defer_reason"], "ineligible_input:grch37_snv")


class TestStrictLocalManeGating(unittest.TestCase):
    def _base_snv(self, **overrides):
        rec = {
            "chr": "17",
            "pos_genomic": 7675088,
            "ref": "C",
            "alt": "T",
            "assembly": "GRCh38",
            "gene": "TP53",
            "locus_genes": ["TP53"],
            "pos": 175,
            "aaref": "R",
            "aaalt": "H",
            "transcript": "ENST00000269305",
            "transcript_basis": "mane",
            "gene_numbering_basis": "mane",
            "on_mane": True,
        }
        rec.update(overrides)
        return rec

    def test_accepts_single_gene_mane_missense(self):
        res = rc.evaluate_local_strict_mane(self._base_snv())
        self.assertIsNone(res["defer_reason"])
        self.assertEqual(
            res["answer"],
            {"gene": "TP53", "pos": 175, "wt": "R", "mut": "H", "transcript": "ENST00000269305"},
        )

    def test_defers_overlapping_genes_like_pdf_before_picking_row(self):
        res = rc.evaluate_local_strict_mane(
            self._base_snv(gene="PDF", locus_genes=["PDF", "COG8"])
        )
        self.assertIsNone(res["answer"])
        self.assertEqual(res["defer_reason"], "overlapping_genes")

    def test_defers_readthrough_hyphenated_gene(self):
        res = rc.evaluate_local_strict_mane(
            self._base_snv(gene="ANKHD1-EIF4EBP3", locus_genes=["ANKHD1-EIF4EBP3"])
        )
        self.assertIsNone(res["answer"])
        self.assertEqual(res["defer_reason"], "readthrough_gene")

    def test_defers_unnamed_ensembl_and_loc_genes(self):
        for symbol in ("ENSG00000259001", "LOC105378861"):
            res = rc.evaluate_local_strict_mane(
                self._base_snv(gene=symbol, locus_genes=[symbol])
            )
            self.assertIsNone(res["answer"])
            self.assertEqual(res["defer_reason"], "unnamed_gene")

    def test_rejects_non_mane_stop_or_invalid_transcript(self):
        self.assertEqual(
            rc.evaluate_local_strict_mane(self._base_snv(on_mane=False, gene_numbering_basis="ensembl-canonical"))["defer_reason"],
            "non_mane_basis:ensembl-canonical",
        )
        self.assertEqual(
            rc.evaluate_local_strict_mane(self._base_snv(aaalt="*"))["defer_reason"],
            "invalid_missense_reading",
        )
        self.assertEqual(
            rc.evaluate_local_strict_mane(self._base_snv(aaref="R", aaalt="R"))["defer_reason"],
            "invalid_missense_reading",
        )
        self.assertEqual(
            rc.evaluate_local_strict_mane(self._base_snv(transcript="NM_000546.6"))["defer_reason"],
            "invalid_transcript",
        )


class TestProtVarAndAdjudicationRules(unittest.TestCase):
    def test_protvar_canonical_synonymous_returns_absent_and_flags_fallback(self):
        payload = {
            "content": {
                "inputs": [
                    {
                        "derivedGenomicVariants": [
                            {
                                "genes": [
                                    {
                                        "geneName": "UGT2B7",
                                        "isoforms": [
                                            {
                                                "accession": "P16662",
                                                "canonical": True,
                                                "isoformPosition": 120,
                                                "refAA": "Arg",
                                                "variantAA": "Arg",
                                                "consequences": "synonymous",
                                            }
                                        ],
                                    }
                                ]
                            }
                        ]
                    }
                ]
            }
        }
        pv = rc.parse_protvar_payload(payload)
        self.assertIsNone(pv["answer"])
        self.assertTrue(pv["canonical_synonymous"])

        rec = {
            "key": "4-69098595-A-C",
            "input_category": "grch38_snv",
            "protvar": pv,
            "vep": {"answer": {"gene": "UGT2B7", "pos": 115, "wt": "R", "mut": "S"}},
        }
        self.assertEqual(rc.adjudicate_pair(rec, "protvar", "vep"), "canonical_synonymous_fallback")

    def test_adjudicates_isoform_offset_overlapping_and_strict_deferral(self):
        offset_rec = {
            "key": "X-23705858-C-A",
            "input_category": "grch38_snv",
            "local": {"answer": {"gene": "ACOT9", "pos": 281, "wt": "K", "mut": "N"}},
            "protvar": {"answer": {"gene": "ACOT9", "pos": 272, "wt": "K", "mut": "N"}},
            "vep": {"answer": {"gene": "ACOT9", "pos": 281, "wt": "K", "mut": "N"}},
        }
        self.assertEqual(rc.adjudicate_pair(offset_rec, "local", "vep"), "agree")
        self.assertEqual(rc.adjudicate_pair(offset_rec, "protvar", "vep"), "isoform_numbering_offset")

        deferred_rec = {
            "key": "5-140415000-G-A",
            "input_category": "grch38_snv",
            "local": {"answer": None, "defer_reason": "readthrough_gene"},
            "vep": {"answer": {"gene": "ANKHD1", "pos": 100, "wt": "R", "mut": "Q"}},
        }
        self.assertEqual(rc.adjudicate_pair(deferred_rec, "local", "vep"), "gated_locus_deferral")

        cdna_rec = {
            "key": "NM_000546.6:c.524G>A",
            "input_category": "cdna_refseq",
            "local": {"answer": None, "defer_reason": "ineligible_input:cdna_refseq"},
            "protvar": {"answer": None, "skipped": "ineligible_input:cdna_refseq"},
            "vep": {"answer": {"gene": "TP53", "pos": 175, "wt": "R", "mut": "H"}},
        }
        self.assertEqual(rc.adjudicate_pair(cdna_rec, "local", "vep"), "assembly_or_notation_bypass")
        self.assertEqual(rc.adjudicate_pair(cdna_rec, "protvar", "vep"), "assembly_or_notation_bypass")

    def _two_genes(self, gene_a, gene_b, **extra):
        answer = {"pos": 193, "wt": "K", "mut": "N"}
        rec = {
            "input_category": "grch38_snv",
            "protvar": {"answer": {"gene": gene_a, **answer}},
            "vep": {"answer": {"gene": gene_b, **answer}},
            **extra,
        }
        return rc.adjudicate_pair(rec, "protvar", "vep")

    def test_two_unrelated_genes_are_an_unexpected_mismatch(self):
        # What ProtVar's substituted reference base looked like: another gene at a one-gene locus.
        self.assertEqual(self._two_genes("EIF4A1", "TP53"), "unexpected_gene_mismatch")
        self.assertEqual(self._two_genes("HLA-A", "TAP1"), "unexpected_gene_mismatch")
        self.assertEqual(self._two_genes("PDF", "COG8"), "unexpected_gene_mismatch")
        self.assertEqual(self._two_genes("PDF", "TP53", locus_genes=["PDF", "COG8"]), "unexpected_gene_mismatch")

    def test_expected_gene_differences_need_a_stated_reason(self):
        expected = "overlapping_or_readthrough_gene"
        self.assertEqual(self._two_genes("ANKHD1-EIF4EBP3", "ANKHD1"), expected)
        self.assertEqual(self._two_genes("EIF4EBP3", "ANKHD1-EIF4EBP3"), expected)
        self.assertEqual(self._two_genes("ENSG00000259001", "ACOT9"), expected)
        self.assertEqual(self._two_genes("LOC105378861", "ACOT9"), expected)
        self.assertEqual(self._two_genes("PDF", "COG8", locus_genes=["COG8", "PDF"]), expected)

    def test_genebe_convert_parser_and_summary_aggregation(self):
        gb = rc.parse_genebe_convert_payload(
            [
                {
                    "chr": "chr17",
                    "pos": 7675088,
                    "ref": "C",
                    "alt": "T",
                    "gene_symbol": "TP53",
                    "transcript": "ENST00000269305",
                    "hgvs_p": "p.Arg175His",
                }
            ]
        )
        self.assertEqual(gb["genomic"], "17-7675088-C-T")
        self.assertEqual(gb["answer"], {"gene": "TP53", "pos": 175, "wt": "R", "mut": "H"})

        rows = [
            {
                "key": "17-7675088-C-T",
                "stratum": "mane",
                "input_category": "grch38_snv",
                "local": {"answer": {"gene": "TP53", "pos": 175, "wt": "R", "mut": "H"}, "oracle": True},
                "protvar": {"answer": {"gene": "TP53", "pos": 175, "wt": "R", "mut": "H"}, "oracle": True, "ms": 310},
                "vep": {"answer": {"gene": "TP53", "pos": 175, "wt": "R", "mut": "H"}, "oracle": True, "ms": 420},
                "vv": {"answer": {"gene": "TP53", "pos": 175, "wt": "R", "mut": "H"}, "oracle": True, "ms": 510},
                "genebe": {**gb, "oracle": True, "ms": 180},
            },
            {
                "key": "16-69362000-G-A",
                "stratum": "overlapping",
                "input_category": "grch38_snv",
                "local": {"answer": None, "defer_reason": "overlapping_genes", "oracle": None},
                "protvar": {"answer": None, "canonical_synonymous": False, "oracle": None, "ms": 290},
                "vep": {"answer": {"gene": "COG8", "pos": 88, "wt": "G", "mut": "R"}, "oracle": True, "ms": 400},
                "vv": {"answer": {"gene": "COG8", "pos": 88, "wt": "G", "mut": "R"}, "oracle": True, "ms": 490},
                "genebe": {"genomic": "16-69362000-G-A", "answer": {"gene": "COG8", "pos": 88, "wt": "G", "mut": "R"}, "oracle": True, "ms": 170},
            },
        ]
        summary = rc.summarize_rows(rows, include_genebe=True)
        self.assertEqual(summary["pairwise"]["local~vep"]["both"], 1)
        self.assertEqual(summary["pairwise"]["local~vep"]["agree"], 1)
        self.assertEqual(summary["pairwise"]["local~vep"]["disagree"], [])
        self.assertEqual(summary["adjudications"]["local~vep"]["gated_locus_deferral"], 1)
        self.assertEqual(summary["pairwise"]["vep~genebe"]["agree"], 2)


if __name__ == "__main__":
    unittest.main()
