/**
 * build-agent-bundle.ts — the double-click zip a team member downloads (plan WP-F2, decision 7).
 *
 *   npm run build:agent-bundle                       this machine's platform
 *   npm run build:agent-bundle -- --platform win32-x64   (also linux-x64, linux-arm64, darwin-x64, darwin-arm64)
 *
 * Inside the zip, one folder:
 *   node/            a portable Node.js runtime (open source, redistributable; pinned version and SHA-256)
 *   agent.cjs        the agent, bundled by `npm run build:agent` (the same code the server runs)
 *   Start Agent.cmd / start-agent.command / start-agent.sh   the one file a person double-clicks
 *   README.txt       three steps in plain words
 *
 * Nothing is installed system-wide. Output: AGENT_BUNDLE_DIR/MissenseAgent-<platform>.zip (default: data/agent-bundles/)
 */
import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import JSZip from "jszip";
import { agentBundlePath, resolveAgentBundleDir } from "../server/utils/runtime-paths.ts";

export function defaultBundleOutPath(
  platform: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  return agentBundlePath(platform, env, cwd);
}

const NODE_VERSION = "v22.23.5";
/** From https://nodejs.org/dist/v22.23.5/SHASUMS256.txt. Bump with NODE_VERSION. */
const NODE_BUILDS: Record<string, { file: string; sha256: string; exe: string }> = {
  "win32-x64": { file: `node-${NODE_VERSION}-win-x64.zip`, sha256: "4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3", exe: "node.exe" },
  "linux-x64": { file: `node-${NODE_VERSION}-linux-x64.tar.gz`, sha256: "c54118104acc524633b5abe106bbf44a53126ec8b4e5fa105cb92b5d7de8a1a1", exe: "bin/node" },
  "linux-arm64": { file: `node-${NODE_VERSION}-linux-arm64.tar.gz`, sha256: "8bd3dc69eee8f3f226315a80d7d1d4faccf217a4c8fae500168ac2e38f3bdba3", exe: "bin/node" },
  "darwin-x64": { file: `node-${NODE_VERSION}-darwin-x64.tar.gz`, sha256: "c53383238206b9ae4db23c5d8a63645e2e753bec8ab51a49cc81939aa64e9422", exe: "bin/node" },
  "darwin-arm64": { file: `node-${NODE_VERSION}-darwin-arm64.tar.gz`, sha256: "e7131995759b61a0170b646010d2ad35a5d37b4cb0d471f3e8317eac6f742f3d", exe: "bin/node" },
};

const README = `Missense & Fold — lend this computer to your own jobs
=====================================================

Your FoldX and pocket-detection jobs can run on this computer instead of the
shared server, usually much faster. Only your own jobs ever run here.

1. Unzip this folder anywhere (for example, your Documents folder).
2. Double-click "Start Agent" (Windows), "start-agent.command" (macOS) or
   "start-agent.sh" (Linux). A page opens in your browser.
3. In Missense & Fold, open Settings -> Account and press "Connect my computer".
   Type the code it shows into the page. That's all.

The first start downloads Java and P2Rank (about 350 MB, once). If your lab
shares FoldX, it is set up automatically; otherwise the page asks you to drop
in the FoldX zip you downloaded from foldxsuite.crg.eu.

Keep the black window open while you lend the computer; close it to stop.
Pause and Disconnect are on the page. Everything the agent keeps is in one
folder: %LOCALAPPDATA%\\MissenseAgent (Windows) or ~/.missense-agent.

More help: doc/AGENT.md in the Missense & Fold repository, or ask your
workspace admin.
`;

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] ?? null : null;
}

async function main(): Promise<void> {
  const platform = arg("platform") ?? `${process.platform}-${process.arch}`;
  const build = NODE_BUILDS[platform];
  if (!build) throw new Error(`Unknown platform ${platform}. Use one of: ${Object.keys(NODE_BUILDS).join(", ")}`);
  const agent = path.join("dist", "agent", "agent.cjs");
  if (!fs.existsSync(agent)) throw new Error("dist/agent/agent.cjs is missing: run `npm run build:agent` first.");

  const cacheDir = path.join("dist", "agent-bundle", ".node-cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const archive = path.join(cacheDir, build.file);
  if (!fs.existsSync(archive)) {
    console.log(`Downloading ${build.file}…`);
    const res = await fetch(`https://nodejs.org/dist/${NODE_VERSION}/${build.file}`);
    if (!res.ok) throw new Error(`Node download failed: HTTP ${res.status}`);
    fs.writeFileSync(archive, new Uint8Array(await res.arrayBuffer()));
  }
  const got = crypto.createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
  if (got !== build.sha256) {
    fs.rmSync(archive, { force: true });
    throw new Error(`${build.file} does not match its pinned SHA-256; it was deleted. Do not build from it.`);
  }

  // The node executable out of the official archive.
  let nodeBytes: Buffer;
  const inner = build.file.replace(/\.(zip|tar\.gz)$/, "");
  if (build.file.endsWith(".zip")) {
    const zip = await JSZip.loadAsync(fs.readFileSync(archive));
    const entry = zip.file(`${inner}/${build.exe}`);
    if (!entry) throw new Error(`${build.exe} not found in ${build.file}`);
    nodeBytes = await entry.async("nodebuffer");
  } else {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-node-"));
    const r = spawnSync("tar", ["-xzf", archive, "-C", tmp, `${inner}/${build.exe}`], { stdio: "inherit" });
    if (r.status !== 0) throw new Error("tar could not unpack the Node archive");
    nodeBytes = fs.readFileSync(path.join(tmp, inner, build.exe));
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const isWin = platform.startsWith("win32");
  const folder = "MissenseAgent";
  const zip = new JSZip();
  const exec = { unixPermissions: 0o755 };
  zip.file(`${folder}/node/${isWin ? "node.exe" : "node"}`, nodeBytes, exec);
  zip.file(`${folder}/agent.cjs`, fs.readFileSync(agent));
  zip.file(`${folder}/README.txt`, isWin ? README.replace(/\n/g, "\r\n") : README);
  if (isWin) {
    zip.file(
      `${folder}/Start Agent.cmd`,
      ['@echo off', 'title Missense & Fold agent', '"%~dp0node\\node.exe" "%~dp0agent.cjs" %*', 'if errorlevel 1 pause', ''].join("\r\n"),
    );
  } else {
    const sh = ['#!/bin/sh', 'cd "$(dirname "$0")"', 'exec ./node/node ./agent.cjs "$@"', ''].join("\n");
    zip.file(`${folder}/${platform.startsWith("darwin") ? "start-agent.command" : "start-agent.sh"}`, sh, exec);
  }
  const out = defaultBundleOutPath(platform);
  fs.mkdirSync(resolveAgentBundleDir(), { recursive: true });
  const bytes = await zip.generateAsync({ type: "nodebuffer", platform: "UNIX", compression: "DEFLATE", compressionOptions: { level: 9 } });
  // Write beside the target, then rename: the server never serves a half-written zip.
  const tmpOut = `${out}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmpOut, bytes);
    fs.renameSync(tmpOut, out);
  } catch (err) {
    fs.rmSync(tmpOut, { force: true });
    throw err;
  }
  console.log(`Wrote ${out} (${Math.round(fs.statSync(out).size / 1048576)} MB).`);
}

function isCliEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  const entry = path.resolve(process.argv[1]);
  const self = path.resolve(fileURLToPath(import.meta.url));
  return process.platform === "win32" ? entry.toLowerCase() === self.toLowerCase() : entry === self;
}

if (isCliEntrypoint()) {
  main().catch((err) => {
    console.error(err?.message ?? err);
    process.exit(1);
  });
}
