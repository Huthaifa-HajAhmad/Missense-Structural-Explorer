import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { CONSTRAINT_RELEASE, REGIONAL_CONSTRAINT_RELEASE } from "../../../src/shared/constraintSource.ts";

/** Portable snapshot shipped with the server; no network request or operator setup on the critical path. */
export interface ConstraintRow {
  gene: string; geneId: string; transcriptId: string; transcriptVersion: string;
  canonical: boolean; mane: boolean; missense_z: number | null; oe_mis: number | null;
  pli: number | null; loeuf: number | null; percentile: number | null;
  flags: string[]; expected: { syn: number | null; mis: number | null; lof: number | null };
}
export interface RegionalRow {
  transcriptId: string; chrom: string; start: number; end: number;
  oe: number; p: number; highCoverage: boolean;
}
export interface ConstraintSnapshot {
  schema: 1; release: string; regionalRelease: string;
  sourceSha256: string; regionalSha256: string;
  rows: ConstraintRow[]; regions: RegionalRow[];
}
export interface ConstraintIndex {
  snapshot: ConstraintSnapshot;
  genes: Map<string, ConstraintRow[]>;
  transcripts: Map<string, ConstraintRow>;
  regions: Map<string, RegionalRow[]>;
}
export function indexConstraintSnapshot(snapshot: ConstraintSnapshot): ConstraintIndex {
  if (snapshot.schema !== 1 || snapshot.release !== CONSTRAINT_RELEASE || snapshot.regionalRelease !== REGIONAL_CONSTRAINT_RELEASE || !snapshot.rows.length) {
    throw new Error("Unsupported or empty gnomAD constraint snapshot; run npm run data:constraint");
  }
  const genes = new Map<string, ConstraintRow[]>();
  const transcripts = new Map<string, ConstraintRow>();
  const regions = new Map<string, RegionalRow[]>();
  for (const row of snapshot.rows) {
    if (transcripts.has(row.transcriptId)) throw new Error(`Duplicate constraint transcript ${row.transcriptId}`);
    transcripts.set(row.transcriptId, row);
    const geneRows = genes.get(row.gene.toUpperCase()) ?? [];
    geneRows.push(row); genes.set(row.gene.toUpperCase(), geneRows);
  }
  for (const row of snapshot.regions) {
    const list = regions.get(row.transcriptId) ?? [];
    list.push(row); regions.set(row.transcriptId, list);
  }
  return { snapshot, genes, transcripts, regions };
}
let index: ConstraintIndex | undefined;

/**
 * Load the snapshot now, so no request is ever the one that pays for it.
 *
 * {@link getConstraintIndex} reads the file, checksums it, gunzips it and parses ~126,000 rows, all
 * synchronously: 281 ms and 91 MB of heap growth, measured 2026-12-27; two reviewers re-measured the
 * same machine and got 259-346 ms and 86-95 MB. Node runs JavaScript on one thread, so for that time
 * the process answers nothing — a 10 ms timer ticking beside the load recorded eight normal ticks and
 * then a single 287 ms gap. Loaded lazily, the cost fell on the first variant analysis after each
 * restart and stalled every other request in flight with it.
 *
 * A failure here is logged and swallowed ON PURPOSE. The two callers on the request path already turn
 * a missing or corrupt snapshot into unavailable constraint evidence and leave the rest of the
 * analysis working (`core-data-fetcher.ts` catches it, `regional-constraint.ts` reports
 * `sourceFailed`), which is the contract `doc/GNOMAD_CONSTRAINT.md` states. Throwing from here would
 * reach `startServer().catch` and `process.exit(1)` in `server.ts`, so one bad data file would stop
 * every feature of the app instead of one axis of evidence — and under `restart: unless-stopped` it
 * would restart-loop.
 *
 * The two warm-ups next to this one in `server.ts` are NOT doing the same thing: `warmServerTools`
 * runs asynchronously in the background and `warmAtlasGrpcChannel` runs inside the `app.listen`
 * callback, after the server is already accepting traffic. This one is the only synchronous one, which
 * is why it has to finish before `listen` rather than beside it. The lazy path stays for the tests,
 * which build the index themselves; no script uses it.
 */
export function warmConstraintIndex(): void {
  try {
    getConstraintIndex();
  } catch (err) {
    console.error("[constraint] The startup snapshot load failed, so constraint evidence will be reported as unavailable:", err);
  }
}

export function getConstraintIndex(): ConstraintIndex {
  if (!index) {
    // cwd is the project root in both tsx and the compiled server, including Docker.
    const base = existsSync(resolve("dist/constraint/manifest.json")) && process.env.NODE_ENV === "production" ? resolve("dist/constraint") : resolve("server/data/constraint");
    const bytes = readFileSync(resolve(base, "gnomad-4.1.2.json.gz"));
    const manifest = JSON.parse(readFileSync(resolve(base, "manifest.json"), "utf8"));
    if (createHash("sha256").update(bytes).digest("hex") !== manifest.snapshotSha256) throw new Error("gnomAD constraint snapshot checksum mismatch");
    index = indexConstraintSnapshot(JSON.parse(gunzipSync(bytes).toString("utf8")));
  }
  return index;
}
