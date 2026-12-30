import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

/**
 * The process boundary is faked exactly as in runner-repair-cache.test.ts: only `execFile` is replaced, so
 * the runner's own sequencing, cache and semaphore logic is what runs.
 */
const foldxLog: string[] = [];
let buildModelHook: ((cwd: string, pdbArg: string) => { err?: Error | null; skipDefaultWrites?: boolean } | void) | null = null;
vi.mock("child_process", () => ({
  execFile: (
    _file: string,
    args: string[],
    options: { cwd?: string },
    callback: (err: Error | null, stdout: string, stderr: string) => void
  ) => {
    const command = (args.find(a => a.startsWith("--command=")) || "").split("=")[1] || "";
    const pdbArg = (args.find(a => a.startsWith("--pdb=")) || "").split("=")[1] || "wt.pdb";
    const cwd = options?.cwd || process.cwd();
    foldxLog.push(command);
    if (command === "RepairPDB") {
      fs.writeFileSync(path.join(cwd, "wt_Repair.pdb"), fs.readFileSync(path.join(cwd, pdbArg), "utf8") + "\nREMARK  99 REPAIRED\n");
    } else if (command === "BuildModel") {
      const hookResult = buildModelHook?.(cwd, pdbArg);
      if (!hookResult?.skipDefaultWrites) {
        const base = path.basename(pdbArg, ".pdb");
        const text = fs.readFileSync(path.join(cwd, pdbArg), "utf8");
        for (let run = 0; run < 5; run++) {
          fs.writeFileSync(path.join(cwd, `${base}_1_${run}.pdb`), text + "\nREMARK  99 MUTANT\n");
          fs.writeFileSync(path.join(cwd, `WT_${base}_1_${run}.pdb`), text);
        }
        fs.writeFileSync(path.join(cwd, "Dif_wt.fxout"), makeDifFxout());
      }
      if (hookResult?.err) {
        const err = hookResult.err;
        queueMicrotask(() => callback(err, "", ""));
        return;
      }
    }
    callback(null, `${command} done`, "");
  }
}));

/**
 * The repair gate only says no under Box64, which no test host runs; this switch makes the runner take
 * that branch (the one where it may join a background repair) without faking emulation.
 */
let repairFitsInJob = true;
vi.mock("./budget.ts", async importOriginal => {
  const original = await importOriginal<typeof import("./budget.ts")>();
  return { ...original, repairFitsBudget: (...args: Parameters<typeof original.repairFitsBudget>) => repairFitsInJob && original.repairFitsBudget(...args) };
});

const { generateMutantPdb, repairTemplateOnly, biophysicalSemaphore, deferFoldxJobDirCleanup } = await import("./runner.ts");
const { announceInflightRepair, resetInflightRepairsForTests } = await import("./inflight-repairs.ts");
const { getRepairCacheKey, getRepairedStructureFromCache, repairedStructureCache, clearMutantCacheForTests, settleCacheWritesForTests } = await import("./cache.ts");
const { cleanPdbForFoldX } = await import("./pdb-utils.ts");
const { registerPreemptible, backgroundFoldxRunning, resetPreemptionForTests } = await import("./preemption.ts");
const crypto = await import("crypto");
const { requestBackgroundRepair, backgroundRepairStatus, resetBackgroundRepairForTests } = await import("./background-repair.ts");
const { resolveFoldxConcurrency } = await import("../../../config.ts");

function makeWildTypePdb(marker: string): string {
  const residues: Array<[string, number]> = [["ALA", 3], ["GLY", 4], ["ALA", 5], ["SER", 6]];
  const lines = ["HEADER    EXPERIMENTAL STRUCTURE", `REMARK   99 ${marker}`];
  let serial = 1;
  for (const [resName, resSeq] of residues) {
    lines.push(
      "ATOM  " + String(serial++).padStart(5) + " " + " CA " + " " + resName.padStart(3) + " " + "A" +
      String(resSeq).padStart(4) + "    " +
      (resSeq * 1.1).toFixed(3).padStart(8) + (resSeq * 0.7).toFixed(3).padStart(8) + (resSeq * 0.3).toFixed(3).padStart(8) +
      "  1.00 87.39"
    );
  }
  lines.push("TER", "END");
  return lines.join("\n");
}

function makeDifFxout(): string {
  const header = "Pdb\ttotal energy\tBackbone Hbond\tSidechain Hbond\tVan der Waals\tElectrostatics\tSolvation Polar\tSolvation Hydrophobic\tVan der Waals clashes\tentropy sidechain\tentropy mainchain\tsloop_entropy\tmloop_entropy\tcis_bond\ttorsional clash\tbackbone clash\thelix dipole\twater bridge\tdisulfide\telectrostatic kon\tpartial covalent bonds\tenergy Ionisation\tEntropy Complex";
  const row = (n: number, e: string) => `wt_${n}.pdb\t${e}\t2.50\t8.00\t1.50\t2.00\t1\t1\t1\t1\t1\t0\t0\t0\t0\t0\t0\t0\t0\t0\t0\t0\t0`;
  return ["FoldX 5.1 (2011)", "by the FoldX Consortium", "------------------------------------------------------", "", "PDB file analysed: batch", "Output type: BuildModel", header, row(1, "13.50"), row(2, "12.50"), row(3, "14.50")].join("\n");
}

let workspace: string;
let foldxHome: string;
const originalEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "foldx-bg-"));
  foldxHome = fs.mkdtempSync(path.join(os.tmpdir(), "foldx-bg-home-"));
  for (const key of ["FOLDX_BINARY", "FOLDX_CACHE_DIR"]) originalEnv[key] = process.env[key];
  const fakeBin = path.join(foldxHome, "foldx-fake.bin");
  fs.writeFileSync(fakeBin, "");
  fs.mkdirSync(path.join(foldxHome, "molecules"), { recursive: true });
  fs.writeFileSync(path.join(foldxHome, "molecules", "placeholder.json"), "{}");
  fs.writeFileSync(path.join(foldxHome, "rotabase.txt"), "");
  process.env.FOLDX_BINARY = fakeBin;
  process.env.FOLDX_CACHE_DIR = path.join(foldxHome, "foldx_cache");
  foldxLog.length = 0;
  buildModelHook = null;
  repairFitsInJob = true;
  repairedStructureCache.clear();
  clearMutantCacheForTests();
});

afterEach(async () => {
  // The runner saves results to the disk cache without waiting; let those saves finish before the folder is removed.
  await settleCacheWritesForTests();
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  repairedStructureCache.clear();
  clearMutantCacheForTests();
  resetPreemptionForTests();
  resetInflightRepairsForTests();
  resetBackgroundRepairForTests();
  buildModelHook = null;
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  fs.rmSync(foldxHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const keyFor = (pdb: string, options?: { pH?: number }) =>
  getRepairCacheKey(crypto.createHash("sha256").update(cleanPdbForFoldX(pdb)).digest("hex"), options);

describe("background RepairPDB through the real runner", () => {
  it("runs RepairPDB alone, fills the repair cache, and the next variant skips the repair", async () => {
    const pdb = makeWildTypePdb("BG-ONE");
    const diagnostic = await repairTemplateOnly(pdb, path.join(workspace, "bg"), { seed: 12345 }, 60_000, { slot: "spare-core" });

    expect(diagnostic.outcome).toBe("completed");
    expect(foldxLog).toEqual(["RepairPDB"]); // no BuildModel: nothing was asked about a substitution
    expect((await getRepairedStructureFromCache(keyFor(pdb)))?.pdb).toContain("REPAIRED");

    foldxLog.length = 0;
    const phases: string[] = [];
    const result = await generateMutantPdb(pdb, "AA5W", "P00439", path.join(workspace, "job"), undefined, { seed: 12345 }, p => { phases.push(p); });
    expect(result.status).toBe("success");
    expect(result.energetics.foldxRepairCached).toBe(true);
    expect(phases, "the cached repair must not be announced as a fresh one").toEqual(["modelling", "finalizing"]);
    expect(foldxLog).toEqual(["BuildModel"]);
  });

  it("schedules a real repair and reuses its exact cleaned-structure/options key in the mutant runner", async () => {
    const pdb = makeWildTypePdb("SCHEDULER-KEY");
    const options = { pH: 6.5, temperature: 310, ionicStrength: 0.2, seed: 77 };
    let now = 0;
    const request = await requestBackgroundRepair({ wtPdb: pdb, options }, {
      enabled: () => true, emulated: () => false, slot: () => "spare-core", isIdle: () => true,
      repair: repairTemplateOnly, isCached: async key => Boolean(await getRepairedStructureFromCache(key)),
      sleep: async ms => { now += ms; }, now: () => now, tempRoot: () => workspace,
      pollMs: 1, quietPolls: 1, maxWaitMs: 100
    });
    expect(request.status).toBe("scheduled");
    if (request.status !== "scheduled") throw new Error("repair was not admitted");
    await request.finished;
    const result = await generateMutantPdb(pdb, "AA5W", "P00439", path.join(workspace, "scheduled-mutant"), undefined, options);
    expect(result.energetics.foldxRepairCached).toBe(true);
    expect(result.energetics.foldxRepairCacheKey).toBe(backgroundRepairStatus()[0].key);
    expect(result.wtReferencePdb).toContain("REPAIRED");
    expect(foldxLog).toEqual(["RepairPDB", "BuildModel"]);
  });

  it("does nothing when the repair is already cached", async () => {
    const pdb = makeWildTypePdb("BG-CACHED");
    await repairTemplateOnly(pdb, path.join(workspace, "bg1"), undefined, 60_000, { slot: "spare-core" });
    foldxLog.length = 0;
    expect((await repairTemplateOnly(pdb, path.join(workspace, "bg2"), undefined, 60_000, { slot: "spare-core" })).outcome).toBe("reused");
    expect(foldxLog).toEqual([]);
  });

  it("in shared mode, does not queue behind a busy FoldX slot", async () => {
    const slots = resolveFoldxConcurrency();
    for (let i = 0; i < slots; i++) await biophysicalSemaphore.acquire(1000);
    try {
      await expect(repairTemplateOnly(makeWildTypePdb("BG-BUSY"), path.join(workspace, "bg"), undefined, 60_000, { slot: "shared", slotWaitMs: 20 }))
        .rejects.toThrow(/Timeout acquiring/);
      expect(foldxLog).toEqual([]);
    } finally {
      for (let i = 0; i < slots; i++) biophysicalSemaphore.release();
    }
  });

  it("on a spare core, runs while every FoldX slot is taken", async () => {
    const slots = resolveFoldxConcurrency();
    for (let i = 0; i < slots; i++) await biophysicalSemaphore.acquire(1000);
    try {
      const diagnostic = await repairTemplateOnly(makeWildTypePdb("BG-SPARE"), path.join(workspace, "bg"), undefined, 60_000, { slot: "spare-core" });
      expect(diagnostic.outcome).toBe("completed");
      expect(foldxLog).toEqual(["RepairPDB"]);
    } finally {
      for (let i = 0; i < slots; i++) biophysicalSemaphore.release();
    }
  });

  it("does not stop background work for a request that cannot run", async () => {
    const handle = registerPreemptible("test background repair");
    try {
      await expect(generateMutantPdb(makeWildTypePdb("BG-INVALID"), "AA99W", "P00439", path.join(workspace, "job"), undefined, { seed: 12345 }))
        .rejects.toThrow(/not found in the PDB structure/);
      await expect(generateMutantPdb(makeWildTypePdb("BG-MISMATCH"), "GA5W", "P00439", path.join(workspace, "job2"), undefined, { seed: 12345 }))
        .rejects.toThrow(/Mutation mismatch/);
      expect(handle.signal.aborted, "a request that never reaches FoldX must not kill a background repair").toBe(false);
      expect(foldxLog).toEqual([]);
    } finally {
      handle.release();
    }
  });

  it("asks background work to stop before an interactive job waits for the slot", async () => {
    const handle = registerPreemptible("test background repair");
    expect(backgroundFoldxRunning()).toBe(true);
    try {
      const result = await generateMutantPdb(makeWildTypePdb("BG-PREEMPT"), "AA5W", "P00439", path.join(workspace, "job"), undefined, { seed: 12345 });
      expect(result.status).toBe("success");
      expect(handle.signal.aborted, "the interactive job did not preempt the background repair").toBe(true);
    } finally {
      handle.release();
    }
    expect(backgroundFoldxRunning()).toBe(false);
  });
});

describe("a job joining the background repair of its structure", () => {
  async function runSkippingRepair(pdb: string, phases: string[]) {
    repairFitsInJob = false;
    return generateMutantPdb(pdb, "AA5W", "P00439", path.join(workspace, "job"), undefined, { seed: 12345 }, p => { phases.push(p); });
  }

  it("waits for a repair that is nearly done and models on the repaired template", async () => {
    const pdb = makeWildTypePdb("JOIN-NEAR");
    const key = keyFor(pdb);
    const settle = announceInflightRepair(key, Date.now() - 600_000, Date.now() + 1_000);
    // Publish only after the runner actually joins; a wall-clock timer could fire before cache lookup
    // on a busy host and accidentally exercise the direct-cache path instead.
    repairFitsInJob = false;
    const phases: string[] = [];
    const result = await generateMutantPdb(pdb, "AA5W", "P00439", path.join(workspace, "job"), undefined, { seed: 12345 }, async phase => {
      phases.push(phase);
      if (phase === "repairing") {
        const { writeRepairedStructureToCache } = await import("./cache.ts");
        await writeRepairedStructureToCache(key, cleanPdbForFoldX(pdb) + "\nREMARK  99 REPAIRED\n");
        settle();
      }
    });
    expect(result.energetics.foldxRepairCached).toBe(true);
    expect(result.energetics.foldxRepairSkipped).toBe(false);
    expect(result.energetics.foldxRepairSkippedReason).toBeUndefined();
    expect(phases, "the wait is reported as the repair it is").toEqual(["repairing", "modelling", "finalizing"]);
    expect(foldxLog).toEqual(["BuildModel"]);
  });

  it("does not wait for a repair that would end after an unrepaired BuildModel", async () => {
    const pdb = makeWildTypePdb("JOIN-FAR");
    const settle = announceInflightRepair(keyFor(pdb), Date.now(), Date.now() + 60 * 60 * 1000);
    try {
      const phases: string[] = [];
      const started = Date.now();
      const result = await runSkippingRepair(pdb, phases);
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(result.energetics.foldxRepairSkippedReason).toBe("repair-exceeds-budget");
      expect(phases).toEqual(["modelling", "finalizing"]);
    } finally {
      settle();
    }
  });

  it("goes on unrepaired when the repair ends without a template", async () => {
    const pdb = makeWildTypePdb("JOIN-FAILED");
    const settle = announceInflightRepair(keyFor(pdb), Date.now(), Date.now() + 1_000);
    setTimeout(settle, 20); // ended (failed, preempted): nothing in the cache
    const result = await runSkippingRepair(pdb, []);
    expect(result.status).toBe("success");
    expect(result.energetics.foldxRepairSkippedReason).toBe("repair-exceeds-budget");
    expect(foldxLog).toEqual(["BuildModel"]);
  });

  it("with no repair in flight, skips exactly as before", async () => {
    const result = await runSkippingRepair(makeWildTypePdb("JOIN-NONE"), []);
    expect(result.energetics.foldxRepairSkippedReason).toBe("repair-exceeds-budget");
    expect(foldxLog).toEqual(["BuildModel"]);
  });

  it("does not wait behind or hold the FoldX semaphore while joining a background repair", async () => {
    const slots = resolveFoldxConcurrency();
    for (let i = 0; i < slots; i++) await biophysicalSemaphore.acquire(1000);
    const pdb = makeWildTypePdb("JOIN-NO-SEMAPHORE");
    const key = keyFor(pdb);
    const settle = announceInflightRepair(key, Date.now() - 600_000, Date.now() + 1_000);
    repairFitsInJob = false;
    let enteredRepairPhase = false;
    try {
      const pending = generateMutantPdb(pdb, "AA5W", "P00439", path.join(workspace, "job-sem"), undefined, { seed: 12345 }, async phase => {
        if (phase === "repairing") {
          enteredRepairPhase = true;
          const { writeRepairedStructureToCache } = await import("./cache.ts");
          await writeRepairedStructureToCache(key, cleanPdbForFoldX(pdb) + "\nREMARK  99 REPAIRED\n");
          settle();
        }
      });
      // Wait until joinInflightRepair enters while every semaphore slot is busy
      await vi.waitFor(() => expect(enteredRepairPhase).toBe(true), { timeout: 2000 });
      for (let i = 0; i < slots; i++) biophysicalSemaphore.release();
      const result = await pending;
      expect(result.energetics.foldxRepairCached).toBe(true);
    } catch (err) {
      for (let i = 0; i < slots; i++) {
        try { biophysicalSemaphore.release(); } catch {}
      }
      settle();
      throw err;
    }
  });

  it("ref-counts in-flight FoldX deduplication aborts and defers jobDir cleanup while another waiter remains", async () => {
    const slots = resolveFoldxConcurrency();
    for (let i = 0; i < slots; i++) await biophysicalSemaphore.acquire(1000);
    const acquire = vi.spyOn(biophysicalSemaphore, "acquire");
    const log = vi.spyOn(console, "log");
    const pdb = makeWildTypePdb("DEDUP-ABORT");
    const dirA = path.join(workspace, "dedup-a");
    const dirB = path.join(workspace, "dedup-b");
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    const controllerA = new AbortController();
    const controllerB = new AbortController();
    try {
      const promiseA = generateMutantPdb(pdb, "AA5W", "P00439", dirA, controllerA.signal, { seed: 12345 });
      // A is registered as the running task once it asks for a FoldX slot; only then can B join it.
      await vi.waitFor(() => expect(acquire).toHaveBeenCalled(), { timeout: 5000 });
      const promiseB = generateMutantPdb(pdb, "AA5W", "P00439", dirB, controllerB.signal, { seed: 12345 });
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining("Joining in-flight FoldX task")), { timeout: 5000 });

      controllerA.abort();
      await expect(promiseA).rejects.toThrow("Aborted");
      expect(deferFoldxJobDirCleanup(dirA)).toBe(true);

      for (let i = 0; i < slots; i++) biophysicalSemaphore.release();
      const resultB = await promiseB;
      expect(resultB.status).toBe("success");
      // Allow deferred finally cleanup on dirA to complete
      await vi.waitFor(() => expect(fs.existsSync(dirA)).toBe(false), { timeout: 2000 });
    } catch (err) {
      for (let i = 0; i < slots; i++) {
        try { biophysicalSemaphore.release(); } catch {}
      }
      throw err;
    } finally {
      acquire.mockRestore();
      log.mockRestore();
    }
  });
});

describe("in-memory WT/mutation tracking and local RMSD window pre-filtering", () => {
  const formatAtom = (
    record: "ATOM  " | "HETATM",
    serial: number,
    name: string,
    resName: string,
    chain: string,
    resSeq: number,
    x: number,
    y: number,
    z: number,
    bFactor: number,
    element: string
  ) =>
    `${record}${String(serial).padStart(5)} ${name.padEnd(4).slice(0, 4)} ${resName.padEnd(3).slice(0, 3)} ${chain}` +
    `${String(resSeq).padStart(4)}    ${x.toFixed(3).padStart(8)}${y.toFixed(3).padStart(8)}${z.toFixed(3).padStart(8)}` +
    `  1.00${bFactor.toFixed(2).padStart(6)}          ${element.padStart(2)}`;

  it("never re-reads wt.pdb or individual_list.txt via fs.promises.readFile during normal, skip, or timeout runs", async () => {
    const readSpy = vi.spyOn(fs.promises, "readFile");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const readBasenames = () => readSpy.mock.calls.map(([p]) => path.basename(String(p)));

    try {
      // (a) Normal RepairPDB + BuildModel run
      readSpy.mockClear();
      const normalRes = await generateMutantPdb(makeWildTypePdb("NO-REREAD-NORMAL"), "AA5W", "P00439", path.join(workspace, "nr-normal"), undefined, { seed: 12345 });
      expect(normalRes.status).toBe("success");
      expect(readBasenames()).not.toContain("wt.pdb");
      expect(readBasenames()).not.toContain("individual_list.txt");

      // (b) repairFitsInJob = false skip path (distinct coordinates so repair cache is cold)
      readSpy.mockClear();
      repairFitsInJob = false;
      const skipPdb = makeWildTypePdb("NO-REREAD-SKIP").replace("87.39", "86.10");
      const skipRes = await generateMutantPdb(skipPdb, "AA5W", "P00439", path.join(workspace, "nr-skip"), undefined, { seed: 12345 });
      expect(skipRes.energetics.foldxRepairSkipped).toBe(true);
      expect(readBasenames()).not.toContain("wt.pdb");
      expect(readBasenames()).not.toContain("individual_list.txt");

      // (c) Timeout fallback path with activeWtPdb and trimmedMutation diagnostic verification
      repairFitsInJob = true;
      readSpy.mockClear();
      errorSpy.mockClear();
      const timeoutPdb = makeWildTypePdb("NO-REREAD-TIMEOUT").replace("87.39", "84.20");
      buildModelHook = () => ({
        skipDefaultWrites: true,
        err: Object.assign(new Error("Command timed out"), { code: "ETIMEDOUT", killed: true, signal: "SIGTERM" })
      });
      await expect(
        generateMutantPdb(timeoutPdb, "AA5W", "P00439", path.join(workspace, "nr-timeout"), undefined, { seed: 12345 })
      ).rejects.toThrow(/exceeded its execution budget/);
      expect(readBasenames()).not.toContain("wt.pdb");
      expect(readBasenames()).not.toContain("individual_list.txt");
      const timeoutCall = errorSpy.mock.calls.find(([label]) => label === "[FoldX Timeout Context]:");
      expect(timeoutCall).toBeDefined();
      const ctx = JSON.parse(String(timeoutCall?.[1]));
      expect(ctx.mutation).toBe("AA5W;");
      expect(ctx.pdbBytes).toBe((cleanPdbForFoldX(timeoutPdb) + "\nREMARK  99 REPAIRED\n").length);
    } finally {
      readSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("pre-filters local RMSD window honoring ENDMDL and HETATM while keeping bFactorMetadata and CA B-factor fallback intact", async () => {
    const wtLines = [
      "HEADER    ALPHAFOLD PREDICTION",
      "MODEL        1",
      // Residue 3 (ALA) - non-coplanar backbone
      formatAtom("ATOM  ", 1, " N  ", "ALA", "A", 3, 0.0, 0.0, 0.0, 90.0, "N"),
      formatAtom("ATOM  ", 2, " CA ", "ALA", "A", 3, 1.5, 0.0, 0.0, 91.0, "C"),
      formatAtom("ATOM  ", 3, " C  ", "ALA", "A", 3, 2.0, 1.4, 0.0, 92.0, "C"),
      formatAtom("ATOM  ", 4, " CB ", "ALA", "A", 3, 1.8, -0.8, 1.2, 85.0, "C"),
      // Residue 4 (HETATM MSE) inside +-5 window
      formatAtom("HETATM", 5, " N  ", "MSE", "A", 4, 3.3, 1.5, 0.2, 88.0, "N"),
      formatAtom("HETATM", 6, " CA ", "MSE", "A", 4, 4.0, 2.8, 0.8, 88.5, "C"),
      formatAtom("HETATM", 7, " C  ", "MSE", "A", 4, 5.4, 2.7, 0.3, 89.0, "C"),
      formatAtom("HETATM", 8, " CB ", "MSE", "A", 4, 3.9, 3.1, 2.3, 81.0, "C"),
      formatAtom("HETATM", 9, " SE ", "MSE", "A", 4, 2.1, 3.6, 2.9, 77.0, "SE"),
      // Residue 5 (target ALA) inside +-5 window
      formatAtom("ATOM  ", 10, " N  ", "ALA", "A", 5, 6.0, 1.5, 0.1, 93.0, "N"),
      formatAtom("ATOM  ", 11, " CA ", "ALA", "A", 5, 7.4, 1.3, -0.3, 86.4, "C"),
      formatAtom("ATOM  ", 12, " C  ", "ALA", "A", 5, 8.2, 2.5, 0.1, 94.0, "C"),
      formatAtom("ATOM  ", 13, " CB ", "ALA", "A", 5, 7.8, 0.0, 0.4, 80.2, "C"),
      // Residue 6 (SER) inside +-5 window
      formatAtom("ATOM  ", 14, " N  ", "SER", "A", 6, 9.5, 2.4, 0.0, 89.0, "N"),
      formatAtom("ATOM  ", 15, " CA ", "SER", "A", 6, 10.4, 3.5, 0.5, 87.0, "C"),
      formatAtom("ATOM  ", 16, " C  ", "SER", "A", 6, 11.7, 3.1, 1.1, 88.0, "C"),
      formatAtom("ATOM  ", 17, " CB ", "SER", "A", 6, 10.6, 4.6, -0.6, 82.0, "C"),
      formatAtom("ATOM  ", 18, " OG ", "SER", "A", 6, 11.4, 5.7, -0.1, 79.0, "O"),
      // Distant residue 25 outside +-5 window
      formatAtom("ATOM  ", 19, " CA ", "SER", "A", 25, 30.0, 30.0, 30.0, 60.0, "C"),
      formatAtom("ATOM  ", 20, " OG ", "SER", "A", 25, 31.0, 30.0, 30.0, 55.0, "O"),
      // Chain B residue 5
      formatAtom("ATOM  ", 21, " CA ", "ALA", "B", 5, 50.0, 50.0, 50.0, 40.0, "C"),
      "ENDMDL",
      "MODEL        2",
      formatAtom("ATOM  ", 22, " CA ", "ALA", "A", 5, 57.4, 51.3, 49.7, 10.0, "C"),
      formatAtom("ATOM  ", 23, " CB ", "ALA", "A", 5, 57.8, 50.0, 50.4, 10.0, "C"),
      "ENDMDL",
      "END",
    ];
    const wtPdb = wtLines.join("\n");

    const mutLines = [
      "MODEL        1",
      formatAtom("ATOM  ", 1, " N  ", "ALA", "A", 3, 0.0, 0.0, 0.0, 0.0, "N"),
      formatAtom("ATOM  ", 2, " CA ", "ALA", "A", 3, 1.5, 0.0, 0.0, 0.0, "C"),
      formatAtom("ATOM  ", 3, " C  ", "ALA", "A", 3, 2.0, 1.4, 0.0, 0.0, "C"),
      formatAtom("ATOM  ", 4, " CB ", "ALA", "A", 3, 1.8, -0.8, 1.2, 0.0, "C"),
      formatAtom("HETATM", 5, " N  ", "MSE", "A", 4, 3.3, 1.5, 0.2, 0.0, "N"),
      formatAtom("HETATM", 6, " CA ", "MSE", "A", 4, 4.0, 2.8, 0.8, 0.0, "C"),
      formatAtom("HETATM", 7, " C  ", "MSE", "A", 4, 5.4, 2.7, 0.3, 0.0, "C"),
      formatAtom("HETATM", 8, " CB ", "MSE", "A", 4, 4.5, 3.1, 2.3, 0.0, "C"),
      formatAtom("HETATM", 9, " SE ", "MSE", "A", 4, 2.7, 3.6, 2.9, 0.0, "SE"),
      formatAtom("ATOM  ", 10, " N  ", "TRP", "A", 5, 6.0, 1.5, 0.1, 0.0, "N"),
      formatAtom("ATOM  ", 11, " CA ", "TRP", "A", 5, 7.4, 1.3, -0.3, 0.0, "C"),
      formatAtom("ATOM  ", 12, " C  ", "TRP", "A", 5, 8.2, 2.5, 0.1, 0.0, "C"),
      formatAtom("ATOM  ", 13, " CB ", "TRP", "A", 5, 7.8, 0.0, 0.4, 0.0, "C"),
      formatAtom("ATOM  ", 14, " CH2", "TRP", "A", 5, 9.2, -1.0, 0.9, 0.0, "C"),
      formatAtom("ATOM  ", 15, " N  ", "SER", "A", 6, 9.5, 2.4, 0.0, 0.0, "N"),
      formatAtom("ATOM  ", 16, " CA ", "SER", "A", 6, 10.4, 3.5, 0.5, 0.0, "C"),
      formatAtom("ATOM  ", 17, " C  ", "SER", "A", 6, 11.7, 3.1, 1.1, 0.0, "C"),
      formatAtom("ATOM  ", 18, " CB ", "SER", "A", 6, 10.6, 4.6, -0.6, 0.0, "C"),
      formatAtom("ATOM  ", 19, " OG ", "SER", "A", 6, 12.2, 5.7, -0.1, 0.0, "O"),
      formatAtom("ATOM  ", 20, " CA ", "SER", "A", 25, 30.0, 30.0, 30.0, 0.0, "C"),
      formatAtom("ATOM  ", 21, " OG ", "SER", "A", 25, 56.0, 30.0, 30.0, 0.0, "O"),
      formatAtom("ATOM  ", 22, " CA ", "ALA", "B", 5, 50.0, 50.0, 50.0, 0.0, "C"),
      "ENDMDL",
      "MODEL        2",
      formatAtom("ATOM  ", 23, " CA ", "ALA", "A", 5, 156.4, 150.3, 148.7, 0.0, "C"),
      formatAtom("ATOM  ", 24, " CB ", "ALA", "A", 5, 156.8, 149.0, 149.4, 0.0, "C"),
      "ENDMDL",
      "END",
    ].join("\n");

    const readSpy = vi.spyOn(fs.promises, "readFile");
    buildModelHook = (cwd) => {
      // Omit WT_wt_1_0.pdb so localSidechainRmsd compares against raw multi-model wtPdb
      fs.writeFileSync(path.join(cwd, "wt_1_0.pdb"), mutLines);
      fs.writeFileSync(path.join(cwd, "Dif_wt.fxout"), makeDifFxout());
      return { skipDefaultWrites: true };
    };

    try {
      const result = await generateMutantPdb(wtPdb, "AA5W", "P00439", path.join(workspace, "window-rmsd"), undefined, { seed: 12345 });
      // sqrt((0^2 + 0.6^2 + 0.6^2 + 0^2 + 0^2 + 0.8^2) / 6) = sqrt(1.36 / 6) = 0.4761
      expect(result.energetics.localSidechainRmsd).toBe(0.4761);
      expect(result.energetics.localSidechainRmsdReference).toBe("template");
      expect(result.energetics.bFactorMetadata).toEqual({
        source: "alphafold",
        semantic: "plddt",
        inherited: true,
      });
      const ch2Line = result.pdb.split("\n").find(l => l.includes(" CH2 TRP A   5"));
      // Preserves origin/main last-occurrence-wins CA fallback (MODEL 2 carries B=10.00 for CA ALA A 5).
      expect(ch2Line?.slice(60, 66)).toBe(" 10.00");
      const og6Line = result.pdb.split("\n").find(l => l.includes(" OG  SER A   6"));
      expect(og6Line?.slice(60, 66)).toBe(" 79.00");
      const readBasenames = readSpy.mock.calls.map(([p]) => path.basename(String(p)));
      expect(readBasenames).not.toContain("wt.pdb");
      expect(readBasenames).not.toContain("individual_list.txt");
    } finally {
      readSpy.mockRestore();
    }
  });
});
