import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { resolveFoldxReadiness } from "./readiness.ts";

/** `FOLDX_BINARY` may name a small launcher script; the size floor only guards against broken downloads. */

let dir: string;
let launcher: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldx-launcher-"));
  launcher = path.join(dir, "foldx-launcher");
  fs.writeFileSync(path.join(dir, "rotabase.txt"), "rotabase");
  vi.stubEnv("FOLDX_BINARY", launcher);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Windows files carry no execute bit, so the test sets the file's mode itself. */
function fileMode(mode: number) {
  const real = fs.statSync;
  vi.spyOn(fs, "statSync").mockImplementation(((file: fs.PathLike) => {
    const st = real(file)!;
    if (file === launcher) st.mode = mode;
    return st;
  }) as typeof fs.statSync);
}

describe("a launcher script named in FOLDX_BINARY", () => {
  it("counts as installed when it is executable", () => {
    fs.writeFileSync(launcher, "#!/bin/sh\nexec /opt/foldx/foldx \"$@\"\n");
    fileMode(0o100755);
    expect(resolveFoldxReadiness()).toMatchObject({ binaryFound: true, ready: true });
  });

  it("is ignored with one warning when it is not executable", () => {
    fs.writeFileSync(launcher, "#!/bin/sh\n");
    fileMode(0o100644);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(resolveFoldxReadiness()).toMatchObject({ binaryFound: false, ready: false });
    resolveFoldxReadiness();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("chmod +x");
  });

  it("is ignored when it is empty", () => {
    fs.writeFileSync(launcher, "");
    fileMode(0o100755);
    expect(resolveFoldxReadiness()).toMatchObject({ binaryFound: false });
  });
});
