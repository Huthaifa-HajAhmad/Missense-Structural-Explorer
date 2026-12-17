# Coordinate resolver concordance and promotion adjudication

This study supplies the evidence for ordering the GRCh38 SNV coordinate ladder:
**L1/L2 cache → local dbNSFP (strict single-gene MANE) → EMBL-EBI ProtVar → Ensembl VEP → VariantValidator**.
Its harness is [`scripts/resolver_concordance.py`](../scripts/resolver_concordance.py), with unit-tested gating and adjudication rules in [`scripts/resolver_concordance_test.py`](../scripts/resolver_concordance_test.py). Raw per-variant output can be regenerated into `.e2e/proof/resolver/full/` (gitignored).

## Method

- **Sample.** 248 GRCh38 SNVs, drawn by seeded random row id (`random.Random(20261017)`) from the VM store (dbNSFP 5.4a, 88,989,019 rows). The draw is stratified by stored `transcript_basis`: 120 `mane`, 60 `single`, 45 `ensembl-canonical` and 15 `first-listed`. Eight controls are added: PAH R408W, FGFR3 G380R, GBA1 L483P, CNNM2 E357K, TP53 R175H, BRAF V600E, IL17RA 311 and CFTR 508.
- **Extended harness scope.** `scripts/resolver_concordance.py` also classifies and tests non-GRCh38-SNV input classes (`NM_...:c...`, `ENST...:c...`, `GENE:c...`, indels/MNVs, GRCh37 genomic coordinates), multi-gene/readthrough loci, canonical-synonymous sites, and an optional audit-only **GeneBe `/v2/convert`** identifier-intake comparison panel (`--with-genebe`; never a live server clinical egress host).
- **Providers.**
  - Local: `queryLocalDbnsfpStrictManeReading` (strict single-gene MANE gate in `server/services/prediction/dbnsfp_local.ts`).
  - ProtVar: `GET /ProtVar/api/mapping?q=chr-pos-ref-alt&assembly=GRCh38`, taking the canonical isoform when exactly one gene carries a canonical missense substitution.
  - VEP: batched `POST /vep/human/hgvs` (`rest.ensembl.org` for GRCh38, `grch37.rest.ensembl.org` for GRCh37), taking MANE, then canonical, then any protein change. This mirrors `selectProteinConsequence`.
  - VariantValidator: `/variantvalidator/<assembly>/<notation>/mane`.
- **Oracle.** Does the UniProt canonical sequence (accession taken from VEP `swissprot`, else ProtVar) carry the reported wild type at the reported position? No provider controls this check, but it is a necessary condition, not a sufficient one.

## Results (248-variant baseline study, 2026-10-17)

Every input in this study has the genome's own reference base, because the rows were drawn from the store. The figures say nothing about a mistyped or wrong-build coordinate (see [Wrong reference base](#wrong-reference-base)).

| Provider | Answered (of 248) | Oracle pass / fail / unchecked | Median, p95 latency |
|---|---|---|---|
| Local (legacy numbering rule) | 194 | 153 / 29 / 12 | under 1 ms (in-process) |
| ProtVar | 192 | 192 / 0 / 0 | 350 ms, 660 ms |
| Ensembl VEP | 248 | 164 / 39 / 45 | batched, so not comparable |
| VariantValidator | 188 | 150 / 31 / 7 | 482 ms, 4,075 ms |

- **`mane` rows (the only kind the local rung serves).** Local, VEP and VariantValidator agree on **120 of 120** sampled `mane` rows on position, wild type and mutant (95% lower bound ≈ 97.5%). This is the measurement for the strict single-gene MANE gate (`queryLocalDbnsfpStrictManeReading`). It does not cover the other 128 rows of the 248, which include the 8 hand-picked controls.
- **Local against VEP on every row the earlier numbering rule answered.** Raw: **190 of 194** agree (the other 54 of 248 had no local answer). All 4 differences come from rows on an Ensembl-canonical transcript of a second gene at the same genomic locus: a readthrough gene (`ANKHD1-EIF4EBP3`), unnamed `ENSG…` genes, or an overlapping gene (`PDF`). The strict gate defers all 4 to a remote provider, which leaves 190 of 190. That is **not an independent success rate**: the gate's readthrough, unnamed-gene and overlapping-gene rules were written from those same 4 rows, and those 190 include rows outside `mane` numbering, which the strict gate does not serve.
- **Local oracle "fails".** 27 of 29 give the same position as VEP's MANE answer — meaning the MANE protein is numbered differently from UniProt canonical (e.g., ACOT9 `Q9Y305-4` vs `Q9Y305-1`). `coordinate-resolver.ts` reconciles these via `enrichFromUniprotReferenceData` + `resolveAccessionedProteinNotation` + `reconcileIsoformNumbering`, and rejects any local hit whose numbering verdict is not `"canonical"` or `"remapped"`.
- **ProtVar against VEP.** **156 of 192** agreed verbatim. In **29** cases only the position differed (UniProt canonical vs. MANE numbering — expected, since ProtVar reports canonical numbering directly). In **7** cases the change was synonymous on the canonical protein and VEP fell back to a non-MANE transcript missense. On these inputs ProtVar never contradicted another provider on the canonical protein.
- **Rows outside the numbering rule.** 39 sampled rows fell outside the rule (37 `single` rows + 2 `ensembl-canonical` rows in genes that also have MANE rows). VEP picked MANE for only 4, and ProtVar had no canonical missense answer for 29. Excluding these rows is correct.

## Disagreement classes and adjudication

| Disagreement / Routing Class | Example(s) | Adjudication | Live Ladder Gate |
|---|---|---|---|
| **Single-gene MANE agreement** | TP53 R175H, PAH R408W, BRAF V600E | Exact match across Local, VEP, VariantValidator (120/120 `mane` rows) | Served by `local-dbnsfp` once `reconcileIsoformNumbering` proves `"canonical"` |
| **Overlapping genes at one locus** | `PDF` overlapping a second gene | Different genes share `(chr, pos_genomic, ref, alt)`; picking one locally risks mis-attributing the locus | `queryLocalDbnsfpStrictManeReading` counts distinct non-empty genes at the locus first; `> 1` gene returns `null` and defers to remote |
| **Readthrough & unnamed genes** | `ANKHD1-EIF4EBP3`, `ENSG…`, `LOC…` | Readthrough/placeholder symbols diverge from clinical MANE gene selection (the 4 differences among the 194 above) | Rejects `gene.includes("-")` and `/^(ENSG\d+\|LOC\d+)/i` -> returns `null`, defers to remote |
| **MANE ≠ UniProt canonical offset** | ACOT9 `Q9Y305-4` p.Lys281Asn → `Q9Y305-1` p.Lys272Asn | Valid isoform offset, not a provider error (27/29 local oracle "fails", 29 ProtVar vs VEP offsets) | `local-dbnsfp` remaps via UniProt isoform sequences and emits both MANE and canonical sibling so `reconcileIsoformNumbering` returns `"remapped"`; `"unverified"` or `"unsupported"` is treated as a MISS |
| **Canonical-synonymous locus** | `UGT2B7` (`4-69098595-A-C`) (7 ProtVar cases) | Synonymous on canonical protein, missense on an alternative non-MANE transcript | `fetchProtVarCoordinateMapping` returns `{ status: "absent" }` (never "not missense"), so the ladder continues cleanly to `ensembl-vep` |
| **cDNA, indels/MNVs, GRCh37** | `NM_...:c...`, `ENST...:c...`, `GENE:c...`, `delins`, `GRCh37` | Outside the GRCh38 SNV scope of local dbNSFP and ProtVar | Strict input parser bypasses `local-dbnsfp` and `protvar` completely; goes straight to `ensembl-vep -> variant-validator` |
| **Two genes with no reason for it** | a substituted reference base: GRCh37 TP53 `17-7577120-C-T` read as GRCh38 gives EIF4A1 | Not an overlap. The harness reports it as `unexpected_gene_mismatch`; only a readthrough, an unnamed gene or two genes recorded at the locus count as expected | `fetchProtVarCoordinateMapping` returns `{ status: "absent" }` |
| **GeneBe `/v2/convert` intake panel** | rsID / HGVS identifier normalization | Evaluated strictly offline in `scripts/resolver_concordance.py` (`--with-genebe`) for identifier-intake benchmarking | Not a live clinical egress host; live identifier intake stays on approved hosts |

## Wrong reference base

ProtVar does not refuse a reference base that the genome does not have. It puts the genome's base in, answers for that other change, and only adds a warning:

- `12-102840493-T-A` returned PAH p.Arg408Trp.
- `17-7577120-C-T`, the GRCh37 coordinate of TP53 p.Arg273His sent as GRCh38, returned EIF4A1 p.Lys193Asn.

The study above did not include such inputs, so it did not see this. The live rung now accepts a ProtVar answer only when it carries no message, was not lifted from GRCh37, and echoes the submitted chromosome, position, reference and alternate base. Otherwise the ladder continues, and Ensembl VEP refuses the coordinate as a reference mismatch. The harness's ProtVar reader does not repeat this check.

## Promotion status (RN-12 / P2.2)

- **Shadow telemetry audit note.** Local development worktrees do not carry production `data/observability_telemetry.sqlite` or persisted `resolver_shadow_telemetry` log entries; promotion gating is therefore anchored directly to the 248-variant concordance study above plus strict deterministic safety invariants enforced in code and unit tests.
- **Live coordinate ladder (GRCh38 SNVs when `COORDINATE_LOCAL_LADDER` is enabled):**
  1. **Tier 0:** Immutable L1/L2 coordinate translation cache (`canonical` / `remapped` only).
  2. **Rung 1 (`local-dbnsfp`):** `queryLocalDbnsfpStrictManeReading` + UniProt accession & isoform verification (`"canonical"` or `"remapped"` required; `"unverified"` / `"unsupported"` or errors count as a MISS, and `local-dbnsfp` never emits an `informative` "not missense" verdict). A single-sequence entry (PAH, HBB) names no isoform, so it is proven by comparing the Ensembl protein sequence of the MANE transcript (found through UniProt's cross-reference) with the canonical UniProt sequence. The whole rung is abandoned after `3,000 ms`.
  3. **Rung 2 (`protvar`):** `fetchProtVarCoordinateMapping` with a bounded `2,500 ms` caller-capped window (`cappedByCaller: true`). Canonical-synonymous loci, multi-gene loci and answers about another allele return `absent` and continue down the ladder; absent MANE/HGVSc fields stay honestly absent.
  4. **Rung 3 (`ensembl-vep`) → Rung 4 (`variant-validator`):** Unchanged primary remote translator and degraded fallback tier; also the direct path for all cDNA, indel/MNV, and GRCh37 inputs.
- **Switches.**
  - `COORDINATE_LOCAL_LADDER`: `"on"` by default outside tests (`"off" | "false" | "0"` disables; `"on" | "true" | "1"` enables).
  - `COORDINATE_FAST_VEP_BACKFILL`: `"on"` by default outside tests. A `local-dbnsfp` or `protvar` answer lists `missingAnnotations` (`hgvsc`, `splice_consequence`). VEP is then asked in the background (at most 2 at once), and its annotation replaces the cache entry only if it reads the same protein change.
  - `RESOLVER_SHADOW_TIERS`: continues to shadow VEP/VariantValidator answers and skips answers that `local-dbnsfp` or `protvar` served. While the local ladder is on, the counts therefore cover only variants both fast rungs missed (`evaluationScope: "remote-fallthroughs-only"`, with the number left out in `skippedFastRungHits`).
  - `PREDICTOR_SPECULATIVE_LOCUS`: `"shadow"` by default (`"on"` and `"off"` override). `speculative-locus.ts` records why.

## Limitations

- **Sample size.** 248 variants in the original live benchmark. Rare classes are thin: 15 `first-listed` rows, and chrM, X and Y appear only through random draw.
- **Oracle limits.** The oracle accession comes from VEP's `swissprot`, so ProtVar's 100% pass is checked against VEP's choice of canonical, not a fully independent one. The oracle is single-residue, so a wrong offset passes by chance about 1 time in 19 — which is why `local-dbnsfp` never trusts a single-residue check and requires full `isoform-numbering.ts` proof (`canonical` or `remapped`).
- **Timing.** Original live timing was one run from one network location on one day. No rate limit was hit at ~2 requests/s, and the live ProtVar rung is bounded to `2,500 ms` (`cappedByCaller: true`) so slowness never starves Ensembl VEP or VariantValidator.
