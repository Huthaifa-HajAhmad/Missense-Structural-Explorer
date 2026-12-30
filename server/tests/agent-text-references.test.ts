import { describe, expect, it } from "vitest";
import { AGENT_DOCUMENTS, findBrokenAgentReferences } from "../../scripts/lib/agent-text-references.ts";

/**
 * AGENTS.md, doc/STATE_MACHINES.md and the project's own skills name files, functions and npm scripts.
 * When code is renamed or removed and the text is not updated, the text starts sending readers (people
 * and agents) to things that do not exist. This test fails then, and says which names to fix.
 */
describe.each(AGENT_DOCUMENTS)("%s", (docPath) => {
  const broken = findBrokenAgentReferences(docPath);

  it("names only files that exist", () => {
    expect(broken.missingPaths).toEqual([]);
  });

  it("names only functions, classes and constants that exist in the code", () => {
    expect(broken.missingCodeNames).toEqual([]);
  });

  it("names only npm scripts that exist", () => {
    expect(broken.missingScripts).toEqual([]);
  });
});
