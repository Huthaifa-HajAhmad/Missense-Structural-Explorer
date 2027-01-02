/**
 * The FoldX superposition kernel runs in the browser in place of two server calls
 * (`/structural-diff` and `/structural-align`). These tests hold it to the numbers the server
 * returned for the same inputs, and check that it shares the browser's main thread politely: it
 * pauses often, stops when cancelled, and uses no Node-only or page-only globals.
 *
 * Golden values: produced by the server's `computeStructuralDiff` and `alignMutantToWt` (shaped
 * as the two routes shape them) on the fixtures below, before the kernel existed.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  calculateClashes,
  calculateLocalSidechainRmsd,
  calculateResidueSasa,
  computeFoldxSuperposition,
  parseAtomsFromPdb,
  type StructureAtom
} from "../foldxSuperposition";

const fixture = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
/** AlphaFold model of SOD1: one chain, 154 residues, 95 KB. */
const SOD1 = fixture("tools/structure-focus/sod1-afdb.pdb");
/** Crystal structure of p53's DNA-binding domain: chains A-D, zinc ions and waters (HETATM). */
const P53 = fixture("tools/thermompnn/examples/2OCJ.pdb");

const BACKBONE = new Set(["N", "CA", "C", "O"]);
/**
 * A stand-in "variant model": one side-chain atom removed at the site, the side chains within 3
 * residues nudged, the Cα atoms within 2 residues moved a little, and the whole model rotated 30°
 * and shifted, so the superposition has real work to do.
 */
function makeMutant(pdb: string, pos: number, dropAtom: string): string {
  const cos = Math.cos(Math.PI / 6);
  const sin = Math.sin(Math.PI / 6);
  const out: string[] = [];
  for (const line of pdb.split(/\r?\n/)) {
    if (!line.startsWith("ATOM") && !line.startsWith("HETATM")) {
      out.push(line);
      continue;
    }
    const name = line.slice(12, 16).trim();
    const resSeq = parseInt(line.slice(22, 26), 10);
    if (resSeq === pos && name === dropAtom) continue;
    let x = parseFloat(line.slice(30, 38));
    let y = parseFloat(line.slice(38, 46));
    let z = parseFloat(line.slice(46, 54));
    const d = Math.abs(resSeq - pos);
    if (d <= 3 && !BACKBONE.has(name)) {
      const w = (4 - d) / 4;
      x += 0.35 * w; y -= 0.25 * w; z += 0.15 * w;
    }
    if (d <= 2 && name === "CA") x += 0.2 * (3 - d) / 3;
    const rx = cos * x - sin * y + 4.5;
    const ry = sin * x + cos * y - 2.25;
    const rz = z + 1.75;
    out.push(line.slice(0, 30) + rx.toFixed(3).padStart(8) + ry.toFixed(3).padStart(8) + rz.toFixed(3).padStart(8) + line.slice(54));
  }
  return out.join("\n");
}

const SOD1_MUT = makeMutant(SOD1, 50, "OE2");
const P53_MUT = makeMutant(P53, 175, "NH2");
const sha = (value: unknown) => createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex").slice(0, 16);
/** What the browser received from the routes: JSON, so `undefined` fields drop out. */
const asJson = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const NO_YIELD = Number.POSITIVE_INFINITY;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("computeFoldxSuperposition matches the two server routes", () => {
  it("SOD1 E50, whole-chain fit", async () => {
    const result = asJson(await computeFoldxSuperposition({ wtPdb: SOD1, mutPdb: SOD1_MUT, pos: 50, chain: "A", scope: "global", yieldIntervalMs: NO_YIELD }));
    expect(result.diff).toEqual({ rmsd: 0.0229, localRmsd: 0.2044, windowDisplacements: expect.any(Array), clashes: { wtClashCount: 1, mutClashCount: 1, diff: 0 } });
    expect(sha(result.diff.windowDisplacements)).toBe("d7d71819fa8ebd33");
    expect(sha(result.alignedPdb)).toBe("ef0944406177255e");
    expect(result.metrics).toEqual({
      globalRmsd: 0.0229, localWindowRmsd: 0.0836, windowRadius: 5, alignmentScope: "global",
      displacements: expect.any(Array),
      lostContacts: 0, gainedContacts: 0, contactChanges: [],
      lostHBonds: 0, gainedHBonds: 0, hBondChanges: [],
      wtSasa: 66.73, mutSasa: 58.46, sasaChange: -8.27,
      wtChi1: -170.4, mutChi1: -175.83, chi1Deviation: 5.43,
      localBackboneRmsd: 0.0836, maxCaDisplacement: 0.193, deltaSasa: -8.27,
      sasaDiff: { delta: -8.27 },
      hBondsDiff: { lostCount: 0, gainedCount: 0 },
      contactsDiff: { lostCount: 0, gainedCount: 0 }
    });
    expect(sha(result.metrics.displacements)).toBe("d7d71819fa8ebd33");
  });

  it("SOD1 E50, local fit", async () => {
    const result = asJson(await computeFoldxSuperposition({ wtPdb: SOD1, mutPdb: SOD1_MUT, pos: 50, chain: "A", scope: "local", yieldIntervalMs: NO_YIELD }));
    expect(sha(result.diff.windowDisplacements)).toBe("d7d71819fa8ebd33");
    expect(sha(result.alignedPdb)).toBe("27e457c127cac2ec");
    expect(result.metrics).toMatchObject({ globalRmsd: 0.0397, localWindowRmsd: 0.0683, alignmentScope: "local", maxCaDisplacement: 0.16, localBackboneRmsd: 0.0683 });
    expect(sha(result.metrics.displacements)).toBe("dcc28e7b94c2e786");
  });

  it("p53 R175 in a four-chain crystal structure with zinc and waters", async () => {
    const result = asJson(await computeFoldxSuperposition({ wtPdb: P53, mutPdb: P53_MUT, pos: 175, chain: "A", scope: "global", yieldIntervalMs: NO_YIELD }));
    expect(result.diff).toMatchObject({ rmsd: 0.0206, localRmsd: 0.1867, clashes: { wtClashCount: 18, mutClashCount: 19, diff: 1 } });
    expect(sha(result.diff.windowDisplacements)).toBe("c0b66171f88869ff");
    expect(sha(result.alignedPdb)).toBe("972f8a868fe477cb");
    expect(result.metrics).toMatchObject({
      globalRmsd: 0.0206, localWindowRmsd: 0.0855, wtSasa: 4.82, mutSasa: 5.15, sasaChange: 0.33,
      wtChi1: -56.24, mutChi1: -56.5, chi1Deviation: 0.26, maxCaDisplacement: 0.1976,
      lostHBonds: 1, gainedHBonds: 0, hBondChanges: [{ partner: 237, type: "lost" }],
      hBondsDiff: { lostCount: 1, gainedCount: 0 }
    });
    expect(sha(result.metrics.displacements)).toBe("da973fc41b7a2ab2");
  });

  it("reads the Cα window of the requested chain, as /structural-diff did for chain B", async () => {
    const result = await computeFoldxSuperposition({ wtPdb: P53, mutPdb: P53_MUT, pos: 175, chain: "B", yieldIntervalMs: NO_YIELD });
    expect(result.diff).toMatchObject({ rmsd: 0.0206, localRmsd: 0.1861, clashes: { diff: 1 } });
    expect(sha(result.diff.windowDisplacements)).toBe("18f9edc331b26ea3");
  });

  it("does not repeat the aligned model inside the metrics", async () => {
    const result = await computeFoldxSuperposition({ wtPdb: SOD1, mutPdb: SOD1_MUT, pos: 50, chain: "A", yieldIntervalMs: NO_YIELD });
    expect(typeof result.alignedPdb).toBe("string");
    expect(result.metrics).not.toHaveProperty("alignedMutPdb");
    expect(result.metrics.alignmentScope).toBe("global");
  });
});

describe("the two displacement lists keep their different rules", () => {
  it("diff.windowDisplacements: requested chain only, one entry per residue in order; metrics.displacements: every matched chain, file order", async () => {
    const result = await computeFoldxSuperposition({ wtPdb: P53, mutPdb: P53_MUT, pos: 175, chain: "B", yieldIntervalMs: NO_YIELD });
    const window = result.diff.windowDisplacements.map(d => d.resSeq);
    expect(window).toEqual([170, 171, 172, 173, 174, 175, 176, 177, 178, 179, 180]);
    const all = result.metrics.displacements.map(d => d.resSeq);
    expect(all).toHaveLength(44);
    expect(all.slice(0, 11)).toEqual(window);
    expect(all.slice(11, 22)).toEqual(window);
  });
});

describe("the chain the contact and surface metrics read", () => {
  const p53Atoms = parseAtomsFromPdb(P53);

  it("is the requested chain when it holds the site", async () => {
    const onA = calculateResidueSasa(p53Atoms, 250, "A");
    const onB = calculateResidueSasa(p53Atoms, 250, "B");
    expect(onA).not.toBe(onB);
    const result = await computeFoldxSuperposition({ wtPdb: P53, mutPdb: P53, pos: 250, chain: "B", yieldIntervalMs: NO_YIELD });
    expect(result.metrics.wtSasa).toBe(onB);
    expect(result.metrics.mutSasa).toBe(onB);
  });

  it("falls back to the first chain that holds the site when the requested one does not", async () => {
    const result = await computeFoldxSuperposition({ wtPdb: P53, mutPdb: P53, pos: 250, chain: "Z", yieldIntervalMs: NO_YIELD });
    expect(result.metrics.wtSasa).toBe(calculateResidueSasa(p53Atoms, 250, "A"));
  });
});

describe("parsing", () => {
  it("reads each input once", async () => {
    // A pass over a text starts with a search for the first line break from index 0.
    const passesOver = (text: string) => {
      // A string object behaves like the text but can carry its own `indexOf` to count calls.
      const counted: { passes: number } = Object.assign(Object(text) as object, { passes: 0 });
      Object.defineProperty(counted, "indexOf", {
        value(search: string, from?: number) {
          if (!from) counted.passes++;
          return String.prototype.indexOf.call(text, search, from);
        }
      });
      return counted;
    };
    const wt = passesOver(SOD1);
    const mut = passesOver(SOD1_MUT);
    await computeFoldxSuperposition({ wtPdb: wt as unknown as string, mutPdb: mut as unknown as string, pos: 50, chain: "A", yieldIntervalMs: NO_YIELD });
    expect(wt.passes).toBe(1);
    // The mutant is read once for its atoms and once more to write the superposed copy.
    expect(mut.passes).toBe(2);
  });

  it("keeps ATOM and HETATM records, the first alternate location, and only the first model", () => {
    const line = (record: string, serial: number, name: string, alt: string, res: string, resSeq: number, x: number) =>
      `${record.padEnd(6)}${String(serial).padStart(5)} ${name.padEnd(4)}${alt}${res} A${String(resSeq).padStart(4)}    ${x.toFixed(3).padStart(8)}   1.000   2.000  1.00 10.00           C  `;
    const pdb = [
      "MODEL        1",
      line("ATOM", 1, "CA", " ", "ALA", 1, 0),
      line("ATOM", 2, "CB", "A", "ALA", 1, 1),
      line("ATOM", 3, "CB", "B", "ALA", 1, 9),
      line("HETATM", 4, "ZN", " ", " ZN", 2, 5),
      "ENDMDL",
      line("ATOM", 5, "CA", " ", "GLY", 3, 7)
    ].join("\r\n");
    const atoms = parseAtomsFromPdb(pdb);
    expect(atoms.map(a => [a.name, a.resSeq, a.x])).toEqual([["CA", 1, 0], ["CB", 1, 1], ["ZN", 2, 5]]);
    expect(atoms[2].resName).toBe("ZN");
  });
});

describe("calculateLocalSidechainRmsd rigid-rotation invariance (#516)", () => {
  const sod1Atoms = parseAtomsFromPdb(SOD1);
  const rigidTransform = (atoms: StructureAtom[], angleDeg: number): StructureAtom[] => {
    const rad = (angleDeg * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    return atoms.map(a => ({
      ...a,
      x: cos * a.x - sin * a.y + 4.5,
      y: sin * a.x + cos * a.y - 2.25,
      z: a.z + 1.75
    }));
  };

  it("returns 0 Å for a rigid rotation and translation at 0°, 10°, 30°, and 90°", () => {
    for (const angleDeg of [0, 10, 30, 90]) {
      const rotated = rigidTransform(sod1Atoms, angleDeg);
      expect(calculateLocalSidechainRmsd(sod1Atoms, rotated, 50, "A")).toBe(0);
    }
  });

  it("is invariant when a perturbed mutant is rigidly rotated at 0°, 10°, 30°, and 90°", () => {
    const nudged = sod1Atoms.map(a =>
      Math.abs(a.resSeq - 50) <= 3 && !BACKBONE.has(a.name)
        ? { ...a, x: a.x + 0.35, y: a.y - 0.25, z: a.z + 0.15 }
        : { ...a }
    );
    const baseline = calculateLocalSidechainRmsd(sod1Atoms, nudged, 50, "A");
    expect(baseline).not.toBeNull();
    expect(baseline!).toBeGreaterThan(0.1);
    expect(baseline!).toBeLessThan(1.0);
    for (const angleDeg of [10, 30, 90]) {
      expect(calculateLocalSidechainRmsd(sod1Atoms, rigidTransform(nudged, angleDeg), 50, "A")).toBeCloseTo(baseline!, 4);
    }
  });
});

describe("clash grid far from the origin", () => {
  const atom = (chain: string, resSeq: number, name: string, x: number, y: number, z: number): StructureAtom => ({ chain, resSeq, resName: "ALA", name, x, y, z });

  it("counts the same clashes on both sides of the packed-key limit and past it", () => {
    const pair = (x: number) => [atom("A", 1, "CA", x, 0, 0), atom("A", 10, "CB", x + 2, 0, 0)];
    for (const x of [0, 131_060, 131_068, -131_068, 40_000_000, -40_000_000]) {
      expect(calculateClashes(pair(x))).toBe(1);
    }
    // Neighbours across a cell edge, on either side of the packed-grid limit (cell 32766 ends at x = 131,068 Å).
    expect(calculateClashes([atom("A", 1, "CA", 131_067.5, 0, 0), atom("A", 10, "CB", 131_069, 0, 0)])).toBe(1);
  });
});

describe("sharing the main thread", () => {
  it("pauses with setTimeout, lets waiting tasks run, and never needs setImmediate", async () => {
    vi.stubGlobal("setImmediate", undefined);
    const timeout = vi.spyOn(globalThis, "setTimeout");
    let waitingTaskRan = false;
    setTimeout(() => { waitingTaskRan = true; }, 0);
    const result = await computeFoldxSuperposition({ wtPdb: SOD1, mutPdb: SOD1_MUT, pos: 50, chain: "A", yieldIntervalMs: 0 });
    expect(result.diff.rmsd).toBe(0.0229);
    expect(timeout.mock.calls.filter(call => call[1] === 0).length).toBeGreaterThan(1);
    expect(waitingTaskRan).toBe(true);
  });

  it("does not pause while its time slice lasts", async () => {
    const timeout = vi.spyOn(globalThis, "setTimeout");
    await computeFoldxSuperposition({ wtPdb: SOD1, mutPdb: SOD1_MUT, pos: 50, chain: "A", yieldIntervalMs: NO_YIELD });
    expect(timeout).not.toHaveBeenCalled();
  });

  it("stops at the next pause once cancelled", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 0);
    await expect(
      computeFoldxSuperposition({ wtPdb: P53, mutPdb: P53_MUT, pos: 175, chain: "A", signal: controller.signal, yieldIntervalMs: 0 })
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("does no work when already cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    const timeout = vi.spyOn(globalThis, "setTimeout");
    await expect(
      computeFoldxSuperposition({ wtPdb: SOD1, mutPdb: SOD1_MUT, pos: 50, signal: controller.signal, yieldIntervalMs: 0 })
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(timeout).not.toHaveBeenCalled();
  });
});

describe("runs in the browser and in Node alike", () => {
  it("imports only shared modules and uses no Node-only or page-only globals", () => {
    const files = [
      "../foldxSuperposition.ts",
      "../foldxSuperposition/pdb.ts",
      "../foldxSuperposition/clashes.ts",
      "../foldxSuperposition/contacts.ts",
      "../foldxSuperposition/metrics.ts"
    ];
    for (const relPath of files) {
      const source = readFileSync(new URL(relPath, import.meta.url), "utf8");
      const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
      const imports = [...code.matchAll(/from\s+"([^"]+)"/g)].map(m => m[1]);
      expect(imports.length).toBeGreaterThan(0);
      const allowedImport = relPath.includes("/foldxSuperposition/") ? /^\.\.?\/[\w./-]+$/ : /^\.\/[\w./-]+$/;
      for (const specifier of imports) expect(specifier).toMatch(allowedImport);
      for (const name of ["process", "Buffer", "document", "window", "localStorage", "sessionStorage", "setImmediate", "require"]) {
        expect(code).not.toMatch(new RegExp(`\\b${name}\\b`));
      }
    }
  });
});
