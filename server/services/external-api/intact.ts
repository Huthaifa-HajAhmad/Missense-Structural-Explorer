/**
 * intact.ts — how IntAct records each binary interaction of one protein: detection methods and the
 * studies behind them.
 *
 * Why: UniProt's INTERACTION list gives a partner and an "experiments" count. For SLC12A4 all eight
 * partners come from ONE yeast two-hybrid screen (Luck et al., Nature 2020, HuRI); "3 experiments" is
 * three assay versions in that paper. Shown bare, it read as three independent confirmations, and
 * the grid labelled the lot "Curated physical interaction". With methods and studies the screen can
 * say what the evidence is.
 *
 * Endpoint: IntAct PSICQUIC, MITAB 2.5
 *   https://www.ebi.ac.uk/Tools/webservices/psicquic/intact/webservices/current/search/interactor/{acc}?format=tab25
 * Columns used: 0/1 interactor ids, 6 detection method, 8 publication ids.
 */
import { defaultCacheRegistry } from "../infra/cache.ts";
import { sharedFlight, type SharedFlights } from "../infra/shared-flight.ts";
import { LRUCache } from "lru-cache";
import {
  fetchWithRetry,
  isCallerAbort,
  throwIfCallerAborted,
  type CallerBoundedOptions,
} from "../infra/http-client.ts";
import type { IntactEvidence } from "../../../src/shared/contracts.ts";

const cache = new LRUCache<string, Map<string, IntactEvidence>>({ max: 300, ttl: 7 * 24 * 60 * 60 * 1000 });

const MAX_ROWS = 5000;

function acc(field: string): string | null {
  const m = /uniprotkb:([A-Z0-9]{6,10})(?:-\d+)?/i.exec(field ?? "");
  return m ? m[1].toUpperCase() : null;
}

/** Parse MITAB 2.5 rows into evidence per partner accession. Exported for tests. */
export function parseIntactMitab(text: string, accession: string): Map<string, IntactEvidence> {
  const self = accession.toUpperCase().replace(/-\d+$/, "");
  const work = new Map<string, { methods: Set<string>; pubmed: Set<string>; organism: string | null }>();
  for (const line of text.split("\n")) {
    const cols = line.split("\t");
    if (cols.length < 9) continue;
    const a = acc(cols[0]);
    const b = acc(cols[1]);
    const partner = a === self ? b : b === self ? a : null;
    if (!partner) continue;
    const entry = work.get(partner) ?? { methods: new Set<string>(), pubmed: new Set<string>(), organism: null };
    for (const m of cols[6].matchAll(/\(([^)]+)\)/g)) entry.methods.add(m[1].trim());
    for (const m of cols[8].matchAll(/pubmed:(\d+)/gi)) entry.pubmed.add(m[1]);
    // Column 10 is A's taxon, 11 B's: "taxid:10090(mouse)|taxid:10090(Mus musculus)".
    const taxon = /taxid:(-?\d+)(?:\(([^)]+)\))?/.exec(cols[partner === a ? 9 : 10] ?? "");
    if (taxon && taxon[1] !== "9606" && Number(taxon[1]) > 0) entry.organism = taxon[2]?.trim() || `taxon ${taxon[1]}`;
    work.set(partner, entry);
  }
  const out = new Map<string, IntactEvidence>();
  for (const [partner, e] of work) {
    const methods = [...e.methods].sort();
    out.set(partner, {
      methods,
      pubmed: [...e.pubmed].sort(),
      twoHybridOnly: methods.length > 0 && methods.every(m => /two hybrid/i.test(m)),
      ...(e.organism ? { organism: e.organism } : {}),
    });
  }
  return out;
}

export type IntactLookup = { status: "ok"; byPartner: Map<string, IntactEvidence> } | { status: "failed"; byPartner: Map<string, IntactEvidence> };

export type FetchIntactOptions = CallerBoundedOptions;

const prefetches: SharedFlights<IntactLookup> = new Map();

let generation = 0;
defaultCacheRegistry.registerCache("intactEvidence", cache, { ttlDesc: "7d" });
defaultCacheRegistry.onClear(() => {
  generation++;
  cache.clear();
  prefetches.clear();
});

export async function fetchIntactEvidence(
  accession: string,
  signalOrOptions?: AbortSignal | FetchIntactOptions
): Promise<IntactLookup> {
  const options: FetchIntactOptions =
    signalOrOptions && "aborted" in signalOrOptions
      ? { signal: signalOrOptions }
      : (signalOrOptions ?? {});
  throwIfCallerAborted(options.signal);
  const key = accession.toUpperCase().replace(/-\d+$/, "");
  const hit = cache.get(key);
  if (hit) return { status: "ok", byPartner: hit };
  // A lookup started during numbering has its own timeout. A later reader may stop
  // waiting without cancelling it. A regular lookup still owns its original deadline.
  if (!signalOrOptions || (prefetches.has(key) && (options.signal || !options.deadlineAt))) {
    return sharedFlight(prefetches, key, () => readIntact(key, {}), { signal: options.signal });
  }
  return readIntact(key, options);
}

async function readIntact(key: string, options: FetchIntactOptions): Promise<IntactLookup> {
  const started = generation;
  try {
    const res = await fetchWithRetry(
      `https://www.ebi.ac.uk/Tools/webservices/psicquic/intact/webservices/current/search/interactor/${key}?format=tab25&maxResults=${MAX_ROWS}`,
      {
        timeout: 20000,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.deadlineAt !== undefined ? { deadlineAt: options.deadlineAt } : {}),
        ...(options.cappedByCaller !== undefined ? { cappedByCaller: options.cappedByCaller } : {}),
      }
    );
    // PSICQUIC answers 200 with an empty body for a protein with no interactions.
    if (!res.ok) return { status: "failed", byPartner: new Map() };
    const byPartner = parseIntactMitab(await res.text(), key);
    if (started === generation) cache.set(key, byPartner);
    return { status: "ok", byPartner };
  } catch (err: any) {
    if (isCallerAbort(err, options.signal)) throw err;
    return { status: "failed", byPartner: new Map() };
  }
}
