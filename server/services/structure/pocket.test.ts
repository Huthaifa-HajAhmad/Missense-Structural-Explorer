import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { discoverJavaHome, _resetJavaHomeCache, checkP2RankCapability, pocketCache, clearP2RankStructureCache, findBindingPocket, selectP2RankProfile } from "./pocket/index.ts";

describe("Pocket Service - Java & Fallback Resilience", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
    _resetJavaHomeCache();
    pocketCache.clear();
    clearP2RankStructureCache();
  });

  afterEach(() => {
    process.env = originalEnv;
    _resetJavaHomeCache();
  });

  it("should ignore invalid P2RANK_JAVA_HOME and not return the invalid path", async () => {
    process.env.P2RANK_JAVA_HOME = "C:\\Fake\\NonExistent\\Java17";
    const home = await discoverJavaHome();
    expect(home).not.toBe("C:\\Fake\\NonExistent\\Java17");
  });

  it("should auto-discover compatible Java 17+ on the host system", async () => {
    delete process.env.P2RANK_JAVA_HOME;
    delete process.env.JAVA_HOME;
    const home = await discoverJavaHome();
    expect(typeof home === "string").toBe(true);
  });

  it("should prioritize P2RANK_JAVA_HOME when it points to a valid Java installation", async () => {
    const discovered = await discoverJavaHome();
    if (discovered) {
      _resetJavaHomeCache();
      process.env.P2RANK_JAVA_HOME = discovered;
      const home = await discoverJavaHome();
      expect(home).toBe(discovered);
    }
  });

  it("should cache discovery result until cache is reset", async () => {
    const first = await discoverJavaHome();
    process.env.P2RANK_JAVA_HOME = "C:\\Another\\Fake\\Path";
    const second = await discoverJavaHome();
    expect(second).toBe(first);

    _resetJavaHomeCache();
    delete process.env.P2RANK_JAVA_HOME;
    const third = await discoverJavaHome();
    expect(third).toBe(first);
  });

  it("should report P2Rank capability status accurately via checkP2RankCapability", async () => {
    const cap = await checkP2RankCapability();
    expect(cap).toBeDefined();
    expect(typeof cap.installed).toBe("boolean");
    expect(typeof cap.javaVersionCompatible).toBe("boolean");
    expect(typeof cap.ready).toBe("boolean");
  });

  it("should not cache transient unavailable states in pocketCache", async () => {
    // Calling findBindingPocket with empty text returns unavailable without caching.
    //
    // The job dir is a real temp dir, removed afterwards. It was the literal "C:\\Fake\\JobDir", which on
    // Linux is an ordinary relative name: the pocket runner wrote `wt.pdb` and `out/` into it, leaving a
    // stray untracked directory at the repository root after every test run.
    const jobDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-test-"));
    try {
      const res = await findBindingPocket("", 1, jobDir);
      expect(res.status).toBe("unavailable");
      expect(pocketCache.size).toBe(0);
    } finally {
      fs.rmSync(jobDir, { recursive: true, force: true });
    }
  });
  describe("selectP2RankProfile", () => {
    const xray = "HEADER    HYDROLASE\nEXPDTA    X-RAY DIFFRACTION\nATOM      1  N   ALA A   1      0.0 0.0 0.0\n";
    const nmr = "EXPDTA    SOLUTION NMR\nATOM      1  N   ALA A   1      0.0 0.0 0.0\n";
    const predicted = "TITLE     ALPHAFOLD MONOMER V2.0 PREDICTION\nATOM      1  N   ALA A   1      0.0 0.0 0.0\n";

    it("uses P2Rank's default profile only for a file that declares X-ray diffraction", () => {
      delete process.env.P2RANK_CONFIG_PROFILE;
      expect(selectP2RankProfile(xray)).toBe("default");
    });

    it("keeps the alphafold profile for predicted models, NMR, and files that say nothing", () => {
      delete process.env.P2RANK_CONFIG_PROFILE;
      expect(selectP2RankProfile(predicted)).toBe("alphafold");
      expect(selectP2RankProfile(nmr)).toBe("alphafold");
      expect(selectP2RankProfile("ATOM      1  N   ALA A   1      0.0 0.0 0.0\n")).toBe("alphafold");
    });

    it("lets P2RANK_CONFIG_PROFILE override the choice", () => {
      process.env.P2RANK_CONFIG_PROFILE = "conservation_hmm";
      expect(selectP2RankProfile(xray)).toBe("conservation_hmm");
    });
  });
});
