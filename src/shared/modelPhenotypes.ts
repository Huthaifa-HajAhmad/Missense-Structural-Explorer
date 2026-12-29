/**
 * Curated model-organism phenotype annotations (Alliance) with uPheno cross-species exact matches.
 * Annotations are positive curations only: an empty list means nothing curated, never a normal
 * organism. A uPheno match says two terms describe the same phenotype, not that the gene causes
 * the human disease. Model phenotypes are not automatically PS3/BS3.
 */
import { z } from 'zod';
import { contextProvenanceSchema } from './diseaseFrame.ts';
import { speciesOrder } from './modelOrganisms.ts';

export const modelPhenotypeSchema = z.object({
  termId: z.string(), statement: z.string(), annotations: z.number().int().positive(),
  models: z.number().int().nonnegative(), humanTerms: z.array(z.string().regex(/^HP:\d{7}$/)),
});
export const speciesPhenotypesSchema = z.object({
  taxonId: z.string(), species: z.string(), orthologId: z.string(), symbol: z.string(),
  status: z.enum(['ready', 'error']), total: z.number().int().nonnegative(), phenotypes: z.array(modelPhenotypeSchema),
});
export const modelPhenotypesResponseSchema = z.object({
  gene: z.string(), status: z.enum(['ready', 'not-found', 'error']),
  species: z.array(speciesPhenotypesSchema), mapping: z.enum(['available', 'unavailable']),
  provenance: z.array(contextProvenanceSchema), message: z.string().nullable(),
});
export type ModelPhenotypesResponse = z.infer<typeof modelPhenotypesResponseSchema>;
export type SpeciesPhenotypes = z.infer<typeof speciesPhenotypesSchema>;
export type ModelPhenotype = z.infer<typeof modelPhenotypeSchema>;

const EXACT_MATCH_PREDICATE = 'semapv:crossSpeciesExactMatch';
const HP_TERM_RE = /^HP:\d{7}$/;

/** Sever V8 SlicedString parent pointers so the raw multi-megabyte TSV can be GC'd. */
function unpinString(s: string): string {
  return (' ' + s).slice(1);
}

function createUphenoLookup(byTerm: Map<string, readonly string[]>) {
  return {
    humanTerms(term: string): string[] {
      const hit = byTerm.get(term);
      return hit ? [...hit] : [];
    },
  };
}

/** Group the uPheno exact-match table: every term sharing an UPHENO id is equivalent to the others. */
export function buildUphenoIndex(tsv: string) {
  const clusterIds = new Map<string, number>();
  const clusterHps: Array<string[] | null> = [];
  const hpPool = new Map<string, string>();
  const termClusters = new Map<string, number | number[]>();
  const len = tsv.length;
  const predLen = EXACT_MATCH_PREDICATE.length;
  let pos = 0;

  while (pos < len) {
    const nl = tsv.indexOf('\n', pos);
    const rawEnd = nl === -1 ? len : nl;
    const end = rawEnd > pos && tsv.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
    const lineStart = pos;
    pos = nl === -1 ? len : nl + 1;

    if (end - lineStart <= 7 || !tsv.startsWith('UPHENO:', lineStart)) continue;
    const t1 = tsv.indexOf('\t', lineStart);
    if (t1 === -1 || t1 >= end) continue;
    const pStart = t1 + 1;
    const pEnd = pStart + predLen;
    if (pEnd >= end || tsv.charCodeAt(pEnd) !== 9 || !tsv.startsWith(EXACT_MATCH_PREDICATE, pStart)) continue;
    const oStart = pEnd + 1;
    const t3 = tsv.indexOf('\t', oStart);
    const oEnd = t3 === -1 || t3 >= end ? end : t3;
    if (oEnd <= oStart) continue;

    const subject = tsv.slice(lineStart, t1);
    let cid = clusterIds.get(subject);
    if (cid === undefined) {
      cid = clusterHps.length;
      clusterIds.set(subject, cid);
      clusterHps.push(null);
    }

    const object = tsv.slice(oStart, oEnd);
    let key = object;
    if (oEnd - oStart === 10 && HP_TERM_RE.test(object)) {
      let hp = hpPool.get(object);
      if (hp === undefined) {
        hp = unpinString(object);
        hpPool.set(hp, hp);
      }
      key = hp;
      let hps = clusterHps[cid];
      if (hps === null) {
        clusterHps[cid] = [hp];
      } else if (!hps.includes(hp)) {
        hps.push(hp);
      }
    }

    const prev = termClusters.get(key);
    if (prev === undefined) {
      termClusters.set(key, cid);
    } else if (typeof prev === 'number') {
      if (prev !== cid) termClusters.set(key, [prev, cid]);
    } else if (!prev.includes(cid)) {
      prev.push(cid);
    }
  }

  const byTerm = new Map<string, readonly string[]>();
  for (const [term, clusters] of termClusters) {
    if (typeof clusters === 'number') {
      const hps = clusterHps[clusters];
      if (hps !== null) {
        byTerm.set(hpPool.get(term) ?? unpinString(term), hps);
      }
    } else {
      const merged = new Set<string>();
      for (let i = 0; i < clusters.length; i++) {
        const hps = clusterHps[clusters[i]];
        if (hps !== null) {
          for (let j = 0; j < hps.length; j++) merged.add(hps[j]);
        }
      }
      if (merged.size > 0) {
        byTerm.set(hpPool.get(term) ?? unpinString(term), [...merged]);
      }
    }
  }

  return createUphenoLookup(byTerm);
}

export const orderSpecies = (rows: SpeciesPhenotypes[]) => [...rows].sort((a, b) => speciesOrder(a.taxonId) - speciesOrder(b.taxonId) || a.symbol.localeCompare(b.symbol));
/** Rows whose uPheno equivalents include a term annotated to the chosen disease, so they read first. */
export function splitByDiseaseMatch(phenotypes: ModelPhenotype[], diseaseTerms: Map<string, string>) {
  const matched = phenotypes.filter(p => p.humanTerms.some(t => diseaseTerms.has(t)));
  return { matched, other: phenotypes.filter(p => !matched.includes(p)) };
}
export const matchedNames = (p: ModelPhenotype, diseaseTerms: Map<string, string>) => p.humanTerms.filter(t => diseaseTerms.has(t)).map(t => diseaseTerms.get(t)!);
