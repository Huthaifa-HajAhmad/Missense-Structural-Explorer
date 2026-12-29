import { z } from 'zod';
import { LRUCache } from 'lru-cache';
import { CSPEC_SOURCE_URL, cspecPm1Schema, type CspecCriterion, type CspecPm1, type CspecSpec } from '../../../src/shared/cspecPm1.ts';
import { defaultCacheRegistry } from "../infra/cache.ts";
import { fetchWithRetry } from "../infra/http-client.ts";

/**
 * The CSpec list names every specification and the genes each one covers in a single document, and each
 * specification's rule set holds its criteria. The list is cached once and each rule set by its IRI, for
 * a day. Genes are matched by EXACT symbol (upper-cased), never by name similarity.
 *
 * The rule set keeps its criteria in a top-level `criteriaCodes` array, so PM1 is read from that one
 * place and the document is not walked. Checked on all 214 rule sets on 2026-10-28: PM1 appears in
 * exactly the 126 that have criteria, and nowhere else.
 */
const listSchema = z.object({
  data: z.array(z.object({
    // The registry IRI ends in the GN number, which is the specification's identifier.
    '@id': z.string().regex(/\/GN\d+$/).transform(iri => iri.slice(iri.lastIndexOf('/') + 1)),
    affiliation: z.object({ label: z.string().trim() }),
    ruleSets: z.array(z.object({
      '@id': z.string(),
      genes: z.array(z.object({ label: z.string(), diseases: z.array(z.object({ label: z.string() })).default([]) })).default([]),
    })),
    status: z.string(), version: z.string().nullable(), url: z.string().url(),
  })).min(1), // An empty registry is an incomplete answer, not a "none".
});
const ruleSetSchema = z.object({
  criteriaCodes: z.array(z.object({
    label: z.string(), description: z.string(),
    evidenceStrengths: z.array(z.object({
      label: z.string(), applicability: z.string(), description: z.string().nullish().transform(text => text ?? null),
    })),
  })).default([]),
});
type RuleSet = z.infer<typeof ruleSetSchema>;
interface CompactSpec {
  readonly id: string;
  readonly url: string;
  readonly panel: string;
  readonly status: string;
  readonly released: boolean;
  readonly version: string | null;
}
interface CoveringEntry {
  readonly spec: CompactSpec;
  readonly ruleSetIri: string;
  readonly diseases: readonly string[];
}
type Registry = { readonly byGene: ReadonlyMap<string, readonly CoveringEntry[]>; readonly retrievedAt: string };
type CachedRuleSetPm1 = { readonly pm1: CspecCriterion | null };

const registryCache = new LRUCache<string, Registry>({ max: 1, ttl: 24 * 60 * 60 * 1000 });
// The registry holds about 214 rule sets; this bound leaves room for it to grow.
const ruleSetCache = new LRUCache<string, CachedRuleSetPm1>({ max: 512, ttl: 24 * 60 * 60 * 1000 });
let registryFlight: Promise<Registry> | null = null;
const ruleSetFlights = new Map<string, Promise<CachedRuleSetPm1>>();
let clearEpoch = 0;

defaultCacheRegistry.registerCache("cspecRegistryCache", registryCache, { ttlDesc: "24h" });
defaultCacheRegistry.registerCache("cspecRuleSetPm1Cache", ruleSetCache, { ttlDesc: "24h" });
defaultCacheRegistry.onClear(() => {
  clearEpoch += 1;
  registryCache.clear();
  ruleSetCache.clear();
  registryFlight = null;
  ruleSetFlights.clear();
});

const EMPTY_DISEASES: readonly string[] = [];

function detachSliced(value: string): string {
  return value.length >= 13 ? (' ' + value).slice(1) : value;
}

class CspecHttpError extends Error {
  constructor(public status: number) { super(`CSpec HTTP ${status}`); }
}

/** The registry's own scheme and host. A rule set is fetched only on the same origin: a skewed or
 * poisoned registry entry (`ruleSets[].@id` is data, not code) must not make this server read an
 * arbitrary address (SSRF) — a misdirected rule set is a failed read, not a fetch. */
const REGISTRY_ORIGIN = new URL(CSPEC_SOURCE_URL).origin;
class CspecOriginError extends Error {
  constructor(iri: string) {
    super(`The registry named a rule set outside its own origin (${iri.slice(0, 200)})`);
    this.name = "CspecOriginError";
  }
}

/** Why a CSpec read failed, phrased to follow "CSpec ". Never includes a response body or a parser detail. */
function failureCause(error: unknown): string {
  if (error instanceof z.ZodError || error instanceof SyntaxError) return 'returned an unexpected response';
  if (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name)) return 'request timed out';
  if (error instanceof CspecOriginError) return 'server refused to read: the registry named a rule set outside its own origin';
  const status = error instanceof CspecHttpError ? error.status : (error as { statusCode?: number } | null)?.statusCode;
  if (status && status >= 400) return `request failed (HTTP ${status})`;
  return 'could not be reached';
}

async function getJson(url: string): Promise<unknown> {
  // At most two attempts within one 30s budget, below the client's 40s deadline. The shared client
  // honours rate limits and refusals; a body that does not parse is never retried here.
  const response = await fetchWithRetry(url, {
    headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(30000),
    timeout: 12000, deadlineAt: Date.now() + 30000,
  }, 2, 500);
  if (!response.ok) throw new CspecHttpError(response.status);
  return JSON.parse(await response.text());
}

function buildRegistry(rawSpecs: z.infer<typeof listSchema>['data'], retrievedAt: string): Registry {
  const byGene = new Map<string, CoveringEntry[]>();
  for (const rawSpec of rawSpecs) {
    const spec: CompactSpec = {
      id: detachSliced(rawSpec['@id']),
      url: rawSpec.url,
      panel: detachSliced(rawSpec.affiliation.label),
      status: rawSpec.status,
      released: rawSpec.status === 'Released',
      version: rawSpec.version,
    };
    for (const ruleSet of rawSpec.ruleSets) {
      const ruleSetIri = ruleSet['@id'];
      const seen = new Set<string>();
      for (const candidate of ruleSet.genes) {
        const geneKey = candidate.label.toUpperCase();
        if (seen.has(geneKey)) continue;
        seen.add(geneKey);
        const entry: CoveringEntry = {
          spec,
          ruleSetIri,
          diseases: candidate.diseases.length === 0 ? EMPTY_DISEASES : candidate.diseases.map(disease => disease.label),
        };
        const list = byGene.get(geneKey);
        if (list) list.push(entry);
        else byGene.set(geneKey, [entry]);
      }
    }
  }
  return { byGene, retrievedAt };
}

async function loadRegistry(): Promise<Registry> {
  const hit = registryCache.get('registry');
  if (hit !== undefined) return hit;
  if (!registryFlight) {
    const epoch = clearEpoch;
    const pending = (async () => {
      const value = buildRegistry(listSchema.parse(await getJson(CSPEC_SOURCE_URL)).data, new Date().toISOString());
      if (epoch === clearEpoch) registryCache.set('registry', value);
      return value;
    })().finally(() => {
      if (registryFlight === pending) registryFlight = null;
    });
    registryFlight = pending;
  }
  return registryFlight;
}

async function loadRuleSet(iri: string): Promise<CachedRuleSetPm1> {
  // Origin allowlist before any network use: the IRI arrives as registry data, never code.
  const target = new URL(iri, CSPEC_SOURCE_URL);
  if (target.origin !== REGISTRY_ORIGIN) throw new CspecOriginError(iri);
  const hit = ruleSetCache.get(iri);
  if (hit !== undefined) return hit;
  let flight = ruleSetFlights.get(iri);
  if (!flight) {
    const epoch = clearEpoch;
    // A failed read is not cached, so the next request for this specification tries again.
    const pending = (async () => {
      const parsed = ruleSetSchema.parse(await getJson(`${target.toString()}?detail=high`));
      const value: CachedRuleSetPm1 = { pm1: criterionOf(parsed) };
      if (epoch === clearEpoch) ruleSetCache.set(iri, value);
      return value;
    })().finally(() => {
      if (ruleSetFlights.get(iri) === pending) ruleSetFlights.delete(iri);
    });
    flight = pending;
    ruleSetFlights.set(iri, pending);
  }
  return flight;
}

/** The applicability text is kept verbatim; `applicable` reads only that it begins with "Applicable". */
function criterionOf(ruleSet: RuleSet): CspecCriterion | null {
  const code = ruleSet.criteriaCodes.find(candidate => candidate.label === 'PM1');
  if (!code) return null;
  return {
    description: code.description,
    strengths: code.evidenceStrengths.map(strength => ({
      label: strength.label, applicable: /^applicable/i.test(strength.applicability),
      applicability: strength.applicability, description: strength.description,
    })),
  };
}

export async function loadCspecPm1(gene: string): Promise<CspecPm1> {
  const symbol = gene.toUpperCase();
  try {
    const registry = await loadRegistry();
    const covering = registry.byGene.get(symbol) ?? [];
    // Settled, not all-or-nothing: one unreadable rule set must not hide the specifications around it.
    const reads = await Promise.allSettled(covering.map(match => loadRuleSet(match.ruleSetIri)));
    const specs: CspecSpec[] = covering.map(({ spec, diseases }, index) => {
      const read = reads[index];
      const base = {
        id: spec.id, url: spec.url, panel: spec.panel, status: spec.status,
        released: spec.released, version: spec.version, diseases: [...diseases],
      };
      if (read.status === 'rejected') {
        return { ...base, pm1: null, pm1Reason: `CSpec ${failureCause(read.reason)}. The PM1 text for ${spec.id} could not be read.` };
      }
      return { ...base, pm1: read.value.pm1, pm1Reason: null };
    });
    return cspecPm1Schema.parse({
      status: specs.length ? 'ok' : 'none',
      reason: specs.length ? null : `No ClinGen VCEP specification in CSpec lists ${symbol}.`,
      sourceUrl: CSPEC_SOURCE_URL, retrievedAt: registry.retrievedAt, specs,
    });
  } catch (error) {
    return {
      status: 'error', reason: `CSpec ${failureCause(error)}. Specifications for ${symbol} could not be checked, so this is not a negative result.`,
      sourceUrl: CSPEC_SOURCE_URL, retrievedAt: null, specs: [],
    };
  }
}
