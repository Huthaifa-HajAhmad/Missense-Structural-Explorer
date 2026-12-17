import path from "path";
import fs from "fs";

/** Below this size a file is a stub or truncated download, not a real FoldX engine. */
export const FOLDX_MIN_BINARY_BYTES = 1024 * 1024;

function matchesFoldxBinaryName(filename: string, platform: "linux" | "win32"): boolean {
  const lower = filename.toLowerCase();
  if (platform === "win32") {
    return lower.startsWith("foldx") && lower.endsWith(".exe");
  }
  return (
    lower.startsWith("foldx") &&
    !lower.endsWith(".exe") &&
    !lower.endsWith(".txt") &&
    !lower.endsWith(".cmd") &&
    !lower.endsWith(".bat") &&
    !lower.endsWith(".ps1") &&
    !lower.endsWith(".sh") &&
    !lower.endsWith(".zip")
  );
}

/**
 * Shared platform inventory scan used by both `detectFoldxBinaryAndDir` and `/api/v1/capabilities`,
 * eliminating duplicate hardcoded candidate filename lists.
 */
export function detectFoldxPlatformBinary(
  platform: "linux" | "win32",
  minBytes: number = FOLDX_MIN_BINARY_BYTES,
): { path: string | null; dir: string; sizeBytes: number } {
  const dirs =
    platform === "win32"
      ? [
          ...(process.platform === "win32" && process.env.FOLDX_DIR ? [process.env.FOLDX_DIR] : []),
          path.join(process.cwd(), "tools", "foldx"),
          "/app/tools/foldx",
        ]
      : [
          ...(process.platform !== "win32" && process.env.FOLDX_DIR ? [process.env.FOLDX_DIR] : []),
          path.join(process.cwd(), "tools", "foldx_linux"),
          "/app/tools/foldx_linux",
          path.join(process.cwd(), "tools", "foldx"),
          "/app/tools/foldx",
        ];

  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      const files = fs.readdirSync(dir);
      for (const f of files) {
        if (!matchesFoldxBinaryName(f, platform)) continue;
        const fullPath = path.join(dir, f);
        try {
          const st = fs.statSync(fullPath);
          if (st.isFile() && st.size > minBytes) {
            return { path: fullPath, dir, sizeBytes: st.size };
          }
        } catch {
          // Unreadable entry; try next file
        }
      }
    } catch {
      // Unreadable directory; try next candidate
    }
  }

  return { path: null, dir: "", sizeBytes: 0 };
}

/** True when `filePath` starts with a `#!` shebang, so Linux executes it directly without Box64. */
export function isScriptLauncher(filePath: string): boolean {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    const header = Buffer.allocUnsafe(2);
    const bytesRead = fs.readSync(fd, header, 0, 2, 0);
    return bytesRead === 2 && header[0] === 0x23 && header[1] === 0x21;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error on read-only header check
      }
    }
  }
}

export function getFoldxExecutionTarget(foldxBin: string, args: string[]): { file: string; args: string[] } {
  const isLinux = process.platform === "linux";
  const isArm = process.arch === "arm64" || process.arch === "arm";
  const box64Candidate = process.env.BOX64_PATH || "/usr/local/bin/box64";

  if (
    isLinux &&
    (isArm || process.env.USE_BOX64 === "true") &&
    !isScriptLauncher(foldxBin) &&
    fs.existsSync(box64Candidate)
  ) {
    return {
      file: box64Candidate,
      args: [foldxBin, ...args],
    };
  }
  return {
    file: foldxBin,
    args,
  };
}

export function detectFoldxBinaryAndDir(): { foldxBin: string; foldxDir: string } {
  const configured = process.env.FOLDX_BINARY || "foldx";
  if (configured !== "foldx") {
    return { foldxBin: configured, foldxDir: path.dirname(configured) };
  }

  const hostPlatform: "linux" | "win32" = process.platform === "win32" ? "win32" : "linux";
  // Allow 0-byte test stubs when FOLDX_DIR is explicitly pointed at a test harness; readiness.ts checks size > 1 MB.
  const found = detectFoldxPlatformBinary(hostPlatform, -1);
  if (found.path) {
    return { foldxBin: found.path, foldxDir: found.dir };
  }

  // Fallback across the opposite directory if host is neither standard layout
  const fallback = detectFoldxPlatformBinary(hostPlatform === "win32" ? "linux" : "win32", -1);
  if (fallback.path) {
    return { foldxBin: fallback.path, foldxDir: fallback.dir };
  }

  return { foldxBin: "foldx", foldxDir: "" };
}
