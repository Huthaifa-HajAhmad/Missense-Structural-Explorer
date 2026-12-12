import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkBuildReproducibility } from "./check-build-reproducibility.ts";
import { checkDockerfileGateSafety, checkVerifyParity } from "./check-verify-parity.ts";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export interface DoctorCheck {
  name: string;
  status: "ok" | "info" | "fail";
  detail: string;
}

export interface PipelineDoctorReport {
  ok: boolean;
  nodeVersion: string;
  nvmrcVersion: string | null;
  checks: DoctorCheck[];
}

export function runPipelineDoctor(rootDir = REPO_ROOT): PipelineDoctorReport {
  const checks: DoctorCheck[] = [];

  // 1. Node version vs .nvmrc
  const nvmrcPath = path.join(rootDir, ".nvmrc");
  const nvmrcVersion = fs.existsSync(nvmrcPath) ? fs.readFileSync(nvmrcPath, "utf8").trim() : null;
  const nodeVersion = process.versions.node;
  const nvmrcMajor = nvmrcVersion ? nvmrcVersion.split(".")[0] : null;
  const nodeMajor = nodeVersion.split(".")[0];
  const nodeExactMatch = Boolean(nvmrcVersion && nodeVersion === nvmrcVersion);
  const nodeMajorMatch = Boolean(nvmrcVersion && nodeMajor === nvmrcMajor);
  checks.push({
    name: "node-toolchain",
    status: nodeExactMatch ? "ok" : nodeMajorMatch ? "info" : "fail",
    detail: !nvmrcVersion
      ? `node v${nodeVersion} (missing .nvmrc)`
      : nodeExactMatch
        ? `node v${nodeVersion} (matches .nvmrc ${nvmrcVersion})`
        : nodeMajorMatch
          ? `node v${nodeVersion} (.nvmrc pins ${nvmrcVersion}; major matches)`
          : `node v${nodeVersion} (mismatches .nvmrc ${nvmrcVersion})`,
  });

  // 2. Incremental TypeScript build cache
  const tsbuildPath = path.join(rootDir, "node_modules", ".cache", "tsc", "tsconfig.tsbuildinfo");
  if (fs.existsSync(tsbuildPath)) {
    const kb = Math.round(fs.statSync(tsbuildPath).size / 1024);
    checks.push({ name: "tsc-incremental-cache", status: "ok", detail: `warm (${kb} KB)` });
  } else {
    checks.push({ name: "tsc-incremental-cache", status: "info", detail: "cold (run `npm run lint` to warm)" });
  }

  // 3. Vitest / Vite cache
  const viteCacheDir = path.join(rootDir, "node_modules", ".vite");
  checks.push({
    name: "vitest-deps-cache",
    status: fs.existsSync(viteCacheDir) ? "ok" : "info",
    detail: fs.existsSync(viteCacheDir) ? "present (node_modules/.vite)" : "cold (populated on first test run)",
  });

  // 4. Production build manifest
  const manifestPath = path.join(rootDir, "dist", ".build-manifest.json");
  if (fs.existsSync(manifestPath)) {
    try {
      const m = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
        fileCount?: number;
        totalBytes?: number;
        treeSha256?: string;
      };
      const mb = ((m.totalBytes ?? 0) / (1024 * 1024)).toFixed(2);
      checks.push({
        name: "build-manifest",
        status: "ok",
        detail: `${m.fileCount ?? 0} files (${mb} MB), treeSha256=${(m.treeSha256 ?? "").slice(0, 12)}`,
      });
    } catch {
      checks.push({ name: "build-manifest", status: "fail", detail: "dist/.build-manifest.json is unreadable" });
    }
  } else {
    checks.push({ name: "build-manifest", status: "info", detail: "not built yet (run `npm run build`)" });
  }

  // 5. Reproducibility rules
  const repro = checkBuildReproducibility({ rootDir });
  checks.push({
    name: "build-reproducibility",
    status: repro.length === 0 ? "ok" : "fail",
    detail: repro.length === 0 ? "0 violations" : `${repro.length} violation(s): ${repro.map((v) => `${v.file}:${v.rule}`).join(", ")}`,
  });

  // 6. Verify parity & Dockerfile gate safety
  const parity = [...checkVerifyParity({ rootDir }), ...checkDockerfileGateSafety({ rootDir })];
  checks.push({
    name: "verify-parity",
    status: parity.length === 0 ? "ok" : "fail",
    detail: parity.length === 0 ? "0 violations" : `${parity.length} violation(s): ${parity.map((v) => `${v.file}:${v.script}`).join(", ")}`,
  });

  const ok = checks.every((c) => c.status !== "fail");
  return { ok, nodeVersion, nvmrcVersion, checks };
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFile)) {
  const report = runPipelineDoctor();
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const c of report.checks) {
      const tag = c.status === "ok" ? "PASS" : c.status === "info" ? "INFO" : "FAIL";
      console.log(`${tag.padEnd(5)} ${c.name.padEnd(23)} ${c.detail}`);
    }
  }
  process.exit(report.ok ? 0 : 1);
}
