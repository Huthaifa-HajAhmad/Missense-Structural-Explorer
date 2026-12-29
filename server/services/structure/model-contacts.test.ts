import { describe, it, expect } from "vitest";
import { INTERFACE_CONTACT_CUTOFF, MAX_MODEL_ATOMS, interfaceContactsFromPdb } from "./model-contacts.ts";

/**
 * Interface contacts read off a model the reader brought back from LocalFold.
 *
 * What matters: a contact is a residue pair with any heavy-atom pair inside the cutoff, measured at
 * the closest atoms; chain A is the variant's chain and only its partners make contacts; and a file
 * that cannot answer the question (mmCIF, one chain, no coordinates) is refused by name instead of
 * reading as "no contacts at the variant".
 */

function atom(
  serial: number,
  name: string,
  resName: string,
  chain: string,
  resSeq: number,
  x: number,
  y: number,
  z: number,
  element: string,
  record = "ATOM"
): string {
  return `${record.padEnd(6)}${String(serial).padStart(5)} ${name.padStart(4)} ${resName.padStart(3)} ${chain}${String(resSeq).padStart(4)}    ${x.toFixed(3).padStart(8)}${y.toFixed(3).padStart(8)}${z.toFixed(3).padStart(8)}  1.00 90.00          ${element.padStart(2)}`;
}

/** A two-chain model: residue 116 of A beside residue 40 of B, at `distance` Å along x. */
function twoChains(distance: number, { partnerChain = "B" } = {}): string {
  return [
    atom(1, "CA", "ASP", "A", 116, 0, 0, 0, "C"),
    atom(2, "CA", "ALA", partnerChain, 40, distance, 0, 0, "C"),
  ].join("\n");
}

describe("interfaceContactsFromPdb", () => {
  it("reads a contact at the closest heavy-atom pair, within 4.5 Å", () => {
    const read = interfaceContactsFromPdb(twoChains(3.1));
    expect(read.chainIds).toEqual(["A", "B"]);
    expect(read.contacts).toEqual([{ resA: 116, resB: 40, distance: 3.1 }]);
    expect(read.residuesByChain).toEqual({ A: [116], B: [40] });
  });

  it("is not a contact past the cutoff", () => {
    expect(interfaceContactsFromPdb(twoChains(INTERFACE_CONTACT_CUTOFF + 0.1)).contacts).toEqual([]);
    expect(interfaceContactsFromPdb(twoChains(4.4)).contacts).toHaveLength(1);
  });

  it("keeps the nearest atom pair for a residue pair rather than the first one read", () => {
    const pdb = [
      atom(1, "CA", "ASP", "A", 116, 0, 0, 0, "C"),
      atom(2, "CB", "ASP", "A", 116, 3.5, 0, 0, "C"),
      atom(3, "CA", "ALA", "B", 40, 4.4, 0, 0, "C"),
    ].join("\n");
    expect(interfaceContactsFromPdb(pdb).contacts).toEqual([{ resA: 116, resB: 40, distance: 0.9 }]);
  });

  it("never counts a residue against its own chain", () => {
    const pdb = [
      atom(1, "CA", "ASP", "A", 116, 0, 0, 0, "C"),
      atom(2, "CA", "GLY", "A", 117, 3, 0, 0, "C"),
    ].join("\n");
    // Chain A alone reads as no contact rather than as a residue contacting itself; the caller decides
    // whether a one-chain file can answer the question it was asked.
    const read = interfaceContactsFromPdb(pdb);
    expect(read.chainIds).toEqual(["A"]);
    expect(read.contacts).toEqual([]);
  });

  it("leaves ligands and hydrogens out", () => {
    const pdb = [
      atom(1, "CA", "ASP", "A", 116, 0, 0, 0, "C"),
      atom(2, "CA", "ALA", "B", 40, 9, 0, 0, "C"),
      atom(3, "C1", "GOL", "C", 1, 0, 0, 1, "C", "HETATM"),
      atom(4, "H", "ALA", "B", 40, 0, 0, 1, "H"),
    ].join("\n");
    const read = interfaceContactsFromPdb(pdb);
    expect(read.chainIds).toEqual(["A", "B"]);
    expect(read.contacts).toEqual([]);
  });

  it("refuses a file that is mmCIF rather than reading it as an empty interface", () => {
    expect(() => interfaceContactsFromPdb("data_test\n#\nATOM 1 N MET A 1 1.0 2.0 3.0\n")).toThrow(/mmCIF/);
  });

  it("refuses a file with no coordinates", () => {
    expect(() => interfaceContactsFromPdb("REMARK nothing here\n")).toThrow(/no protein coordinates/);
  });

  it("refuses a model whose chain A is missing", () => {
    expect(() => interfaceContactsFromPdb(atom(1, "CA", "ALA", "B", 40, 0, 0, 0, "C"))).toThrow(/no chain A/);
  });

  it("keeps the three-letter name of every residue, so a construct can be checked", () => {
    const read = interfaceContactsFromPdb(twoChains(3.1));
    expect(read.residueNames.A[116]).toBe("ASP");
    expect(read.residueNames.B[40]).toBe("ALA");
  });

  it("accepts a third chain here — refusing the wrong complex is the caller's job, which knows the plan", () => {
    const pdb = [
      atom(1, "CA", "ASP", "A", 116, 0, 0, 0, "C"),
      atom(2, "CA", "ALA", "B", 40, 9, 0, 0, "C"),
      atom(3, "CA", "ALA", "C", 40, 0, 9, 0, "C"),
    ].join("\n");
    const read = interfaceContactsFromPdb(pdb);
    expect(read.chainIds).toEqual(["A", "B", "C"]);
    expect(read.contacts).toEqual([]);
  });

  it("says ATOM records carry no chain identifier rather than 'no coordinates'", () => {
    const pdb = [
      atom(1, "CA", "ASP", " ", 116, 0, 0, 0, "C"),
      atom(2, "CA", "ALA", " ", 40, 3, 0, 0, "C"),
    ].join("\n");
    expect(() => interfaceContactsFromPdb(pdb)).toThrow(/no chain identifier/);
  });

  it("refuses a file past the atom bound instead of spending minutes on it", () => {
    const lines = Array.from({ length: MAX_MODEL_ATOMS + 1 }, (_, i) =>
      atom(i + 1, "CA", "ALA", "A", 1, i, 0, 0, "C"));
    expect(() => interfaceContactsFromPdb(lines.join("\n"))).toThrow(/takes up to/);
  });

  it("stops a superimposed coordinate set inside the scan, not after it", () => {
    // Every atom in one cell: the result caps bound memory, so the work needs its own bound. Without
    // the in-loop check this file takes minutes and blocks every other request.
    const lines: string[] = [];
    for (let i = 1; i <= 16_000; i += 1) {
      lines.push(atom(i, "CA", "ALA", i % 2 === 0 ? "A" : "B", 1 + (i % 3), 0, 0, 0, "C"));
    }
    const started = Date.now();
    expect(() => interfaceContactsFromPdb(lines.join("\n"))).toThrow(/superimposed/);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("refuses invalid non-finite or non-positive cutoffs", () => {
    const pdb = twoChains(3.1);
    for (const cutoff of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => interfaceContactsFromPdb(pdb, { cutoff })).toThrow(/cutoff/i);
    }
  });

  it("keeps negative residue numbers distinct without pair-key collisions", () => {
    const pdb = [
      atom(1, "CA", "ASP", "A", 1, 0, 0, 0, "C"),
      atom(2, "CA", "ALA", "B", -5, 2.4, 0, 0, "C"),
      atom(3, "CA", "GLY", "A", 0, 100, 0, 0, "C"),
      atom(4, "CA", "VAL", "B", 9995, 103.7, 0, 0, "C"),
      atom(5, "CA", "MET", "A", -5, 200, 0, 0, "C"),
      atom(6, "CA", "SER", "B", -5, 202.1, 0, 0, "C"),
      atom(7, "CA", "LEU", "B", 0, 203.3, 0, 0, "C"),
    ].join("\n");
    const read = interfaceContactsFromPdb(pdb);
    expect(read.residuesByChain).toEqual({
      A: [-5, 0, 1],
      B: [-5, 0, 9995],
    });
    expect(read.residueNames).toEqual({
      A: { "-5": "MET", 0: "GLY", 1: "ASP" },
      B: { "-5": "ALA", 0: "LEU", 9995: "VAL" },
    });
    expect(read.contacts).toEqual([
      { resA: -5, resB: -5, distance: 2.1 },
      { resA: -5, resB: 0, distance: 3.3 },
      { resA: 0, resB: 9995, distance: 3.7 },
      { resA: 1, resB: -5, distance: 2.4 },
    ]);
  });

  it("falls back cleanly to string grid keys for scientific-notation and boundary coordinates", () => {
    const rawAtom = (serial: number, chain: string, resSeq: number, xStr: string, yStr: string, zStr: string) =>
      `ATOM  ${String(serial).padStart(5)}   CA ALA ${chain}${String(resSeq).padStart(4)}    ${xStr}${yStr}${zStr}  1.00 90.00           C`;

    const sciPdb = [
      rawAtom(1, "A", 10, "1.00e+09", "   0.000", "   0.000"),
      rawAtom(2, "B", 40, "1.00e+09", "   3.200", "   0.000"),
      rawAtom(3, "C", 41, "1.00e+09", "   6.000", "   0.000"),
    ].join("\n");
    expect(interfaceContactsFromPdb(sciPdb).contacts).toEqual([
      { resA: 10, resB: 40, distance: 3.2 },
    ]);

    // cx = 65_534 (packed key) next to cx = 65_535 (string fallback) at cutoff = 4.5 Å.
    const boundaryPdb = [
      rawAtom(1, "A", 11, "294907.0", "   0.000", "   0.000"),
      rawAtom(2, "B", 42, "294908.0", "   0.000", "   0.000"),
    ].join("\n");
    expect(interfaceContactsFromPdb(boundaryPdb).contacts).toEqual([
      { resA: 11, resB: 42, distance: 1 },
    ]);
  });

  it("clamps truncated ATOM lines, strips CRLF endings, and never reads across newlines", () => {
    const truncatedOnly = ["ATOM", "123456789012345678901234567890   0.000   0.000   0.000"].join("\n");
    expect(() => interfaceContactsFromPdb(truncatedOnly)).toThrow(/no chain identifier/);

    // 54-char ATOM line has coords through col 54 and no element col; next line starts with 'H'.
    const shortA = atom(1, "CA", "ASP", "A", 116, 0, 0, 0, "C").slice(0, 54);
    const shortB = atom(2, "CA", "ALA", "B", 40, 2.5, 0, 0, "C").slice(0, 54);
    const crossLinePdb = [shortA, "H".repeat(80), shortB, "H".repeat(80)].join("\n");
    expect(interfaceContactsFromPdb(crossLinePdb).contacts).toEqual([
      { resA: 116, resB: 40, distance: 2.5 },
    ]);

    const crlfPdb = [
      atom(1, "CA", "ASP", "A", 116, 0, 0, 0, "C"),
      atom(2, "CA", "ALA", "B", 40, 3.0, 0, 0, "C"),
      atom(3, "H", "ALA", "B", 41, 0, 0, 1.0, "H"),
    ].join("\r\n") + "\r\n";
    const crlfRead = interfaceContactsFromPdb(crlfPdb);
    expect(crlfRead.residuesByChain).toEqual({ A: [116], B: [40] });
    expect(crlfRead.contacts).toEqual([{ resA: 116, resB: 40, distance: 3 }]);
  });

  it("applies exact element vs blank-element hydrogen detection, reads past ENDMDL, and counts pre-filter ATOM records", () => {
    const pdb = [
      "MODEL        1",
      atom(1, "CA", "ASP", "A", 1, 0, 0, 0, "C"),
      "ENDMDL",
      "MODEL        2",
      atom(2, "CA", "ALA", "B", 2, 2.0, 0, 0, "HG"),
      atom(3, "CA", "GLY", "B", 3, 2.5, 0, 0, "HE"),
      atom(4, "1HG2", "VAL", "B", 4, 1.0, 0, 0, " "),
      atom(5, "HG", "VAL", "B", 5, 1.1, 0, 0, " "),
      atom(6, "CA", "SER", "B", 6, 3.0, 0, 0, " "),
      atom(7, "NH1", "ARG", "B", 7, 3.2, 0, 0, " "),
      atom(8, "OH", "TYR", "B", 8, 3.4, 0, 0, " "),
      atom(9, "C1", "LIG", "C", 9, 0.5, 0, 0, "C", "HETATM"),
      "ENDMDL",
    ].join("\n");
    const read = interfaceContactsFromPdb(pdb);
    expect(read.chainIds).toEqual(["A", "B"]);
    expect(read.residuesByChain).toEqual({ A: [1], B: [2, 3, 6, 7, 8] });
    expect(read.contacts).toEqual([
      { resA: 1, resB: 2, distance: 2 },
      { resA: 1, resB: 3, distance: 2.5 },
      { resA: 1, resB: 6, distance: 3 },
      { resA: 1, resB: 7, distance: 3.2 },
      { resA: 1, resB: 8, distance: 3.4 },
    ]);

    // Pre-filter ATOM records (hydrogen-only or altLoc "B"-only) report missing chain id, not "no coordinates".
    const hOnly = atom(1, "H", "ALA", "A", 1, 0, 0, 0, "H");
    expect(() => interfaceContactsFromPdb(hOnly)).toThrow(/no chain identifier/);
    const altB = `${atom(1, "CA", "ALA", "A", 1, 0, 0, 0, "C").slice(0, 16)}B${atom(1, "CA", "ALA", "A", 1, 0, 0, 0, "C").slice(17)}`;
    expect(() => interfaceContactsFromPdb(altB)).toThrow(/no chain identifier/);
    const hetatmOnly = atom(1, "C1", "GOL", "A", 1, 0, 0, 0, "C", "HETATM");
    expect(() => interfaceContactsFromPdb(hetatmOnly)).toThrow(/no protein coordinates/);
  });

  it("keeps altLoc blank/A while skipping B, preserves first-wins residue names, and refuses multiline mmCIF", () => {
    const withAlt = (line: string, alt: string) => `${line.slice(0, 16)}${alt}${line.slice(17)}`;
    const pdb = [
      withAlt(atom(1, "CA", "ASP", "A", 10, 0, 0, 0, "C"), " "),
      withAlt(atom(2, "CB", "TYR", "A", 10, 0.2, 0, 0, "C"), "A"),
      withAlt(atom(3, "CA", "ALA", "B", 20, 3.2, 0, 0, "C"), "A"),
      withAlt(atom(4, "CB", "PHE", "B", 20, 1.5, 0, 0, "C"), "B"),
      atom(5, "CA", "GLY", "A", 11, 20, 0, 0, "C"),
      atom(6, "CB", "TRP", "A", 10, 21, 0, 0, "C"),
    ].join("\n");
    const read = interfaceContactsFromPdb(pdb);
    expect(read.contacts).toEqual([{ resA: 10, resB: 20, distance: 3 }]);
    expect(read.residueNames).toEqual({
      A: { 10: "ASP", 11: "GLY" },
      B: { 20: "ALA" },
    });

    expect(() => interfaceContactsFromPdb("# header comment\n  data_model\n")).toThrow(/mmCIF/);
  });

  it("reports the exact total accepted heavy-atom count when exceeding MAX_MODEL_ATOMS", () => {
    const extraHeavy = 37;
    const lines: string[] = [];
    for (let i = 1; i <= MAX_MODEL_ATOMS + extraHeavy; i += 1) {
      lines.push(atom(i, "CA", "ALA", "A", 1, i, 0, 0, "C"));
    }
    for (let i = 1; i <= 10; i += 1) {
      lines.push(atom(i, "H", "ALA", "A", 1, i, 0, 0, "H"));
    }
    for (let i = 1; i <= 5; i += 1) {
      lines.push(atom(i, "O", "HOH", "A", 1, i, 0, 0, "O", "HETATM"));
    }
    const expectedCount = (MAX_MODEL_ATOMS + extraHeavy).toLocaleString("en-GB");
    expect(() => interfaceContactsFromPdb(lines.join("\n"))).toThrow(expectedCount);
  });

  it("traverses partner atoms in PDB file order when chain C precedes chain B", () => {
    const lines: string[] = [];
    let serial = 1;
    // Chain A: 500 atoms in each of the 27 cells around (5, 5, 5) at cutoff = 10 Å (13,500 atoms <= 60,000; 500 <= 512/cell).
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dz = -1; dz <= 1; dz += 1) {
          const x = 10 * dx + 5;
          const y = 10 * dy + 5;
          const z = 10 * dz + 5;
          const isCenter = dx === 0 && dy === 0 && dz === 0;
          for (let i = 1; i <= 500; i += 1) {
            lines.push(atom(serial++, "CA", "ALA", "A", isCenter ? i : 1, x, y, z, "C"));
          }
        }
      }
    }
    // Chain C precedes chain B: C hits MAX_MODEL_CONTACTS (200,000) after ~5.4M pairs, whereas
    // B alone would hit MAX_PAIRS_EXAMINED (300M) if partners were grouped and sorted B-before-C.
    for (let i = 1; i <= 401; i += 1) {
      lines.push(atom(serial++, "CA", "ALA", "C", i, 5, 5, 5, "C"));
    }
    for (let i = 1; i <= 22_223; i += 1) {
      lines.push(atom(serial++, "CA", "ALA", "B", 1, 5, 5, 5, "C"));
    }
    expect(() => interfaceContactsFromPdb(lines.join("\n"), { cutoff: 10 })).toThrow(/interface residue pairs/);
  });
});
