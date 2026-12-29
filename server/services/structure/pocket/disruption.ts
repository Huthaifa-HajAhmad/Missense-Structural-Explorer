import { PACKING_NEIGHBOUR_BANDS } from "../../../../src/shared/burialEvidence.ts";
import { executeSasaEval } from "../sasa-runner.ts";

export interface DisruptionPrediction {
  structureLabel?: string;
  /** Why the site could not be read at all; absent when it was. */
  unavailableReason?: string;
  /**
   * pLDDT of the target Cα — ONLY when the structure is an AlphaFold model. For a crystal structure
   * the B column is a temperature factor, and it used to be returned here: NAE1 p.Asp116Gly showed
   * "pLDDT 94.5 (Very High)" for 1YOV's B-factor, and the Energetics consensus down-weighted FoldX
   * for every crystal residue whose B-factor was under 70 Å².
   */
  plddt: number | null;
  /** The target Cα's raw B column and what it holds. */
  bFactor?: number | null;
  bFactorKind?: "plddt" | "temperature-factor" | "unknown";
  burialStatus?: "core" | "surface" | "boundary";
  neighborCount?: number;
  sasa?: number;
  rsa?: number;
  /** Why accessibility was not measured. The step used to fail silently to "no value". */
  sasaUnavailableReason?: string;
}

export async function runSasaEval(
  wtPdbText: string,
  chain: string,
  position: number
): Promise<{ sasa: number; rsa: number; burialStatus: "core" | "surface" | "boundary" } | { error: string }> {
  const result = await executeSasaEval(wtPdbText, chain, position);
  if (result.status === "success") {
    return {
      sasa: result.sasa,
      rsa: result.rsa,
      burialStatus: result.burialStatus
    };
  }
  return { error: result.message };
}

function classifyBFactorKind(structureSource?: "alphafold" | "experimental"): "plddt" | "temperature-factor" | "unknown" {
  if (structureSource === "alphafold") return "plddt";
  if (structureSource === "experimental") return "temperature-factor";
  return "unknown";
}

interface ScannedSite {
  firstModelPdb: string;
  resolvedChain: string | undefined;
  foundTarget: boolean;
  refX: number;
  refY: number;
  refZ: number;
  caBFactor: number | null;
  neighborCount: number;
}

function scanFirstModelForSite(wtPdbText: string, position: number, chain?: string): ScannedSite {
  const len = wtPdbText.length;
  let pos = 0;
  let sawCrLf = false;
  let endMdlLineStart = -1;

  let resolvedChain: string | undefined = chain;
  let chainLocked = Boolean(chain);
  let foundTarget = false;
  let hasFirstTarget = false;
  let firstTargetX = 0;
  let firstTargetY = 0;
  let firstTargetZ = 0;
  let hasTargetCa = false;
  let targetCaX = 0;
  let targetCaY = 0;
  let targetCaZ = 0;
  let caBFactor: number | null = null;

  const caXs: number[] = [];
  const caYs: number[] = [];
  const caZs: number[] = [];
  const caResSeqs: number[] = [];
  const caChains: string[] = [];

  while (pos < len) {
    const nl = wtPdbText.indexOf("\n", pos);
    const rawEnd = nl === -1 ? len : nl;
    const hasCr = rawEnd > pos && wtPdbText.charCodeAt(rawEnd - 1) === 13;
    const lineEnd = hasCr ? rawEnd - 1 : rawEnd;
    const lineStart = pos;
    const lineLen = lineEnd - lineStart;
    pos = nl === -1 ? len : nl + 1;
    if (hasCr) sawCrLf = true;

    if (lineLen < 6) continue;
    const c0 = wtPdbText.charCodeAt(lineStart);
    if (c0 === 69 && wtPdbText.startsWith("ENDMDL", lineStart)) {
      endMdlLineStart = lineStart;
      break;
    }
    if (lineLen < 47) continue;
    if (
      !(
        (c0 === 65 && wtPdbText.startsWith("ATOM", lineStart)) ||
        (c0 === 72 && wtPdbText.startsWith("HETATM", lineStart))
      )
    ) {
      continue;
    }

    const altCode = wtPdbText.charCodeAt(lineStart + 16);
    if (altCode !== 32 && altCode !== 65) continue;

    const n0 = wtPdbText.charCodeAt(lineStart + 12);
    const n1 = wtPdbText.charCodeAt(lineStart + 13);
    const n2 = wtPdbText.charCodeAt(lineStart + 14);
    const n3 = wtPdbText.charCodeAt(lineStart + 15);
    const isCa =
      (n0 === 32 && n1 === 67 && n2 === 65 && n3 === 32) ||
      ((n0 === 67 || n1 === 67 || n2 === 67 || n3 === 67) &&
        wtPdbText.slice(lineStart + 12, lineStart + 16).trim() === "CA");

    const resSeq = parseInt(wtPdbText.slice(lineStart + 22, lineStart + 26), 10);
    if (!Number.isFinite(resSeq)) continue;
    if (!isCa && resSeq !== position) continue;

    const x = parseFloat(wtPdbText.slice(lineStart + 30, lineStart + 38));
    const y = parseFloat(wtPdbText.slice(lineStart + 38, lineStart + 46));
    const z = parseFloat(wtPdbText.slice(lineStart + 46, Math.min(lineEnd, lineStart + 54)));
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;

    const chCode = wtPdbText.charCodeAt(lineStart + 21);
    const atomChain =
      chCode === 32
        ? ""
        : chCode > 32 && chCode < 127
          ? wtPdbText[lineStart + 21]
          : wtPdbText.slice(lineStart + 21, lineStart + 22).trim();

    if (resSeq === position) {
      if (!chainLocked) {
        resolvedChain = atomChain;
        chainLocked = true;
      }
      if (atomChain === resolvedChain) {
        foundTarget = true;
        if (!hasFirstTarget) {
          firstTargetX = x;
          firstTargetY = y;
          firstTargetZ = z;
          hasFirstTarget = true;
        }
        if (isCa) {
          if (!hasTargetCa) {
            targetCaX = x;
            targetCaY = y;
            targetCaZ = z;
            hasTargetCa = true;
          }
          if (caBFactor === null && lineLen > 60) {
            const bVal = parseFloat(wtPdbText.slice(lineStart + 60, Math.min(lineEnd, lineStart + 66)));
            if (!Number.isNaN(bVal)) caBFactor = bVal;
          }
        }
      }
    }

    if (isCa) {
      caXs.push(x);
      caYs.push(y);
      caZs.push(z);
      caResSeqs.push(resSeq);
      caChains.push(atomChain);
    }
  }

  if (!foundTarget) {
    return {
      firstModelPdb: "",
      resolvedChain,
      foundTarget: false,
      refX: 0,
      refY: 0,
      refZ: 0,
      caBFactor: null,
      neighborCount: 0,
    };
  }

  let firstModelPdb = wtPdbText;
  if (endMdlLineStart >= 0) {
    const sliceEnd =
      endMdlLineStart === 0
        ? 0
        : endMdlLineStart >= 2 && wtPdbText.charCodeAt(endMdlLineStart - 2) === 13
          ? endMdlLineStart - 2
          : endMdlLineStart - 1;
    const prefix = wtPdbText.slice(0, sliceEnd);
    firstModelPdb = sawCrLf ? prefix.replace(/\r\n/g, "\n") : prefix;
  }

  const refX = hasTargetCa ? targetCaX : firstTargetX;
  const refY = hasTargetCa ? targetCaY : firstTargetY;
  const refZ = hasTargetCa ? targetCaZ : firstTargetZ;

  let neighborCount = 0;
  for (let i = 0; i < caXs.length; i++) {
    if (caResSeqs[i] !== position || caChains[i] !== resolvedChain) {
      const dx = caXs[i] - refX;
      const dy = caYs[i] - refY;
      const dz = caZs[i] - refZ;
      // The radius is the shared constant the client's meter and tick labels use, so the count
      // and the shell it is described as cannot drift apart.
      if (Math.sqrt(dx * dx + dy * dy + dz * dz) <= PACKING_NEIGHBOUR_BANDS.radiusAngstrom) {
        neighborCount++;
      }
    }
  }

  return {
    firstModelPdb,
    resolvedChain,
    foundTarget: true,
    refX,
    refY,
    refZ,
    caBFactor,
    neighborCount,
  };
}

async function measureAccessibility(
  firstModelPdb: string,
  chain: string,
  position: number
): Promise<{
  burialStatus?: "core" | "surface" | "boundary";
  sasa?: number;
  rsa?: number;
  sasaUnavailableReason?: string;
}> {
  const sasaRun = await runSasaEval(firstModelPdb, chain, position);
  if ("error" in sasaRun) {
    return { sasaUnavailableReason: sasaRun.error };
  }
  return {
    burialStatus: sasaRun.burialStatus,
    sasa: sasaRun.sasa,
    rsa: sasaRun.rsa
  };
}

export async function predictStructuralDisruption(
  wtPdbText: string,
  position: number,
  chain?: string,
  /**
   * Where `wtPdbText` came from. The B column's meaning follows from it: pLDDT for an AlphaFold model,
   * a temperature factor for an experimental entry. Omitted (older callers, fixtures): the column is
   * reported as `plddt`, as before, with `bFactorKind: "unknown"`.
   */
  structureSource?: "alphafold" | "experimental"
): Promise<DisruptionPrediction> {
  const site = scanFirstModelForSite(wtPdbText, position, chain);
  if (!site.foundTarget) {
    // No burial word and no count: the residue was never located, so nothing was measured.
    return { unavailableReason: "Target residue not found in structure.", plddt: null };
  }

  const bFactorKind = classifyBFactorKind(structureSource);
  const plddt = bFactorKind === "temperature-factor" ? null : site.caBFactor;

  /*
   * Burial is reported only from a measured accessible surface. The packing fallback banded a
   * Cα count against unsourced cut-points (≥ 15 core, ≤ 7 surface) that called most exposed
   * residues "boundary"; the count is still returned as a reading, never as a word.
   */
  const { burialStatus, sasa, rsa, sasaUnavailableReason } = await measureAccessibility(
    site.firstModelPdb,
    site.resolvedChain || "A",
    position
  );

  return {
    plddt,
    bFactor: site.caBFactor,
    bFactorKind,
    burialStatus,
    neighborCount: site.neighborCount,
    sasa,
    rsa,
    ...(sasaUnavailableReason ? { sasaUnavailableReason } : {})
  };
}
