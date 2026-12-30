/**
 * agent-results.ts — `validateAgentResult`: a paired computer's result is untrusted input.
 *
 * A person's own computer runs the same code the server runs (plan 0.1), but what reaches the server is
 * whatever the machine sent: a modified agent, a broken tool install or a bug can all produce a result that
 * looks fine and is wrong. Before an agent result may complete a job, and long before it may be served to
 * anyone else from the shared cache (`mayServe`, src/shared/computeProvenance.ts), it must pass:
 *
 *   1. Schema (zod): only the fields the server stores, bounded sizes. Unknown keys are dropped, never
 *      stored, so a field a newer runner adds is lost rather than failing every computer's result.
 *   2. Sanity: every number finite and inside a physical range.
 *   3. Identity: the result is FOR the job that was handed out. For FoldX, the mutant structure carries
 *      the requested substitution at the requested residue and keeps the template's residues; for P2Rank,
 *      the engine and status are ones the server itself would store.
 *   4. Tool version: well formed, and on the admin's allow-list when one is configured.
 *
 * A failure returns the reasons; the caller marks the attempt `invalid_result` and hands the job to the
 * server once (plan 9). Nothing here throws on bad input.
 */
import { z } from "zod";
import { FIX_SHELL_MODE, FOLDX_REPAIR_MODES, foldxIntendedRepairMode, type FoldxRepairMode } from "../../../src/shared/foldxRepairMode.ts";
import { AMINO_ACID_1_TO_3 } from "../../../src/shared/aminoAcids.ts";
import { parseQueueMutation } from "../stability/foldx-queue-job.ts";

/** Largest structure text a result may carry. The submit routes accept 10 MB of PDB. */
const MAX_PDB_CHARS = 12 * 1024 * 1024;
/** FoldX ddG beyond this (kcal/mol) is not a measurement; real clashes stay well inside it. */
const MAX_ABS_DDG = 200;
/** Of the template's residues, at least this share must still be present in the mutant model. */
const MIN_RESIDUES_KEPT = 0.95;

const finite = z.number().finite();
const nullableFinite = finite.nullable().optional();
const versionPattern = /^\d+(?:\.\d+){0,3}(?:[-+][0-9A-Za-z.]{1,24})?$/;

export const foldxAgentResultSchema = z
  .object({
    status: z.literal("success"),
    pdb: z.string().min(80).max(MAX_PDB_CHARS),
    wtReferencePdb: z.string().max(MAX_PDB_CHARS).nullable().optional(),
    ddG: finite.min(-MAX_ABS_DDG).max(MAX_ABS_DDG),
    sd: finite.min(0).max(MAX_ABS_DDG).nullable().optional(),
    foldedResidueIndex: z.number().int().min(-9999).max(99999),
    resolvedChain: z.string().regex(/^[A-Za-z0-9]$/).optional(),
    energetics: z
      .object({
        foldxMean: finite.min(-MAX_ABS_DDG).max(MAX_ABS_DDG),
        foldxSd: nullableFinite,
        vdw: nullableFinite,
        electrostatics: nullableFinite,
        stericClashWarning: z.boolean().nullable().optional(),
        rawDdGs: z.array(finite.min(-MAX_ABS_DDG).max(MAX_ABS_DDG)).max(50).optional(),
        seed: z.number().int().optional(),
        localSidechainRmsd: finite.min(0).max(100).nullable().optional(),
        localSidechainRmsdReference: z.enum(["foldx-paired", "template"]).optional(),
        foldxRepairFailed: z.boolean().optional(),
        foldxRepairSkipped: z.boolean().optional(),
        foldxRepairSkippedReason: z.string().max(300).optional(),
        foldxRepairCached: z.boolean().optional(),
        repairMode: z.enum(FOLDX_REPAIR_MODES as [FoldxRepairMode, ...FoldxRepairMode[]]).optional(),
        repairModeIntended: z.enum(["full", FIX_SHELL_MODE]).optional(),
        repairShell: z
          .object({
            radiusA: finite,
            sequenceBuffer: finite,
            sphereResidues: z.number().int().nonnegative(),
            movableResidues: z.number().int().nonnegative(),
            totalResidues: z.number().int().nonnegative(),
            sequenceBufferApplied: z.boolean()
          })
          .optional(),
        conditions: z.object({ pH: finite, temperature: finite, ionicStrength: finite }).optional(),
        templateExtent: z
          .object({
            residueCount: z.number().int().nonnegative(),
            chainId: z.string().max(4),
            firstResidue: z.number().int(),
            lastResidue: z.number().int()
          })
          .optional(),
        bFactorMetadata: z.unknown().optional(),
        rasp: z.null().optional(),
        raspReason: z.undefined().optional(),
        thermompnn: z.null().optional(),
        stabilityoracle: z.null().optional(),
      }),
  });

/** One pocket residue as the P2Rank runner writes it (pocket/runner.ts). */
const pocketResidue = z.object({
  index: z.number().int().min(-9999).max(99999),
  chain: z.string().max(4),
  name: z.string().max(8),
  distance: finite.min(0).max(1e4),
  score: finite.min(-1e3).max(1e3),
  role: z.string().max(200).optional(),
  type: z.string().max(80).optional(),
});

export const p2rankAgentResultSchema = z
  .object({
    pocketResidues: z.array(pocketResidue).max(2000),
    pocketScore: finite.min(0).max(1000),
    pocketVolume: finite.min(0).max(1e7),
    likelyCofactor: z.string().max(200),
    status: z.enum(["success", "none_detected"]),
    pocketDistance: finite.min(0).max(1e4).nullable().optional(),
    sasPoints: z.number().int().min(0).max(1e7).optional(),
    surfaceAtoms: z.number().int().min(0).max(1e7).optional(),
    cavityCentreDistance: finite.min(0).max(1e4).nullable().optional(),
    provenance: z
      .object({
        engine: z.literal("p2rank"),
        scoreSource: z.enum(["probability", "rescaled_raw_score", "unavailable"]),
        volumeSource: z.enum(["measured", "unavailable"]),
        profile: z.string().max(40).optional(),
      })
      .optional(),
  });

export type AgentValidation = { ok: true; result: any } | { ok: false; reasons: string[] };

function issues(err: z.ZodError): string[] {
  return err.issues.slice(0, 5).map((i) => `${i.path.join(".") || "result"}: ${i.message}`);
}

/**
 * The versions an admin allows from agents, per tool: `AGENT_ACCEPTED_FOLDX_VERSIONS` and
 * `AGENT_ACCEPTED_P2RANK_VERSIONS`, comma-separated. Unset = any well-formed version (the version is
 * still part of the cache key, so two versions never share a result).
 */
export function acceptedToolVersions(tool: "foldx" | "p2rank"): string[] | null {
  const raw = process.env[tool === "foldx" ? "AGENT_ACCEPTED_FOLDX_VERSIONS" : "AGENT_ACCEPTED_P2RANK_VERSIONS"];
  const list = (raw ?? "").split(",").map((v) => v.trim()).filter(Boolean);
  return list.length > 0 ? list : null;
}

export function toolVersionProblem(tool: "foldx" | "p2rank", version: unknown): string | null {
  if (typeof version !== "string" || !versionPattern.test(version)) return `the ${tool} version "${String(version).slice(0, 40)}" is not a version number`;
  const allowed = acceptedToolVersions(tool);
  if (allowed && !allowed.includes(version)) return `${tool} ${version} is not one of the versions this workspace accepts (${allowed.join(", ")})`;
  return null;
}

/**
 * Single-pass zero-copy scan of `job.wtPdb` matching `cleanPdbForFoldX(wtPdb)` followed by both
 * `countResidues` (`rawCount`) and `parseResiduesFromPdb` (`templateSlots`).
 */
function scanCleanedWtTemplate(wtPdb: string): { rawCount: number; templateSlots: string[] } {
  const rawSlots = new Set<string>();
  const seenTemplate = new Set<string>();
  const templateSlots: string[] = [];
  const len = wtPdb.length;
  let pos = 0;

  while (pos <= len) {
    const nl = wtPdb.indexOf("\n", pos);
    const lineStart = pos;
    let lineEnd: number;
    if (nl === -1) {
      lineEnd = len;
      pos = len + 1;
    } else {
      lineEnd = nl;
      pos = nl + 1;
    }
    if (lineEnd > lineStart && wtPdb.charCodeAt(lineEnd - 1) === 13) {
      lineEnd--;
    }
    const lineLen = lineEnd - lineStart;
    if (lineLen >= 6 && wtPdb.startsWith("ENDMDL", lineStart)) break;
    if (lineLen < 14) continue;

    const isAtom = wtPdb.startsWith("ATOM", lineStart);
    const isMseHetatm =
      !isAtom &&
      lineLen >= 20 &&
      wtPdb.startsWith("HETATM", lineStart) &&
      wtPdb.slice(lineStart + 17, lineStart + 20) === "MSE";
    if (!isAtom && !isMseHetatm) continue;

    const altLoc = lineLen > 16 ? wtPdb[lineStart + 16] : " ";
    if (altLoc !== " " && altLoc !== "A" && altLoc !== "1") continue;

    const atomName = wtPdb.slice(lineStart + 12, Math.min(lineEnd, lineStart + 16)).trim();
    if (atomName !== "CA") continue;

    if (lineLen >= 78 && wtPdb.slice(lineStart + 76, lineStart + 78).trim().toUpperCase() === "H") continue;

    const rawChain = lineLen > 21 ? wtPdb[lineStart + 21] : " ";
    const chainChar = rawChain === " " ? "A" : rawChain;
    rawSlots.add(chainChar + (lineLen > 22 ? wtPdb.slice(lineStart + 22, Math.min(lineEnd, lineStart + 27)) : ""));

    const resSeq = parseInt(lineLen > 22 ? wtPdb.slice(lineStart + 22, Math.min(lineEnd, lineStart + 26)).trim() : "", 10);
    if (!Number.isNaN(resSeq)) {
      const chainTrim = chainChar.trim();
      const insCode = lineLen > 26 ? wtPdb[lineStart + 26].trim() : "";
      const dedupKey = `${chainTrim}_${resSeq}_${insCode}`;
      if (!seenTemplate.has(dedupKey)) {
        seenTemplate.add(dedupKey);
        templateSlots.push(`${chainTrim}:${resSeq}${insCode}`);
      }
    }
  }

  return { rawCount: rawSlots.size, templateSlots };
}

/**
 * Single-pass zero-copy scan of raw FoldX mutant `r.pdb` matching `parseResiduesFromPdb(r.pdb)`.
 */
function scanMutantPdb(
  pdb: string,
  chainUpper: string,
  targetPos: number,
): { residueCount: number; siteResName3: string | null; have: Set<string> } {
  const seen = new Set<string>();
  const have = new Set<string>();
  let bestChain: string | null = null;
  let siteResName3: string | null = null;
  const len = pdb.length;
  let pos = 0;

  while (pos <= len) {
    const nl = pdb.indexOf("\n", pos);
    const lineStart = pos;
    let lineEnd: number;
    if (nl === -1) {
      lineEnd = len;
      pos = len + 1;
    } else {
      lineEnd = nl;
      pos = nl + 1;
    }
    if (lineEnd > lineStart && pdb.charCodeAt(lineEnd - 1) === 13) {
      lineEnd--;
    }
    const lineLen = lineEnd - lineStart;
    if (lineLen >= 6 && pdb.startsWith("ENDMDL", lineStart)) break;
    if (lineLen < 14) continue;
    if (!pdb.startsWith("ATOM", lineStart) && !pdb.startsWith("HETATM", lineStart)) continue;

    const altLoc = lineLen > 16 ? pdb[lineStart + 16] : "";
    if (altLoc !== " " && altLoc !== "" && altLoc !== "A") continue;

    const atomName = pdb.slice(lineStart + 12, Math.min(lineEnd, lineStart + 16)).trim();
    if (atomName !== "CA") continue;

    const resSeq = parseInt(lineLen > 22 ? pdb.slice(lineStart + 22, Math.min(lineEnd, lineStart + 26)).trim() : "", 10);
    if (Number.isNaN(resSeq)) continue;

    const chain = lineLen > 21 ? pdb[lineStart + 21].trim() : "";
    const insCode = lineLen > 26 ? pdb[lineStart + 26].trim() : "";
    const dedupKey = `${chain}_${resSeq}_${insCode}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    have.add(`${chain}:${resSeq}${insCode}`);

    if (resSeq === targetPos && insCode === "" && chain.toUpperCase() === chainUpper) {
      if (bestChain === null || chain.localeCompare(bestChain) < 0) {
        bestChain = chain;
        siteResName3 = lineLen > 17 ? pdb.slice(lineStart + 17, Math.min(lineEnd, lineStart + 20)).trim().toUpperCase() : "";
      }
    }
  }

  return { residueCount: seen.size, siteResName3, have };
}

/**
 * Single-pass zero-copy target-only scan of `r.wtReferencePdb` matching `parseResiduesFromPdb(...).find(...)`
 * with zero allocations on non-target residues.
 */
function scanWtReferenceTargetSite(pdb: string, chainUpper: string, targetPos: number): string | null {
  const seenChains = new Set<string>();
  let bestChain: string | null = null;
  let bestResName3: string | null = null;
  const len = pdb.length;
  let pos = 0;

  while (pos <= len) {
    const nl = pdb.indexOf("\n", pos);
    const lineStart = pos;
    let lineEnd: number;
    if (nl === -1) {
      lineEnd = len;
      pos = len + 1;
    } else {
      lineEnd = nl;
      pos = nl + 1;
    }
    if (lineEnd > lineStart && pdb.charCodeAt(lineEnd - 1) === 13) {
      lineEnd--;
    }
    const lineLen = lineEnd - lineStart;
    if (lineLen >= 6 && pdb.startsWith("ENDMDL", lineStart)) break;
    if (lineLen < 14) continue;
    if (!pdb.startsWith("ATOM", lineStart) && !pdb.startsWith("HETATM", lineStart)) continue;

    const altLoc = lineLen > 16 ? pdb[lineStart + 16] : "";
    if (altLoc !== " " && altLoc !== "" && altLoc !== "A") continue;

    const insCode = lineLen > 26 ? pdb[lineStart + 26].trim() : "";
    if (insCode !== "") continue;

    const atomName = pdb.slice(lineStart + 12, Math.min(lineEnd, lineStart + 16)).trim();
    if (atomName !== "CA") continue;

    const chain = lineLen > 21 ? pdb[lineStart + 21].trim() : "";
    if (chain.toUpperCase() !== chainUpper) continue;

    const resSeq = parseInt(lineLen > 22 ? pdb.slice(lineStart + 22, Math.min(lineEnd, lineStart + 26)).trim() : "", 10);
    if (Number.isNaN(resSeq) || resSeq !== targetPos) continue;

    if (seenChains.has(chain)) continue;
    seenChains.add(chain);

    if (bestChain === null || chain.localeCompare(bestChain) < 0) {
      bestChain = chain;
      bestResName3 = lineLen > 17 ? pdb.slice(lineStart + 17, Math.min(lineEnd, lineStart + 20)).trim().toUpperCase() : "";
    }
  }

  return bestResName3;
}

/**
 * Single-pass zero-copy scan of `job.pdbText` for `validateP2RankAgentResult`, preserving
 * `parseResiduesFromPdb` first-CA-wins deduplication and `sortResiduesMap` overwrite precedence.
 */
function scanP2RankStructureResidues(pdb: string): Map<string, string> {
  const seen = new Set<string>();
  const winners = new Map<string, { chain: string; insCode: string }>();
  const inStructure = new Map<string, string>();
  const len = pdb.length;
  let pos = 0;

  while (pos <= len) {
    const nl = pdb.indexOf("\n", pos);
    const lineStart = pos;
    let lineEnd: number;
    if (nl === -1) {
      lineEnd = len;
      pos = len + 1;
    } else {
      lineEnd = nl;
      pos = nl + 1;
    }
    if (lineEnd > lineStart && pdb.charCodeAt(lineEnd - 1) === 13) {
      lineEnd--;
    }
    const lineLen = lineEnd - lineStart;
    if (lineLen >= 6 && pdb.startsWith("ENDMDL", lineStart)) break;
    if (lineLen < 14) continue;
    if (!pdb.startsWith("ATOM", lineStart) && !pdb.startsWith("HETATM", lineStart)) continue;

    const altLoc = lineLen > 16 ? pdb[lineStart + 16] : "";
    if (altLoc !== " " && altLoc !== "" && altLoc !== "A") continue;

    const atomName = pdb.slice(lineStart + 12, Math.min(lineEnd, lineStart + 16)).trim();
    if (atomName !== "CA") continue;

    const resSeq = parseInt(lineLen > 22 ? pdb.slice(lineStart + 22, Math.min(lineEnd, lineStart + 26)).trim() : "", 10);
    if (Number.isNaN(resSeq)) continue;

    const chain = lineLen > 21 ? pdb[lineStart + 21].trim() : "";
    const insCode = lineLen > 26 ? pdb[lineStart + 26].trim() : "";
    const dedupKey = `${chain}_${resSeq}_${insCode}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    const mapKey = `${chain.toUpperCase()}:${resSeq}`;
    const prev = winners.get(mapKey);
    if (
      prev === undefined ||
      (prev.chain !== chain ? prev.chain.localeCompare(chain) : prev.insCode.localeCompare(insCode)) < 0
    ) {
      winners.set(mapKey, { chain, insCode });
      const resName3 = lineLen > 17 ? pdb.slice(lineStart + 17, Math.min(lineEnd, lineStart + 20)).trim().toUpperCase() : "";
      inStructure.set(mapKey, resName3);
    }
  }

  return inStructure;
}

/**
 * Validate a computer's FoldX result against the job it was handed (`job.wtPdb`, `job.mutation`).
 * On success `result` is the parsed copy (extra keys stripped), safe to store.
 */
export function validateFoldxAgentResult(job: { wtPdb: string; mutation: string }, raw: unknown, toolVersion: unknown): AgentValidation {
  const reasons: string[] = [];
  const versionIssue = toolVersionProblem("foldx", toolVersion);
  if (versionIssue) reasons.push(versionIssue);

  const parsed = foldxAgentResultSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reasons: [...reasons, ...issues(parsed.error)] };
  const r = parsed.data;

  const want = parseQueueMutation(job.mutation);
  if (!want) return { ok: false, reasons: [...reasons, "the job's mutation could not be read"] };
  if (r.foldedResidueIndex !== want.position) reasons.push(`the result is for residue ${r.foldedResidueIndex}, the job asked for ${want.position}`);
  if (r.resolvedChain && r.resolvedChain.toUpperCase() !== want.chain) reasons.push(`the result is for chain ${r.resolvedChain}, the job asked for chain ${want.chain}`);
  if (Math.abs(r.energetics.foldxMean - r.ddG) > 1e-6) reasons.push("ddG and the FoldX mean disagree");

  /**
   * The repair a job is meant to get is a function of the template's size alone, so a result computed
   * under a different one is a different measurement of the same variant even when every other check
   * passes: a worker built before the local repair existed repairs the whole chain up to 400 residues,
   * so above 233 it returns a whole-chain value where this job asks for the local one. Refusing it lets
   * the caller hand the job to the server (plan 9) rather than show two answers for one variant.
   *
   * `none` is accepted: it says the repair the job asked for did not happen, which the payload discloses
   * and `writeMutantToCache` refuses to store. A result that names no mode is accepted only where the
   * job asks for a whole-chain repair, which is what every older worker did at those sizes.
   */
  const { rawCount, templateSlots } = scanCleanedWtTemplate(job.wtPdb);
  const intended = foldxIntendedRepairMode(rawCount);
  const reported = r.energetics.repairMode;
  if (reported === undefined) {
    if (intended !== "full") reasons.push(`the result does not say which repair it used; this template needs "${intended}"`);
  } else if (reported !== intended && reported !== "none") {
    reasons.push(`the result used repair "${reported}", this template needs "${intended}"`);
  }

  const chain = (r.resolvedChain ?? want.chain).toUpperCase();
  const mutant = scanMutantPdb(r.pdb, chain, want.position);
  if (mutant.residueCount === 0) {
    reasons.push("the mutant structure contains no residues");
  } else {
    const expected = AMINO_ACID_1_TO_3[want.mutAa];
    if (mutant.siteResName3 === null) reasons.push(`the mutant structure has no residue ${want.position} on chain ${chain}`);
    else if (expected && mutant.siteResName3 !== expected) reasons.push(`residue ${want.position} in the mutant structure is ${mutant.siteResName3}, not ${expected}`);

    if (templateSlots.length > 0) {
      let kept = 0;
      for (let i = 0; i < templateSlots.length; i++) {
        if (mutant.have.has(templateSlots[i])) kept++;
      }
      if (kept / templateSlots.length < MIN_RESIDUES_KEPT) {
        reasons.push(`the mutant structure keeps ${kept} of the template's ${templateSlots.length} residues`);
      }
    }
  }

  if (r.wtReferencePdb) {
    const refResName3 = scanWtReferenceTargetSite(r.wtReferencePdb, chain, want.position);
    const expectedWt = AMINO_ACID_1_TO_3[want.wtAa];
    if (refResName3 !== null && expectedWt && refResName3 !== expectedWt) {
      reasons.push(`the paired wild type has ${refResName3} at residue ${want.position}, not ${expectedWt}`);
    }
  }

  return reasons.length > 0 ? { ok: false, reasons } : { ok: true, result: r };
}

/**
 * Validate a computer's P2Rank result against the job's structure. `none_detected` is a real answer; an
 * fpocket fallback is not P2Rank's. Identity: every pocket residue must exist in the job's structure with
 * the residue type named, so a result computed on (or invented for) another structure is refused.
 */
export function validateP2RankAgentResult(job: { pdbText: string }, raw: unknown, toolVersion: unknown): AgentValidation {
  const reasons: string[] = [];
  const versionIssue = toolVersionProblem("p2rank", toolVersion);
  if (versionIssue) reasons.push(versionIssue);
  const parsed = p2rankAgentResultSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reasons: [...reasons, ...issues(parsed.error)] };
  if (parsed.data.status === "success" && parsed.data.provenance?.engine !== "p2rank") reasons.push("a pocket result must say P2Rank produced it");
  if (parsed.data.pocketResidues.length > 0) {
    const inStructure = scanP2RankStructureResidues(job.pdbText);
    const strangers = parsed.data.pocketResidues.filter((r) => inStructure.get(`${r.chain.toUpperCase()}:${r.index}`) !== r.name.toUpperCase());
    if (strangers.length > 0) {
      const first = strangers[0];
      reasons.push(`${strangers.length} pocket residue${strangers.length === 1 ? "" : "s"} (first: ${first.name} ${first.chain}${first.index}) are not in the job's structure`);
    }
  }
  return reasons.length > 0 ? { ok: false, reasons } : { ok: true, result: parsed.data };
}
