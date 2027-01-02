/**
 * capabilities.ts — GET /api/v1/capabilities
 *
 * Machine-readable endpoint providing comprehensive status and diagnostics
 * across all active biophysical stability and runtime engines:
 *   1. FoldX Linux 64-bit ELF
 *   2. FoldX Windows Executable
 *   3. Box64 Dynamic Binary Translator (ARM64)
 *   4. RaSP Human Proteome SQLite Database
 *   5. ThermoMPNN (ProteinMPNN Neural Backbone)
 *   6. StabilityOracle (PyTorch 3D SiameseGraphormer)
 *   7. JapanFold Sovereign AI Cloud (Boltz-2 complexes)
 *   8. P2Rank ML Pocket Detection
 *   9. dbNSFP Local SQLite Store
 */

import { type Router } from "express";
import fs from "fs";
import { inspectRaspIndexFile, hasLoaderVerifiedRaspIndex, RASP_SQLITE_PATH } from "../services/stability/energy-models.ts";
import { execSync } from "child_process";
import { CONFIG } from "../config.ts";
import { checkP2RankCapability } from "../services/structure/pocket/index.ts";
import { withP2RankSelfTest } from "../services/infra/host-probe.ts";
import { detectFoldxPlatformBinary } from "../services/stability/foldx/detector.ts";
import { resolveFoldxReadiness } from "../services/stability/foldx/readiness.ts";
import { foldxBuildExpired, foldxBuildExpiry } from "../services/stability/foldx/expiry.ts";
import { requireSignInWhenAccountsOn } from "../auth/middleware.ts";
import { hasOnlineFoldxAgent } from "../services/infra/agent-registry.ts";
import { inspectLocalDbnsfpFileForPublic } from "../services/prediction/dbnsfp_local.ts";
import { providerHealth } from "../services/infra/provider-pause.ts";
import { governorHealth, limitBasisFor } from "../services/infra/egress-governor.ts";
import { defaultCacheRegistry } from "../services/infra/cache-registry.ts";
import { credentialPolicyHealth } from "../services/infra/credentials.ts";
import { isKnownProviderHost } from "../../src/shared/providerLimits.ts";

export interface EngineCapability {
  id: string;
  name: string;
  category: "biophysical" | "runtime";
  status: "ready" | "warming_up" | "standby" | "unverified" | "unavailable";
  details: Record<string, any>;
}

/**
 * One stability engine's status, from what the sidecar says about that engine's own model. The sidecar's
 * overall `state` cannot answer this: it reads "ready" once nothing is loading, also when a model failed.
 */
function sidecarEngineStatus(modelStatus: string | undefined): EngineCapability["status"] {
  switch (modelStatus) {
    case "ready":
      return "ready";
    case "loading":
    case "downloading":
      return "warming_up";
    case "failed":
      return "unavailable";
    default: // "standby", not reported, or the sidecar could not be reached
      return "standby";
  }
}

// Memoized Box64 detection to prevent event-loop blocking on every HTTP request
let cachedBox64: { hasBox64: boolean; box64Version: string | null } | null = null;
function getBox64Status(): { hasBox64: boolean; box64Version: string | null } {
  if (cachedBox64) return cachedBox64;
  let hasBox64 = false;
  let box64Version: string | null = null;
  if (process.platform === "linux") {
    try {
      const out = execSync("box64 -v 2>&1 || which box64", { encoding: "utf8", timeout: 1000 }).trim();
      hasBox64 = true;
      box64Version = out.split("\n")[0].slice(0, 80);
    } catch (_) {
      hasBox64 = false;
    }
  }
  cachedBox64 = { hasBox64, box64Version };
  return cachedBox64;
}

/**
 * The 429 pauses (WP-I3) and the fair-share governor (WP-I1): which provider is the constraint, its
 * rate and where that rate came from, and how many calls waited or would have. No tokens.
 */
function egressHealth() {
  const pause = providerHealth();
  // This route is readable by anyone in `legacy` and `hybrid` mode. A host that is not one of the
  // deployment's own providers was chosen by a person (their own AlphaGenome server), so not named here.
  // A person's own token paused at a provider is that person's business (WP-I4): not listed, not counted.
  const teamPauses = pause.providers.filter(p => !p.hostname.includes("#own:"));
  const named = teamPauses.filter(p => isKnownProviderHost(p.hostname));
  const hidden = teamPauses.length - named.length;
  return {
    mode: pause.mode,
    providers: named.map(p => ({ ...p, limitBasis: limitBasisFor(p.hostname) })),
    ...(hidden ? { otherPausedOrRateLimitedHosts: hidden } : {}),
    governor: governorHealth({ publicView: true }),
    // Expired cache entries served (`on`) or that would have been (`shadow`) while a provider limited
    // requests, by cache source (WP-I2). Source labels and counts only.
    staleServes: defaultCacheRegistry.staleServeCounts(),
    // How the team's JapanFold token is lent (WP-I4): the policy, the hourly
    // share, and which team tokens exist. No tokens, hashes or per-person counts.
    credentials: credentialPolicyHealth(),
  };
}

/**
 * JapanFold reachability, checked at most once a minute and once at a time.
 *
 * `/capabilities` is readable by anyone except in `accounts` mode. Probing on every request let any
 * visitor make the server call JapanFold (a provider the whole team shares) as often as the API rate
 * limit allows, outside the egress governor and the 429 pause.
 */
const JAPANFOLD_PROBE_TTL_MS = 60_000;
let japanFoldProbe: { at: number; value: Promise<boolean> } | null = null;
function japanFoldReachability(): Promise<boolean> {
  if (japanFoldProbe && Date.now() - japanFoldProbe.at < JAPANFOLD_PROBE_TTL_MS) return japanFoldProbe.value;
  const value = (async () => {
    try {
      const healthUrl = `${CONFIG.services.japanfoldBaseUrl}/v1/health`;
      const jfHeaders: Record<string, string> = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Missense-Structural-Explorer/1.0"
      };
      if (CONFIG.services.japanfoldApiKey) {
        jfHeaders["Authorization"] = `Bearer ${CONFIG.services.japanfoldApiKey}`;
        jfHeaders["X-API-Key"] = CONFIG.services.japanfoldApiKey;
      }
      // oxlint-disable-next-line no-restricted-globals -- health probe: must see the host's real state, even while the circuit breaker is open
      const jfRes = await fetch(healthUrl, {
        method: "GET",
        headers: jfHeaders,
        signal: AbortSignal.timeout(2000)
      });
      return jfRes.ok || (jfRes.status < 500 && jfRes.status !== 403 && jfRes.status !== 404);
    } catch (_) {
      return false;
    }
  })();
  japanFoldProbe = { at: Date.now(), value };
  return value;
}

/** Test hook: the probe result is cached module-wide. */
export function resetJapanFoldProbeForTests(): void {
  japanFoldProbe = null;
}

export function registerCapabilitiesRoutes(apiRouter: Router): void {
  apiRouter.get("/capabilities", requireSignInWhenAccountsOn, async (req, res) => {
    // 1-2. FoldX Linux ELF & Windows x64 inventory via shared detector (no duplicate filename lists)
    const { path: foldxLinuxPath, sizeBytes: foldxLinuxSize } = detectFoldxPlatformBinary("linux");
    const { path: foldxWinPath, sizeBytes: foldxWinSize } = detectFoldxPlatformBinary("win32");

    // 3. Box64 Binary Translator (ARM64 OCI compatibility)
    const { hasBox64, box64Version } = getBox64Status();

    /**
     * The entries above are an INVENTORY of installed programs. Whether the one this host would
     * run can actually run (parameter file present, Box64 when emulated, build not expired) is the
     * runner's own rule, shared with `/diagnostics` so the two endpoints give one answer.
     */
    const now = Date.now();
    const agentAvailable = hasOnlineFoldxAgent(
      req.principal?.kind === "user" ? req.principal.userId : null,
      now,
    );
    const foldxHere = resolveFoldxReadiness({ now, agentAvailable });
    const foldxMissing = [
      !foldxHere.rotabasePresent ? "rotabase.txt" : null,
      foldxHere.box64Required && !foldxHere.box64Present ? "box64" : null,
      foldxHere.buildExpired ? "expired_build" : null,
    ].filter(Boolean) as string[];
    const foldxLinuxExpiry = foldxLinuxPath ? foldxBuildExpiry(foldxLinuxPath) : null;
    const foldxLinuxExpired = Boolean(foldxLinuxExpiry && foldxBuildExpired(foldxLinuxExpiry, now));
    const foldxWinExpiry = foldxWinPath ? foldxBuildExpiry(foldxWinPath) : null;
    const foldxWinExpired = Boolean(foldxWinExpiry && foldxBuildExpired(foldxWinExpiry, now));
    const foldxStatusFor = (
      installed: boolean,
      runsHere: boolean,
      expired: boolean,
    ): EngineCapability["status"] => {
      if (expired) return "unavailable";
      if (runsHere) {
        if (foldxHere.ready) return "ready";
        return foldxHere.availableViaAgent ? "standby" : "unavailable";
      }
      // Installed, but for another operating system: this host cannot run it.
      return installed ? "standby" : "unavailable";
    };

    // 4. RaSP SQLite Database
    //
    // Reported from the index's own completeness record, not from its file size. The size-only
    // check endorsed the truncated index (3.1 MB > 1 MB) as "ready" while it served a coverage
    // miss for 99.5% of the proteins it was supposed to cover — the diagnostics screen was
    // corroborating the very bug it existed to reveal.
    // Resolved through the same indirection the loader uses, so diagnostics cannot describe a
    // different file than the one serving lookups.
    const raspDbPath = RASP_SQLITE_PATH;
    const raspVerdict = inspectRaspIndexFile(raspDbPath);
    /**
     * Readiness requires a COUNTED index; the record's own claim is not a count.
     *
     * Two ways this route overstated RaSP. A truncated index keeps its `rasp_index_meta` row, so the
     * record says `usable: true` and the screen said "ready" for an index the loader would reject —
     * the diagnostics screen corroborating the very bug it exists to reveal. And the converse, which
     * is why the fix is not simply "gate on `verified`": the record-based path NEVER verifies, so
     * gating on it alone would mark a healthy index unavailable.
     *
     * So readiness is the record's usability AND the loader's own count of this exact file. When the
     * loader has not looked yet, the counts are reported as unverified instead of being presented as
     * checked — which is what `indexCountsVerified` has been in the payload for all along.
     */
    const raspCountsVerified = hasLoaderVerifiedRaspIndex();
    const raspReady = raspVerdict.usable && raspCountsVerified;
    let raspSizeBytes = 0;
    try {
      if (fs.existsSync(raspDbPath)) raspSizeBytes = fs.statSync(raspDbPath).size;
    } catch (_) {}

    // P2Rank Pocket Detection Diagnostic Check
    const p2rankCap = withP2RankSelfTest(await checkP2RankCapability());

    // 5-7. Python Model Server Sidecar Health Check
    let sidecarReachable = false;
    let sidecarModelStatus: Record<string, string> = {};
    let sidecarLatencyMs = 0;
    try {
      const t0 = Date.now();
      // oxlint-disable-next-line no-restricted-globals -- health probe: must see the host's real state, even while the circuit breaker is open
      const sRes = await fetch(`${CONFIG.services.sidecarBaseUrl}/health`, {
        signal: AbortSignal.timeout(1200)
      });
      sidecarLatencyMs = Date.now() - t0;
      if (sRes.ok) {
        sidecarReachable = true;
        const data = await sRes.json() as any;
        sidecarModelStatus = data.models || data.model_status || {};
      }
    } catch (_) {
      sidecarReachable = false;
    }

    // 8. JapanFold Sovereign Cloud Connectivity Check (Structure Prediction)
    const japanFoldReachable = await japanFoldReachability();

    const exposeHostDetails =
      !CONFIG.server.isProduction ||
      (req.principal?.kind === "user" && req.principal.user?.role === "admin");

    const engines: EngineCapability[] = [
      {
        id: "foldx_linux_elf",
        name: "FoldX (Linux 64-bit ELF)",
        category: "biophysical",
        status: foldxStatusFor(Boolean(foldxLinuxPath), process.platform === "linux", foldxLinuxExpired),
        details: {
          installed: Boolean(foldxLinuxPath),
          buildExpiry: foldxLinuxExpiry,
          buildExpired: foldxLinuxExpired,
          readinessState: foldxHere.state,
          availableViaAgent: foldxHere.availableViaAgent,
          ...(process.platform === "linux" ? { runnableHere: foldxHere.ready, missing: foldxMissing } : {}),
          ...(exposeHostDetails ? { path: foldxLinuxPath } : {}),
          sizeMb: foldxLinuxSize > 0 ? (foldxLinuxSize / (1024 * 1024)).toFixed(1) : null,
          platformSupported: process.platform === "linux" || hasBox64,
          requiresEmulation: process.arch === "arm64"
        }
      },
      {
        id: "foldx_windows",
        name: "FoldX (Windows x64)",
        category: "biophysical",
        status: foldxStatusFor(Boolean(foldxWinPath), process.platform === "win32", foldxWinExpired),
        details: {
          installed: Boolean(foldxWinPath),
          buildExpiry: foldxWinExpiry,
          buildExpired: foldxWinExpired,
          readinessState: foldxHere.state,
          availableViaAgent: foldxHere.availableViaAgent,
          ...(process.platform === "win32" ? { runnableHere: foldxHere.ready, missing: foldxMissing } : {}),
          ...(exposeHostDetails ? { path: foldxWinPath } : {}),
          sizeMb: foldxWinSize > 0 ? (foldxWinSize / (1024 * 1024)).toFixed(1) : null,
          platformSupported: process.platform === "win32"
        }
      },
      {
        id: "box64",
        name: "Box64 Dynamic Translator",
        category: "runtime",
        status: hasBox64 ? "ready" : process.arch === "arm64" ? "unavailable" : "standby",
        details: {
          installed: hasBox64,
          // Host detail, like `arch` and `nodeVersion` below: the exact build string names the emulator
          // commit and build date of this machine. Whether Box64 is installed at all is a capability and
          // stays; which build it is only matters to whoever maintains the host.
          ...(exposeHostDetails ? { version: box64Version } : {}),
          neededForArm64: process.arch === "arm64"
        }
      },
      {
        id: "rasp",
        name: "RaSP (Rapid Stability Prediction)",
        category: "biophysical",
        /**
         * THREE outcomes, not two.
         *
         * `unverified` is where a healthy index sits until something has counted it: the record says it is
         * usable, but nothing has verified that. Reporting it as `unavailable` reads as "down" and invites
         * someone to rebuild a perfectly good 725 MB index; reporting it as `ready` is the false
         * endorsement this route was fixed to stop giving. `indexCountsVerified` carries the same
         * distinction in machine-readable form.
         */
        status: raspReady ? "ready" : raspVerdict.usable ? "unverified" : "unavailable",
        details: {
          databaseIndexed: raspReady,
          ...(exposeHostDetails ? { sqlitePath: raspDbPath } : {}),
          sizeMb: raspSizeBytes > 0 ? (raspSizeBytes / (1024 * 1024)).toFixed(1) : null,
          storage: "SQLite (indexed O(log n))",
          // Real coverage, so the diagnostics screen can tell a curated dataset from a broken
          // index instead of repeating "ready".
          indexedVariants: raspVerdict.rows,
          indexedProteins: raspVerdict.proteins,
          indexBuiltAt: raspVerdict.meta?.builtAt ?? null,
          indexSchemaVersion: raspVerdict.meta?.schemaVersion ?? null,
          // False means the counts came from the index's own record and nothing has counted them.
          indexCountsVerified: raspCountsVerified,
          ...(raspReady
            ? {}
            : {
                unavailableReason: raspVerdict.usable
                  ? // The record claims the index is fine, but nothing has counted it. Saying
                    // "unavailable" without this would read as "broken".
                    "the index's recorded counts have not been verified by the loader, so its readiness is unconfirmed"
                  : raspVerdict.reason ?? null
              })
        }
      },
      {
        id: "thermompnn",
        name: "ThermoMPNN (ProteinMPNN Neural Backbone)",
        category: "biophysical",
        status: sidecarEngineStatus(sidecarModelStatus.thermompnn),
        details: {
          localSidecarReachable: sidecarReachable,
          sidecarModelStatus: sidecarModelStatus.thermompnn || "unloaded"
        }
      },
      {
        id: "stabilityoracle",
        name: "StabilityOracle (PyTorch 3D SiameseGraphormer)",
        category: "biophysical",
        status: sidecarEngineStatus(sidecarModelStatus.stabilityoracle),
        details: {
          localSidecarReachable: sidecarReachable,
          sidecarModelStatus: sidecarModelStatus.stabilityoracle || "unloaded",
          architecture: "Geometric Graph-Transformer"
        }
      },
      {
        id: "japanfold",
        name: "JapanFold Sovereign Folding Cloud",
        category: "biophysical",
        status: japanFoldReachable && Boolean(CONFIG.services.japanfoldApiKey) ? "ready" : "standby",
        details: {
          endpoint: `${CONFIG.services.japanfoldBaseUrl}/v1/predictions`,
          keyless: false,
          apiKeyConfigured: Boolean(CONFIG.services.japanfoldApiKey),
          // The JapanFold model this app calls (complex modelling); de novo folding was retired.
          usedModels: ["boltz2"],
          reachable: japanFoldReachable
        }
      },
      {
        id: "p2rank",
        name: "P2Rank ML Pocket Detection",
        category: "biophysical",
        status: p2rankCap.status,
        details: {
          ready: p2rankCap.ready,
          ...(exposeHostDetails ? { binaryPath: p2rankCap.path, javaHome: p2rankCap.javaHome } : {}),
          javaVersionCompatible: p2rankCap.javaVersionCompatible
        }
      },
      (() => {
        const store = inspectLocalDbnsfpFileForPublic();
        return {
          id: "dbnsfp_local",
          name: "dbNSFP (local SQLite store)",
          category: "runtime" as const,
          // Optional by design: without it the same scores come from MyVariant.info.
          status: store.usable ? ("ready" as const) : ("standby" as const),
          details: store,
        };
      })(),
    ];

    res.json({
      status: "ok",
      timestamp: new Date().toISOString(),
      system: {
        platform: process.platform,
        ...(exposeHostDetails ? { arch: process.arch, nodeVersion: process.version } : {}),
        sidecarReachable,
        sidecarLatencyMs
      },
      engines,
      // Which remote provider is the constraint right now (WP-I3): hosts paused after a 429, or that
      // rate-limited us in the last 15 minutes. Hostnames and counts only; never a token.
      egress: egressHealth()
    });
  });
}
