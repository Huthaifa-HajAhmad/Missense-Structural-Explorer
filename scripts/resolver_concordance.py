"""Coordinate-resolver concordance: local dbNSFP vs ProtVar vs Ensembl VEP vs VariantValidator (+ optional GeneBe /v2/convert panel).

Evidence for ordering the resolver ladder (cache -> local -> ProtVar -> VEP -> VariantValidator).
Every provider's answer is a protein change (gene, position, wild type, mutant), and each is checked
against an oracle none of them controls: the UniProt canonical sequence's residue at the reported
position (`oracle`). Pairwise agreement and structured disagreement adjudications are computed across:

  - GRCh38 SNVs (strict single-gene MANE gating vs legacy numbering rule)
  - overlapping and readthrough loci (e.g. ANKHD1-EIF4EBP3, ENSG..., PDF)
  - canonical-synonymous loci where ProtVar defers to VEP's non-MANE fallback
  - cDNA notations (NM_...:c..., ENST...:c..., GENE:c...)
  - indels and MNVs
  - GRCh37 genomic coordinates
  - GeneBe /v2/convert identifier-intake comparison panel (audit harness only; never live server egress)

Input: a JSON list of variant records (see doc/RESOLVER_CONCORDANCE.md).
Output: per-variant JSONL and a summary JSON. Network only; no app code, no caches.

    python -I scripts/resolver_concordance.py SAMPLE.json OUT_DIR [--with-genebe]
"""
import argparse
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter

UA = "Missense-Structural-Explorer/1.0 (resolver concordance study)"
THREE = {
    "Ala": "A", "Arg": "R", "Asn": "N", "Asp": "D", "Cys": "C",
    "Gln": "Q", "Glu": "E", "Gly": "G", "His": "H", "Ile": "I",
    "Leu": "L", "Lys": "K", "Met": "M", "Phe": "F", "Pro": "P",
    "Ser": "S", "Thr": "T", "Trp": "W", "Tyr": "Y", "Val": "V",
}
STANDARD_AA = set(THREE.values())
SINGLE_BASE_RE = re.compile(r"^[ACGT]$", re.I)
UNNAMED_GENE_RE = re.compile(r"^(?:ENSG\d+|LOC\d+)$", re.I)
ENST_RE = re.compile(r"^ENST\d+(?:\.\d+)?$", re.I)
CDNA_RE = re.compile(r"^(?:NM_\d+(?:\.\d+)?|ENST\d+(?:\.\d+)?|[A-Za-z0-9_.-]+):c\.", re.I)
INDEL_HGVS_RE = re.compile(r"(?:delins|del|ins|dup|inv)", re.I)


def http(url, body=None, timeout=60, tries=3):
    data = json.dumps(body).encode() if body is not None else None
    headers = {"User-Agent": UA, "Accept": "application/json"}
    if data:
        headers["Content-Type"] = "application/json"
    for attempt in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, data=data, headers=headers), timeout=timeout) as r:
                return r.status, r.read().decode()
        except urllib.error.HTTPError as e:
            if e.code in (429, 502, 503, 504) and attempt < tries - 1:
                time.sleep(float(e.headers.get("Retry-After") or 2 * (attempt + 1)))
                continue
            return e.code, e.read().decode(errors="replace")
        except Exception as e:  # timeout / transport
            if attempt < tries - 1:
                time.sleep(2 * (attempt + 1))
                continue
            return None, str(e)
    return None, "exhausted"


def parse_hgvsp(h):
    """'ENSP..:p.Arg175His' or 'p.(Arg175His)' -> (175, 'R', 'H'); None for non-missense."""
    m = re.search(r"p\.\(?([A-Z][a-z]{2})(\d+)([A-Z][a-z]{2})\)?$", h or "")
    if not m or m.group(1) not in THREE or m.group(3) not in THREE:
        return None
    wt, mut = THREE[m.group(1)], THREE[m.group(3)]
    if wt == mut:
        return None
    return int(m.group(2)), wt, mut


def assembly_of(v):
    raw = str(v.get("assembly") or "GRCh38").strip()
    if raw.lower() in ("grch37", "hg19"):
        return "GRCh37"
    return "GRCh38"


def key(v):
    if v.get("notation") and not all(k in v for k in ("chr", "pos_genomic", "ref", "alt")):
        return str(v["notation"]).strip()
    chrom = str(v["chr"]).removeprefix("chr").removeprefix("CHR")
    return f"{chrom}-{v['pos_genomic']}-{str(v['ref']).upper()}-{str(v['alt']).upper()}"


def classify_input(v):
    """Classify a concordance record into the routing categories enforced by the live ladder."""
    notation = str(v.get("notation") or "").strip()
    if notation and CDNA_RE.match(notation):
        if notation.upper().startswith("NM_"):
            return "cdna_refseq"
        if notation.upper().startswith("ENST"):
            return "cdna_ensembl"
        return "cdna_gene"

    assembly = assembly_of(v)
    if notation and INDEL_HGVS_RE.search(notation):
        return "indel_mnv"

    ref = str(v.get("ref") or "").strip().upper()
    alt = str(v.get("alt") or "").strip().upper()
    if not (SINGLE_BASE_RE.match(ref) and SINGLE_BASE_RE.match(alt) and ref != alt):
        return "indel_mnv"

    if assembly != "GRCh38":
        return "grch37_snv"
    return "grch38_snv"


def is_local_ladder_eligible(v):
    """Only GRCh38 single-nucleotide substitutions may enter the local-dbnsfp / ProtVar fast rungs."""
    return classify_input(v) == "grch38_snv"


def evaluate_local_strict_mane(v):
    """Mirror `queryLocalDbnsfpStrictManeReading` gating rules for offline concordance auditing."""
    category = classify_input(v)
    if category != "grch38_snv":
        return {"answer": None, "defer_reason": f"ineligible_input:{category}", "stored_basis": v.get("transcript_basis")}

    # Inspect all distinct genes present at (chr, pos_genomic, ref, alt) BEFORE picking a row.
    raw_locus_genes = v.get("locus_genes")
    if raw_locus_genes is None:
        raw_locus_genes = [v.get("gene")] if v.get("gene") else []
    distinct_genes = {str(g).strip().upper() for g in raw_locus_genes if g and str(g).strip()}
    if len(distinct_genes) == 0:
        return {"answer": None, "defer_reason": "missing_gene", "stored_basis": v.get("transcript_basis")}
    if len(distinct_genes) > 1:
        return {
            "answer": None,
            "defer_reason": "overlapping_genes",
            "locus_genes": sorted(distinct_genes),
            "stored_basis": v.get("transcript_basis"),
        }

    gene = str(v.get("gene") or next(iter(distinct_genes))).strip().upper()
    if "-" in gene:
        return {"answer": None, "defer_reason": "readthrough_gene", "stored_basis": v.get("transcript_basis")}
    if UNNAMED_GENE_RE.match(gene):
        return {"answer": None, "defer_reason": "unnamed_gene", "stored_basis": v.get("transcript_basis")}

    basis = str(v.get("gene_numbering_basis") or v.get("transcript_basis") or "").strip().lower()
    on_mane = bool(v.get("on_mane")) if "on_mane" in v else (basis == "mane")
    if not on_mane or (basis and basis != "mane"):
        return {"answer": None, "defer_reason": f"non_mane_basis:{basis or 'unknown'}", "stored_basis": v.get("transcript_basis")}

    transcript = str(v.get("transcript") or "").strip()
    if not ENST_RE.match(transcript):
        return {"answer": None, "defer_reason": "invalid_transcript", "stored_basis": v.get("transcript_basis")}

    wt = str(v.get("aaref") or "").strip().upper()
    mut = str(v.get("aaalt") or "").strip().upper()
    pos = v.get("pos")
    if wt not in STANDARD_AA or mut not in STANDARD_AA or wt == mut or not isinstance(pos, int) or pos < 1:
        return {"answer": None, "defer_reason": "invalid_missense_reading", "stored_basis": v.get("transcript_basis")}

    return {
        "answer": {"gene": gene, "pos": pos, "wt": wt, "mut": mut, "transcript": transcript},
        "defer_reason": None,
        "stored_basis": v.get("transcript_basis") or "mane",
    }


def is_expected_gene_difference(record, gene_a, gene_b):
    """Whether something known about the locus explains two providers naming two genes."""
    if UNNAMED_GENE_RE.match(gene_a) or UNNAMED_GENE_RE.match(gene_b):
        return True
    # A readthrough against one of the genes it joins. A hyphen alone says nothing (HLA-A).
    for joined, part in ((gene_a, gene_b), (gene_b, gene_a)):
        if joined.startswith(f"{part}-") or joined.endswith(f"-{part}"):
            return True
    # Both genes are recorded at this coordinate.
    locus = record.get("locus_genes") or (record.get("local") or {}).get("locus_genes") or []
    return {gene_a, gene_b} <= {str(g).strip().upper() for g in locus}


def adjudicate_pair(record, provider_a, provider_b):
    """Classify the relationship between two provider answers on one concordance record."""
    category = record.get("input_category") or "grch38_snv"
    a_blk = record.get(provider_a) or {}
    b_blk = record.get(provider_b) or {}
    a = a_blk.get("answer")
    b = b_blk.get("answer")

    if category != "grch38_snv" and (provider_a in ("local", "protvar") or provider_b in ("local", "protvar")):
        return "assembly_or_notation_bypass"

    if provider_a == "protvar" and a is None and a_blk.get("canonical_synonymous") and b is not None:
        return "canonical_synonymous_fallback"
    if provider_b == "protvar" and b is None and b_blk.get("canonical_synonymous") and a is not None:
        return "canonical_synonymous_fallback"

    if a is None or b is None:
        if provider_a == "local" and a_blk.get("defer_reason") in ("overlapping_genes", "readthrough_gene", "unnamed_gene"):
            return "gated_locus_deferral"
        if provider_b == "local" and b_blk.get("defer_reason") in ("overlapping_genes", "readthrough_gene", "unnamed_gene"):
            return "gated_locus_deferral"
        return "one_sided_miss"

    gene_a = str(a.get("gene") or "").upper()
    gene_b = str(b.get("gene") or "").upper()
    same_pos_aa = (a["pos"], a["wt"], a["mut"]) == (b["pos"], b["wt"], b["mut"])
    if gene_a == gene_b and same_pos_aa:
        return "agree"

    if gene_a != gene_b:
        if is_expected_gene_difference(record, gene_a, gene_b):
            return "overlapping_or_readthrough_gene"
        return "unexpected_gene_mismatch"

    if a["wt"] == b["wt"] and a["mut"] == b["mut"] and a["pos"] != b["pos"]:
        return "isoform_numbering_offset"

    return "true_discrepancy"


def vep_notation(v):
    if v.get("notation"):
        return str(v["notation"]).strip()
    chrom = str(v["chr"]).removeprefix("chr").removeprefix("CHR")
    ref = str(v["ref"]).upper()
    alt = str(v["alt"]).upper()
    pos = int(v["pos_genomic"])
    if len(ref) == 1 and len(alt) == 1:
        return f"{chrom}:g.{pos}{ref}>{alt}"
    end = pos + len(ref) - 1
    span = f"{pos}" if len(ref) == 1 else f"{pos}_{end}"
    return f"{chrom}:g.{span}delins{alt}"


def vep_batch(variants):
    out = {}
    by_assembly = {"GRCh38": [], "GRCh37": []}
    for v in variants:
        by_assembly[assembly_of(v)].append(v)

    hosts = {
        "GRCh38": "https://rest.ensembl.org",
        "GRCh37": "https://grch37.rest.ensembl.org",
    }
    for asm, group in by_assembly.items():
        host = hosts[asm]
        for i in range(0, len(group), 200):
            chunk = group[i:i + 200]
            note_to_key = {vep_notation(v): key(v) for v in chunk}
            notes = list(note_to_key.keys())
            t0 = time.time()
            st, txt = http(
                f"{host}/vep/human/hgvs?hgvs=1&canonical=1&uniprot=1&mane=1",
                {"hgvs_notations": notes},
                timeout=300,
            )
            ms = (time.time() - t0) * 1000 / max(len(chunk), 1)
            if st != 200:
                for v in chunk:
                    out[key(v)] = {"error": f"http {st}: {txt[:120]}"}
                continue
            for rec in json.loads(txt):
                inp = rec.get("input", "")
                k = note_to_key.get(inp)
                if not k:
                    k = inp.replace(":g.", "-").replace(">", "-")
                    k = re.sub(r"^(\w+)-(\d+)([ACGT])-([ACGT])$", r"\1-\2-\3-\4", k)
                tcs = [t for t in rec.get("transcript_consequences", []) if parse_hgvsp(t.get("hgvsp"))]
                pick = (
                    next((t for t in tcs if t.get("mane_select")), None)
                    or next((t for t in tcs if t.get("canonical") in (1, True, "1")), None)
                    or (tcs[0] if tcs else None)
                )
                if not pick:
                    out[k] = {"answer": None, "ms": ms}
                    continue
                pos, wt, mut = parse_hgvsp(pick["hgvsp"])
                iso = pick.get("uniprot_isoform") or []
                out[k] = {
                    "answer": {
                        "gene": pick.get("gene_symbol"),
                        "pos": pos,
                        "wt": wt,
                        "mut": mut,
                        "accession": (pick.get("swissprot") or [None])[0],
                        "isoform": iso if isinstance(iso, list) else [iso],
                        "transcript": pick.get("transcript_id"),
                        "mane": bool(pick.get("mane_select")),
                    },
                    "ms": ms,
                }
    return out


def parse_protvar_payload(body):
    """Parse ProtVar `/mapping` response; distinguish canonical missense vs canonical synonymous."""
    answers = []
    canonical_synonymous = False
    for inp in body.get("content", {}).get("inputs", []):
        for dv in inp.get("derivedGenomicVariants") or []:
            for g in dv.get("genes") or []:
                for iso in g.get("isoforms") or []:
                    if not iso.get("canonical"):
                        continue
                    ref_aa = iso.get("refAA")
                    var_aa = iso.get("variantAA")
                    if ref_aa in THREE and var_aa in THREE:
                        if ref_aa == var_aa:
                            canonical_synonymous = True
                            continue
                        answers.append({
                            "gene": g.get("geneName"),
                            "pos": iso.get("isoformPosition"),
                            "wt": THREE[ref_aa],
                            "mut": THREE[var_aa],
                            "accession": iso.get("accession"),
                            "consequence": iso.get("consequences"),
                        })
    return {
        "answer": answers[0] if len(answers) == 1 else None,
        "all": answers,
        "canonical_synonymous": canonical_synonymous and len(answers) == 0,
    }


def protvar(v):
    category = classify_input(v)
    if category != "grch38_snv":
        return {"answer": None, "skipped": f"ineligible_input:{category}", "canonical_synonymous": False}
    t0 = time.time()
    st, txt = http(
        "https://www.ebi.ac.uk/ProtVar/api/mapping?"
        + urllib.parse.urlencode({"q": key(v), "assembly": "GRCh38"})
    )
    ms = (time.time() - t0) * 1000
    if st != 200:
        return {"error": f"http {st}: {txt[:120]}", "ms": ms}
    parsed = parse_protvar_payload(json.loads(txt))
    parsed["ms"] = ms
    return parsed


def variant_validator(v):
    asm = assembly_of(v)
    note = str(v.get("notation") or key(v)).strip()
    t0 = time.time()
    st, txt = http(
        f"https://rest.variantvalidator.org/VariantValidator/variantvalidator/{asm}/"
        + urllib.parse.quote(note, safe="")
        + "/mane?content-type=application/json",
        timeout=90,
    )
    ms = (time.time() - t0) * 1000
    if st != 200:
        return {"error": f"http {st}: {txt[:120]}", "ms": ms}
    body = json.loads(txt)
    for k, rec in body.items():
        if ":" not in k or not isinstance(rec, dict):
            continue
        p = rec.get("hgvs_predicted_protein_consequence") or {}
        parsed = parse_hgvsp(p.get("tlr") or p.get("slr") or "")
        if parsed:
            pos, wt, mut = parsed
            return {
                "answer": {
                    "gene": rec.get("gene_symbol"),
                    "pos": pos,
                    "wt": wt,
                    "mut": mut,
                    "transcript": k.split(":")[0],
                    "protein": (p.get("tlr") or "").split(":")[0],
                },
                "ms": ms,
            }
    return {"answer": None, "ms": ms}


def parse_genebe_convert_payload(body):
    """Parse GeneBe `/v2/convert` identifier-intake response for offline comparison panels."""
    items = body if isinstance(body, list) else body.get("variants") or body.get("results") or [body]
    for item in items:
        if not isinstance(item, dict):
            continue
        chrom = item.get("chr") or item.get("chromosome")
        pos = item.get("pos") or item.get("position")
        ref = item.get("ref") or item.get("reference")
        alt = item.get("alt") or item.get("alternate")
        hgvsp = item.get("hgvs_p") or item.get("hgvsp") or ""
        parsed = parse_hgvsp(hgvsp) if hgvsp else None
        if chrom and pos and ref and alt:
            return {
                "genomic": f"{str(chrom).removeprefix('chr')}-{pos}-{str(ref).upper()}-{str(alt).upper()}",
                "gene": item.get("gene_symbol") or item.get("gene"),
                "transcript": item.get("transcript"),
                "answer": (
                    {"gene": item.get("gene_symbol") or item.get("gene"), "pos": parsed[0], "wt": parsed[1], "mut": parsed[2]}
                    if parsed
                    else None
                ),
            }
    return {"genomic": None, "answer": None}


def genebe_convert(v):
    """Audit-only comparison panel against GeneBe `/v2/convert` (not a live server egress host)."""
    query = str(v.get("identifier") or v.get("notation") or key(v)).strip()
    asm = "hg19" if assembly_of(v) == "GRCh37" else "hg38"
    t0 = time.time()
    st, txt = http(
        "https://api.genebe.net/cloud/api-public/v2/convert?"
        + urllib.parse.urlencode({"input": query, "genome": asm}),
        timeout=30,
    )
    ms = (time.time() - t0) * 1000
    if st != 200:
        return {"error": f"http {st}: {txt[:120]}", "ms": ms}
    parsed = parse_genebe_convert_payload(json.loads(txt))
    parsed["ms"] = ms
    return parsed


_seq = {}


def uniprot_seq(acc):
    acc = (acc or "").split("-")[0].split(".")[0]
    if not acc:
        return None
    if acc not in _seq:
        st, txt = http(f"https://rest.uniprot.org/uniprotkb/{acc}.fasta")
        _seq[acc] = "".join(txt.splitlines()[1:]) if st == 200 else None
    return _seq[acc]


def summarize_rows(rows, include_genebe=False):
    providers = ("local", "protvar", "vep", "vv") + (("genebe",) if include_genebe else ())
    summary = {
        "n": len(rows),
        "by_input_category": dict(Counter(r.get("input_category", "grch38_snv") for r in rows)),
        "providers": {},
        "pairwise": {},
        "adjudications": {},
        "by_stratum": {},
    }
    for p in providers:
        ans = [r for r in rows if (r.get(p) or {}).get("answer")]
        ms = sorted(r[p]["ms"] for r in rows if isinstance((r.get(p) or {}).get("ms"), (int, float)))
        summary["providers"][p] = {
            "answered": len(ans),
            "errors": sum(1 for r in rows if (r.get(p) or {}).get("error")),
            "oracle_pass": sum(1 for r in ans if (r.get(p) or {}).get("oracle") is True),
            "oracle_fail": sum(1 for r in ans if (r.get(p) or {}).get("oracle") is False),
            "oracle_unchecked": sum(1 for r in ans if (r.get(p) or {}).get("oracle") is None),
            "median_ms": ms[len(ms) // 2] if ms else None,
            "p95_ms": ms[int(len(ms) * 0.95)] if ms else None,
        }
    for i, a in enumerate(providers):
        for b in providers[i + 1:]:
            both = [r for r in rows if (r.get(a) or {}).get("answer") and (r.get(b) or {}).get("answer")]
            same = [
                r for r in both
                if all(r[a]["answer"][k] == r[b]["answer"][k] for k in ("pos", "wt", "mut"))
                and str(r[a]["answer"].get("gene") or "").upper() == str(r[b]["answer"].get("gene") or "").upper()
            ]
            pair_key = f"{a}~{b}"
            summary["pairwise"][pair_key] = {
                "both": len(both),
                "agree": len(same),
                "disagree": [r["key"] for r in both if r not in same],
            }
            summary["adjudications"][pair_key] = dict(Counter(adjudicate_pair(r, a, b) for r in rows))
    for s, n in Counter(r.get("stratum", "default") for r in rows).items():
        summary["by_stratum"][s] = {
            p: sum(1 for r in rows if r.get("stratum", "default") == s and (r.get(p) or {}).get("answer"))
            for p in providers
        } | {"n": n}
    return summary


def main(sample_path, out_dir, with_genebe=False):
    sample = json.load(open(sample_path))
    vep = vep_batch(sample)
    rows = []
    for i, v in enumerate(sample):
        category = classify_input(v)
        pv = protvar(v)
        if not pv.get("skipped"):
            time.sleep(0.25)
        vv = variant_validator(v)
        time.sleep(0.5)
        local = evaluate_local_strict_mane(v)
        r = {
            "key": key(v),
            "assembly": assembly_of(v),
            "input_category": category,
            "stratum": v.get("stratum", category),
            "locus_genes": v.get("locus_genes"),
            "local": local,
            "protvar": pv,
            "vep": vep.get(key(v), {"error": "missing from batch"}),
            "vv": vv,
        }
        if with_genebe:
            r["genebe"] = genebe_convert(v)
            time.sleep(0.25)

        acc = ((r["vep"].get("answer") or {}).get("accession") or (pv.get("answer") or {}).get("accession"))
        seq = uniprot_seq(acc)
        r["oracle_accession"] = acc
        check_providers = ("local", "protvar", "vep", "vv") + (("genebe",) if with_genebe else ())
        for p in check_providers:
            a = (r.get(p) or {}).get("answer")
            r[p]["oracle"] = (
                None if not a or not seq else (0 < a["pos"] <= len(seq) and seq[a["pos"] - 1] == a["wt"])
            )
        rows.append(r)
        if (i + 1) % 25 == 0:
            print(f"{i + 1}/{len(sample)}", file=sys.stderr, flush=True)

    with open(f"{out_dir}/concordance.jsonl", "w") as f:
        for r in rows:
            f.write(json.dumps(r) + "\n")

    summary = summarize_rows(rows, include_genebe=with_genebe)
    json.dump(summary, open(f"{out_dir}/summary.json", "w"), indent=1)
    print(json.dumps(summary, indent=1))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Coordinate resolver concordance harness")
    parser.add_argument("sample_path")
    parser.add_argument("out_dir")
    parser.add_argument("--with-genebe", action="store_true", help="Include GeneBe /v2/convert intake comparison panel")
    args = parser.parse_args()
    main(args.sample_path, args.out_dir, with_genebe=args.with_genebe)
