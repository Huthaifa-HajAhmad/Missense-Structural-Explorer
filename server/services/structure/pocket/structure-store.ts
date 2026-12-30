/**
 * Disk persistence for P2Rank's structure-wide pockets, so a restart does not repeat the run.
 *
 * Only pockets this process computed itself are stored here. Results from a user's own computer arrive
 * as finished pocket results and keep their ownership rules in `pocketCache`.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { readStored, writeStored } from "../disk-cache.ts";
import { checkP2RankCapability } from "./java-detector.ts";
import { type DetectedPocket } from "./types.ts";

export interface CachedP2RankStructure {
  pockets: DetectedPocket[];
  volumesById: Record<number, number | null>;
}

/**
 * Raise this when the parsing of P2Rank's output changes, so results parsed the old way are not reused.
 * v2 adds support for P2Rank 2.6-alpha's gzipped `.csv.gz` descriptor exports so older volume-less
 * entries are recomputed.
 */
const FORMAT = 2;

export interface P2RankRunIdentity {
  pdbText: string;
  chain: string | undefined;
  profile: string;
  pdbHash?: string;
}

/** Where one run is stored; null when the P2Rank release is unknown (a PATH install), so nothing is kept. */
async function storeKey({ pdbText, chain, profile, pdbHash }: P2RankRunIdentity): Promise<{ slot: string; version: string } | null> {
  const { path: launcher } = await checkP2RankCapability();
  if (!launcher) return null;
  // The bundled launcher lives in a folder named after its release, e.g. `p2rank_2.6-alpha`.
  const version = path.basename(path.dirname(launcher));
  const structure = pdbHash ?? createHash("sha256").update(pdbText).digest("hex");
  const identity = createHash("sha256").update(JSON.stringify([FORMAT, structure, chain ?? null, version, profile])).digest("hex");
  return { slot: `p2rank_${identity}`, version };
}

function isCachedP2RankStructure(value: unknown): value is CachedP2RankStructure {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    Array.isArray(candidate.pockets) &&
    candidate.volumesById !== null &&
    typeof candidate.volumesById === "object" &&
    !Array.isArray(candidate.volumesById)
  );
}

export async function readP2RankStructure(run: P2RankRunIdentity): Promise<CachedP2RankStructure | null> {
  const key = await storeKey(run);
  const stored = key ? await readStored(key.slot, "json") : null;
  if (!stored) return null;
  try {
    const parsed: unknown = JSON.parse(stored.text);
    return isCachedP2RankStructure(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function writeP2RankStructure(run: P2RankRunIdentity, entry: CachedP2RankStructure): Promise<void> {
  const key = await storeKey(run);
  if (key) await writeStored(key.slot, key.version, "json", JSON.stringify(entry));
}
