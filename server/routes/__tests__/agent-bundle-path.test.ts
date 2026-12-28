import path from "path";
import { describe, it, expect, afterEach } from "vitest";
import { agentBundlePath, resolveAgentBundleDir } from "../../utils/runtime-paths.ts";
import { defaultBundleOutPath } from "../../../scripts/build-agent-bundle.ts";

describe("agent bundle directory resolution (#343)", () => {
  const originalEnv = process.env.AGENT_BUNDLE_DIR;

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.AGENT_BUNDLE_DIR;
    } else {
      process.env.AGENT_BUNDLE_DIR = originalEnv;
    }
  });

  it("uses data/agent-bundles by default for both build and serve paths", () => {
    delete process.env.AGENT_BUNDLE_DIR;
    const expectedDir = path.join(process.cwd(), "data", "agent-bundles");
    expect(resolveAgentBundleDir()).toBe(expectedDir);
    expect(agentBundlePath("win32-x64")).toBe(path.join(expectedDir, "MissenseAgent-win32-x64.zip"));
    expect(defaultBundleOutPath("win32-x64")).toBe(agentBundlePath("win32-x64"));
  });

  it("honours AGENT_BUNDLE_DIR for both build and serve paths", () => {
    process.env.AGENT_BUNDLE_DIR = "/srv/custom/agent-bundles";
    const expectedDir = path.resolve("/srv/custom/agent-bundles");
    expect(resolveAgentBundleDir()).toBe(expectedDir);
    expect(agentBundlePath("linux-x64")).toBe(path.join(expectedDir, "MissenseAgent-linux-x64.zip"));
    expect(defaultBundleOutPath("linux-x64")).toBe(agentBundlePath("linux-x64"));
  });

  it("resolves a relative AGENT_BUNDLE_DIR against the supplied cwd", () => {
    const customCwd = path.resolve(path.sep, "workspace", "app");
    const env = { AGENT_BUNDLE_DIR: "data/custom-bundles" } as NodeJS.ProcessEnv;
    const expectedDir = path.resolve(customCwd, "data/custom-bundles");
    expect(resolveAgentBundleDir(env, customCwd)).toBe(expectedDir);
    expect(agentBundlePath("linux-x64", env, customCwd)).toBe(path.join(expectedDir, "MissenseAgent-linux-x64.zip"));
    expect(defaultBundleOutPath("linux-x64", env, customCwd)).toBe(agentBundlePath("linux-x64", env, customCwd));
  });
});
