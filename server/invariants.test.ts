/**
 * invariants.test.ts — Executable Property Tests for Core Bioinformatics Invariants
 *
 * Enforces the two core non-negotiable invariants:
 *   1. "Timeout never implies absence" (Epistemic Safety: network/service errors never trigger PM2)
 *   2. "Wild-type identity must agree across notation ↔ structure ↔ model" (Seam Safety)
 */

import { describe, it, expect } from "vitest";
import { computeRuleBasedACMG } from "./services/prediction/acmg.ts";
import type { ServiceStatusMap, ServiceFetchStatus } from "./services/orchestration/analysis-orchestrator.ts";
import { parseMutationParam, verifyPdbWildTypeResidue } from "./utils/mutation.ts";
import { parseResiduesFromPdb } from "./services/structure/pdb-parser.ts";
import { AMINO_ACID_1_TO_3 } from "../src/shared/aminoAcids.ts";

const AMINO_ACIDS = ["A", "C", "D", "E", "F", "G", "H", "I", "K", "L", "M", "N", "P", "Q", "R", "S", "T", "V", "W", "Y"];
const SAMPLE_GENES = ["PAH", "PTEN", "BRAF", "BRCA1", "LDLR", "GBA", "CFTR", "TP53"];

describe("Invariant 1: 'Timeout Never Implies Absence' (PM2 Epistemic Safety)", () => {
  const outageStatuses: ServiceFetchStatus[] = ["timeout", "error"];
  const validPresenceStatuses: ServiceFetchStatus[] = ["ok", "not_found"];

  it("should NEVER evaluate PM2 as fulfilled when gnomAD frequency query times out or errors", () => {
    // Randomized property fuzz test across 50 iterations
    for (let i = 0; i < 50; i++) {
      const gene = SAMPLE_GENES[i % SAMPLE_GENES.length];
      const wt = AMINO_ACIDS[i % AMINO_ACIDS.length];
      const mut = AMINO_ACIDS[(i + 3) % AMINO_ACIDS.length];
      const pos = (i * 17) + 1;
      const variant = `p.${wt}${pos}${mut}`;
      const statusChoice = outageStatuses[i % outageStatuses.length];

      const serviceStatus: ServiceStatusMap = {
        clinvar: "ok",
        predictorData: "ok",
        conservationData: "ok",
        gnomadFrequency: statusChoice,
        gnomadConstraint: "ok",
        uniprotFeatures: "ok",
        stringInteractions: "ok",
        disruptionPredictor: "ok",
        pdbMapping: "ok"
      };

      const result = computeRuleBasedACMG({
        gene,
        variant,
        clinvar: null,
        predictorData: { amPathogenicity: 0.95, caddPhred: 30 },
        conservationData: null,
        gnomadConstraint: null,
        gnomadFrequency: null, // Frequency is null because service failed!
        acmgWeighting: "standard",
        serviceStatus
      });

      // Assert Invariant: PM2 must NEVER be active on outage
      const pm2Met = result.acmgCriteria.some(e => e.code === "PM2");
      expect(pm2Met).toBe(false);

      // Assert Invariant: Epistemic reason must be documented in unavailable evidence
      const hasUnavailableNote = result.partialEvidence.unavailable.some(
        note => note.includes("GNOMAD_FREQUENCY") && note.includes("PM2 withheld")
      );
      expect(hasUnavailableNote).toBe(true);
    }
  });

  it("should evaluate PM2 when gnomAD frequency was confirmed not_found or ultra-rare", () => {
    for (let i = 0; i < 20; i++) {
      const gene = SAMPLE_GENES[i % SAMPLE_GENES.length];
      const wt = AMINO_ACIDS[i % AMINO_ACIDS.length];
      const mut = AMINO_ACIDS[(i + 1) % AMINO_ACIDS.length];
      const pos = 100 + i;
      const variant = `p.${wt}${pos}${mut}`;

      // 1. Confirmed absent from gnomAD (valid PM2)
      const absentStatus: ServiceStatusMap = {
        clinvar: "ok",
        predictorData: "ok",
        conservationData: "ok",
        gnomadFrequency: "not_found",
        gnomadConstraint: "ok",
        uniprotFeatures: "ok",
        stringInteractions: "ok",
        disruptionPredictor: "ok",
        pdbMapping: "ok"
      };

      const absentResult = computeRuleBasedACMG({
        gene,
        variant,
        clinvar: null,
        predictorData: null,
        conservationData: null,
        gnomadConstraint: null,
        gnomadFrequency: null,
        acmgWeighting: "standard",
        serviceStatus: absentStatus
      });

      const pm2Met = absentResult.acmgCriteria.some(e => e.code === "PM2");
      expect(pm2Met).toBe(true);
    }
  });
});

describe("Invariant 2: 'Wild-Type Identity Agreement Across Notation ↔ Structure' (Seam Safety)", () => {
  const synthPdbLine = (resName3: string, chain: string, pos: number): string =>
    `ATOM      1  CA  ${resName3.padEnd(3, " ")} ${chain}${String(pos).padStart(4, " ")}       0.000   0.000   0.000  1.00 90.00           C\nEND\n`;

  it("validates real production parseMutationParam + parseResiduesFromPdb + verifyPdbWildTypeResidue across matching, mismatched, and missing PDB residues", () => {
    // 1. Matching 1-letter, 3-letter HGVS, and FoldX 4-part notations succeed
    const arg408Pdb = parseResiduesFromPdb(synthPdbLine("ARG", "A", 408));
    expect(verifyPdbWildTypeResidue(arg408Pdb, parseMutationParam("p.Arg408Trp")!)).toMatchObject({
      ok: true,
      canonicalMutation: "RA408W",
      resolvedChain: "A",
      expectedWt3: "ARG",
    });

    const gly380Pdb = parseResiduesFromPdb(synthPdbLine("GLY", "B", 380));
    expect(verifyPdbWildTypeResidue(gly380Pdb, parseMutationParam("GB380R")!)).toMatchObject({
      ok: true,
      canonicalMutation: "GB380R",
      resolvedChain: "B",
    });

    // 2. Missing residue position is rejected explicitly
    expect(verifyPdbWildTypeResidue(arg408Pdb, parseMutationParam("p.Arg999Trp")!)).toEqual({
      ok: false,
      kind: "missing-residue",
      posNum: 999,
      requestedChain: "",
      expectedWt3: "ARG",
    });

    // 3. Property fuzz test across 50 mismatched wild-type permutations against real PDB parser + validator
    for (let i = 0; i < 50; i++) {
      const wtChar = AMINO_ACIDS[i % AMINO_ACIDS.length];
      const wrongPdbResChar = AMINO_ACIDS[(i + 5) % AMINO_ACIDS.length];
      if (wtChar === wrongPdbResChar) continue;

      const pos = 100 + i;
      const wrongPdbRes3 = AMINO_ACID_1_TO_3[wrongPdbResChar].toUpperCase();
      const residues = parseResiduesFromPdb(synthPdbLine(wrongPdbRes3, "A", pos));
      const parsed = parseMutationParam(`p.${wtChar}${pos}A`);
      expect(parsed).not.toBeNull();

      const verdict = verifyPdbWildTypeResidue(residues, parsed!);
      expect(verdict).toEqual({
        ok: false,
        kind: "wildtype-mismatch",
        posNum: pos,
        wtLetter: wtChar,
        expectedWt3: AMINO_ACID_1_TO_3[wtChar].toUpperCase(),
        actualResName3: wrongPdbRes3,
        actualWt1: wrongPdbResChar,
        chain: "A",
      });
    }
  });
});
