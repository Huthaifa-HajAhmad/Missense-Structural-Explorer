import { describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";
import { GENERATED_LEAN, renderJobStatusLean } from "../formal/export-state-tables.ts";

/**
 * The cheap half of the formal checks, run with every test run. TLC and Lean themselves run in
 * `.github/workflows/formal.yml` and `npm run formal`; these make sure what they check is still about
 * this code.
 */

const ROOT = path.resolve(__dirname, "../..");
const TLA_DIR = path.join(ROOT, "formal/tla");
const specs = fs.readdirSync(TLA_DIR).filter((f) => f.endsWith(".tla"));

describe("formal models", () => {
  it("prove things about the code's own status table: the generated Lean file is up to date", () => {
    expect(fs.readFileSync(GENERATED_LEAN, "utf8"), "run: npm run formal:export").toBe(renderJobStatusLean());
  });

  it.each(specs)("%s names the files it models, and they exist", (spec) => {
    const header = fs.readFileSync(path.join(TLA_DIR, spec), "utf8");
    const models = (/Models:\s*([^*\n]+)/.exec(header)?.[1] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    expect(models.length).toBeGreaterThan(0);
    expect(models.filter((f) => !fs.existsSync(path.join(ROOT, f)))).toEqual([]);
  });

  // A model with only passing configurations could be true of nothing; a known bug must be found.
  it.each(specs)("%s has a Fixed configuration and at least one Buggy one that names the rule it breaks", (spec) => {
    const stem = spec.slice(0, -4);
    const source = fs.readFileSync(path.join(TLA_DIR, spec), "utf8");
    const cfgs = fs.readdirSync(TLA_DIR).filter((f) => f.startsWith(`${stem}_`) && f.endsWith(".cfg"));
    expect(cfgs).toContain(`${stem}_Fixed.cfg`);
    const buggy = cfgs.filter((f) => f.includes("_Buggy"));
    expect(buggy.length).toBeGreaterThan(0);
    for (const cfg of buggy) {
      const text = fs.readFileSync(path.join(TLA_DIR, cfg), "utf8");
      const rule = /^\\\* Expect: (\w+)/m.exec(text)?.[1];
      expect(rule, `${cfg} needs a first line "\\* Expect: <Rule>"`).toBeDefined();
      expect(text, `${cfg} must check ${rule}`).toMatch(new RegExp(`^\\s+${rule}\\s*$`, "m"));
      expect(source, `${spec} must define ${rule}`).toMatch(new RegExp(`^${rule} ==`, "m"));
    }
  });
});
