import { LRUCache } from "lru-cache";
import { z } from "zod";
import { defaultCacheRegistry, refseqCache } from "../../infra/cache.ts";
import { sharedFlight, type SharedFlights } from "../../infra/shared-flight.ts";
import { fetchWithRetry } from "../../infra/http-client.ts";
import { peekUniprotEntryJson } from "../../external-api/uniprot.ts";
import { toSingleAa } from "./normalizer.ts";
import { UNIPROT_ACCESSION_REGEX } from "./transcript-resolver.ts";
import type { PopEveSource } from "../../../../src/shared/contracts.ts";
import { mapIsoformResidue } from "../../../../src/shared/isoformResidue.ts";

/** A popEVE score with the protein and substitution popEVE scored, so a reader can check them. */
export type PopEveHit = PopEveSource & { score: number };

/** A one-letter substitution, such as G358R. */
export interface Substitution { wt: string; pos: number; alt: string }

const AMINO_ACID = /^[ACDEFGHIKLMNPQRSTVWY]$/;
const AA_ORDER = "ACDEFGHIKLMNPQRSTVWY";
const AA_INDEX = new Int8Array(128).fill(-1);
for (let i = 0; i < AA_ORDER.length; i++) {
  AA_INDEX[AA_ORDER.charCodeAt(i)] = i;
}
const MAX_POPEVE_POS = 2_000_000;
const POPEVE_FILE_FOUND_TTL_MS = 24 * 60 * 60 * 1000;
const POPEVE_FILE_ABSENT_TTL_MS = 30 * 60 * 1000;

const popEveFileCache = new LRUCache<string, PopEveFile>({
  max: 64,
  maxSize: 32 * 1024 * 1024,
  ttl: POPEVE_FILE_FOUND_TTL_MS,
  sizeCalculation: (value) =>
    value.kind === "found"
      ? Math.max(64, value.scores.byteLength + value.sequence.length * 2 + 128)
      : 64,
});
defaultCacheRegistry.registerCache("popEveFileCache", popEveFileCache, { ttlDesc: "24h" });

const popEveFileFlights: SharedFlights<PopEveFile> = new Map();
const isoformFlights: SharedFlights<IsoformEntry | null | "error"> = new Map();
let popEveFileClearEpoch = 0;

function resetPopEveFilesState(): void {
  popEveFileClearEpoch++;
  popEveFileCache.clear();
  popEveFileFlights.clear();
  isoformFlights.clear();
}

defaultCacheRegistry.onClear(() => {
  resetPopEveFilesState();
});

export function clearPopEveFileCache(): void {
  resetPopEveFilesState();
}

/** popEVE scores changes between the 20 amino acids only, so a stop or a frameshift gives null. */
export function parseSubstitution(variant: string): Substitution | null {
  const match = variant.replace(/^p\./i, "").match(/([A-Z]{1,3})[=:/]?(\d+)[=:/]?([A-Z]{1,3})/i);
  if (!match) return null;
  const [wt, alt] = [toSingleAa(match[1]), toSingleAa(match[3])];
  return AMINO_ACID.test(wt) && AMINO_ACID.test(alt) ? { wt, pos: Number(match[2]), alt } : null;
}

export const substitutionText = (s: Substitution) => `${s.wt}${s.pos}${s.alt}`;

/**
 * One protein's popEVE file. `absent` is popEVE's definite answer that it has no file for this
 * protein; `error` (a timeout, a 5xx, another refusal) says nothing and must not be remembered.
 */
export type PopEveFile =
  | {
      kind: "found";
      scores: { get(substitution: string): number | undefined; readonly byteLength: number };
      sequence: string;
    }
  | { kind: "absent" }
  | { kind: "error" };

/** Parses `^[A-Z](\d+)[A-Z]$` in `text.slice(start, end)`, returning `pos >= 1` or `0` if invalid. */
function parseMutantPos(text: string, start: number, end: number): number {
  if (end - start < 3) return 0;
  const wtCode = text.charCodeAt(start);
  const altCode = text.charCodeAt(end - 1);
  if (wtCode < 65 || wtCode > 90 || altCode < 65 || altCode > 90) return 0;
  let pos = 0;
  for (let i = start + 1; i < end - 1; i++) {
    const d = text.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return 0;
    pos = pos * 10 + d;
    if (pos > MAX_POPEVE_POS) return 0;
  }
  return pos;
}

/** Parses a popEVE CSV into a compact Float64Array lookup table without line/column array allocations. */
function parsePopEveCsv(text: string): PopEveFile {
  const textLen = text.length;
  const firstNl = text.indexOf("\n");
  const rawHeaderEnd = firstNl === -1 ? textLen : firstNl;
  const headerEnd = rawHeaderEnd > 0 && text.charCodeAt(rawHeaderEnd - 1) === 13 ? rawHeaderEnd - 1 : rawHeaderEnd;

  let scoreIdx = -1;
  let colStart = 0;
  let colIdx = 0;
  while (colStart <= headerEnd) {
    const comma = text.indexOf(",", colStart);
    const colEnd = comma === -1 || comma > headerEnd ? headerEnd : comma;
    if (colEnd - colStart === 6 && text.startsWith("popEVE", colStart)) {
      scoreIdx = colIdx;
      break;
    }
    if (comma === -1 || comma >= headerEnd) break;
    colStart = comma + 1;
    colIdx++;
  }
  if (scoreIdx === -1) return { kind: "error" };

  let maxPos = 0;
  if (firstNl !== -1) {
    let rowStart = firstNl + 1;
    while (rowStart < textLen) {
      const nl = text.indexOf("\n", rowStart);
      const rawEnd = nl === -1 ? textLen : nl;
      const rowEnd = rawEnd > rowStart && text.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
      if (rowEnd > rowStart) {
        const comma = text.indexOf(",", rowStart);
        const col0End = comma === -1 || comma > rowEnd ? rowEnd : comma;
        const pos = parseMutantPos(text, rowStart, col0End);
        if (pos > maxPos) maxPos = pos;
      }
      rowStart = nl === -1 ? textLen : nl + 1;
    }
  }

  const wtBytes = new Uint8Array(maxPos).fill(63);
  const table = new Float64Array(maxPos * 20).fill(Number.NaN);
  let extra: Map<string, number> | null = null;

  if (firstNl !== -1) {
    let rowStart = firstNl + 1;
    while (rowStart < textLen) {
      const nl = text.indexOf("\n", rowStart);
      const rawEnd = nl === -1 ? textLen : nl;
      const rowEnd = rawEnd > rowStart && text.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
      if (rowEnd > rowStart) {
        let comma = text.indexOf(",", rowStart);
        const col0End = comma === -1 || comma > rowEnd ? rowEnd : comma;
        const pos = parseMutantPos(text, rowStart, col0End);
        if (pos >= 1) {
          const wtCode = text.charCodeAt(rowStart);
          const posIdx = pos - 1;
          if (wtBytes[posIdx] === 63) wtBytes[posIdx] = wtCode;

          let scoreStart = -1;
          let scoreEnd = -1;
          if (scoreIdx === 0) {
            scoreStart = rowStart;
            scoreEnd = col0End;
          } else {
            let fieldStart = rowStart;
            let currentCol = 0;
            while (currentCol < scoreIdx) {
              if (comma === -1 || comma >= rowEnd) {
                scoreStart = -1;
                break;
              }
              fieldStart = comma + 1;
              currentCol++;
              comma = text.indexOf(",", fieldStart);
              scoreStart = fieldStart;
              scoreEnd = comma === -1 || comma > rowEnd ? rowEnd : comma;
            }
          }

          if (scoreStart !== -1 && scoreEnd > scoreStart) {
            const score = Number.parseFloat(text.slice(scoreStart, scoreEnd));
            if (!Number.isNaN(score)) {
              const altCode = text.charCodeAt(col0End - 1);
              const altIdx = AA_INDEX[altCode];
              const hasLeadingZero = text.charCodeAt(rowStart + 1) === 48;
              if (!hasLeadingZero && wtCode === wtBytes[posIdx] && altIdx >= 0) {
                table[posIdx * 20 + altIdx] = score;
              } else {
                extra ??= new Map();
                extra.set(text.slice(rowStart, col0End), score);
              }
            }
          }
        }
      }
      rowStart = nl === -1 ? textLen : nl + 1;
    }
  }

  const sequence = Buffer.from(wtBytes).toString("latin1");
  const byteLength = table.byteLength + wtBytes.byteLength + (extra ? extra.size * 64 : 0);
  const scores = {
    byteLength,
    get(sub: string): number | undefined {
      const len = sub.length;
      if (len >= 3) {
        const wtCode = sub.charCodeAt(0);
        const altCode = sub.charCodeAt(len - 1);
        const firstDigit = sub.charCodeAt(1);
        if (
          wtCode >= 65 &&
          wtCode <= 90 &&
          altCode >= 65 &&
          altCode <= 90 &&
          firstDigit >= 49 &&
          firstDigit <= 57
        ) {
          let pos = firstDigit - 48;
          let valid = pos <= maxPos;
          for (let i = 2; valid && i < len - 1; i++) {
            const d = sub.charCodeAt(i) - 48;
            if (d < 0 || d > 9) {
              valid = false;
              break;
            }
            pos = pos * 10 + d;
            if (pos > maxPos) valid = false;
          }
          if (valid && wtCode === wtBytes[pos - 1]) {
            const altIdx = AA_INDEX[altCode];
            if (altIdx >= 0) {
              const v = table[(pos - 1) * 20 + altIdx];
              if (!Number.isNaN(v)) return v;
            }
          }
        }
      }
      return extra?.get(sub);
    },
  };
  return { kind: "found", scores, sequence };
}

export async function fetchPopEveFile(refseqId: string): Promise<PopEveFile> {
  const cached = popEveFileCache.get(refseqId);
  if (cached !== undefined) return cached;

  return sharedFlight(popEveFileFlights, refseqId, async () => {
    const again = popEveFileCache.get(refseqId);
    if (again !== undefined) return again;

    const clearEpoch = popEveFileClearEpoch;
    const res = await fetchWithRetry(`https://data.evemodel.org/popeve/v1.1/mutations/${refseqId}.csv`, { timeout: 3000 }, 1);
    if (!res.ok) {
      // The files sit in an S3 bucket that answers a missing key with 403 `AccessDenied`, not 404
      // (checked live 2026-10-14), so that exact answer counts as absent too.
      const absent = res.status === 404 ||
        (res.status === 403 && /<Code>AccessDenied<\/Code>/.test(await res.text().catch(() => "")));
      if (!absent) return { kind: "error" };
      const absentFile: PopEveFile = { kind: "absent" };
      if (clearEpoch === popEveFileClearEpoch) {
        popEveFileCache.set(refseqId, absentFile, { ttl: POPEVE_FILE_ABSENT_TTL_MS });
      }
      return absentFile;
    }
    const parsedFile = parsePopEveCsv(await res.text());
    if (parsedFile.kind === "found" && clearEpoch === popEveFileClearEpoch) {
      popEveFileCache.set(refseqId, parsedFile, { ttl: POPEVE_FILE_FOUND_TTL_MS });
    }
    return parsedFile;
  });
}

const isoformEntrySchema = z.object({
  sequence: z.object({ value: z.string() }).optional(),
  uniProtKBCrossReferences: z.array(z.object({ database: z.string(), id: z.string() })).default([]),
});
type IsoformEntry = { sequence: string; refseqs: string[] };

function toIsoformEntry(entry: z.infer<typeof isoformEntrySchema>): IsoformEntry | null {
  const sequence = entry.sequence?.value ?? "";
  const refseqs = entry.uniProtKBCrossReferences
    .filter(x => x.database === "RefSeq" && x.id.startsWith("NP_"))
    .map(x => x.id);
  return sequence && refseqs.length > 0 ? { sequence, refseqs } : null;
}

/**
 * The main sequence and every RefSeq protein (NP_) of the entry. Kept in the RefSeq cache under its
 * own key prefix, since it answers a different question than the displayed-isoform lookup.
 */
async function isoformEntry(proteinOrGene: string): Promise<IsoformEntry | null | "error"> {
  const input = proteinOrGene.trim();
  const key = `isoforms:${input}`;
  if (refseqCache.has(key)) return refseqCache.get(key) as IsoformEntry | null;

  const isUniprot = UNIPROT_ACCESSION_REGEX.test(input);
  if (isUniprot) {
    const warm = peekUniprotEntryJson(input);
    if (
      warm &&
      typeof warm === "object" &&
      typeof (warm as any).sequence?.value === "string" &&
      Array.isArray((warm as any).uniProtKBCrossReferences)
    ) {
      const checked = isoformEntrySchema.safeParse(warm);
      if (checked.success) {
        const entry = toIsoformEntry(checked.data);
        refseqCache.set(key, entry);
        return entry;
      }
    }
  }

  return sharedFlight(isoformFlights, key, async () => {
    if (refseqCache.has(key)) return refseqCache.get(key) as IsoformEntry | null;

    const clearEpoch = popEveFileClearEpoch;
    const fields = "fields=xref_refseq,sequence";
    const url = isUniprot
      ? `https://rest.uniprot.org/uniprotkb/${encodeURIComponent(input)}.json?${fields}`
      : `https://rest.uniprot.org/uniprotkb/search?query=gene_exact:${encodeURIComponent(input)}+AND+organism_id:9606&${fields}&format=json`;
    const res = await fetchWithRetry(url, { timeout: 10000 });
    if (!res.ok) {
      if (res.status !== 404) return "error";
      if (clearEpoch === popEveFileClearEpoch) refseqCache.set(key, null);
      return null;
    }
    const payload = await res.json();
    const parsed = z.union([z.object({ results: z.array(isoformEntrySchema) }), isoformEntrySchema]).safeParse(payload);
    if (!parsed.success) return "error";
    const entries = "results" in parsed.data ? parsed.data.results : [parsed.data];
    const entry = entries.map(toIsoformEntry).find(e => e !== null) ?? null;
    if (clearEpoch === popEveFileClearEpoch) refseqCache.set(key, entry);
    return entry;
  });
}

/**
 * popEVE scores one protein per gene, which is not always UniProt's main isoform (ABCG1: only
 * NP_997057.1). When the main isoform has no file, the gene's other RefSeq proteins are tried in
 * turn and the residue is renumbered onto the first file that holds it. "error" means the answer is
 * unknown (a file did not answer), so it is not remembered.
 */
export async function otherIsoformHit(proteinOrGene: string, sub: Substitution, skip: string | null): Promise<PopEveHit | null | "error"> {
  const entry = await isoformEntry(proteinOrGene);
  if (entry === null || entry === "error") return entry;
  const candidates = [...new Set(entry.refseqs)].filter(id => id !== skip);
  const files = await Promise.all(candidates.map(async id => ({ id, file: await fetchPopEveFile(id) })));
  for (const { id, file } of files) {
    if (file.kind !== "found") continue;
    const pos = mapIsoformResidue(entry.sequence, file.sequence, sub.pos, sub.wt);
    if (pos === null) continue;
    const substitution = substitutionText({ ...sub, pos });
    const score = file.scores.get(substitution);
    if (score !== undefined) return { score, protein: id, substitution, match: "other-isoform" };
  }
  return files.some(f => f.file.kind === "error") ? "error" : null;
}
