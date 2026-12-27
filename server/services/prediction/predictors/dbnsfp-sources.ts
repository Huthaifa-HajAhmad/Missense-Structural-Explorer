import { isLocalDbnsfpAvailable, isLocalDbnsfpStoreUnreadable, queryLocalDbnsfpVariant, readLocalDbnsfpVersion } from "../dbnsfp_local.ts";
import { queryDbnsfpOrg } from "./dbnsfp-query.ts";
import { queryMyVariantDbnsfp } from "./myvariant-dbnsfp.ts";
import { scoresFromLocalRecord, type DbnsfpAnswer } from "./dbnsfp-scores.ts";
import { parseGenomicCoordinateString } from "../../../../src/shared/contracts.ts";

export interface DbnsfpRequest {
  gene: string;
  variant: string;
  /** Protein position; the local store and MyVariant are searched by it. */
  resolvedPos: number | null;
  /** The analysed allele as a GRCh38 id (`17-7673802-C-T`), or null when it is unknown or another build. */
  grch38AlleleId: string | null;
}

/**
 * What the dbNSFP ladder established.
 *
 * `answer` is the first source that holds this variant, or null when none does. `unreachable` says
 * WHICH kind of "none": false means every source answered and the variant really is in no dbNSFP
 * release the app can read, true means at least one source gave no answer, so nothing is known. The
 * two must stay apart — REVEL, BayesDel and ESM1b are what PP3 and BP4 are drawn from, and reading an
 * outage as a measured absence quietly downgraded those criteria and kept the result for 30 days.
 */
export interface DbnsfpOutcome {
  answer: DbnsfpAnswer | null;
  unreachable: boolean;
}

/**
 * The first dbNSFP source that has this variant: the local store, then query.dbnsfp.org, then
 * MyVariant.info. A failing source is logged and the next one is asked, so a failure never stops the
 * ladder; the outcome reports the outage instead. query.dbnsfp.org counts only when it has REVEL,
 * GERP++ or phyloP; a thinner row falls through.
 *
 * The allele is passed on when known, because REVEL and BayesDel score a
 * nucleotide change and one protein change can come from several (Q867H: CAA→CAC or CAT).
 */
export async function firstDbnsfpAnswer(req: DbnsfpRequest): Promise<DbnsfpOutcome> {
  let unreachable = false;
  const local = await localAnswer(req);
  if (local === "unreachable") unreachable = true;
  else if (local) return { answer: local, unreachable: false };

  const org = await queryDbnsfpOrg(req.gene, req.variant, req.grch38AlleleId);
  if (org === "unreachable") unreachable = true;
  // A row with only a secondary score (say ESM1b) must not end the search: MyVariant may hold REVEL.
  else if (org && (org.revel !== null || org.gerp !== null || org.phylop !== null)) {
    return {
      answer: { scores: org, source: "Public dbNSFP (dbnsfp.org)", revelProvenance: "query.dbnsfp.org (release not stated)" },
      unreachable: false,
    };
  }

  const myVariant = await queryMyVariantDbnsfp(req.gene, req.variant, req.resolvedPos);
  if (myVariant === "unreachable") unreachable = true;
  else if (myVariant) {
    return {
      answer: { scores: myVariant, source: "myvariant.info", revelProvenance: "myvariant.info dbNSFP (release not stated)" },
      unreachable: false,
    };
  }
  return { answer: null, unreachable };
}

/**
 * `null` when the store holds no row (or there is no store to ask), `"unreachable"` when the store
 * was there and could not be read — the same three states the two remote readers report.
 */
async function localAnswer(req: DbnsfpRequest): Promise<DbnsfpAnswer | "unreachable" | null> {
  if (req.resolvedPos === null) return null;
  // The availability check is false for two opposite facts, and only one of them is "no store to ask":
  // a store that is installed and will not open never reaches the query below, so its throw never
  // happens and the richest of the three sources was being recorded as holding no row.
  if (!isLocalDbnsfpAvailable()) return isLocalDbnsfpStoreUnreadable() ? "unreachable" : null;
  // With the allele known, the store matches it exactly; a protein change encoded by two nucleotide
  // changes has two rows, and the protein-only match refuses that as ambiguous.
  const allele = parseGenomicCoordinateString(req.grch38AlleleId);
  try {
    const rec = await queryLocalDbnsfpVariant(req.gene, req.resolvedPos, null, null, req.variant,
      allele ? { ...allele, assembly: "GRCh38" as const } : null);
    if (!rec) return null;
    return {
      scores: scoresFromLocalRecord(rec),
      source: "local dbNSFP",
      revelProvenance: readLocalDbnsfpVersion() ?? "local dbNSFP (version not recorded)",
    };
  } catch (err: any) {
    // The store was installed and did not answer, so nothing is known from it. The remotes are still
    // asked; if they hold no record either, the outcome says the ladder was interrupted.
    console.warn(`[Local dbNSFP Query Error] Fallback to remote: ${err.message}`);
    return "unreachable";
  }
}
